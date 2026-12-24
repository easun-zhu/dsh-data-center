import type {
  CatalogFacet, ContinueRequest, ContinuationFacet, DialectRuntime, DriverSession, DriverSessionFacets, EditFacet, ExecuteRequest,
  IsolationLevel, PlannerFacet, ProbeResult, ResultSet, RowsChunk, SessionAdminFacet, StatementOutcome, TransactionBeginOptions,
  TransactionFacet,
} from '@dsh-data-center/driver-sdk/runtime'
import { deriveFeatureStates, leadingKeyword, leadingStatement, transactionEffect } from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ColumnMetadata, FeatureState } from '@dsh-data-center/driver-sdk/wire'
import type { OraConnection, OraMetaData, OraResultSet } from './oracledb-types.ts'
import type { OracleConnectionConfig } from './config.ts'
import type { OracleProfile } from './profile.ts'
import { oracle as oracledb } from './oracledb.ts'
import { classifyOracleError, fault, featureFault, isUnknownStatementError, oraNumber } from './errors.ts'
import { columnMetadataFromOracleMeta, oracleValueCodec } from './values.ts'
import { oracleDialect, oracleEditFacet } from './dialect.ts'
import { createCatalogFacet, createSessionsFacet, rowValue, type OracleQuery, type OracleRow } from './catalog.ts'
import { createPlannerFacet, explainOracleActualPlan } from './planner.ts'
import { IMPLICIT_COMMIT_KEYWORDS, oracleAuthoring, oracleManifest } from './manifest.ts'

export interface OracleSessionEnvironment {
  readonly profile: OracleProfile
  readonly config: OracleConnectionConfig
  readonly defaultSchema: string
  readonly readOnly: boolean
  readonly selfSid?: number
  /** Whether node-oracledb's `callTimeout` took effect at connect; the Host's timer remains either way. */
  readonly statementTimeout?: 'server' | 'host'
}

const IMPLICIT_COMMIT = new Set(IMPLICIT_COMMIT_KEYWORDS)
const DML = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE'])
const ROW_PRODUCING = new Set(['SELECT', 'WITH', 'TABLE', 'VALUES', 'EXPLAIN', 'SHOW', 'DESCRIBE', 'DESC'])
const LOCKING_READ = /FOR\s+(?:NO\s+KEY\s+)?UPDATE\b|FOR\s+SHARE\b|LOCK\s+IN\s+SHARE\s+MODE\b/i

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
function rowsOutcome(sql: string, columns: readonly ColumnMetadata[], rows: readonly (readonly CellValue[])[], hasMore: boolean): ResultSet {
  return { kind: 'rows', columns, rows, hasMore, commandTag: commandTagOf(sql), warnings: [] }
}

function statusOutcome(sql: string, rowsAffected: number | undefined): ResultSet {
  return { kind: 'status', commandTag: commandTagOf(sql), affectedRows: Math.max(0, Math.trunc(rowsAffected ?? 0)), warnings: [] }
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
  implicitCommit: (keyword: string): boolean => IMPLICIT_COMMIT.has(keyword),
  extra: (keyword: string) => (keyword === 'BEGIN' ? 'unchanged' as const : undefined),
}

function cancelledFault(): ReturnType<typeof fault> {
  return fault('cancelled', 'DC-CANCELLED', 'The operation was cancelled.')
}

export class OracleSession implements DriverSession {
  /** Session-bound dialect; Oracle's literal escaping is static, so every session shares one runtime. */
  readonly dialect: DialectRuntime = oracleDialect
  readonly continuation: ContinuationFacet
  readonly transaction: TransactionFacet
  readonly catalog: CatalogFacet
  readonly planner: PlannerFacet
  readonly sessions: SessionAdminFacet
  readonly edit: EditFacet
  readonly facets: DriverSessionFacets

  readonly #conn: OraConnection
  readonly #env: OracleSessionEnvironment
  #closed = false
  #broken: { readonly message: string } | undefined
  #busy = false
  #managed = false
  #txActive = false
  #cancelPromise: Promise<void> | undefined
  #closePromise: Promise<void> | undefined
  #resultSet: OraResultSet | undefined
  #cursorColumns: readonly ColumnMetadata[] = []
  #pendingRawRow: unknown[] | undefined

