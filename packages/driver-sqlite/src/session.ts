/** Host-side SQLite DriverSession: one child-process runner, true cancel, cursor and facets. */
import type {
  ContinuationFacet, ContinueRequest, DialectRuntime, DriverSession, DriverSessionFacets, EditFacet, ExecuteRequest, IsolationLevel,
  ProbeResult, RowsChunk, StatementOutcome, TransactionBeginOptions, TransactionFacet, TransactionStatus, ValueCodec,
} from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ColumnMetadata, JsonObject, ResultSet } from '@dsh-data-center/driver-sdk/wire'
import { cellToPlainJson, deriveFeatureStates, isDriverError, leadingKeyword } from '@dsh-data-center/driver-sdk/runtime'
import type { EncodedParam, RunnerColumn, RunnerExecuteReply, RunnerFetchReply, RunnerInTransactionReply, RunnerOkReply, RunnerQueryReply, RunnerRequest, RunnerTransactionReply } from './protocol.ts'
import { positiveLimit } from './protocol.ts'
import type { RunnerClient } from './runner-client.ts'
import { resultColumnMetadata } from './values.ts'
import {
  DriverFault, cancellationError, disconnectedError, invalidatedSessionError, noCursorError, protocolError,
  sessionClosedError, statementFailure, timeoutError, unsupportedTransactionOption,
} from './errors.ts'
import { createCatalogFacet, type CatalogQuery, type SqliteCatalogFacet } from './catalog.ts'
import { createEditFacet } from './edit.ts'
import { authoring, productManifest } from './manifest.ts'

export interface SqliteSessionOptions {
  readonly client: RunnerClient
  readonly path: string
  readonly access: 'read-write' | 'read-only'
  readonly version: string
  readonly statementTimeoutMs: number
  readonly defaultSchema: string
  readonly dialect: DialectRuntime
  readonly codec: ValueCodec
}

type SessionState = 'open' | 'cancelled' | 'broken' | 'closed'

function countOf(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER) : fallback
}

function isTimeoutReason(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && (reason as { name?: unknown }).name === 'TimeoutError'
}

/** The leading keyword of a statement, upper-cased, as the synthesised server command tag (`SELECT`, `INSERT`). */
function commandTagOf(sql: string): string {
  return leadingKeyword(sql, authoring) ?? 'SELECT'
}

/** Cancellation can reject a statement before its caller attaches `await`; still report it as handled. */
function handled<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => undefined)
  return promise
}

export class SqliteSession implements DriverSession {
  readonly continuation: ContinuationFacet
  readonly transaction: TransactionFacet
  readonly catalog: SqliteCatalogFacet
  readonly edit: EditFacet
  readonly facets: DriverSessionFacets
  /** Session-bound dialect; SQLite's literal escaping is static, so every session shares one runtime. */
  readonly dialect: DialectRuntime
  readonly #client: RunnerClient
  readonly #codec: ValueCodec
  readonly #version: string
  readonly #access: 'read-write' | 'read-only'
  readonly #statementTimeoutMs: number
  readonly #defaultSchema: string
  #state: SessionState = 'open'
  #invalidError: Error | undefined
  #invalidatePromise: Promise<void> | undefined
  #closePromise: Promise<void> | undefined
  #activeCursorId: number | undefined
  #activeCursorColumns: readonly ColumnMetadata[] | undefined
  #activeCursorRunnerColumns: readonly RunnerColumn[] | undefined
  /** Local transaction fact: the isolation level the open transaction was begun with (hand-run or managed). */
  #txIsolation: IsolationLevel | undefined

