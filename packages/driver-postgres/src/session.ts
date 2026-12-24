/** The single-connection PostgreSQL session: execute, server-side cursor continuation, cancel, transactions, probe. */
import type {
  CatalogFacet, ContinuationFacet, ContinueRequest, DialectRuntime, DriverSession, DriverSessionFacets, EditFacet, ExecuteRequest, PlannerFacet, ProbeResult,
  RowsChunk, SessionAdminFacet, StatementOutcome, TransactionBeginOptions, TransactionFacet, TransactionStatus,
} from '@dsh-data-center/driver-sdk/runtime'
import { deriveFeatureStates, isDriverError, leadingKeyword, leadingStatement, raceAbort, sameStatement, transactionEffect } from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ColumnMetadata, EffectiveCapabilities, FeatureState, IsolationLevel, ResultSet } from '@dsh-data-center/driver-sdk/wire'
import { closeClientQuietly, destroyClientStream } from './async-util.ts'
import { firstKeyword, isCursorRead, postgresDialect, POSTGRES_TRIVIA } from './dialect.ts'
import { postgresProduct, MIN_SERVER_VERSION } from './manifest.ts'
import { createSessionAdminFacet } from './admin.ts'
import { createCatalogFacet } from './catalog.ts'
import {
  CANCEL_TIMEOUT_MS, type PostgresClientLike, type PostgresCursorFactory, type PostgresCursorLike, type PostgresQueryResult, type QueryRunner,
} from './client.ts'
import { columnsFromFields, decodeCell, encodeCell, postgresQueryTypes } from './codec.ts'
import { createPgCursor } from './cursor.ts'
import { postgresEditFacet } from './edit.ts'
import { cancelledError, classifyError, makeDriverError } from './errors.ts'
import { createPlannerFacet } from './planner.ts'

export interface PostgresSessionOptions {
  readonly client: PostgresClientLike
  readonly pid: number
  readonly access: 'read-only' | 'read-write'
  readonly defaultNamespace?: readonly string[]
  readonly createCancelClient: () => PostgresClientLike
  readonly cancelTimeoutMs?: number
  /**
   * The server-side statement bound that took effect at connect (`SET statement_timeout`, milliseconds).
   * The Host's timer remains either way; a portal that stays open across pages lifts the bound (see
   * `#liftStatementTimeout`) because the server's timer keeps running while a portal is suspended.
   */
  readonly statementTimeoutMs?: number
  /** Test seam: replaces pg-cursor; production always uses the portal implementation. */
  readonly createCursor?: PostgresCursorFactory
}

interface CursorState {
  /** Statement text the portal was prepared from: what pg_stat_activity reports during a fetch. */
  readonly sql: string
  /** Page size used when a fetch asks for maxRows <= 0. */
  readonly limit: number
  readonly columns: readonly ColumnMetadata[]
  readonly cursor: PostgresCursorLike
  /** Look-ahead row already read from the portal and not returned yet. */
  pending: unknown[]
}

function nonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(Math.trunc(value), Number.MAX_SAFE_INTEGER - 1)
}

function textOf(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  return String(value)
}

/** The server's command tag (`SELECT 3`, `INSERT 0 1`, `CREATE TABLE`); the leading keyword when the driver has none. */
function commandTagOf(command: string | null | undefined, sql: string): string {
  const tag = typeof command === 'string' ? command.trim() : ''
  if (tag !== '') return tag.toUpperCase()
  return leadingKeyword(sql, POSTGRES_TRIVIA) ?? ''
}

/** `TransactionBeginOptions.isolation` → the PostgreSQL `ISOLATION LEVEL` words. */
const ISOLATION_SQL: Readonly<Partial<Record<IsolationLevel, string>>> = {
  'read-committed': 'READ COMMITTED', 'repeatable-read': 'REPEATABLE READ', 'serializable': 'SERIALIZABLE',
}

function beginStatement(options: TransactionBeginOptions | undefined): string {
  const parts: string[] = []
  if (options?.isolation !== undefined) {
    const level = ISOLATION_SQL[options.isolation]
    if (level === undefined) {
      throw makeDriverError('unsupported', `PostgreSQL has no "${options.isolation}" isolation level.`, { driverCode: 'DC_ISOLATION_UNSUPPORTED', featureId: 'transaction.managed', retryable: false })
    }
    parts.push(`ISOLATION LEVEL ${level}`)
  }
  if (options?.readOnly === true) parts.push('READ ONLY')
  return ['BEGIN', ...parts].join(' ')
}