  constructor(conn: OraConnection, env: OracleSessionEnvironment) {
    this.#conn = conn
    this.#env = env
    const query: OracleQuery = (sql, binds, signal, maxRows) => this.#internalQuery(sql, binds ?? [], signal, maxRows ?? 0)
    const ctx = {
      profile: env.profile, defaultSchema: env.defaultSchema,
      ...(env.selfSid === undefined ? {} : { selfSid: env.selfSid }), query,
    }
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
      // Oracle never refuses a COMMIT with an aborted-transaction state: the flag is the server's or ours.
      status: async () => ({ open: this.#txActive, aborted: false }),
    }
    this.facets = {
      continuation: this.continuation, transaction: this.transaction, catalog: this.catalog,
      planner: this.planner, sessions: this.sessions, edit: this.edit,
    }
  }

  get config(): OracleConnectionConfig { return this.#env.config }

  #brokenFault(): ReturnType<typeof fault> {
    return fault('protocol', 'DC-SESSION-BROKEN', `The database session is no longer reusable: ${this.#broken?.message ?? 'unknown state'}`)
  }

  #assertUsable(): void {
    if (this.#closed) throw fault('protocol', 'DC-SESSION-CLOSED', 'The database session is closed.')
    if (this.#broken !== undefined) throw this.#brokenFault()
  }

  #assertIdle(operation: string): void {
    this.#assertUsable()
    if (this.#busy) throw fault('protocol', 'DC-BUSY', `Cannot ${operation}: another operation is already running on this session.`)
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
        this.#syncAfterError()
        throw cancelledFault()
      }
      throw error
    } finally {
      if (signal !== undefined && onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    }
  }

  #syncAfterStatement(sql: string): void {
    const effect = transactionEffect(sql, TRANSACTION_RULES)
    if (effect === 'end') {
      this.#txActive = false
      return
    }
    if (this.#managed) {
      this.#txActive = true
      return
    }
    const serverFlag = this.#conn.transactionInProgress
    if (typeof serverFlag === 'boolean') this.#txActive = serverFlag
    else if (effect === 'begin' || DML.has(firstSqlKeyword(sql) ?? '')) this.#txActive = true
  }

  #syncAfterError(): void {
    const serverFlag = this.#conn.transactionInProgress
    if (typeof serverFlag === 'boolean' && !this.#managed) this.#txActive = serverFlag
  }

