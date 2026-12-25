/** Host-side SQLite DriverSession: one child-process runner, true cancel, cursor and facets. */
import type {
  ContinuationFacet, ContinueRequest, DialectRuntime, DriverSession, DriverSessionFacets, EditFacet, ExecuteRequest, IsolationLevel,
  ProbeResult, RowsChunk, StatementOutcome, TransactionBeginOptions, TransactionFacet, TransactionStatus, ValueCodec,
} from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ColumnMetadata, JsonObject, ResultSet } from '@dsh-data-center/driver-sdk/wire'
import { cellToPlainJson, deriveFeatureStates, isDriverError } from '@dsh-data-center/driver-sdk/runtime'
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
import { productManifest } from './manifest.ts'
import { mainCommandOf } from './sql.ts'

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

export type SqliteExecuteRequest = ExecuteRequest
export type SqliteContinueRequest = ContinueRequest
export interface SqliteContinuationFacet extends ContinuationFacet {
  fetch(request: SqliteContinueRequest): Promise<RowsChunk>
}
export interface SqliteTransactionFacet extends TransactionFacet {
  savepoint(name: string, signal: AbortSignal): Promise<void>
  rollbackTo(name: string, signal: AbortSignal): Promise<void>
  /** RELEASE is not in the v3 TransactionFacet yet; exposed locally alongside savepoint / rollbackTo. */
  release(name: string, signal: AbortSignal): Promise<void>
}

type SessionState = 'open' | 'cancelled' | 'broken' | 'closed'

function countOf(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER) : fallback
}

function positiveMilliseconds(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : undefined
}

function isTimeoutReason(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && (reason as { name?: unknown }).name === 'TimeoutError'
}

/** Command tag of the main statement (`WITH … INSERT` is INSERT, not WITH). */
function commandTagOf(sql: string): string {
  return mainCommandOf(sql)
}

function checkedSavepointName(name: string): string {
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) {
    throw new DriverFault('unsupported', 'A SQLite savepoint name must be 1–64 letters, digits or underscores and start with a letter or underscore.', {
      driverCode: 'DC_SAVEPOINT_NAME', retryable: false,
    })
  }
  return name
}

/** Cancellation can reject a statement before its caller attaches `await`; still report it as handled. */
function handled<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => undefined)
  return promise
}

export class SqliteSession implements DriverSession {
  readonly continuation: SqliteContinuationFacet
  readonly transaction: SqliteTransactionFacet
  readonly catalog: SqliteCatalogFacet
  readonly edit: EditFacet
  readonly facets: DriverSessionFacets
  /** Session-bound dialect; SQLite's literal escaping is static, so every session shares one runtime. */
  readonly dialect: DialectRuntime
  readonly authoring = productManifest.authoring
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
  /** Absolute deadline shared by execute and every fetch of the same statement. */
  #statementDeadline: number | undefined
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
    this.#statementDeadline = undefined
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