/** Fallback transaction flag when the pg client has no getTransactionStatus(): PostgreSQL has no implicit-commit DDL. */
const TRANSACTION_RULES = {
  keyword: firstKeyword,
  statement: (sql: string): string => leadingStatement(sql, POSTGRES_TRIVIA, { skipParentheses: true }),
  implicitCommit: (): boolean => false,
}

const PROBE_SQL = 'SELECT current_setting(\'server_version\') AS server_version, '
  + 'current_setting(\'server_version_num\') AS server_version_num, version() AS version_text, '
  + 'current_setting(\'standard_conforming_strings\') AS standard_conforming_strings, '
  + 'current_setting(\'transaction_read_only\') AS transaction_read_only, '
  + 'current_setting(\'default_transaction_read_only\') AS default_transaction_read_only, '
  + 'current_database() AS current_database, current_schema() AS current_schema, pg_is_in_recovery() AS in_recovery'

export class PostgresSession implements DriverSession {
  readonly dialect: DialectRuntime
  readonly continuation: ContinuationFacet
  readonly transaction: TransactionFacet
  readonly catalog: CatalogFacet
  readonly planner: PlannerFacet
  readonly sessions: SessionAdminFacet
  readonly edit: EditFacet
  readonly facets: DriverSessionFacets
  readonly #client: PostgresClientLike
  readonly #pid: number
  readonly #access: 'read-only' | 'read-write'
  readonly #defaultNamespace: readonly string[]
  readonly #createCancelClient: () => PostgresClientLike
  readonly #cancelTimeoutMs: number
  readonly #statementTimeoutMs: number | undefined
  /** True while a continuable portal is open and `statement_timeout` is lifted to 0 for it. */
  #statementTimeoutLifted = false
  readonly #createCursor: PostgresCursorFactory
  #closed = false
  #closePromise: Promise<void> | undefined
  #invalidated = false
  #invalidReason: string | undefined
  #fatalError: unknown
  #inTransaction = false
  #cursor: CursorState | undefined
  #fetching = false
  #cancelInFlight: Promise<void> | undefined
  /** Statements in flight on the backend, oldest first; the head is what the backend is executing. */
  readonly #active: string[] = []