  async #internalQuery(sql: string, binds: readonly unknown[], signal?: AbortSignal, maxRows = 0): Promise<OracleRow[]> {
    this.#assertIdle('query the database')
    if (signal?.aborted) throw cancelledFault()
    this.#busy = true
    this.#cancelPromise = undefined
    try {
      const work = this.#conn.execute(sql, binds, {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
        maxRows: Math.max(0, Math.trunc(maxRows)),
        autoCommit: !this.#managed,
      })
      const result = await this.#awaitWork(work, signal)
      this.#syncAfterStatement(sql)
      return (result.rows ?? []) as OracleRow[]
    } catch (error) {
      this.#markBrokenIfFatal(error)
      this.#syncAfterError()
      throw error
    } finally {
      this.#busy = false
      this.#cancelPromise = undefined
    }
  }

  #decodeRow(raw: unknown, columns: readonly ColumnMetadata[]): CellValue[] {
    if (!Array.isArray(raw)) return columns.map(() => ({ kind: 'opaque', typeName: 'ROW', display: String(raw) }) as CellValue)
    return columns.map((column, index) => oracleValueCodec.decode(raw[index], { nativeType: column.nativeType, logicalType: column.logicalType }))
  }

  async execute(request: ExecuteRequest): Promise<StatementOutcome> {
    this.#assertIdle('execute a statement')
    if (request.signal.aborted) throw cancelledFault()
    const sql = request.sql
    if (typeof sql !== 'string' || sql.trim() === '') throw fault('protocol', 'DC-EMPTY-SQL', 'The statement is empty.')
    if (this.#resultSet !== undefined) {
      try { await this.#closeCursor() } catch (error) { this.#markBrokenIfFatal(error); throw error }
    }
    const maxRows = Number.isFinite(request.maxRows) ? Math.max(0, Math.floor(request.maxRows)) : 0
    const fetchSize = Number.isFinite(request.fetchSize) && request.fetchSize >= 1 ? Math.floor(request.fetchSize) : 100
    const binds = (request.params ?? []).map((value: CellValue) => oracleValueCodec.encode(value))
    const keyword = firstSqlKeyword(sql)
    const rowStatement = keyword !== undefined && ROW_PRODUCING.has(keyword) && (keyword !== 'SELECT' || !LOCKING_READ.test(sql))
    const useCursor = request.continuable === true && rowStatement

    this.#busy = true
    this.#cancelPromise = undefined
    try {
      const work = this.#conn.execute(sql, binds, {
        outFormat: oracledb.OUT_FORMAT_ARRAY,
        extendedMetaData: true,
        maxRows: maxRows + 1,
        fetchArraySize: fetchSize,
        autoCommit: !this.#managed,
        resultSet: useCursor,
      })
      const result = await this.#awaitWork(work, request.signal)
      this.#syncAfterStatement(sql)
      const meta: readonly OraMetaData[] = result.metaData ?? []
      const columns = meta.map((entry, index) => columnMetadataFromOracleMeta(entry, index))
      if (columns.length === 0) {
        if (result.resultSet !== undefined) await result.resultSet.close().catch(() => undefined)
        return { results: [statusOutcome(sql, result.rowsAffected)] }
      }
      if (useCursor && result.resultSet !== undefined) {
        const resultSet = result.resultSet
        let rawRows: unknown[][]
        try {
          rawRows = await this.#awaitWork(resultSet.getRows(maxRows + 1), request.signal) as unknown[][]
        } catch (error) {
          await resultSet.close().catch(() => undefined)
          this.#markBrokenIfFatal(error)
          throw error
        }
        if (rawRows.length <= maxRows) {
          this.#resultSet = resultSet
          try { await this.#closeCursor() } catch (error) { this.#markBrokenIfFatal(error); throw error }
          return { results: [rowsOutcome(sql, columns, rawRows.map((row) => this.#decodeRow(row, columns)), false)] }
        }
        const rows = rawRows.slice(0, maxRows).map((row) => this.#decodeRow(row, columns))
        this.#resultSet = resultSet
        this.#cursorColumns = columns
        this.#pendingRawRow = rawRows[maxRows] as unknown[]
        return { results: [rowsOutcome(sql, columns, rows, true)] }
      }
      if (result.resultSet !== undefined) await result.resultSet.close().catch(() => undefined)
      const rawRows = Array.isArray(result.rows) ? result.rows as unknown[][] : []
      // `hasMore` is a data fact: the page was cut at maxRows and the server still has rows. Only a
      // continuable read leaves a cursor with the continuation facet that could act on that fact.
      const hasMore = rawRows.length > maxRows
      const rows = (hasMore ? rawRows.slice(0, maxRows) : rawRows).map((row) => this.#decodeRow(row, columns))
      return { results: [rowsOutcome(sql, columns, rows, hasMore)] }
    } catch (error) {
      if (error !== undefined) this.#markBrokenIfFatal(error)
      this.#syncAfterError()
      throw error
    } finally {
      this.#busy = false
      this.#cancelPromise = undefined
    }
  }

  async #fetchMore(request: ContinueRequest): Promise<RowsChunk> {
    this.#assertIdle('fetch more rows')
    if (request.signal.aborted) throw cancelledFault()
    const resultSet = this.#resultSet
    const columns = this.#cursorColumns
    if (resultSet === undefined || this.#pendingRawRow === undefined) {
      throw fault('protocol', 'DC-CURSOR-CLOSED', 'The interactive result cursor is closed; run the query again to fetch more rows.')
    }
    const count = Number.isFinite(request.maxRows) ? Math.trunc(request.maxRows) : 0
    if (count < 1) throw fault('protocol', 'DC-FETCH-COUNT', 'maxRows must be a positive integer.')
    this.#busy = true
    this.#cancelPromise = undefined
    try {
      const batch = await this.#awaitWork(resultSet.getRows(count), request.signal) as unknown[][]
      const all = [this.#pendingRawRow, ...batch]
      const hasMore = all.length > count
      this.#pendingRawRow = hasMore ? all[count] as unknown[] : undefined
      const rows = all.slice(0, count).map((row) => this.#decodeRow(row, columns))
      if (hasMore) return { rows, hasMore: true }
      this.#resultSet = undefined
      this.#cursorColumns = []
      try { await resultSet.close() } catch (error) { this.#markBrokenIfFatal(error); throw error }
      return { rows, hasMore: false }
    } catch (error) {
      this.#markBrokenIfFatal(error)
      throw error
    } finally {
      this.#busy = false
      this.#cancelPromise = undefined
    }
  }

  async #closeCursor(): Promise<void> {
    const resultSet = this.#resultSet
    this.#resultSet = undefined
    this.#cursorColumns = []
    this.#pendingRawRow = undefined
    if (resultSet !== undefined) await resultSet.close()
  }

  async cancel(reason: 'user' | 'timeout' | 'target-invalidated' | 'shutdown' | 'client-disconnected'): Promise<void> {
    void reason
    if (this.#closed || !this.#busy) return
    if (this.#broken !== undefined) throw this.#brokenFault()
    if (this.#cancelPromise === undefined) {
      this.#cancelPromise = (async () => {
        try {
          // node-oracledb 6.10 exposes connection.break() (it has no connection.cancel()).
          // break() interrupts the running round-trip; the connection stays usable afterwards.
          await this.#conn.break()
        } catch (error) {
          const classified = classifyOracleError(error)
          this.#broken ??= { message: classified.message }
          throw error
        }
      })()
    }
    await this.#cancelPromise
  }

  #control(work: () => Promise<void>, signal: AbortSignal): Promise<void> {
    this.#assertIdle('control the transaction')
    if (signal.aborted) return Promise.reject(cancelledFault())
    this.#busy = true
    this.#cancelPromise = undefined
    return (async () => {
      try {
        await this.#awaitWork(work(), signal)
      } catch (error) {
        this.#markBrokenIfFatal(error)
        this.#syncAfterError()
        throw error
      } finally {
        this.#busy = false
        this.#cancelPromise = undefined
      }
    })()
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
    try {
      const readOnly = this.#env.readOnly || options?.readOnly === true
      const statement = readOnly ? 'SET TRANSACTION READ ONLY'
        : level !== undefined ? `SET TRANSACTION ISOLATION LEVEL ${level}`
          : 'SET TRANSACTION READ WRITE'
      try {
        await this.#internalQuery(statement, [], signal)
      } catch (error) {
        if (!this.#env.profile.beginFallback || signal.aborted || !isUnknownStatementError(error)) throw error
        // The server does not accept SET TRANSACTION; autoCommit is already off, the first DML starts it.
        await this.#internalQuery('SELECT 1 FROM DUAL', [], signal)
      }
      this.#txActive = true
    } catch (error) {
      this.#managed = false
      this.#txActive = false
      throw error
    }
  }

  async #endTransaction(action: 'commit' | 'rollback', signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw cancelledFault()
    await this.#control(() => (action === 'commit' ? this.#conn.commit() : this.#conn.rollback()), signal)
    this.#managed = false
    this.#txActive = false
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
    // Both products use the Oracle-protocol EXPLAIN PLAN path; a tenant that cannot read PLAN_TABLE
    // degrades here instead of failing at first use.
    const planProbe = await this.#optionalProbe('SELECT 1 AS ok FROM plan_table WHERE ROWNUM = 1', signal)
    overrides['planner.estimated'] = planProbe.ok
      ? { state: 'supported' }
      : { state: 'unavailable', reason: planProbe.reason, message: `PLAN_TABLE is not usable for EXPLAIN PLAN: ${planProbe.message}` }
    // An actual plan runs the statement with the GATHER_PLAN_STATISTICS hint and reads V$ through
    // DBMS_XPLAN.DISPLAY_CURSOR; the probe runs that whole path once on a trivial read so a tenant
    // without the catalog role degrades here instead of failing at first use.
    overrides['planner.analyze'] = await this.#probeActualPlan(signal)
    const sessionsProbe = await this.#optionalProbe('SELECT 1 AS ok FROM v$session WHERE ROWNUM = 1', signal)
    if (!sessionsProbe.ok) {
      const unavailableState: FeatureState = { state: 'unavailable', reason: sessionsProbe.reason, message: `V$SESSION is not readable: ${sessionsProbe.message}` }
      overrides['session.list'] = unavailableState
      overrides['session.kill'] = unavailableState
    }
    const product = oracleManifest.products.find((entry) => entry.id === profile.id)
    if (product === undefined) throw fault('protocol', 'DC-PRODUCT-MISMATCH', `No manifest product matches profile "${profile.id}".`)
    return {
      serverVersion, features: deriveFeatureStates(product, overrides),
      facts: { readOnlyEnforcement: 'policy-only', stringEscapes: 'standard', thin: true, cancelMode: 'protocol', statementTimeout: this.#env.statementTimeout ?? 'host' },
    }
  }

  /** Runs the actual-plan path end to end on `SELECT 1 FROM dual`; a missing privilege degrades, a broken session propagates. */
  async #probeActualPlan(signal: AbortSignal): Promise<FeatureState> {
    const query: OracleQuery = (sql, binds, s, maxRows) => this.#internalQuery(sql, binds ?? [], s, maxRows ?? 0)
    try {
      await explainOracleActualPlan(query, 'SELECT 1 AS ok FROM dual', signal)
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

  async #optionalProbe(sql: string, signal: AbortSignal): Promise<{ ok: true } | { ok: false; reason: 'privilege' | 'probe-failed'; message: string }> {
    try {
      await this.#internalQuery(sql, [], signal, 1)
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

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closed = true
    this.#closePromise = (async () => {
      const resultSet = this.#resultSet
      this.#resultSet = undefined
      this.#cursorColumns = []
      this.#pendingRawRow = undefined
      if (resultSet !== undefined) { try { await resultSet.close() } catch { /* connection close below is the backstop */ } }
      if (this.#busy) { try { await this.#conn.break() } catch { /* best effort before closing */ } }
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
