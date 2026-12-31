import type {
  CatalogFacet, ContinueRequest, ContinuationFacet, DialectRuntime, DriverSession, DriverSessionFacets, EditFacet, ExecuteRequest,
  IsolationLevel, PlannerFacet, ProbeResult, ResultSet, RowsChunk, SessionAdminFacet, StatementOutcome, TransactionBeginOptions,
  TransactionFacet, TransactionStatus,
} from '@dsh-data-center/driver-sdk/runtime'
import { rowBytes } from '@dsh-data-center/driver-sdk/cells'
import { deriveFeatureStates, leadingKeyword, leadingStatement, transactionEffect } from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ColumnMetadata, Diagnostic, FeatureState } from '@dsh-data-center/driver-sdk/wire'
import type { OraConnection, OraLob, OraMetaData, OraResultSet } from './oracledb-types.ts'
import { isOraLob } from './oracledb-types.ts'
import type { OracleConnectionConfig } from './config.ts'
import {
  classifyOracleError, columnMetadataFromOracleMeta, compileDiagnostics, compileErrorsSql, compileTargetOf,
  createCatalogFacet, createPlannerFacet, createSessionsFacet, currentSchemaStatement, cutText, explainOracleActualPlan,
  fault, featureFault, IMPLICIT_COMMIT_KEYWORDS, isMissingSchemaError, isUnknownStatementError, oracleAuthoring, oracleDialect,
  oracleEditFacet, oracleValueCodec, oraNumber, performanceViewName, probeOracleEstimatedPlan, rowValue, upperCasedSchema, wireSqlOf,
  type DecodeLimits, type OracleProfile, type OracleQuery, type OracleQueryContext, type OracleRow,
} from '@dsh-data-center/database-kit/oracle'
import { lobFetchHandler, oracle as oracledb } from './oracledb.ts'

export interface OracleSessionEnvironment {
  readonly profile: OracleProfile
  readonly config: OracleConnectionConfig
  /** Schema unqualified names resolve to; updated by `setNamespace`. */
  defaultSchema: string
  readonly readOnly: boolean
  readonly selfSid?: number
  /** Whether node-oracledb's `callTimeout` took effect at connect; the Host's timer remains either way. */
  readonly statementTimeout?: 'server' | 'host'
}

const IMPLICIT_COMMIT = new Set(IMPLICIT_COMMIT_KEYWORDS)
const DML = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE'])
const ROW_PRODUCING = new Set(['SELECT', 'WITH', 'TABLE', 'VALUES', 'EXPLAIN', 'SHOW', 'DESCRIBE', 'DESC'])
const LOCKING_READ = /FOR\s+(?:NO\s+KEY\s+)?UPDATE\b|FOR\s+SHARE\b|LOCK\s+IN\s+SHARE\s+MODE\b/i
/** Mirrors the Host's savepoint-name rule; the name is quoted on the wire anyway. */
const SAVEPOINT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const SET_TRANSACTION = /^\s*SET\s+TRANSACTION\b/i

const ORACLE_TRIVIA = {
  lineComments: oracleAuthoring.lineComments, blockComments: oracleAuthoring.blockComments,
  lineCommentRequiresWhitespace: oracleAuthoring.lineCommentRequiresWhitespace, executableComments: oracleAuthoring.executableComments,
}

/** `SET TRANSACTION ISOLATION LEVEL` spellings of the isolation levels Oracle provides. */
const ISOLATION_SQL: Readonly<Partial<Record<IsolationLevel, string>>> = Object.freeze({
  'read-committed': 'READ COMMITTED',
  'serializable': 'SERIALIZABLE',
})

/** The leading keyword of a statement, upper-cased, as the synthesised server command tag. */
function commandTagOf(sql: string): string {
  return firstSqlKeyword(sql) ?? 'SELECT'
}

/** One result of a statement: a read's first page, or the status of a DML / DDL / PL/SQL statement. */
function rowsOutcome(sql: string, columns: readonly ColumnMetadata[], rows: readonly (readonly CellValue[])[], hasMore: boolean, warnings: readonly Diagnostic[] = []): ResultSet {
  return { kind: 'rows', columns, rows, hasMore, commandTag: commandTagOf(sql), warnings }
}

function statusOutcome(sql: string, rowsAffected: number | undefined, warnings: readonly Diagnostic[] = []): ResultSet {
  return { kind: 'status', commandTag: commandTagOf(sql), affectedRows: Math.max(0, Math.trunc(rowsAffected ?? 0)), warnings }
}

/** First SQL keyword, skipping whitespace, comments and leading parentheses. */
export function firstSqlKeyword(sql: string): string | undefined {
  return leadingKeyword(sql, ORACLE_TRIVIA, { skipParentheses: true })
}

/**
 * Transaction effect of a control statement. A PL/SQL block (`BEGIN … END;`) is not a transaction
 * statement; the DML inside it opens the transaction, which the server flag or the DML rule reports.
 */
const TRANSACTION_RULES = {
  keyword: firstSqlKeyword,
  statement: (sql: string): string => leadingStatement(sql, ORACLE_TRIVIA, { skipParentheses: true }),
  // ALTER SESSION is session control, not DDL: Oracle explicitly documents that it does not
  // implicitly commit the current transaction. Other ALTER forms (TABLE, USER, …) are DDL.
  implicitCommit: (keyword: string, statement: string): boolean => IMPLICIT_COMMIT.has(keyword)
    && !(keyword === 'ALTER' && /^ALTER\s+SESSION\b/i.test(statement)),
  extra: (keyword: string) => (keyword === 'BEGIN' ? 'unchanged' as const : undefined),
}