  constructor(options: SqliteSessionOptions) {
    this.#client = options.client
    this.dialect = options.dialect
    this.#codec = options.codec
    this.#version = options.version
    this.#access = options.access
    this.#statementTimeoutMs = countOf(options.statementTimeoutMs, 0)
    this.#defaultSchema = options.defaultSchema.length > 0 ? options.defaultSchema : 'main'
    this.continuation = this.#createContinuation()
    this.transaction = this.#createTransaction()
    this.catalog = createCatalogFacet({
      defaultSchema: () => this.#defaultSchema,
      query: (sql, params, signal) => this.#query(sql, params, signal),
    })
    this.edit = createEditFacet(this.dialect)
    this.facets = {
      continuation: this.continuation, transaction: this.transaction, catalog: this.catalog, edit: this.edit,
    }
    this.#client.onUnexpectedExit = (error) => { this.#handleUnexpectedExit(error) }
    if (this.#client.dead) this.#handleUnexpectedExit(this.#client.failure ?? sessionClosedError('The SQLite runner stopped.'))
  }

  /** True after cancel, an unexpected runner exit or close; such a session is never reused. */
  get closed(): boolean { return this.#state !== 'open' }
  get sessionClosed(): boolean { return this.closed }

  #handleUnexpectedExit(error: Error): void {
    if (this.#state !== 'open') return
    this.#state = 'broken'
    this.#invalidError = isDriverError(error) ? error as DriverFault : disconnectedError(error.message)
    this.#clearActiveCursor()
  }

  #throwIfUnusable(): void {
    if (this.#state === 'open') return
    throw this.#invalidError ?? (this.#state === 'closed' ? sessionClosedError() : cancellationError('invalid'))
  }

  #clearActiveCursor(): void {
    this.#activeCursorId = undefined
    this.#activeCursorColumns = undefined
    this.#activeCursorRunnerColumns = undefined
  }

  /** Kill the runner at once, reject the pending statement as cancelled/timeout, never reuse the session. */
  #invalidate(kind: 'cancelled' | 'timeout'): Promise<void> {
    if (this.#invalidatePromise !== undefined) return this.#invalidatePromise
    if (this.#state !== 'open') return Promise.resolve()
    this.#state = 'cancelled'
    const error = kind === 'timeout' ? timeoutError('The SQLite statement timed out.') : cancellationError('user')
    this.#invalidError = error
    this.#clearActiveCursor()
    this.#invalidatePromise = this.#client.kill(error).then(() => undefined)
    return this.#invalidatePromise
  }

  #triggerAbort(signal: AbortSignal, timedOut: boolean): void {
    if (this.#state !== 'open') return
    const kind = timedOut || isTimeoutReason(signal.reason) ? 'timeout' : 'cancelled'
    void this.#invalidate(kind).catch(() => undefined)
  }

  async #requestWithSignal<T extends RunnerOkReply>(payload: RunnerRequest, signal?: AbortSignal): Promise<T> {
    this.#throwIfUnusable()
    if (signal?.aborted) {
      await this.#invalidate(isTimeoutReason(signal.reason) ? 'timeout' : 'cancelled')
      this.#throwIfUnusable()
    }
    const controller = new AbortController()
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const onExternalAbort = (): void => { controller.abort(signal?.reason) }
    signal?.addEventListener('abort', onExternalAbort, { once: true })
    if (this.#statementTimeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort(new DOMException('The SQLite statement timed out.', 'TimeoutError'))
      }, this.#statementTimeoutMs)
    }
    const onAbort = (): void => { this.#triggerAbort(controller.signal, timedOut) }
    controller.signal.addEventListener('abort', onAbort, { once: true })
    try {
      if (controller.signal.aborted) {
        this.#triggerAbort(controller.signal, timedOut)
        await this.#invalidatePromise
        this.#throwIfUnusable()
      }
      return await this.#client.request<JsonObject>(payload as unknown as Parameters<RunnerClient['request']>[0]) as unknown as T
    } catch (error) {
      // A runner failure carries SQLite codes; tag it as a statement-stage failure so the classifier
      // knows the database is still open (ATTACH's CANTOPEN is a data error, not a dead session).
      throw statementFailure(error)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onExternalAbort)
      controller.signal.removeEventListener('abort', onAbort)
    }
  }