  constructor(options: PostgresSessionOptions) {
    this.#client = options.client
    this.#pid = options.pid
    this.#access = options.access
    this.#defaultNamespace = options.defaultNamespace === undefined ? [] : [...options.defaultNamespace]
    this.#createCancelClient = options.createCancelClient
    this.#cancelTimeoutMs = options.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS
    this.#statementTimeoutMs = options.statementTimeoutMs
    this.#createCursor = options.createCursor ?? createPgCursor
    this.dialect = postgresDialect
    this.continuation = {
      fetch: (request) => this.#fetchContinuation(request),
      close: () => this.#closeCursor(),
    }
    this.transaction = {
      begin: async (signal, options) => {
        await this.#closeCursor()
        await this.#rawQuery(beginStatement(options), [], signal)
        this.#inTransaction = true
      },
      commit: async (signal) => {
        await this.#closeCursor()
        try {
          await this.#rawQuery('COMMIT', [], signal)
          this.#inTransaction = false
          return { commandTag: 'COMMIT' as const }
        } catch (error) {
          this.#refreshTransaction()
          throw error
        }
      },
      rollback: async (signal) => {
        await this.#closeCursor()
        try {
          await this.#rawQuery('ROLLBACK', [], signal)
          this.#inTransaction = false
        } catch (error) {
          this.#refreshTransaction()
          throw error
        }
      },
      status: async (): Promise<TransactionStatus> => ({ open: this.#readInTransaction(), aborted: this.#readAborted() }),
    }
    const runner: QueryRunner = { query: (sql, values = [], signal) => this.#rawQuery(sql, values, signal) }
    this.catalog = createCatalogFacet(runner, postgresDialect, { defaultNamespace: this.#defaultNamespace })
    this.planner = createPlannerFacet(runner)
    this.sessions = createSessionAdminFacet(runner, this.#pid)
    this.edit = postgresEditFacet
    this.facets = {
      continuation: this.continuation, transaction: this.transaction, catalog: this.catalog,
      planner: this.planner, sessions: this.sessions, edit: this.edit,
    }
    this.#client.on('error', (error: unknown) => { this.#fatalError = error })
  }

  #assertUsable(): void {
    if (this.#closed) throw makeDriverError('protocol', 'The PostgreSQL session is closed.', { driverCode: 'DC_SESSION_CLOSED', retryable: false })
    if (this.#invalidated) {
      throw makeDriverError('protocol', this.#invalidReason ?? 'The PostgreSQL session is no longer usable.', { driverCode: 'DC_SESSION_INVALIDATED', retryable: false })
    }
    if (this.#fatalError !== undefined) throw classifyError(this.#fatalError)
  }

  #readInTransaction(): boolean {
    const status = this.#client.getTransactionStatus?.()
    if (status === 'I') return false
    if (status === 'T' || status === 'E') return true
    return this.#inTransaction
  }

  /** Only ReadyForQuery says `in_failed_sql_transaction`; without protocol state nothing is known to be aborted. */
  #readAborted(): boolean {
    return this.#client.getTransactionStatus?.() === 'E'
  }

  #refreshTransaction(): void {
    const status = this.#client.getTransactionStatus?.()
    if (status === 'I' || status === 'T' || status === 'E') this.#inTransaction = status !== 'I'
  }

  #settleTransaction(sql: string, succeeded: boolean): void {
    const status = this.#client.getTransactionStatus?.()
    if (status === 'I' || status === 'T' || status === 'E') { this.#inTransaction = status !== 'I'; return }
    if (!succeeded) return
    const effect = transactionEffect(sql, TRANSACTION_RULES)
    if (effect === 'begin') this.#inTransaction = true
    else if (effect === 'end') this.#inTransaction = false
  }

  #decodeRows(rows: readonly unknown[][], columns: readonly ColumnMetadata[]): CellValue[][] {
    return rows.map((row) => columns.map((column, index) => decodeCell(row[index], column)))
  }

  /** Housekeeping SET; the Host's timer bounds the statement either way, so only a dead session propagates. */
  async #setStatementTimeout(ms: number): Promise<void> {
    try {
      await this.#rawQuery(`SET statement_timeout = ${ms}`)
    } catch (error) {
      const kind = classifyError(error).kind
      if (kind === 'disconnect' || kind === 'protocol' || kind === 'cancelled' || kind === 'timeout') throw error
    }
  }

  /**
   * A portal that stays open across pages (the workbench's "next page", a streamed export) must not be
   * bounded by statement_timeout: the server's timer keeps running while the portal is suspended, so a
   * page read after the bound would fail. The bound is lifted before the portal opens and restored when it
   * closes; non-cursor statements (DML, DDL, EXPLAIN, catalog reads) keep the bound with no extra round trip.
   */
  async #liftStatementTimeout(signal: AbortSignal): Promise<void> {
    if (this.#statementTimeoutMs === undefined || this.#statementTimeoutLifted) return
    await this.#setStatementTimeout(0)
    this.#statementTimeoutLifted = true
  }

  async #restoreStatementTimeout(): Promise<void> {
    if (!this.#statementTimeoutLifted) return
    this.#statementTimeoutLifted = false
    const ms = this.#statementTimeoutMs
    if (ms !== undefined) await this.#setStatementTimeout(ms)
  }

  async #rawQuery(text: string, values: readonly unknown[] = [], signal?: AbortSignal): Promise<PostgresQueryResult> {
    this.#assertUsable()
    // A suspended portal is the pg client's active query: another client.query() would sit in its
    // queue until the cursor closes. Refuse instead of deadlocking behind an unread cursor.
    if (this.#cursor !== undefined) {
      throw makeDriverError('protocol', 'A result cursor is open on this session; close it before running another statement.', { driverCode: 'DC_CURSOR_ACTIVE', retryable: false })
    }
    if (signal?.aborted) throw cancelledError()
    this.#active.push(text)
    const release = (): void => { const index = this.#active.indexOf(text); if (index >= 0) this.#active.splice(index, 1) }
    const promise = this.#client.query({ text, values: [...values], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes })
    let result: PostgresQueryResult
    try {
      result = await raceAbort(promise, signal, {
        onAbort: () => { void this.cancel('user').catch(() => undefined) },
        abortedError: () => cancelledError(),
      })
      this.#settleTransaction(text, true)
      return result
    } catch (error) {
      this.#settleTransaction(text, false)
      throw error
    } finally {
      release()
    }
  }

  /**
   * Fetch the next batch from the portal. While the read is in flight the statement is registered
   * as active so the cancel path can match pg_stat_activity.query (the portal's original SQL).
   */
  async #readCursor(cursor: PostgresCursorLike, sql: string, rows: number, signal: AbortSignal): Promise<unknown[][]> {
    this.#assertUsable()
    if (signal.aborted) throw cancelledError()
    this.#active.push(sql)
    const release = (): void => { const index = this.#active.indexOf(sql); if (index >= 0) this.#active.splice(index, 1) }
    try {
      return await raceAbort(cursor.read(rows), signal, {
        onAbort: () => { void this.cancel('user').catch(() => undefined) },
        abortedError: () => cancelledError(),
      })
    } finally {
      release()
    }
  }

  /** Close the open portal (if any); ReadyForQuery settles whether a transaction is still open. */
  async #closeCursor(): Promise<void> {
    const state = this.#cursor
    if (state === undefined) return
    this.#cursor = undefined
    try {
      await state.cursor.close()
    } finally {
      this.#refreshTransaction()
      await this.#restoreStatementTimeout()
    }
  }

  async execute(request: ExecuteRequest): Promise<StatementOutcome> {
    this.#assertUsable()
    // One cursor per connection: a new statement releases the previous portal before it runs.
    if (this.#cursor !== undefined) await this.#closeCursor()
    if (request.signal.aborted) throw cancelledError()
    const maxRows = nonNegativeInt(request.maxRows)
    const values = (request.params ?? []).map((cell) => encodeCell(cell))
    if (isCursorRead(request.sql)) {
      const result = await this.#executeCursor(request.sql, values, maxRows, request.continuable, request.signal)
      return { results: [result] }
    }
    const result = await this.#rawQuery(request.sql, values, request.signal)
    const columns = columnsFromFields(result.fields)
    const commandTag = commandTagOf(result.command, request.sql)
    if (columns.length === 0) {
      const status: Extract<ResultSet, { kind: 'status' }> = { kind: 'status', commandTag, affectedRows: result.rowCount ?? 0, warnings: [] }
      return { results: [status] }
    }
    const rows: Extract<ResultSet, { kind: 'rows' }> = {
      kind: 'rows', columns, rows: this.#decodeRows(result.rows, columns), hasMore: false, commandTag, warnings: [],
    }
    return { results: [rows] }
  }

  /**
   * Run a row-returning read through a named portal. The statement is parsed and bound once and the
   * server keeps its snapshot and cursor position, so later batches neither re-execute the query nor
   * skip/duplicate rows when the data changes. maxRows+1 is the look-ahead that detects hasMore.
   */
  async #executeCursor(sql: string, values: readonly unknown[], maxRows: number, continuable: boolean, signal: AbortSignal): Promise<Extract<ResultSet, { kind: 'rows' }>> {
    if (continuable) await this.#liftStatementTimeout(signal)
    const cursor = this.#createCursor(this.#client, sql, values)
    let rawRows: unknown[][]
    try {
      rawRows = await this.#readCursor(cursor, sql, maxRows + 1, signal)
    } catch (error) {
      await cursor.close().catch(() => undefined)
      await this.#restoreStatementTimeout()
      this.#settleTransaction(sql, false)
      throw error
    }
    this.#settleTransaction(sql, true)
    const columns = columnsFromFields(cursor.fields)
    // The portal's own command tag is only known once it completes; a read is reported by its leading keyword.
    const commandTag = commandTagOf(undefined, sql)
    // `hasMore` is a data fact: the look-ahead row says the server has more, whether or not the
    // caller asked for a continuable result. Only a continuable request keeps the portal open.
    const hasMore = rawRows.length > maxRows
    const rows = this.#decodeRows(rawRows.slice(0, maxRows), columns)
    if (!hasMore || !continuable) {
      // An exhausted page (or a non-continuable request) must not leave the portal open on the wire.
      try { await cursor.close() } finally { this.#refreshTransaction(); await this.#restoreStatementTimeout() }
      return { kind: 'rows', columns, rows, hasMore, commandTag, warnings: [] }
    }
    this.#cursor = { sql, limit: maxRows, columns, cursor, pending: rawRows[maxRows]! }
    return { kind: 'rows', columns, rows, hasMore, commandTag, warnings: [] }
  }

  async #fetchContinuation(request: ContinueRequest): Promise<RowsChunk> {
    const state = this.#cursor
    if (state === undefined) return { rows: [], hasMore: false }
    this.#assertUsable()
    if (request.signal.aborted) throw cancelledError()
    if (this.#fetching) {
      throw makeDriverError('protocol', 'A continuation fetch is already in progress.', { driverCode: 'DC_CONTINUATION_BUSY', retryable: false })
    }
    this.#fetching = true
    try {
      const requested = nonNegativeInt(request.maxRows)
      const limit = requested > 0 ? requested : state.limit
      if (limit <= 0) return { rows: [], hasMore: true }
      let raw: unknown[][]
      try {
        raw = await this.#readCursor(state.cursor, state.sql, limit, request.signal)
      } catch (error) {
        // A cancelled or failed fetch kills the portal with the statement; drop it either way.
        if (this.#cursor === state) this.#cursor = undefined
        await state.cursor.close().catch(() => undefined)
        await this.#restoreStatementTimeout()
        this.#refreshTransaction()
        throw error
      }
      const all = [state.pending, ...raw]
      const hasMore = all.length > limit
      const page = hasMore ? all.slice(0, limit) : all
      if (hasMore) {
        state.pending = all[limit]!
      } else {
        if (this.#cursor === state) this.#cursor = undefined
        try { await state.cursor.close() } finally { this.#refreshTransaction(); await this.#restoreStatementTimeout() }
      }
      return { rows: this.#decodeRows(page, state.columns), hasMore }
    } finally {
      this.#fetching = false
    }
  }

  /**
   * Cancelling dials a *second* client, which takes time; the statement this cancel is about may have
   * completed meanwhile and the backend may be executing the next one. `pg_cancel_backend(pid)` knows
   * nothing about statements, so the killer first reads `pg_stat_activity.query` for our own pid and
   * compares it with the statement snapshot this cancel was taken for. Only a match is cancelled; a
   * different or idle backend means the target already finished and nothing is cancelled.
   */
  async #doCancel(target: string): Promise<void> {
    if (this.#closed) return
    let killer: PostgresClientLike | undefined
    try {
      killer = this.#createCancelClient()
      const client = killer
      client.on('error', () => undefined)
      const work = (async (): Promise<'cancelled' | 'finished'> => {
        await client.connect()
        const running = await client.query({
          text: 'SELECT query FROM pg_stat_activity WHERE pid = $1 AND state = \'active\'', values: [this.#pid], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes,
        })
        const query = running.rows[0]?.[0]
        if (typeof query !== 'string' || !sameStatement(query, target)) return 'finished'
        const result = await client.query({
          text: 'SELECT pg_cancel_backend($1)', values: [this.#pid], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes,
        })
        if (result.rows[0]?.[0] !== true) throw new Error('pg_cancel_backend returned false')
        return 'cancelled'
      })()
      void work.catch(() => undefined)
      let outcome: 'cancelled' | 'finished' | 'failed' | 'timeout'
      try {
        outcome = await raceAbort(work, undefined, {
          timeoutMs: Math.max(50, this.#cancelTimeoutMs),
          onTimeout: () => destroyClientStream(client),
          timeoutError: () => makeDriverError('timeout', 'The cancel deadline passed.', { driverCode: 'DC_CANCEL_DEADLINE', retryable: true }),
        })
      } catch (error) {
        outcome = isDriverError(error) && error.driverCode === 'DC_CANCEL_DEADLINE' ? 'timeout' : 'failed'
      }
      if (outcome === 'finished') return
      if (outcome !== 'cancelled') {
        this.#invalidReason = outcome === 'timeout'
          ? 'The statement cancellation could not be confirmed before the cancel deadline.'
          : 'The statement cancellation could not be sent.'
        this.#invalidated = true
      }
    } catch {
      this.#invalidReason = 'The statement cancellation could not be sent.'
      this.#invalidated = true
    } finally {
      if (killer !== undefined) await closeClientQuietly(killer, 250)
    }
  }

  cancel(_reason: 'user' | 'timeout' | 'target-invalidated' | 'shutdown' | 'client-disconnected'): Promise<void> {
    if (this.#closed) return Promise.resolve()
    if (this.#cancelInFlight !== undefined) return this.#cancelInFlight
    // Nothing in flight: nothing to cancel, and no killer connection is dialled for an idle backend.
    if (this.#active.length === 0) return Promise.resolve()
    const pending = this.#doCancel(this.#active[0])
    this.#cancelInFlight = pending
    return pending.finally(() => { if (this.#cancelInFlight === pending) this.#cancelInFlight = undefined })
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closed = true
    // Ending a client with a suspended portal destroys the socket, which releases the portal too.
    this.#cursor = undefined
    this.#closePromise = closeClientQuietly(this.#client)
    return this.#closePromise
  }

  async probe(signal: AbortSignal): Promise<ProbeResult> {
    this.#assertUsable()
    if (signal.aborted) throw cancelledError()
    await this.#closeCursor()
    const result = await this.#rawQuery(PROBE_SQL, [], signal)
    const row = result.rows[0] ?? []
    const rawVersion = textOf(row[0]) ?? ''
    const shortVersion = rawVersion.trim().split(/\s+/)[0] ?? ''
    const numberValue = Number(textOf(row[1]) ?? '')
    const versionNumber = Number.isFinite(numberValue) && numberValue > 0 ? numberValue : undefined
    const fallbackMajor = Number(/^(\d+)/.exec(shortVersion)?.[1] ?? Number.NaN)
    const versionSupported = versionNumber !== undefined
      ? versionNumber >= 120000
      : Number.isFinite(fallbackMajor) && fallbackMajor >= 12
    const major = versionNumber !== undefined ? Math.floor(versionNumber / 10000) : (Number.isFinite(fallbackMajor) ? fallbackMajor : 0)
    const versionText = textOf(row[2]) ?? ''
    const standardConforming = (textOf(row[3]) ?? '').toLowerCase()
    const transactionReadOnly = (textOf(row[4]) ?? '').toLowerCase()
    const defaultTransactionReadOnly = (textOf(row[5]) ?? '').toLowerCase()
    const database = textOf(row[6])
    const schema = textOf(row[7])
    const inRecovery = row[8] === true || row[8] === 't' || row[8] === 'true'

    // The probe reads the session's real read-only state; the connection's access mode only asked for it.
    const readOnlyEnforcement: ProbeResult['facts']['readOnlyEnforcement'] = transactionReadOnly === 'on' ? 'server' : 'policy-only'
    const features = deriveFeatureStates(postgresProduct, {}, {
      baseline: (id): FeatureState | undefined => {
        if (!versionSupported) {
          return { state: 'unavailable', reason: 'version', message: `PostgreSQL ${shortVersion || 'unknown'} 低于最低支持版本 ${MIN_SERVER_VERSION}。` }
        }
        if (id === 'data.edit' && this.#access === 'read-only') {
          return { state: 'unavailable', reason: 'configuration', message: '只读连接不提供表数据编辑。' }
        }
        return undefined
      },
      note: (id) => (id === 'planner.analyze' ? 'EXPLAIN ANALYZE 仅用于核心判定为只读的语句。' : undefined),
    })

    const facts: EffectiveCapabilities['facts'] = {
      readOnlyEnforcement,
      stringEscapes: standardConforming === 'on' ? 'standard' : standardConforming === 'off' ? 'backslash' : 'unknown',
      statementTimeout: this.#statementTimeoutMs === undefined ? 'host' : 'server',
      serverVersion: shortVersion || 'unknown',
      ...(versionNumber === undefined ? {} : { serverVersionNum: versionNumber }),
      serverMajorVersion: major,
      minimumServerVersion: MIN_SERVER_VERSION,
      versionSupported,
      version: versionText,
      standardConformingStrings: standardConforming,
      transactionReadOnly,
      defaultTransactionReadOnly,
      ...(database === undefined ? {} : { currentDatabase: database }),
      currentSchema: schema ?? null,
      inRecovery,
    }
    return { serverVersion: shortVersion || 'unknown', features, facts }
  }
}