/** The isolation level a `SET TRANSACTION …` statement asks for; a READ ONLY transaction is serializable by definition. */
export function isolationOfSetTransaction(statement: string): IsolationLevel | undefined {
  if (!SET_TRANSACTION.test(statement)) return undefined
  const level = /ISOLATION\s+LEVEL\s+(READ\s+COMMITTED|SERIALIZABLE)/i.exec(statement)
  if (level !== null) return /SERIALIZABLE/i.test(level[1]!) ? 'serializable' : 'read-committed'
  return /READ\s+ONLY\b/i.test(statement) ? 'serializable' : undefined
}

function cancelledFault(): ReturnType<typeof fault> {
  return fault('cancelled', 'DC-CANCELLED', 'The operation was cancelled.')
}

function nonNegativeInt(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.min(Math.trunc(value), Number.MAX_SAFE_INTEGER - 1) : 0
}

export class OracleSession implements DriverSession {
  /** Session-bound dialect; Oracle's literal escaping is static, so every session shares one runtime. */
  readonly dialect: DialectRuntime = oracleDialect
  readonly authoring = oracleAuthoring
  readonly continuation: ContinuationFacet
  readonly transaction: TransactionFacet
  readonly catalog: CatalogFacet
  readonly planner: PlannerFacet
  readonly sessions: SessionAdminFacet
  readonly edit: EditFacet
  readonly facets: DriverSessionFacets

  readonly #conn: OraConnection
  readonly #env: OracleSessionEnvironment
  readonly #catalogContext: OracleQueryContext
  #closed = false
  #broken: { readonly message: string } | undefined
  /** Statements in flight on the connection (the user's or the driver's own); `cancel()` only breaks while one is. */
  #inFlight = 0
  /** How many times `break()` was sent; a statement that succeeds despite a break ran into a stray one (see `#absorbStrayBreak`). */
  #breaks = 0
  #managed = false
  #txActive = false
  #endedDisposition: Extract<TransactionStatus, { state: 'ended' }>['disposition'] | undefined
  #isolation: IsolationLevel | undefined
  #cancelPromise: Promise<void> | undefined
  #closePromise: Promise<void> | undefined
  #resultSet: OraResultSet | undefined
  #cursorColumns: readonly ColumnMetadata[] = []
  #pendingRows: Array<{ readonly raw: unknown[]; readonly truncated: readonly boolean[] }> = []
  #cursorMaxCellBytes: number | undefined
  /** The native failure of the last aborted wait, so `#tracked` can tell a consumed break (ORA-01013) from a stray one. */
  #nativeFailure: unknown