  /**
   * `deadline` is an absolute timestamp for a statement shared across execute/fetch; `null` means
   * no timeout, while `undefined` starts an ephemeral one from the session's statementMs default
   * (catalog / transaction commands). A statement request always passes its stored deadline/null.
   */
  async #requestWithSignal<T extends RunnerOkReply>(
    payload: RunnerRequest, signal?: AbortSignal, deadline?: number | null,
  ): Promise<T> {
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
    const effectiveDeadline = deadline === undefined
      ? (this.#statementTimeoutMs > 0 ? Date.now() + this.#statementTimeoutMs : undefined)
      : (deadline ?? undefined)
    const fireTimeout = (): void => {
      timedOut = true
      controller.abort(new DOMException('The SQLite statement timed out.', 'TimeoutError'))
    }
    if (effectiveDeadline !== undefined) {
      const remaining = effectiveDeadline - Date.now()
      if (remaining <= 0) fireTimeout()
      else timer = setTimeout(fireTimeout, Math.min(remaining, 2_147_483_647))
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

  execute(request: SqliteExecuteRequest): Promise<StatementOutcome> {
    return handled(this.#execute(request))
  }

  async #execute(request: SqliteExecuteRequest): Promise<StatementOutcome> {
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
    const maxBytes = positiveLimit(request.maxBytes)
    const explicitTimeout = positiveMilliseconds(request.timeoutMs)
    const timeoutMs = explicitTimeout ?? (this.#statementTimeoutMs > 0 ? this.#statementTimeoutMs : undefined)
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs
    this.#statementDeadline = deadline
    let reply: RunnerExecuteReply
    try {
      reply = await this.#requestWithSignal<RunnerExecuteReply>({
        kind: 'execute', sql: request.sql, params, maxRows, fetchSize, offset,
        continuable: request.continuable === true,
        ...(request.maxCellBytes === undefined ? {} : { maxCellBytes: positiveLimit(request.maxCellBytes) }),
        ...(maxBytes === undefined ? {} : { maxBytes }),
      }, request.signal, deadline ?? null)
    } catch (error) {
      this.#statementDeadline = undefined
      throw error
    }
    if (reply.kind !== 'execute') throw protocolError('Unexpected SQLite execute reply.')
    this.#trackTransactionStatement(request.sql)

    const columns: ColumnMetadata[] = reply.columns.map((column, index) => resultColumnMetadata(column, index))
    const rows = this.#decodeRows(reply.rows, reply.columns, columns)
    if (reply.continuation && reply.cursorId === undefined) throw protocolError('SQLite reported a continuation without a cursor.')
    const hasCursor = reply.continuation === true && reply.cursorId !== undefined
    const hasMore = reply.hasMore === true
    if (hasMore !== hasCursor) throw protocolError('SQLite reported hasMore inconsistently with its continuation cursor.')
    if (hasCursor) {
      this.#activeCursorId = reply.cursorId
      this.#activeCursorColumns = columns
      this.#activeCursorRunnerColumns = reply.columns
    } else {
      this.#clearActiveCursor()
    }
    const commandTag = commandTagOf(request.sql)
    if (columns.length === 0) {
      return { results: [{
        kind: 'status', commandTag, affectedRows: reply.affectedRows ?? 0,
        ...(reply.insertId === undefined ? {} : { insertId: reply.insertId }), warnings: [],
      }] }
    }
    const results: ResultSet[] = [{ kind: 'rows', columns, rows, hasMore, commandTag, warnings: [] }]
    // DML … RETURNING carries both rows and its direct affected-row count. The current v3 Rows
    // result has no count field, so a companion status carries it; Host already reads a status
    // anywhere in outcome.results for the statement summary and keeps only the rows set visible.
    if (reply.affectedRows !== undefined) {
      results.push({
        kind: 'status', commandTag, affectedRows: reply.affectedRows,
        ...(reply.insertId === undefined ? {} : { insertId: reply.insertId }), warnings: [],
      })
    }
    return { results }
  }

  /** Local transaction tracking for statements the user runs through `execute()` (BEGIN / COMMIT / …). */
  #trackTransactionStatement(sql: string): void {
    const keyword = mainCommandOf(sql)
    if (keyword === 'BEGIN' || keyword === 'START') this.#txIsolation = 'serializable'
    else if (keyword === 'COMMIT' || keyword === 'END' || keyword === 'ROLLBACK') this.#txIsolation = undefined
  }

  #createContinuation(): SqliteContinuationFacet {
    const fetchChunk = async (request: SqliteContinueRequest): Promise<RowsChunk> => {
      this.#throwIfUnusable()
      const cursorId = this.#activeCursorId
      const runnerColumns = this.#activeCursorRunnerColumns
      const columns = this.#activeCursorColumns
      if (cursorId === undefined || runnerColumns === undefined || columns === undefined) throw noCursorError()
      const maxRows = countOf(request.maxRows, 0)
      const fetchSize = countOf(request.fetchSize, maxRows)
      const maxBytes = positiveLimit(request.maxBytes)
      let deadline = this.#statementDeadline
      const extraTimeout = positiveMilliseconds(request.timeoutMs)
      if (extraTimeout !== undefined) {
        const tightened = Date.now() + extraTimeout
        deadline = deadline === undefined ? tightened : Math.min(deadline, tightened)
        this.#statementDeadline = deadline
      }
      let reply: RunnerFetchReply
      try {
        reply = await this.#requestWithSignal<RunnerFetchReply>({
          kind: 'fetch', cursorId, maxRows, fetchSize,
          ...(request.maxCellBytes === undefined ? {} : { maxCellBytes: positiveLimit(request.maxCellBytes) }),
          ...(maxBytes === undefined ? {} : { maxBytes }),
        }, request.signal, deadline ?? null)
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
      return { rows, hasMore: reply.hasMore === true, warnings: [] }
    }
    return {
      fetch: (request: SqliteContinueRequest): Promise<RowsChunk> => handled(fetchChunk(request)),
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

  #createTransaction(): SqliteTransactionFacet {
    const run = async (
      action: 'begin' | 'commit' | 'rollback' | 'savepoint' | 'rollbackTo' | 'release',
      signal: AbortSignal, immediate?: boolean, name?: string,
    ): Promise<RunnerTransactionReply> => {
      this.#throwIfUnusable()
      if (this.#activeCursorId !== undefined) await this.continuation.close()
      const reply = await this.#requestWithSignal<RunnerTransactionReply>({
        kind: 'transaction', action,
        ...(immediate === undefined ? {} : { immediate }),
        ...(name === undefined ? {} : { name }),
      }, signal)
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
      savepoint: async (name: string, signal: AbortSignal): Promise<void> => {
        const reply = await run('savepoint', signal, undefined, checkedSavepointName(name))
        if (!reply.inTransaction) throw protocolError('SQLite did not enter a transaction after SAVEPOINT.')
        this.#txIsolation ??= 'serializable'
      },
      rollbackTo: async (name: string, signal: AbortSignal): Promise<void> => {
        const reply = await run('rollbackTo', signal, undefined, checkedSavepointName(name))
        if (!reply.inTransaction) throw protocolError('SQLite reports no transaction after ROLLBACK TO.')
      },
      release: async (name: string, signal: AbortSignal): Promise<void> => {
        const reply = await run('release', signal, undefined, checkedSavepointName(name))
        if (!reply.inTransaction) this.#txIsolation = undefined
      },
      status: async (): Promise<TransactionStatus> => {
        this.#throwIfUnusable()
        const reply = await this.#requestWithSignal<RunnerInTransactionReply>({ kind: 'inTransaction' }, undefined)
        if (reply.kind !== 'inTransaction') throw protocolError('Unexpected SQLite transaction state reply.')
        // The runner's `isTransaction` is the truth (it sees hand-run BEGIN / ROLLBACK too). When it
        // closed the transaction itself it also reports the command outcome, which is the only safe
        // way to distinguish COMMIT, ROLLBACK and ON CONFLICT ROLLBACK / RAISE(ROLLBACK).
        if (reply.inTransaction) {
          return { state: 'open', aborted: false, isolation: this.#txIsolation ?? 'serializable' }
        }
        this.#txIsolation = undefined
        switch (reply.outcome) {
          case 'commit': return { state: 'ended', disposition: 'committed' }
          case 'rollback': return { state: 'ended', disposition: 'rolled-back' }
          case 'error-rollback': return { state: 'ended', disposition: 'error-rollback' }
          default: return { state: 'none' }
        }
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