  async #query(
    sql: string, params: readonly EncodedParam[], signal: AbortSignal,
  ): Promise<CatalogQuery> {
    const reply = await this.#requestWithSignal<RunnerQueryReply>({ kind: 'query', sql, params, maxRows: 100000 }, signal)
    if (reply.kind !== 'query') throw protocolError('Unexpected SQLite query reply.')
    // Catalog queries read names, flags and DDL text: the canonical cells are flattened to plain JSON
    // (an int64 flag becomes its decimal text) so the catalog never sees a wire object.
    const columns = reply.columns.map((column, index) => resultColumnMetadata(column, index))
    return { columns: reply.columns, rows: this.#decodeRows(reply.rows, reply.columns, columns).map((row) => row.map(cellToPlainJson)) }
  }

  #decodeRows(
    rawRows: readonly (readonly unknown[])[], runnerColumns: readonly RunnerColumn[], columns: readonly ColumnMetadata[],
  ): CellValue[][] {
    return rawRows.map((row) => {
      const decoded: CellValue[] = []
      for (let index = 0; index < columns.length; index += 1) {
        const column = columns[index] as ColumnMetadata
        const runner = runnerColumns[index]
        decoded.push(this.#codec.decode(row[index], runner === undefined ? column : {
          nativeType: runner.nativeType, logicalType: column.logicalType,
        }))
      }
      return decoded
    })
  }

  execute(request: ExecuteRequest): Promise<StatementOutcome> {
    return handled(this.#execute(request))
  }

  async #execute(request: ExecuteRequest): Promise<StatementOutcome> {
    this.#throwIfUnusable()
    if (typeof request.sql !== 'string') throw protocolError('ExecuteRequest.sql must be a string.')
    if (this.#activeCursorId !== undefined) await this.continuation.close()
    this.#throwIfUnusable()

    const params: EncodedParam[] = []
    for (const cell of request.params ?? []) {
      const encoded = this.#codec.encode(cell)
      params.push(encoded as EncodedParam)
    }
    const maxRows = countOf(request.maxRows, 0)
    const fetchSize = countOf(request.fetchSize, maxRows)
    const offset = countOf(request.offset, 0)
    // `maxBytes` is the Host's row-byte budget (not yet part of ExecuteRequest); honoured when present.
    const maxBytes = positiveLimit((request as { maxBytes?: unknown }).maxBytes)
    const reply = await this.#requestWithSignal<RunnerExecuteReply>({
      kind: 'execute', sql: request.sql, params, maxRows, fetchSize, offset,
      continuable: request.continuable === true,
      ...(request.maxCellBytes === undefined ? {} : { maxCellBytes: positiveLimit(request.maxCellBytes) }),
      ...(maxBytes === undefined ? {} : { maxBytes }),
    }, request.signal)
    if (reply.kind !== 'execute') throw protocolError('Unexpected SQLite execute reply.')
    this.#trackTransactionStatement(request.sql)

    const columns: ColumnMetadata[] = reply.columns.map((column, index) => resultColumnMetadata(column, index))
    const rows = this.#decodeRows(reply.rows, reply.columns, columns)
    if (reply.continuation && reply.cursorId === undefined) throw protocolError('SQLite reported a continuation without a cursor.')
    const continuation = reply.continuation === true && reply.cursorId !== undefined
    if (continuation) {
      this.#activeCursorId = reply.cursorId
      this.#activeCursorColumns = columns
      this.#activeCursorRunnerColumns = reply.columns
    }
    const commandTag = commandTagOf(request.sql)
    // A statement with columns is a read (rows) — including `WITH … RETURNING`, whose rows replace the
    // status; without columns it is a DML / DDL status.
    const result: ResultSet = columns.length === 0
      ? {
        kind: 'status', commandTag,
        affectedRows: reply.affectedRows ?? 0,
        ...(reply.insertId === undefined ? {} : { insertId: reply.insertId }),
        warnings: [],
      }
      // `hasMore` is the server's data fact (rows not yet fetched); only a continuable run keeps the
      // cursor for `fetch`, so the facet may own no cursor for a set that still has more rows.
      : { kind: 'rows', columns, rows, hasMore: reply.hasMore === true, commandTag, warnings: [] }
    return { results: [result] }
  }

  /** Local transaction tracking for statements the user runs through `execute()` (BEGIN / COMMIT / …). */
  #trackTransactionStatement(sql: string): void {
    const keyword = leadingKeyword(sql, authoring)
    if (keyword === 'BEGIN' || keyword === 'START') this.#txIsolation = 'serializable'
    else if (keyword === 'COMMIT' || keyword === 'END' || keyword === 'ROLLBACK') this.#txIsolation = undefined
  }

  #createContinuation(): ContinuationFacet {
    const fetchChunk = async (request: ContinueRequest): Promise<RowsChunk> => {
      this.#throwIfUnusable()
      const cursorId = this.#activeCursorId
      const runnerColumns = this.#activeCursorRunnerColumns
      const columns = this.#activeCursorColumns
      if (cursorId === undefined || runnerColumns === undefined || columns === undefined) throw noCursorError()
      const maxRows = countOf(request.maxRows, 0)
      const fetchSize = countOf(request.fetchSize, maxRows)
      const maxBytes = positiveLimit((request as { maxBytes?: unknown }).maxBytes)
      let reply: RunnerFetchReply
      try {
        reply = await this.#requestWithSignal<RunnerFetchReply>({
          kind: 'fetch', cursorId, maxRows, fetchSize,
          ...(request.maxCellBytes === undefined ? {} : { maxCellBytes: positiveLimit(request.maxCellBytes) }),
          ...(maxBytes === undefined ? {} : { maxBytes }),
        }, request.signal)
      } catch (error) {
        // The runner reports a vanished cursor by code; the classifier would call it unsupported, and the
        // session turns it into the facet's own no-cursor fault after forgetting the stale cursor.
        const code = (error as { code?: unknown } | null | undefined)?.code
        if (code === 'DC_NO_ACTIVE_CURSOR' || code === 'DC_CURSOR_CLOSED') {
          this.#clearActiveCursor()
          throw noCursorError()
        }
        throw error
      }
      if (reply.kind !== 'fetch') throw protocolError('Unexpected SQLite fetch reply.')
      const rows = this.#decodeRows(reply.rows, runnerColumns, columns)
      if (!reply.hasMore) this.#clearActiveCursor()
      return { rows, hasMore: reply.hasMore === true }
    }
    return {
      fetch: (request: ContinueRequest): Promise<RowsChunk> => handled(fetchChunk(request)),
      close: async (): Promise<void> => {
        const cursorId = this.#activeCursorId
        this.#clearActiveCursor()
        if (cursorId === undefined || this.#state !== 'open') return
        try {
          await this.#requestWithSignal({ kind: 'cursorClose', cursorId }, undefined)
        } catch { /* closing is idempotent and never revives a dead session */ }
      },
    }
  }

  #createTransaction(): TransactionFacet {
    const run = async (action: 'begin' | 'commit' | 'rollback', signal: AbortSignal, immediate?: boolean): Promise<RunnerTransactionReply> => {
      this.#throwIfUnusable()
      if (this.#activeCursorId !== undefined) await this.continuation.close()
      const reply = await this.#requestWithSignal<RunnerTransactionReply>({ kind: 'transaction', action, ...(immediate === undefined ? {} : { immediate }) }, signal)
      if (reply.kind !== 'transaction') throw protocolError('Unexpected SQLite transaction reply.')
      return reply
    }
    return {
      begin: async (signal: AbortSignal, options?: TransactionBeginOptions): Promise<void> => {
        // SQLite has exactly one isolation level (serializable: one writer at a time, file locks), so
        // that value is the no-op it describes; SQLite has no read-only transaction, so `readOnly`
        // is refused as an unsupported feature path. `immediate` takes the write lock at once.
        if (options?.isolation !== undefined && options.isolation !== 'serializable') {
          throw unsupportedTransactionOption('SQLite transactions are always serializable; no other isolation level exists.', 'DC_TX_ISOLATION')
        }
        if (options?.readOnly === true) {
          // The option does not exist here; the feature itself (`transaction.managed`) stays available,
          // so this is a plain unsupported failure without `featureId`.
          throw unsupportedTransactionOption('SQLite has no read-only transactions.', 'DC_TX_READ_ONLY')
        }
        const reply = await run('begin', signal, options?.immediate === true)
        if (!reply.inTransaction) throw protocolError('SQLite did not enter a transaction after BEGIN.')
        this.#txIsolation = 'serializable'
      },
      commit: async (signal: AbortSignal): Promise<{ readonly commandTag: 'COMMIT' | 'ROLLBACK' }> => {
        const reply = await run('commit', signal)
        if (reply.inTransaction) throw protocolError('SQLite still reports a transaction after COMMIT.')
        this.#txIsolation = undefined
        return { commandTag: 'COMMIT' as const }
      },
      rollback: async (signal: AbortSignal): Promise<void> => {
        const reply = await run('rollback', signal)
        if (reply.inTransaction) throw protocolError('SQLite still reports a transaction after ROLLBACK.')
        this.#txIsolation = undefined
      },
      status: async (): Promise<TransactionStatus> => {
        this.#throwIfUnusable()
        const reply = await this.#requestWithSignal<RunnerInTransactionReply>({ kind: 'inTransaction' }, undefined)
        if (reply.kind !== 'inTransaction') throw protocolError('Unexpected SQLite transaction state reply.')
        // The runner's `isTransaction` is the truth (it sees hand-run BEGIN / ROLLBACK too); the level is
        // the local fact of how the open transaction was begun. A failed statement never aborts a SQLite
        // transaction, so `aborted` is always false.
        const open = reply.inTransaction === true
        if (!open) this.#txIsolation = undefined
        return { open, aborted: false, ...(open ? { isolation: this.#txIsolation ?? 'serializable' } : {}) }
      },
    }
  }

  async probe(signal: AbortSignal): Promise<ProbeResult> {
    this.#throwIfUnusable()
    const result = await this.#query('SELECT sqlite_version() AS "version"', [], signal)
    const rawVersion = result.rows[0]?.[0]
    const serverVersion = typeof rawVersion === 'string' && rawVersion.length > 0 ? rawVersion : this.#version
    const facts: ProbeResult['facts'] = {
      readOnlyEnforcement: this.#access === 'read-only' ? 'server' : 'policy-only',
      stringEscapes: 'standard',
    }
    // Every declared feature is implemented; the table comes from the manifest so the two cannot
    // drift.
    const features = deriveFeatureStates(productManifest)
    return { serverVersion, facts, features }
  }

  async cancel(reason: 'user' | 'timeout' | 'target-invalidated' | 'shutdown' | 'client-disconnected'): Promise<void> {
    if (this.#state === 'closed' || this.#state === 'broken') return
    if (this.#state === 'cancelled') { if (this.#invalidatePromise !== undefined) await this.#invalidatePromise; return }
    await this.#invalidate(reason === 'timeout' ? 'timeout' : 'cancelled')
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closePromise = (async () => {
      const prior = this.#state
      this.#clearActiveCursor()
      if (this.#invalidatePromise !== undefined) {
        await this.#invalidatePromise.catch(() => undefined)
        this.#state = 'closed'
        this.#invalidError ??= invalidatedSessionError('cancelled')
        return
      }
      if (prior === 'broken') {
        this.#state = 'closed'
        this.#invalidError ??= sessionClosedError()
        return
      }
      this.#state = 'closed'
      this.#invalidError ??= sessionClosedError()
      // The SDK client sends the runner its `shutdown` frame, waits up to the grace period, then kills.
      await this.#client.close(2000).catch(() => undefined)
    })()
    return this.#closePromise
  }
}