  constructor(conn: OraConnection, env: OracleSessionEnvironment) {
    this.#conn = conn
    this.#env = env
    const query: OracleQuery = (sql, binds, signal, maxRows) => this.#internalQuery(sql, binds ?? [], signal, maxRows ?? 0)
    const ctx: OracleQueryContext = {
      profile: env.profile, defaultSchema: env.defaultSchema,
      ...(env.selfSid === undefined ? {} : { selfSid: env.selfSid }), query,
    }
    this.#catalogContext = ctx
    this.catalog = createCatalogFacet(ctx)
    this.planner = createPlannerFacet(ctx)
    this.sessions = createSessionsFacet(ctx)
    this.edit = oracleEditFacet
    this.continuation = { fetch: (request) => this.#fetchMore(request), close: () => this.#closeCursor() }
    this.transaction = {
      begin: (signal, options) => this.#begin(signal, options),
      commit: async (signal) => {
        await this.#endTransaction('commit', signal)
        return { commandTag: 'COMMIT' as const }
      },
      rollback: (signal) => this.#endTransaction('rollback', signal),
      savepoint: (name, signal) => this.#savepoint('SAVEPOINT', name, signal),
      rollbackTo: (name, signal) => this.#savepoint('ROLLBACK TO SAVEPOINT', name, signal),
      // Oracle has no transaction-aborted block state. A failed statement normally leaves the
      // transaction usable; DDL or a fatal failure can end it, and the sync paths record a proved
      // disposition instead of collapsing every closed transaction into an implicit commit.
      status: async (): Promise<TransactionStatus> => {
        if (this.#txActive) {
          return {
            state: 'open', aborted: false,
            ...(this.#isolation === undefined ? {} : { isolation: this.#isolation }),
            ...(this.#env.readOnly ? { readOnly: true } : {}),
          }
        }
        if (this.#endedDisposition !== undefined) return { state: 'ended', disposition: this.#endedDisposition }
        return { state: 'none' }
      },
    }
    this.facets = {
      continuation: this.continuation, transaction: this.transaction, catalog: this.catalog,
      planner: this.planner, sessions: this.sessions, edit: this.edit,
    }
  }

  get config(): OracleConnectionConfig { return this.#env.config }

  /** SessionRuntime may retire an idle warm lease as soon as Oracle marks the native connection unusable. */
  get closed(): boolean { return this.#closed || this.#broken !== undefined }

  #brokenFault(): ReturnType<typeof fault> {
    return fault('protocol', 'DC-SESSION-BROKEN', `The database session is no longer reusable: ${this.#broken?.message ?? 'unknown state'}`)
  }

  #assertUsable(): void {
    if (this.#closed) throw fault('protocol', 'DC-SESSION-CLOSED', 'The database session is closed.')
    if (this.#broken !== undefined) throw this.#brokenFault()
  }

  #assertIdle(operation: string): void {
    this.#assertUsable()
    if (this.#inFlight > 0) throw fault('protocol', 'DC-BUSY', `Cannot ${operation}: another operation is already running on this session.`)
  }

  #markBrokenIfFatal(error: unknown): void {
    const classified = classifyOracleError(error)
    if (classified.kind === 'disconnect' || classified.kind === 'protocol') {
      if (classified.driverCode === 'DC-BUSY') return
      this.#broken ??= { message: classified.message }
    }
  }

  /**
   * Waits for the driver's own promise. An abort asks the server to break the statement, but this
   * method never rejects early: the real work must settle (or the host destroys the session).
   */
  async #awaitWork<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      work.catch(() => undefined)
      throw cancelledFault()
    }
    let onAbort: (() => void) | undefined
    if (signal !== undefined) {
      onAbort = (): void => { void this.cancel('user').catch(() => undefined) }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      const value = await work
      if (signal?.aborted) throw cancelledFault()
      return value
    } catch (error) {
      if (signal?.aborted) {
        this.#nativeFailure = error
        this.#syncAfterError(error)
        throw cancelledFault()
      }
      throw error
    } finally {
      if (signal !== undefined && onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Registers a statement as in flight for the duration of `work`. `cancel()` breaks only while at
   * least one is; a statement that finished successfully although a break was sent consumed none,
   * so the stray break is absorbed before anything else runs on the connection (an idle
   * `break()` makes Oracle fail the *next* statement with ORA-01013).
   */
  async #tracked<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw cancelledFault()
    this.#inFlight += 1
    this.#cancelPromise = undefined
    const breaksBefore = this.#breaks
    this.#nativeFailure = undefined
    try {
      const value = await this.#awaitWork(work(), signal)
      // A break() call is asynchronous. The statement can finish normally before that call
      // resolves; wait for it so the late break is visible to #absorbIfStray (otherwise it would
      // remain queued on the connection and abort the next, unrelated statement).
      await this.#waitForCancelCall()
      await this.#absorbIfStray(breaksBefore, undefined)
      return value
    } catch (error) {
      await this.#waitForCancelCall()
      await this.#absorbIfStray(breaksBefore, error)
      throw error
    } finally {
      this.#inFlight -= 1
      this.#cancelPromise = undefined
    }
  }

  async #waitForCancelCall(): Promise<void> {
    const pending = this.#cancelPromise
    if (pending !== undefined) await pending.catch(() => undefined)
  }

  /**
   * After a break was sent: when the statement did not settle with the server's ORA-01013, the
   * break is still pending on the idle connection. A wait cut short by the abort signal reports
   * the driver's own `cancelled` fault, so the native failure it recorded decides.
   */
  async #absorbIfStray(breaksBefore: number, error: unknown): Promise<void> {
    if (this.#breaks === breaksBefore || this.#closed) return
    const settled = error === undefined ? undefined : (classifyOracleError(error).kind === 'cancelled' ? this.#nativeFailure ?? error : error)
    if (settled !== undefined && oraNumber(settled) === 1013) return
    await this.#absorbStrayBreak()
  }

  async #absorbStrayBreak(): Promise<void> {
    try {
      await this.#conn.execute('SELECT 1 AS ok FROM dual', [], { outFormat: oracledb.OUT_FORMAT_OBJECT })
    } catch (error) {
      if (classifyOracleError(error).kind !== 'cancelled') this.#markBrokenIfFatal(error)
    }
  }

  /* -------------------------------------------------------------------------- */
  /* Transaction mirror                                                         */
  /* -------------------------------------------------------------------------- */

  #transactionEnded(disposition?: Extract<TransactionStatus, { state: 'ended' }>['disposition']): void {
    this.#txActive = false
    this.#isolation = undefined
    if (disposition !== undefined) this.#endedDisposition = disposition
  }

  #syncAfterStatement(sql: string): void {
    const effect = transactionEffect(sql, TRANSACTION_RULES)
    const keyword = firstSqlKeyword(sql)
    const statement = leadingStatement(sql, ORACLE_TRIVIA, { skipParentheses: true })
    if (SET_TRANSACTION.test(statement)) this.#isolation = isolationOfSetTransaction(statement)
    // The server flag is the truth. It sees DDL's implicit commit, ALTER SESSION (which does NOT
    // commit), explicit COMMIT/ROLLBACK, and transactions the server rolled back after a deadlock.
    const serverFlag = this.#conn.transactionInProgress
    const wasActive = this.#txActive
    if (typeof serverFlag === 'boolean') {
      this.#txActive = serverFlag
      if (serverFlag) {
        this.#endedDisposition = undefined
      } else if (wasActive || this.#managed) {
        this.#isolation = undefined
        const lower = (keyword ?? '').toUpperCase()
        const disposition: Extract<TransactionStatus, { state: 'ended' }>['disposition'] =
          lower === 'COMMIT' ? 'committed'
            : lower === 'ROLLBACK' ? 'rolled-back'
              : effect === 'end' ? 'implicit-commit'
                : 'unknown'
        this.#transactionEnded(disposition)
        this.#managed = false
      }
      return
    }
    // Legacy/fake connections without the flag: lexical rules are only a fallback.
    if (effect === 'end') {
      const lower = (keyword ?? '').toUpperCase()
      this.#transactionEnded(lower === 'COMMIT' ? 'committed' : lower === 'ROLLBACK' ? 'rolled-back' : 'implicit-commit')
      this.#managed = false
      return
    }
    if (effect === 'begin' || DML.has(keyword ?? '') || SET_TRANSACTION.test(statement) || keyword === 'SAVEPOINT') {
      this.#txActive = true
      this.#endedDisposition = undefined
    }
  }

  #syncAfterError(error?: unknown): void {
    const wasActive = this.#txActive
    const serverFlag = this.#conn.transactionInProgress
    if (typeof serverFlag === 'boolean') this.#txActive = serverFlag
    if (this.#txActive) {
      this.#endedDisposition = undefined
    } else if (wasActive || this.#managed) {
      this.#isolation = undefined
      const classified = error === undefined ? undefined : classifyOracleError(error)
      const number = error === undefined ? undefined : oraNumber(error)
      // A deadlock is an explicit whole-transaction rollback. Disconnect/protocol failure cannot
      // distinguish commit from rollback and must make the Host lose the transaction.
      this.#endedDisposition = number === 60
        ? 'error-rollback'
        : classified?.kind === 'disconnect' || classified?.kind === 'protocol' || error === undefined
          ? 'unknown'
          : 'error-rollback'
      if (this.#managed) this.#managed = false
    }
  }

  /* -------------------------------------------------------------------------- */
  /* Statement plumbing                                                         */
  /* -------------------------------------------------------------------------- */

  /** A driver-internal dictionary read (object rows); runs with the session's fetch handler so LOBs arrive as text. */
  async #rawQuery(sql: string, binds: readonly unknown[], signal: AbortSignal | undefined, maxRows: number): Promise<OracleRow[]> {
    if (signal?.aborted) throw cancelledFault()
    const result = await this.#tracked(() => this.#conn.execute(sql, [...binds], {
      outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: Math.max(0, Math.trunc(maxRows)),
      autoCommit: !this.#managed, fetchTypeHandler: lobFetchHandler(),
    }), signal)
    this.#syncAfterStatement(sql)
    return (result.rows ?? []) as OracleRow[]
  }

  async #internalQuery(sql: string, binds: readonly unknown[], signal?: AbortSignal, maxRows = 0): Promise<OracleRow[]> {
    this.#assertIdle('query the database')
    try {
      return await this.#rawQuery(sql, binds, signal, maxRows)
    } catch (error) {
      this.#markBrokenIfFatal(error)
      this.#syncAfterError(error)
      throw error
    }
  }

  /**
   * Reads every LOB locator of a page (at most `maxCellBytes` of each when a limit applies) so
   * the codec sees plain strings / buffers. Returns the rows with the locators replaced and, per
   * cell, whether it was cut.
   */
  async #materializeLobs(rows: readonly unknown[][], maxCellBytes: number | undefined, signal?: AbortSignal): Promise<{ rows: unknown[][]; truncated: boolean[][] }> {
    let any = false
    for (const row of rows) for (const cell of row) if (isOraLob(cell)) { any = true; break }
    if (!any) return { rows: rows.map((row) => [...row]), truncated: rows.map(() => []) }
    try {
      const out: unknown[][] = []
      const truncated: boolean[][] = []
      for (const row of rows) {
        const cells: unknown[] = []
        const flags: boolean[] = []
        for (const cell of row) {
          if (signal?.aborted) throw cancelledFault()
          if (!isOraLob(cell)) { cells.push(cell); flags.push(false); continue }
          const read = await this.#readLob(cell, maxCellBytes)
          cells.push(read.value)
          flags.push(read.truncated)
        }
        out.push(cells)
        truncated.push(flags)
      }
      return { rows: out, truncated }
    } catch (error) {
      // The current locator is closed by #readLob's finally; close every later locator of the page
      // as well (close is idempotent) before propagating the original read/abort failure.
      await this.#closeLobs(rows)
      throw error
    }
  }

  async #readLob(lob: OraLob, limit: number | undefined): Promise<{ value: string | Buffer; truncated: boolean }> {
    const length = typeof lob.length === 'number' ? lob.length : undefined
    const over = limit !== undefined && length !== undefined && length > limit
    let data: string | Buffer
    try {
      data = over ? await lob.getData(1, limit!) : await lob.getData()
    } finally {
      await this.#closeLocator(lob)
    }
    if (typeof data === 'string') {
      if (limit !== undefined && Buffer.byteLength(data, 'utf8') > limit) return { value: cutText(data, limit).value, truncated: true }
      return { value: data, truncated: over }
    }
    if (limit !== undefined && data.length > limit) return { value: data.subarray(0, limit), truncated: true }
    return { value: data, truncated: over }
  }

  async #closeLocator(lob: OraLob): Promise<void> {
    try { await lob.close() } catch { /* locator release is best effort; statement/connection close is the backstop */ }
  }

  async #closeLobs(rows: readonly unknown[][]): Promise<void> {
    for (const row of rows) for (const cell of row) if (isOraLob(cell)) await this.#closeLocator(cell)
  }

  #decodeRow(raw: readonly unknown[], columns: readonly ColumnMetadata[], limits: DecodeLimits, truncated: readonly boolean[]): CellValue[] {
    if (!Array.isArray(raw)) return columns.map(() => ({ kind: 'opaque', typeName: 'ROW', display: String(raw) }) as CellValue)
    return columns.map((column, index) => oracleValueCodec.decode(raw[index], { nativeType: column.nativeType, logicalType: column.logicalType },
      truncated[index] === true ? { ...limits, truncated: true } : limits))
  }

  /** Decode a page within row/byte budgets; an indivisible first row is always returned. */
  #decodePage(
    rawRows: readonly (readonly unknown[])[], truncatedRows: readonly (readonly boolean[])[], columns: readonly ColumnMetadata[],
    limits: DecodeLimits, maxRows: number, maxBytes: number | undefined,
  ): { readonly rows: CellValue[][]; readonly consumed: number } {
    const rows: CellValue[][] = []
    const budget = maxBytes !== undefined && Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : undefined
    let used = 0
    for (const [index, raw] of rawRows.entries()) {
      if (rows.length >= maxRows) break
      const row = this.#decodeRow(raw, columns, limits, truncatedRows[index] ?? [])
      const size = rowBytes(row)
      if (budget !== undefined && rows.length > 0 && used + size > budget) break
      rows.push(row)
      used += size
    }
    return { rows, consumed: rows.length }
  }

  /** After a CREATE / ALTER of a PL/SQL unit: compiler errors fail the statement, warnings ride along. */
  async #compileDiagnostics(sql: string, signal?: AbortSignal): Promise<readonly Diagnostic[]> {
    const target = compileTargetOf(sql)
    if (target === undefined) return []
    const rows = await this.#rawQuery(compileErrorsSql(target.types.length), [target.owner ?? this.#env.defaultSchema, target.name, ...target.types], signal, 0)
    return compileDiagnostics(rows, target.owner === undefined ? { ...target, owner: this.#env.defaultSchema } : target).warnings
  }

  /**
   * Executes one request with its own bound, falling back to the connection's configured
   * `statementMs`. node-oracledb applies `callTimeout` to every round trip; the outer Host/run
   * deadline remains the total-statement bound.
   */
  async execute(request: ExecuteRequest): Promise<StatementOutcome> {
    this.#assertIdle('execute a statement')
    if (request.signal.aborted) throw cancelledFault()
    return await this.#withCallTimeout(request.timeoutMs, () => this.#executeRequest(request))
  }

  async #withCallTimeout<T>(timeoutMs: number | undefined, work: () => Promise<T>): Promise<T> {
    const requested = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.max(1, Math.trunc(timeoutMs)) : undefined
    if (requested === undefined) return await work()
    const previous = this.#conn.callTimeout
    if (previous === requested) return await work()
    try { this.#conn.callTimeout = requested } catch { return await work() }
    try {
      return await work()
    } finally {
      try { this.#conn.callTimeout = previous } catch { /* the connection was closed/broken by the request */ }
    }
  }

  async #executeRequest(request: ExecuteRequest): Promise<StatementOutcome> {
    this.#assertIdle('execute a statement')
    if (request.signal.aborted) throw cancelledFault()
    const sql = request.sql
    if (typeof sql !== 'string' || sql.trim() === '') throw fault('protocol', 'DC-EMPTY-SQL', 'The statement is empty.')
    if (this.#resultSet !== undefined) {
      try { await this.#closeCursor() } catch (error) { this.#markBrokenIfFatal(error); throw error }
    }
    const maxRows = nonNegativeInt(request.maxRows)
    const fetchSize = Number.isFinite(request.fetchSize) && request.fetchSize >= 1 ? Math.floor(request.fetchSize) : 100
    const maxCellBytes = Number.isFinite(request.maxCellBytes) && (request.maxCellBytes ?? 0) > 0 ? Math.floor(request.maxCellBytes!) : undefined
    const limits: DecodeLimits = maxCellBytes === undefined ? {} : { maxCellBytes }
    const binds = (request.params ?? []).map((value: CellValue) => oracleValueCodec.encode(value))
    const keyword = firstSqlKeyword(sql)
    const rowStatement = keyword !== undefined && ROW_PRODUCING.has(keyword) && (keyword !== 'SELECT' || !LOCKING_READ.test(sql))
    const useCursor = request.continuable === true && rowStatement

    const result = await this.#tracked(() => this.#conn.execute(wireSqlOf(sql, maxCellBytes !== undefined), binds, {
      outFormat: oracledb.OUT_FORMAT_ARRAY,
      extendedMetaData: true,
      maxRows: maxRows + 1,
      fetchArraySize: fetchSize,
      autoCommit: !this.#managed,
      resultSet: useCursor,
      fetchTypeHandler: lobFetchHandler(maxCellBytes),
    }), request.signal).catch((error: unknown) => {
      this.#markBrokenIfFatal(error)
      this.#syncAfterError(error)
      throw error
    })
    this.#syncAfterStatement(sql)
    const meta: readonly OraMetaData[] = result.metaData ?? []
    const columns = meta.map((entry, index) => columnMetadataFromOracleMeta(entry, index))
    // A DDL the server answered with a warning (NJS-700: created with compilation errors) reports it;
    // a compilable unit additionally gets its ALL_ERRORS rows (errors fail the statement).
    const warning = result.warning === undefined ? [] : [{ level: 'warning' as const, code: result.warning.code, message: result.warning.message ?? result.warning.code }]
    if (columns.length === 0) {
      if (result.resultSet !== undefined) await result.resultSet.close().catch(() => undefined)
      return { results: [statusOutcome(sql, result.rowsAffected, [...warning, ...await this.#compileDiagnostics(sql, request.signal)])] }
    }
    const compileWarnings = rowStatement ? [] : await this.#compileDiagnostics(sql, request.signal)
    if (useCursor && result.resultSet !== undefined) {
      const resultSet = result.resultSet
      let materialized: { rows: unknown[][]; truncated: boolean[][] }
      try {
        materialized = await this.#tracked(async () => {
          const rawRows = await resultSet.getRows(maxRows + 1) as unknown[][]
          return await this.#materializeLobs(rawRows, maxCellBytes, request.signal)
        }, request.signal)
      } catch (error) {
        await resultSet.close().catch(() => undefined)
        this.#markBrokenIfFatal(error)
        this.#syncAfterError(error)
        throw error
      }
      const decoded = this.#decodePage(materialized.rows, materialized.truncated, columns, limits, maxRows, request.maxBytes)
      const hasMore = materialized.rows.length > decoded.consumed
      if (!hasMore) {
        this.#resultSet = resultSet
        try { await this.#closeCursor() } catch (error) { this.#markBrokenIfFatal(error); throw error }
        return { results: [rowsOutcome(sql, columns, decoded.rows, false, [...warning, ...compileWarnings])] }
      }
      this.#resultSet = resultSet
      this.#cursorColumns = columns
      this.#cursorMaxCellBytes = maxCellBytes
      this.#pendingRows = materialized.rows.slice(decoded.consumed).map((raw, index) => ({
        raw, truncated: materialized.truncated[decoded.consumed + index] ?? [],
      }))
      return { results: [rowsOutcome(sql, columns, decoded.rows, true, [...warning, ...compileWarnings])] }
    }
    if (result.resultSet !== undefined) await result.resultSet.close().catch(() => undefined)
    const rawRows = Array.isArray(result.rows) ? result.rows as unknown[][] : []
    let materialized: { rows: unknown[][]; truncated: boolean[][] }
    try {
      materialized = await this.#tracked(() => this.#materializeLobs(rawRows, maxCellBytes, request.signal), request.signal)
    } catch (error) {
      // If the request was already aborted, #tracked did not enter the work callback; close all
      // locators that arrived in the execute result before propagating cancellation.
      await this.#closeLobs(rawRows)
      this.#markBrokenIfFatal(error)
      this.#syncAfterError(error)
      throw error
    }
    // `hasMore` is a data fact: the page was cut at maxRows and the server still has rows. Only a
    // continuable read leaves a cursor with the continuation facet that could act on that fact.
    const decoded = this.#decodePage(materialized.rows, materialized.truncated, columns, limits, maxRows, request.maxBytes)
    const hasMore = materialized.rows.length > decoded.consumed
    return { results: [rowsOutcome(sql, columns, decoded.rows, hasMore, [...warning, ...compileWarnings])] }
  }

  async #fetchMore(request: ContinueRequest): Promise<RowsChunk> {
    this.#assertIdle('fetch more rows')
    if (request.signal.aborted) throw cancelledFault()
    const resultSet = this.#resultSet
    const columns = this.#cursorColumns
    if (resultSet === undefined || this.#pendingRows.length === 0) {
      throw fault('protocol', 'DC-CURSOR-CLOSED', 'The interactive result cursor is closed; run the query again to fetch more rows.')
    }
    const count = nonNegativeInt(request.maxRows)
    if (count < 1) throw fault('protocol', 'DC-FETCH-COUNT', 'maxRows must be a positive integer.')
    const maxCellBytes = Number.isFinite(request.maxCellBytes) && (request.maxCellBytes ?? 0) > 0 ? Math.floor(request.maxCellBytes!) : this.#cursorMaxCellBytes
    const maxBytes = Number.isFinite(request.maxBytes) && (request.maxBytes ?? 0) > 0 ? Math.floor(request.maxBytes!) : undefined
    const limits: DecodeLimits = maxCellBytes === undefined ? {} : { maxCellBytes }
    const rows: CellValue[][] = []
    let usedBytes = 0
    let exhausted = false
    const read = async (amount: number): Promise<void> => {
      let materialized: { rows: unknown[][]; truncated: boolean[][] }
      try {
        materialized = await this.#tracked(async () => {
          const batch = await resultSet.getRows(amount) as unknown[][]
          return await this.#materializeLobs(batch, maxCellBytes, request.signal)
        }, request.signal)
      } catch (error) {
        this.#markBrokenIfFatal(error)
        this.#syncAfterError(error)
        throw error
      }
      if (materialized.rows.length === 0) exhausted = true
      for (const [index, raw] of materialized.rows.entries()) {
        this.#pendingRows.push({ raw, truncated: materialized.truncated[index] ?? [] })
      }
    }

    while (rows.length < count) {
      while (rows.length < count && this.#pendingRows.length > 0) {
        const pending = this.#pendingRows[0]!
        const row = this.#decodeRow(pending.raw, columns, limits, pending.truncated)
        const size = rowBytes(row)
        if (rows.length > 0 && maxBytes !== undefined && usedBytes + size > maxBytes) break
        this.#pendingRows.shift()
        rows.push(row)
        usedBytes += size
      }
      if (rows.length >= count) break
      const next = this.#pendingRows[0]
      if (next !== undefined) {
        const size = rowBytes(this.#decodeRow(next.raw, columns, limits, next.truncated))
        if (rows.length > 0 && maxBytes !== undefined && usedBytes + size > maxBytes) break
      }
      if (exhausted) break
      const capacity = count - rows.length
      await read(capacity + 1)
      if (exhausted && this.#pendingRows.length === 0) break
    }

    // A full page with no buffered look-ahead still has to prove whether the server has more rows.
    if (rows.length >= count && !exhausted && this.#pendingRows.length === 0) await read(1)
    const hasMore = this.#pendingRows.length > 0
    if (!hasMore) {
      this.#resultSet = undefined
      this.#cursorColumns = []
      this.#cursorMaxCellBytes = undefined
      try { await resultSet.close() } catch (error) { this.#markBrokenIfFatal(error); throw error }
    }
    return { rows, hasMore, warnings: [] }
  }

  async #closeCursor(): Promise<void> {
    const resultSet = this.#resultSet
    this.#resultSet = undefined
    this.#cursorColumns = []
    this.#pendingRows = []
    this.#cursorMaxCellBytes = undefined
    if (resultSet !== undefined) await resultSet.close()
  }

  /**
   * Stops the statement in flight. Only a session with a statement in flight is broken: `break()`
   * on an idle connection makes Oracle fail the *next* statement with ORA-01013. The statement
   * then settles with ORA-01013 (`cancelled`) and the connection stays usable; a `break()` that
   * itself fails marks the session broken.
   */
  async cancel(reason: 'user' | 'timeout' | 'target-invalidated' | 'shutdown' | 'client-disconnected'): Promise<void> {
    void reason
    if (this.#closed || this.#inFlight === 0) return
    if (this.#broken !== undefined) throw this.#brokenFault()
    if (this.#cancelPromise === undefined) {
      this.#cancelPromise = (async () => {
        try {
          await this.#conn.break()
          this.#breaks += 1
        } catch (error) {
          const classified = classifyOracleError(error)
          this.#broken ??= { message: classified.message }
          throw error
        }
      })()
    }
    await this.#cancelPromise
  }

  async #control(work: () => Promise<void>, signal: AbortSignal): Promise<void> {
    this.#assertIdle('control the transaction')
    if (signal.aborted) return Promise.reject(cancelledFault())
    try {
      await this.#tracked(work, signal)
    } catch (error) {
      this.#markBrokenIfFatal(error)
      this.#syncAfterError(error)
      throw error
    }
  }

  /**
   * Oracle has no `BEGIN` statement: `SET TRANSACTION` is the first statement of the transaction
   * (a second one is ORA-01453), so a requested isolation level replaces the default READ WRITE
   * statement instead of preceding it. A read-only transaction is serializable by definition, so
   * READ ONLY (the connection's access mode or the `readOnly` option) also satisfies that request.
   * Isolation levels Oracle lacks are refused as `transaction.managed` being unsupported.
   */
  async #begin(signal: AbortSignal, options?: TransactionBeginOptions): Promise<void> {
    this.#assertIdle('begin a transaction')
    if (this.#managed && this.#txActive) throw fault('protocol', 'DC-TX-ACTIVE', 'A managed transaction is already active on this session.')
    if (signal.aborted) throw cancelledFault()
    const isolation = options?.isolation
    const level = isolation === undefined ? undefined : ISOLATION_SQL[isolation]
    if (isolation !== undefined && level === undefined) {
      throw featureFault('transaction.managed', 'DC-ISOLATION-UNSUPPORTED', `Oracle has no isolation level "${isolation}": a transaction is read committed or serializable.`)
    }
    this.#managed = true
    const readOnly = this.#env.readOnly || options?.readOnly === true
    const statement = readOnly ? 'SET TRANSACTION READ ONLY'
      : level !== undefined ? `SET TRANSACTION ISOLATION LEVEL ${level}`
        : 'SET TRANSACTION READ WRITE'
    try {
      try {
        await this.#internalQuery(statement, [], signal)
      } catch (error) {
        if (!this.#env.profile.beginFallback || signal.aborted || !isUnknownStatementError(error)) throw error
        // The server does not accept SET TRANSACTION; autoCommit is already off, the first DML starts it.
        await this.#internalQuery('SELECT 1 FROM DUAL', [], signal)
      }
      // begin owns the managed lease until the server actually ends its transaction. The
      // product fallback intentionally marks an armed-but-not-yet-started transaction.
      this.#managed = true
      this.#txActive = true
      this.#endedDisposition = undefined
      this.#isolation = readOnly ? 'serializable' : isolation
    } catch (error) {
      this.#managed = false
      this.#transactionEnded()
      this.#endedDisposition = undefined
      throw error
    }
  }

  async #endTransaction(action: 'commit' | 'rollback', signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw cancelledFault()
    await this.#control(() => (action === 'commit' ? this.#conn.commit() : this.#conn.rollback()), signal)
    this.#managed = false
    this.#transactionEnded(action === 'commit' ? 'committed' : 'rolled-back')
  }

  async #savepoint(action: 'SAVEPOINT' | 'ROLLBACK TO SAVEPOINT', name: string, signal: AbortSignal): Promise<void> {
    if (typeof name !== 'string' || !SAVEPOINT_NAME.test(name)) {
      throw featureFault('transaction.managed', 'DC_SAVEPOINT_NAME', `An Oracle savepoint name must match ${SAVEPOINT_NAME.source}.`)
    }
    if (signal.aborted) throw cancelledFault()
    await this.#internalQuery(`${action} ${oracleDialect.quoteIdentifier(name)}`, [], signal)
  }

  async probe(signal: AbortSignal): Promise<ProbeResult> {
    this.#assertIdle('probe capabilities')
    const serverVersion = await this.#probeVersion(signal)
    const profile = this.#env.profile
    const overrides: Record<string, FeatureState> = {}
    if (profile.minimumMajor !== undefined) {
      const major = Number(/^(\d+)/.exec(serverVersion)?.[1])
      if (Number.isFinite(major) && major > 0 && major < profile.minimumMajor) {
        overrides['query.execute'] = {
          state: 'unavailable', reason: 'version',
          message: `Oracle Database ${profile.minimumMajor}c or later is required (server reported ${serverVersion}).`,
        }
      }
    }
    // Probe the same estimated-plan path the profile's planner uses. Native Oracle needs
    // PLAN_TABLE; the shared profile used by OceanBase Oracle returns rows from plain EXPLAIN.
    const query: OracleQuery = (sql, binds, s, maxRows) => this.#internalQuery(sql, binds ?? [], s, maxRows ?? 0)
    const planProbe = await this.#optionalProbe(() => probeOracleEstimatedPlan(profile, query, signal), signal)
    overrides['planner.estimated'] = planProbe.ok
      ? { state: 'supported' }
      : {
        state: 'unavailable', reason: planProbe.reason,
        message: profile.estimatedPlan === 'explain'
          ? `EXPLAIN is not usable for estimated plans: ${planProbe.message}`
          : `PLAN_TABLE is not usable for EXPLAIN PLAN: ${planProbe.message}`,
      }
    // An actual plan runs the statement behind a row limit and reads the plan back through the
    // profile's DBMS_XPLAN.DISPLAY_CURSOR contract; the probe runs that whole path once on a trivial
    // read so a tenant without the catalog role degrades here instead of failing at first use.
    overrides['planner.analyze'] = await this.#probeActualPlan(profile, signal)
    const sessionsProbe = await this.#optionalProbe(() => this.#internalQuery(
      `SELECT 1 AS ok FROM ${performanceViewName(profile, 'v$session')} WHERE ROWNUM = 1`, [], signal, 1,
    ), signal)
    if (!sessionsProbe.ok) {
      const unavailableState: FeatureState = { state: 'unavailable', reason: sessionsProbe.reason, message: `V$SESSION is not readable: ${sessionsProbe.message}` }
      overrides['session.list'] = unavailableState
      overrides['session.kill'] = unavailableState
    }
    return {
      serverVersion, features: deriveFeatureStates({ features: profile.features }, overrides),
      facts: { readOnlyEnforcement: 'policy-only', stringEscapes: 'standard', thin: true, cancelMode: 'protocol', statementTimeout: this.#env.statementTimeout ?? 'host' },
    }
  }

  /** Runs the actual-plan path end to end on `SELECT 1 FROM dual`; a missing privilege degrades, a broken session propagates. */
  async #probeActualPlan(profile: OracleProfile, signal: AbortSignal): Promise<FeatureState> {
    const query: OracleQuery = (sql, binds, s, maxRows) => this.#internalQuery(sql, binds ?? [], s, maxRows ?? 0)
    try {
      await explainOracleActualPlan(query, 'SELECT 1 AS ok FROM dual', signal, profile)
      return { state: 'supported' }
    } catch (error) {
      if (signal.aborted) throw error
      const classified = classifyOracleError(error)
      if (classified.kind === 'disconnect' || classified.kind === 'cancelled' || classified.kind === 'protocol') throw error
      const num = oraNumber(error) ?? Number(/-(\d+)/.exec(classified.driverCode ?? '')?.[1])
      const privilege = classified.kind === 'permission' || num === 942 || num === 1031 || num === 1039
      return {
        state: 'unavailable', reason: privilege ? 'privilege' : 'probe-failed',
        message: privilege
          ? `Actual plans need readable V$ views for DBMS_XPLAN.DISPLAY_CURSOR: ${classified.message}`
          : `Actual plans are not usable on this server: ${classified.message}`,
      }
    }
  }

  async #optionalProbe(work: () => Promise<unknown>, signal: AbortSignal): Promise<{ ok: true } | { ok: false; reason: 'privilege' | 'probe-failed'; message: string }> {
    try {
      await work()
      return { ok: true }
    } catch (error) {
      if (signal.aborted) throw error
      const classified = classifyOracleError(error)
      if (classified.kind === 'disconnect' || classified.kind === 'cancelled' || classified.kind === 'protocol') throw error
      const num = oraNumber(error) ?? Number(/-(\d+)/.exec(classified.driverCode ?? '')?.[1])
      if (classified.kind === 'permission' || num === 942 || num === 1031 || num === 1039) {
        return { ok: false, reason: 'privilege', message: classified.message }
      }
      return { ok: false, reason: 'probe-failed', message: classified.message }
    }
  }

  async #probeVersion(signal: AbortSignal): Promise<string> {
    for (const sql of this.#env.profile.versionProbes) {
      try {
        const rows = await this.#internalQuery(sql, [], signal, 1)
        const value = rowValue(rows[0] ?? {}, 'V')
        if (value !== null && value !== undefined && String(value).trim() !== '') return cleanVersion(String(value), this.#env.profile)
      } catch (error) {
        if (signal.aborted) throw error
        const classified = classifyOracleError(error)
        if (classified.kind === 'disconnect' || classified.kind === 'cancelled' || classified.kind === 'protocol') throw error
      }
    }
    // Confirm the connection is alive before falling back to a generic product label.
    await this.#internalQuery('SELECT 1 AS ok FROM dual', [], signal, 1)
    return this.#env.profile.label
  }

  /** Liveness: a trivial round trip (node-oracledb has no ping without a statement in Thin mode). */
  async ping(signal: AbortSignal): Promise<void> {
    await this.#internalQuery('SELECT 1 AS ok FROM dual', [], signal, 1)
  }

  /** Rolls back an open transaction and closes the cursor; the session stays usable. */
  async reset(signal: AbortSignal): Promise<void> {
    this.#assertIdle('reset the session')
    if (signal.aborted) throw cancelledFault()
    await this.#closeCursor()
    if (this.#txActive || this.#managed) await this.#endTransaction('rollback', signal)
  }

  /** Switches the default schema of the live session (`ALTER SESSION SET CURRENT_SCHEMA`); no reconnect. */
  async setNamespace(namespace: readonly string[], signal: AbortSignal): Promise<void> {
    this.#assertIdle('switch the schema')
    if (signal.aborted) throw cancelledFault()
    if (namespace.length > 1) throw fault('protocol', 'DC-NAMESPACE-LEVELS', 'Oracle objects use a single schema namespace level.')
    const schema = (namespace[0] ?? '').trim()
    if (schema === '') throw fault('protocol', 'DC-NAMESPACE-MISSING', 'A schema name is required.')
    // Schema names are case-insensitive unless quoted; the catalog may already be on this one.
    if (schema === this.#env.defaultSchema || (upperCasedSchema(schema) === this.#env.defaultSchema && !schema.includes('"'))) return
    await this.#switchSchema(schema, signal)
  }

  async #switchSchema(schema: string, signal?: AbortSignal): Promise<void> {
    const upper = upperCasedSchema(schema)
    let effective = schema
    try {
      await this.#internalQuery(currentSchemaStatement(schema), [], signal)
    } catch (error) {
      if (signal?.aborted || !isMissingSchemaError(error) || upper === undefined) {
        this.#markBrokenIfFatal(error)
        throw error
      }
      await this.#internalQuery(currentSchemaStatement(upper), [], signal)
      effective = upper
    }
    // Binds compare case-sensitively: the catalog asks for the spelling the server accepted.
    this.#env.defaultSchema = effective
    this.#catalogContext.defaultSchema = effective
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closed = true
    this.#closePromise = (async () => {
      const resultSet = this.#resultSet
      this.#resultSet = undefined
      this.#cursorColumns = []
      this.#pendingRows = []
      if (resultSet !== undefined) { try { await resultSet.close() } catch { /* connection close below is the backstop */ } }
      if (this.#inFlight > 0) { try { await this.#conn.break() } catch { /* best effort before closing */ } }
      await this.#conn.close()
    })()
    return this.#closePromise
  }
}

/** Dotted version text, else the product's own banner patterns, else the raw first line. */
function cleanVersion(raw: string, profile: OracleProfile): string {
  const value = raw.trim().split(/\r?\n/)[0]!.trim()
  const dotted = /(?:^|\s)(\d+(?:\.\d+){1,4})(?:\s|$|-)/.exec(value)
  if (dotted !== null) return dotted[1]!
  for (const pattern of profile.versionPatterns) {
    const match = pattern.exec(value)
    if (match !== null) return match[1]!.includes('.') ? match[1]! : `${match[1]}.0.0.0.0`
  }
  return value
}
