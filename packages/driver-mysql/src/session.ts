/** One MySQL-family DriverSession: bounded execution, offset continuation, cancel, facets. */
import mysql from 'mysql2/promise'
import type { Connection as MysqlConnection, ConnectionOptions } from 'mysql2/promise'
import type {
  CellValue, ColumnMetadata, ContinueRequest, FeatureState, ForeignKeyInfo, IndexColumn, IndexInfo, IsolationLevel,
  NamespaceInfo, ObjectDescription, ObjectInfo, ObjectKind, ObjectRef, PlanOutcome, ProbeResult, ResultSet, RoutineKind,
  RowsChunk, RoutineInfo, RoutineSource, RowIdentity, ServerSession, StatementOutcome, UniqueKeyCandidate,
} from '@dsh-data-center/driver-sdk/wire'
import type {
  CatalogFacet, CatalogObjectsOptions, CatalogRoutinesOptions, ContinuationFacet, DialectRuntime, DriverSessionFacets, EditFacet,
  ExplainOptions, ExecuteRequest, PlannerFacet, SessionAdminFacet, SessionKillOptions, TransactionBeginOptions, TransactionFacet,
} from '@dsh-data-center/driver-sdk/runtime'
import { closeWithGrace, compareVersions, deriveFeatureStates, deriveRowIdentity, groupRows, raceAbort, sameStatement } from '@dsh-data-center/driver-sdk/runtime'
import { columnsFromFields, decodeRows, isGeneratedExtra, logicalTypeForDataType, valueCodec, type FieldLike } from './codec.ts'
import { buildEdit, dialectRuntime, quoteIdentifier } from './dialect.ts'
import {
  DriverFault, cancelledFault, classifyMysqlError, errorCode, errorMessage, isConnectionFatal, isDriverError,
  isIntrospectionUnavailable, isUnsupportedPreparedError, isWrapRefusal,
} from './errors.ts'
import type { MysqlConnectConfig } from './config.ts'
import { declaredFeatures } from './manifest.ts'
import type { MysqlProductProfile } from './profiles.ts'
import { isPaginateCandidate, isTruthyFlag, leadingKeyword, mysqlTransactionEffect, paginateRead } from './sql.ts'
import { planOutcomeFromAnalyzeText, planOutcomeFromText } from './planner.ts'

type ObjectRow = Record<string, unknown>
type RawResult = readonly [unknown, readonly FieldLike[] | undefined]

interface CursorState {
  readonly sql: string
  readonly columns: readonly ColumnMetadata[]
  /** Number of rows already handed to the caller; the next page starts here. */
  offset: number
}

interface HeaderLike { readonly affectedRows?: unknown; readonly insertId?: unknown; readonly changedRows?: unknown }

function plainRecord(value: unknown): ObjectRow | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as ObjectRow : undefined
}

function textField(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value)
  return text === '' ? undefined : text
}

function numberOf(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

function intLimit(value: number, minimum: number): number {
  if (!Number.isFinite(value)) return minimum
  return Math.min(Math.max(minimum, Math.trunc(value)), Number.MAX_SAFE_INTEGER - 1)
}

function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

export function stringEscapesFromSqlMode(sqlMode: string): 'backslash' | 'standard' {
  const modes = sqlMode.split(',').map((mode) => mode.trim().toUpperCase())
  return modes.includes('NO_BACKSLASH_ESCAPES') ? 'standard' : 'backslash'
}

/** The leading keyword of a statement, upper-cased, as the synthesised server command tag. */
function commandTagOf(sql: string): string {
  return leadingKeyword(sql) ?? 'SELECT'
}

/** `SET TRANSACTION ISOLATION LEVEL` spellings of the canonical isolation levels MySQL supports. */
const ISOLATION_SQL: Readonly<Partial<Record<IsolationLevel, string>>> = Object.freeze({
  'read-uncommitted': 'READ UNCOMMITTED',
  'read-committed': 'READ COMMITTED',
  'repeatable-read': 'REPEATABLE READ',
  'serializable': 'SERIALIZABLE',
})

/** `information_schema.STATISTICS` rows → indexes; `SEQ_IN_INDEX` is the column position (1-based). */
export function foldIndexes(rows: readonly ObjectRow[]): IndexInfo[] {
  const indexes: IndexInfo[] = []
  for (const [name, parts] of groupRows(rows, (row) => String(row.name ?? ''))) {
    const method = textField(parts[0]?.indexType) ?? ''
    const upper = method.toUpperCase()
    let kind: IndexInfo['kind']
    if (name === 'PRIMARY') kind = 'primary'
    else if (upper.includes('FULLTEXT')) kind = 'fulltext'
    else if (upper.includes('SPATIAL') || upper.includes('RTREE')) kind = 'spatial'
    else if (Number(parts[0]?.nonUnique) === 0) kind = 'unique'
    else kind = 'nonUnique'
    const columns: IndexColumn[] = []
    parts.forEach((row, index) => {
      const column = textField(row.expression) ?? textField(row.columnName)
      // MySQL's STATISTICS declares no sort direction, so `direction` stays absent.
      if (column !== undefined) columns.push({ name: column, position: numberOf(row.seq) ?? index + 1 })
    })
    indexes.push({
      name, kind, columns,
      ...(parts.some((row) => row.subPart !== null && row.subPart !== undefined) ? { partial: true } : {}),
      ...(method === '' ? {} : { method }),
    })
  }
  indexes.sort((a, b) => Number(b.kind === 'primary') - Number(a.kind === 'primary') || a.name.localeCompare(b.name))
  return indexes
}

export function foldForeignKeys(rows: readonly ObjectRow[]): ForeignKeyInfo[] {
  const keys: ForeignKeyInfo[] = []
  for (const [name, parts] of groupRows(rows, (row) => String(row.name ?? ''))) {
    const schema = textField(parts[0]?.refSchema)
    keys.push({
      name,
      columns: parts.flatMap((row) => textField(row.columnName) ?? []),
      references: {
        namespace: schema === undefined ? [] : [schema], table: String(parts[0]?.refTable ?? ''),
        columns: parts.flatMap((row) => textField(row.refColumn) ?? []),
      },
    })
  }
  return keys
}

export function rowIdentityOf(indexes: readonly IndexInfo[], columns: readonly ColumnMetadata[]): RowIdentity {
  return deriveRowIdentity(indexes, columns).rowIdentity
}

/** Non-primary UNIQUE indexes that are complete, NOT NULL and therefore valid row-locator candidates. */
export function uniqueKeyCandidatesOf(indexes: readonly IndexInfo[], columns: readonly ColumnMetadata[]): UniqueKeyCandidate[] {
  return [...deriveRowIdentity(indexes, columns).rowIdentityCandidates]
}

function pickCreateSql(row: ObjectRow | undefined): string | undefined {
  if (row === undefined) return undefined
  for (const [key, value] of Object.entries(row)) {
    if (/^create\s/i.test(key.trim()) && typeof value === 'string' && value !== '') return value
  }
  return undefined
}

/** SHOW CREATE PROCEDURE/FUNCTION names its source column after the routine kind; take the value, not the label. */
function pickRoutineSource(row: ObjectRow | undefined): string | undefined {
  const direct = pickCreateSql(row)
  if (direct !== undefined) return direct
  if (row === undefined) return undefined
  for (const value of Object.values(row)) {
    if (typeof value === 'string' && /^\s*CREATE\b/i.test(value)) return value
  }
  return undefined
}

function objectKindOf(type: string): ObjectKind {
  const upper = type.toUpperCase()
  if (upper.includes('VIEW')) return 'view'
  if (upper === 'BASE TABLE' || upper === 'TABLE') return 'table'
  return 'other'
}

function searchKindOf(value: string): ObjectKind {
  switch (value.toLowerCase()) {
    case 'view': return 'view'
    case 'procedure': return 'procedure'
    case 'function': return 'function'
    default: return 'table'
  }
}

function likePattern(text: string): string {
  return `%${text.replace(/[!%_]/g, (character) => `!${character}`)}%`
}

function isInTransactionUnavailable(error: unknown): boolean {
  const code = errorCode(error) ?? ''
  if (['ER_UNKNOWN_SYSTEM_VARIABLE', 'ER_BAD_FIELD_ERROR', 'ER_PARSE_ERROR', 'ER_SYNTAX_ERROR', 'ER_NOT_SUPPORTED_YET'].includes(code)) return true
  const message = errorMessage(error).toLowerCase()
  return message.includes('in_transaction') && (code === 'ER_UNKNOWN_ERROR' || message.includes('unknown') || message.includes('not supported'))
}

function isExplainFormatUnsupported(error: unknown): boolean {
  const code = errorCode(error) ?? ''
  if (code === 'ER_NOT_SUPPORTED_YET' || code === 'ER_PARSE_ERROR' || code === 'ER_SYNTAX_ERROR' || code === 'ER_WRONG_USAGE' || code === 'ER_UNKNOWN_ERROR') return true
  if (isDriverError(error)) return error.kind === 'unsupported'
  return false
}

type ProbeUnavailableReason = 'unsupported' | 'version' | 'privilege' | 'configuration' | 'probe-failed'

function unavailable(reason: ProbeUnavailableReason, message?: string): FeatureState {
  return { state: 'unavailable', reason, ...(message === undefined ? {} : { message }) }
}

function probeUnavailable(error: unknown, missingIsUnsupported = false): FeatureState {
  const classified = classifyMysqlError(error)
  if (classified.kind === 'permission' || classified.kind === 'auth') return unavailable('privilege', classified.message)
  if (classified.kind === 'unsupported' || classified.kind === 'syntax') return unavailable('unsupported', classified.message)
  if (missingIsUnsupported && isIntrospectionUnavailable(error)) return unavailable('unsupported', classified.message)
  return unavailable('probe-failed', classified.message)
}

export interface MysqlSessionDeps {
  /** Test seam: replaces `mysql.createConnection` for the secondary (cancel / session-kill) connections. */
  readonly createSecondary?: (options: ConnectionOptions) => Promise<MysqlConnection>
}

export type CancelOutcome = 'idle' | 'killed' | 'already-finished' | 'failed'

export class MysqlSession {
  readonly #conn: MysqlConnection
  readonly #config: MysqlConnectConfig
  readonly #profile: MysqlProductProfile
  readonly #connectionOptions: ConnectionOptions
  readonly #threadId: number
  readonly #defaultDatabase: string | undefined

  #closed = false
  #closePromise: Promise<void> | undefined
  #broken = false
  #activeQueries = 0
  #cancelPromise: Promise<void> | undefined
  #cancelConfirmedAtCount: number | undefined
  /** Statements in flight on the connection, oldest first; the head is what the server is executing. */
  readonly #active: { readonly sql: string }[] = []
  #lastCancelOutcome: CancelOutcome = 'idle'
  #cursor: CursorState | undefined
  #manualInTransaction = false
  #inTransactionProbe: 'unknown' | 'server' | 'unavailable' = 'unknown'
  #readOnlyVerified = false
  #statementTimeout: 'server' | 'host' = 'host'
  #routinesAvailable: boolean | undefined
  readonly #createSecondary: (options: ConnectionOptions) => Promise<MysqlConnection>

  readonly continuation: ContinuationFacet
  readonly transaction: TransactionFacet
  readonly catalog: CatalogFacet
  readonly planner: PlannerFacet
  readonly sessions: SessionAdminFacet
  readonly edit: EditFacet
  readonly facets: DriverSessionFacets
  /** Session-bound dialect; MySQL's literal escaping is static, so every session shares one runtime. */
  readonly dialect: DialectRuntime = dialectRuntime

  constructor(conn: MysqlConnection, config: MysqlConnectConfig, profile: MysqlProductProfile, connectionOptions: ConnectionOptions, deps: MysqlSessionDeps = {}) {
    this.#conn = conn
    this.#config = config
    this.#profile = profile
    this.#connectionOptions = connectionOptions
    this.#createSecondary = deps.createSecondary ?? ((options) => {
      const pending = mysql.createConnection({ ...options }) as Promise<MysqlConnection>
      pending.then((connection) => { try { connection.on('error', () => undefined) } catch { /* best effort */ } }, () => undefined)
      return pending
    })
    this.#threadId = Number(conn.threadId)
    this.#defaultDatabase = config.database
    try { conn.on('error', () => { this.#broken = true }) } catch { /* an already closed socket is handled per call */ }

    this.continuation = {
      fetch: async (request: ContinueRequest): Promise<RowsChunk> => this.#fetch(request),
      close: async (): Promise<void> => { this.#cursor = undefined },
    }
    this.transaction = {
      begin: async (signal: AbortSignal, options?: TransactionBeginOptions): Promise<void> => {
        await this.#begin(signal, options)
      },
      commit: async (signal: AbortSignal): Promise<{ readonly commandTag: 'COMMIT' | 'ROLLBACK' }> => {
        await this.#command('COMMIT', undefined, signal)
        this.#manualInTransaction = false
        return { commandTag: 'COMMIT' as const }
      },
      rollback: async (signal: AbortSignal): Promise<void> => {
        await this.#command('ROLLBACK', undefined, signal)
        this.#manualInTransaction = false
      },
      status: async (): Promise<{ readonly open: boolean; readonly aborted: boolean }> => ({
        open: await this.#readInTransaction(), aborted: false,
      }),
    }
    this.catalog = {
      namespaces: async (signal) => this.#namespaces(signal),
      objects: async (namespace, options, signal) => this.#objects(namespace, options, signal),
      describe: async (ref, signal) => this.#describe(ref, signal),
      ddl: async (ref, signal) => this.#ddl(ref, signal),
      routines: async (namespace, options, signal) => this.#routines(namespace, options, signal),
      routineSource: async (ref, signal) => this.#routineSource(ref, signal),
      search: async (text, namespace, limit, options, signal) => this.#search(text, namespace, limit, options, signal),
    }
    this.planner = {
      explain: async (sql, options) => this.#explain(sql, options),
    }
    this.sessions = {
      list: async (signal) => this.#listSessions(signal),
      kill: async (id, options, signal) => this.#killSession(id, options, signal),
    }
    this.edit = {
      build: async (request) => buildEdit(request),
    }
    this.facets = {
      continuation: this.continuation, transaction: this.transaction, catalog: this.catalog,
      planner: this.planner, sessions: this.sessions, edit: this.edit,
    }
  }

  async initialize(signal: AbortSignal): Promise<void> {
    if (this.#config.readOnly) await this.#establishReadOnly(signal)
    await this.#applyStatementTimeout(signal)
  }

  /** What the last `cancel()` did; `already-finished` means the target statement had ended before the kill was issued. */
  get lastCancelOutcome(): CancelOutcome { return this.#lastCancelOutcome }

  #assertOpen(): void {
    if (this.#closed) throw new DriverFault('disconnect', 'The MySQL session is closed.', { driverCode: 'DC_SESSION_CLOSED' })
    if (this.#broken) throw new DriverFault('disconnect', 'The MySQL connection is no longer usable.', { driverCode: 'DC_CONNECTION_BROKEN' })
  }

  #releaseActive(entry: { readonly sql: string }): void {
    const index = this.#active.indexOf(entry)
    if (index >= 0) this.#active.splice(index, 1)
    this.#activeQueries = Math.max(0, this.#activeQueries - 1)
    if (this.#activeQueries === 0) this.#cancelConfirmedAtCount = undefined
  }

  #track<T>(sql: string, start: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.#activeQueries += 1
    const entry = { sql }
    this.#active.push(entry)
    let raw: Promise<T>
    try { raw = start() } catch (error) {
      this.#releaseActive(entry)
      return Promise.reject(error)
    }
    const tracked = raw.then(
      (value) => { this.#releaseActive(entry); return value },
      (error: unknown) => {
        this.#releaseActive(entry)
        if (!isDriverError(error)) {
          const kind = classifyMysqlError(error).kind
          if (kind === 'disconnect' || kind === 'protocol') this.#broken = true
        }
        throw error
      },
    )
    tracked.catch(() => undefined)
    return raceAbort(tracked, signal, {
      onAbort: () => { void this.cancel('target-invalidated').catch(() => undefined) },
      abortedError: () => cancelledFault(),
    })
  }

  async #invoke(sql: string, values: readonly unknown[] | undefined, rowsAsArray: boolean, signal?: AbortSignal): Promise<RawResult> {
    this.#assertOpen()
    if (signal?.aborted === true) throw cancelledFault()
    const params = values !== undefined && values.length > 0 ? values : undefined
    try {
      return await this.#track(sql, async () => {
        const options: Record<string, unknown> = { sql, rowsAsArray }
        if (params !== undefined) options.values = params
        return await (this.#conn.execute(options as never) as unknown as Promise<RawResult>)
      }, signal)
    } catch (error) {
      if (isDriverError(error) || aborted(signal)) throw error
      if (params === undefined && isUnsupportedPreparedError(error)) {
        return await this.#track(sql, async () => await (this.#conn.query({ sql, rowsAsArray } as never) as unknown as Promise<RawResult>), signal)
      }
      throw error
    }
  }

  async #rows(sql: string, values?: readonly unknown[], signal?: AbortSignal): Promise<ObjectRow[]> {
    const [result] = await this.#invoke(sql, values, false, signal)
    if (!Array.isArray(result)) return []
    return result as ObjectRow[]
  }

  async #command(sql: string, values?: readonly unknown[], signal?: AbortSignal): Promise<void> {
    await this.#invoke(sql, values, false, signal)
  }

  #applyManualTransaction(sql: string): void {
    const effect = mysqlTransactionEffect(sql)
    if (effect === 'begin') this.#manualInTransaction = true
    else if (effect === 'end') this.#manualInTransaction = false
  }

  /**
   * Opens a transaction. An isolation level is set for the next transaction only (`SET TRANSACTION ISOLATION
   * LEVEL`), which is exactly the one `BEGIN` starts; `readOnly` uses `START TRANSACTION READ ONLY`. The
   * levels are the manifest's declared ones; anything else is refused as unsupported.
   */
  async #begin(signal: AbortSignal, options: TransactionBeginOptions | undefined): Promise<void> {
    const isolation = options?.isolation
    if (isolation !== undefined) {
      const level = ISOLATION_SQL[isolation]
      if (level === undefined) {
        throw new DriverFault('unsupported', `MySQL has no isolation level "${isolation}".`, { driverCode: 'DC_ISOLATION_UNSUPPORTED', featureId: 'transaction.managed' })
      }
      await this.#command(`SET TRANSACTION ISOLATION LEVEL ${level}`, undefined, signal)
    }
    if (options?.readOnly === true) await this.#command('START TRANSACTION READ ONLY', undefined, signal)
    else await this.#command('BEGIN', undefined, signal)
    this.#manualInTransaction = true
  }

  /** A statement without a result set: the synthesised command tag and the server's counters. */
  #statusOutcome(sql: string, result: unknown): ResultSet {
    const header = (plainRecord(result) ?? {}) as HeaderLike
    const affectedRows = Math.max(0, Math.trunc(numberOf(header.affectedRows) ?? 0))
    const changedRows = numberOf(header.changedRows)
    const insertId = header.insertId
    const insertIdText = insertId === undefined || insertId === null ? undefined : String(insertId)
    return {
      kind: 'status',
      commandTag: commandTagOf(sql),
      affectedRows,
      ...(changedRows === undefined || changedRows < 0 ? {} : { changedRows: Math.trunc(changedRows) }),
      // Only an AUTO_INCREMENT insert reports one; `0` means none.
      ...(insertIdText === undefined || insertIdText === '0' ? {} : { insertId: insertIdText }),
      warnings: [],
    }
  }

  /** A read's page. `hasMore` is the data fact that the server has unfetched rows (the cursor is a separate, continuable-only concern). */
  #rowsOutcome(sql: string, columns: readonly ColumnMetadata[], rows: readonly (readonly CellValue[])[], hasMore: boolean): ResultSet {
    return { kind: 'rows', columns, rows, hasMore, commandTag: commandTagOf(sql), warnings: [] }
  }

  /**
   * Asks the server while it exposes `@@session.in_transaction` (MySQL 5.7+, MariaDB and OceanBase-MySQL do;
   * a proxy or an older server answers "unknown system variable", after which this session relies on the
   * manual mirror that `execute()` maintains for good). The mirror is only a fallback, never blended with the
   * server answer.
   */
  async #readInTransaction(): Promise<boolean> {
    this.#assertOpen()
    if (this.#inTransactionProbe !== 'unavailable') {
      try {
        const rows = await this.#rows('SELECT @@session.in_transaction AS in_transaction')
        this.#inTransactionProbe = 'server'
        return isTruthyFlag(rows[0]?.in_transaction)
      } catch (error) {
        if (isDriverError(error) || isConnectionFatal(error)) throw error
        if (!isInTransactionUnavailable(error)) throw error
        this.#inTransactionProbe = 'unavailable'
      }
    }
    return this.#manualInTransaction
  }

  async execute(request: ExecuteRequest): Promise<StatementOutcome> {
    this.#assertOpen()
    if (request.signal.aborted) throw cancelledFault()
    this.#cursor = undefined
    const maxRows = intLimit(request.maxRows, 0)
    const offset = intLimit(request.offset, 0)
    const params = request.params !== undefined && request.params.length > 0 ? request.params : undefined
    const values = params?.map((value) => valueCodec.encode(value))
    const pageable = params === undefined && isPaginateCandidate(request.sql)

    if (pageable) {
      const max = Math.min(maxRows, Number.MAX_SAFE_INTEGER - 1)
      const pageSql = paginateRead(request.sql, max, offset)
      let result: RawResult | undefined
      try {
        result = await this.#invoke(pageSql, undefined, true, request.signal)
      } catch (error) {
        if (request.signal.aborted || isDriverError(error) || !isWrapRefusal(error)) throw error
        // SHOW-like or other syntax the wrapper cannot express: run the original statement uncapped.
      }
      if (result !== undefined) {
        const [raw, fields] = result
        if (!Array.isArray(raw)) {
          this.#applyManualTransaction(request.sql)
          return { results: [this.#statusOutcome(request.sql, raw)] }
        }
        const columns = columnsFromFields(fields)
        const rawRows = raw as unknown[]
        // The LIMIT+1 probe: a row beyond the page means the server still has rows. `hasMore` reports that
        // data fact whatever the caller asked for; only a continuable run keeps the offset cursor for `fetch`.
        const hasMore = rawRows.length > maxRows
        const pageRows = hasMore ? rawRows.slice(0, maxRows) : rawRows
        const rows = decodeRows(pageRows, columns)
        if (hasMore && request.continuable) this.#cursor = { sql: request.sql, columns, offset: offset + rows.length }
        this.#applyManualTransaction(request.sql)
        return { results: [this.#rowsOutcome(request.sql, columns, rows, hasMore)] }
      }
    }

    const [raw, fields] = await this.#invoke(request.sql, values, true, request.signal)
    this.#applyManualTransaction(request.sql)
    if (!Array.isArray(raw)) return { results: [this.#statusOutcome(request.sql, raw)] }
    const columns = columnsFromFields(fields)
    return { results: [this.#rowsOutcome(request.sql, columns, decodeRows(raw as unknown[], columns), false)] }
  }

  async #fetch(request: ContinueRequest): Promise<RowsChunk> {
    this.#assertOpen()
    const cursor = this.#cursor
    if (cursor === undefined) throw new DriverFault('unsupported', 'No paginated read is active on this session; continuation is unavailable.', { driverCode: 'DC_NO_CURSOR' })
    if (request.signal.aborted) { this.#cursor = undefined; throw cancelledFault() }
    const maxRows = intLimit(request.maxRows, 1)
    try {
      const [raw, fields] = await this.#invoke(paginateRead(cursor.sql, maxRows, cursor.offset), undefined, true, request.signal)
      if (!Array.isArray(raw)) throw new DriverFault('protocol', 'The continued read no longer returns rows.', { driverCode: 'DC_CURSOR_INVALID' })
      const columns = columnsFromFields(fields)
      if (columns.length !== cursor.columns.length || columns.some((column, index) => {
        const original = cursor.columns[index]!
        return column.name !== original.name || column.nativeType !== original.nativeType || column.logicalType !== original.logicalType
      })) {
        this.#cursor = undefined
        throw new DriverFault('protocol', 'The columns of the continued read changed; run the query again.', { driverCode: 'DC_CURSOR_COLUMNS_CHANGED' })
      }
      const rawRows = raw as unknown[]
      const hasMore = rawRows.length > maxRows
      const pageRows = hasMore ? rawRows.slice(0, maxRows) : rawRows
      const rows = decodeRows(pageRows, cursor.columns)
      cursor.offset += rows.length
      if (!hasMore) this.#cursor = undefined
      return { rows, hasMore }
    } catch (error) {
      this.#cursor = undefined
      if (request.signal.aborted) throw cancelledFault()
      throw error
    }
  }

  async cancel(reason: 'user' | 'timeout' | 'target-invalidated' | 'shutdown' | 'client-disconnected'): Promise<void> {
    void reason
    if (this.#closed || this.#broken) return
    if (this.#activeQueries === 0) { this.#lastCancelOutcome = 'idle'; return }
    if (this.#cancelConfirmedAtCount === this.#activeQueries) return
    if (this.#cancelPromise !== undefined) { await this.#cancelPromise; return }
    const activeAtStart = this.#activeQueries
    // Snapshot of what this cancel is about: the statement the server is executing right now.
    const attempt = this.#killQuery(activeAtStart, this.#active[0]?.sql)
    this.#cancelPromise = attempt
    try { await attempt } finally { if (this.#cancelPromise === attempt) this.#cancelPromise = undefined }
  }

  /**
   * Cancelling opens a *new* connection, which takes time. Meanwhile the statement this cancel is about may
   * have completed and the (single, serialised) connection may already be executing the next one; a blind
   * `KILL QUERY` would then hit the wrong statement. So the killer connection first asks the server what the
   * target connection is running right now (`information_schema.PROCESSLIST.INFO`) and compares it with the
   * statement snapshot this cancel was taken for. Only a match is killed; anything else means the target
   * already finished and nothing is killed. A resident pre-warmed killer connection would close the window
   * further but is a larger change (pool lifecycle), so this check is the honest minimum.
   */
  async #killQuery(activeAtStart: number, target: string | undefined): Promise<void> {
    const threadId = this.#threadId
    if (!Number.isSafeInteger(threadId) || threadId <= 0) {
      this.#lastCancelOutcome = 'failed'
      this.#invalidateAfterCancelFailure()
      return
    }
    let killer: MysqlConnection | undefined
    try {
      killer = await this.#connectSecondary(undefined)
      const [processRows] = await killer.query('SELECT INFO AS info FROM information_schema.PROCESSLIST WHERE ID = ?', [threadId]) as unknown as [ObjectRow[], unknown]
      const running = textField(processRows[0]?.info)
      if (running === undefined || target === undefined || !sameStatement(running, target)) {
        this.#lastCancelOutcome = 'already-finished'
        return
      }
      await killer.query(`KILL QUERY ${threadId}`)
      this.#lastCancelOutcome = 'killed'
      if (this.#activeQueries >= activeAtStart) this.#cancelConfirmedAtCount = this.#activeQueries
    } catch {
      this.#lastCancelOutcome = 'failed'
      this.#invalidateAfterCancelFailure()
    } finally {
      const secondary = killer
      if (secondary !== undefined) await closeWithGrace(() => secondary.end(), () => secondary.destroy(), 250)
    }
  }

  #invalidateAfterCancelFailure(): void {
    if (this.#closed) return
    this.#broken = true
    try { this.#conn.destroy() } catch { /* the socket may already be gone */ }
  }

  async #connectSecondary(signal: AbortSignal | undefined): Promise<MysqlConnection> {
    const pending = this.#createSecondary({ ...this.#connectionOptions })
    return await raceAbort(pending, signal, {
      abortedError: () => cancelledFault(),
      // A connection that finishes connecting after the caller stopped waiting must not stay open.
      onLate: (settled) => { if (settled.ok) { try { settled.value.destroy() } catch { /* closed */ } } },
    })
  }

  async #withSecondary<T>(signal: AbortSignal | undefined, action: (conn: MysqlConnection) => Promise<T>): Promise<T> {
    if (signal?.aborted === true) throw cancelledFault()
    const conn = await this.#connectSecondary(signal)
    try {
      return await raceAbort(Promise.resolve().then(() => action(conn)), signal, {
        abortedError: () => cancelledFault(),
        onAbort: () => { try { conn.destroy() } catch { /* closed */ } },
      })
    } finally {
      await closeWithGrace(() => conn.end(), () => conn.destroy(), 250)
    }
  }

  async #establishReadOnly(signal?: AbortSignal): Promise<boolean> {
    if (!this.#config.readOnly) return false
    try {
      await this.#command('SET SESSION TRANSACTION READ ONLY', undefined, signal)
      const rows = await this.#rows('SELECT @@session.transaction_read_only AS ro', undefined, signal)
      const ok = rows.length > 0 && Number(rows[0]!.ro) === 1
      this.#readOnlyVerified = ok
      return ok
    } catch {
      this.#readOnlyVerified = false
      return false
    }
  }

  /**
   * Bounds SELECT statements on the server itself from `timeouts.statementMs`, so a statement ends even
   * when the KILL QUERY path is slow (the killer has to dial first). A server without the variable
   * (MariaDB, 5.7 before 5.7.8) or without the privilege keeps the Host's timer as the only bound; the
   * refusal is not a connection problem.
   */
  async #applyStatementTimeout(signal?: AbortSignal): Promise<void> {
    if (this.#profile.statementTimeout !== 'max_execution_time') return
    const ms = this.#config.statementMs
    // max_execution_time is an unsigned 32-bit millisecond value; DML, DDL and calls are not covered by it.
    if (!(ms > 0) || ms > 4_294_967_295) return
    try {
      await this.#command(`SET SESSION max_execution_time = ${ms}`, undefined, signal)
      this.#statementTimeout = 'server'
    } catch (error) {
      if (signal?.aborted === true || isDriverError(error) || isConnectionFatal(error)) throw error
      this.#statementTimeout = 'host'
    }
  }

  async probe(signal: AbortSignal): Promise<ProbeResult> {
    this.#assertOpen()
    const versionRows = await this.#rows('SELECT VERSION() AS version', undefined, signal)
    const serverVersion = String(versionRows[0]?.version ?? '')

    let stringEscapes: ProbeResult['facts']['stringEscapes'] = 'unknown'
    try {
      const rows = await this.#rows('SELECT @@sql_mode AS sql_mode', undefined, signal)
      stringEscapes = stringEscapesFromSqlMode(String(rows[0]?.sql_mode ?? ''))
    } catch (error) {
      if (isConnectionFatal(error)) throw error
    }

    if (this.#config.readOnly && !signal.aborted) await this.#establishReadOnly(signal)
    if (this.#broken) throw new DriverFault('disconnect', 'The MySQL connection is no longer usable.', { driverCode: 'DC_CONNECTION_BROKEN' })
    const readOnlyEnforcement: ProbeResult['facts']['readOnlyEnforcement'] =
      this.#config.readOnly && this.#readOnlyVerified ? 'server' : 'policy-only'

    let estimated: FeatureState = { state: 'supported' }
    if (signal.aborted) {
      estimated = unavailable('probe-failed', 'The probe was cancelled before the estimated plan could be checked.')
    } else {
      try {
        await this.#planText('EXPLAIN FORMAT=JSON SELECT 1', signal)
      } catch (error) {
        if (isConnectionFatal(error)) throw error
        if (signal.aborted) estimated = unavailable('probe-failed', 'The probe was cancelled while checking EXPLAIN.')
        else {
          try {
            await this.#planText('EXPLAIN SELECT 1', signal)
          } catch (plainError) {
            if (isConnectionFatal(plainError)) throw plainError
            estimated = signal.aborted
              ? unavailable('probe-failed', 'The probe was cancelled while checking EXPLAIN.')
              : probeUnavailable(plainError)
          }
        }
      }
    }

    let analyze: FeatureState
    if (signal.aborted) {
      analyze = unavailable('probe-failed', 'The probe was cancelled before EXPLAIN ANALYZE could be checked.')
    } else if (this.#profile.analyzeGate.kind === 'version' && compareVersions(serverVersion, this.#profile.analyzeGate.minimum.join('.')) < 0) {
      analyze = unavailable('version', `EXPLAIN ANALYZE requires MySQL ${this.#profile.analyzeGate.minimum.join('.')} or later.`)
    } else {
      try {
        await this.#planText('EXPLAIN ANALYZE SELECT 1', signal)
        analyze = { state: 'supported' }
      } catch (error) {
        if (isConnectionFatal(error)) throw error
        analyze = signal.aborted
          ? unavailable('probe-failed', 'The probe was cancelled while checking EXPLAIN ANALYZE.')
          : probeUnavailable(error)
      }
    }

    let routines: FeatureState = { state: 'supported' }
    if (signal.aborted) {
      routines = unavailable('probe-failed', 'The probe was cancelled before routines could be checked.')
      this.#routinesAvailable = false
    } else {
      try {
        await this.#rows('SELECT ROUTINE_NAME FROM information_schema.ROUTINES LIMIT 1', undefined, signal)
        this.#routinesAvailable = true
      } catch (error) {
        if (isConnectionFatal(error)) throw error
        this.#routinesAvailable = false
        routines = signal.aborted
          ? unavailable('probe-failed', 'The probe was cancelled while checking routines.')
          : probeUnavailable(error, true)
      }
    }

    // Every declared feature gets an entry; only the three probed ones differ from their declaration.
    const features = deriveFeatureStates({ features: declaredFeatures() }, {
      'catalog.routines': routines, 'planner.estimated': estimated, 'planner.analyze': analyze,
    })
    return { serverVersion, features, facts: { readOnlyEnforcement, stringEscapes, statementTimeout: this.#statementTimeout } }
  }

  #databaseFor(namespace: readonly string[]): string {
    if (namespace.length > 1) throw new DriverFault('protocol', 'MySQL object names have one namespace level: the database.', { driverCode: 'DC_INVALID_NAMESPACE' })
    const candidate = namespace[0]
    const database = typeof candidate === 'string' && candidate !== '' ? candidate : this.#defaultDatabase
    if (database === undefined || database === '') throw new DriverFault('protocol', 'A database namespace is required.', { driverCode: 'DC_INVALID_NAMESPACE' })
    return database
  }

  async #namespaces(signal: AbortSignal): Promise<NamespaceInfo[]> {
    const rows = await this.#rows('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME', undefined, signal)
    return rows.map((row) => {
      const name = String(row.name)
      return this.#defaultDatabase === name ? { path: [name], isDefault: true } : { path: [name] }
    })
  }

  async #objects(namespace: readonly string[], options: CatalogObjectsOptions, signal: AbortSignal): Promise<ObjectInfo[]> {
    const database = this.#databaseFor(namespace)
    const rows = await this.#rows(
      'SELECT TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_ROWS AS rowsEstimate, TABLE_COMMENT AS comment '
      + 'FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
      [database], signal,
    )
    return rows.flatMap((row) => {
      const comment = row.comment === null || row.comment === undefined ? '' : String(row.comment)
      const estimate = row.rowsEstimate === null || row.rowsEstimate === undefined ? undefined : Number(row.rowsEstimate)
      const kind = objectKindOf(String(row.type ?? ''))
      // MySQL's catalog has tables and views only; a `kinds` filter that names neither yields nothing.
      if (options.kinds !== undefined && !options.kinds.includes(kind)) return []
      return [{
        name: String(row.name), kind, schema: database,
        ...(comment === '' ? {} : { comment }),
        ...(estimate !== undefined && Number.isFinite(estimate) && estimate >= 0 ? { rowsEstimate: estimate } : {}),
      }]
    })
  }

  async #describe(ref: ObjectRef, signal: AbortSignal): Promise<ObjectDescription> {
    this.#assertOpen()
    const database = this.#databaseFor(ref.namespace)
    const name = ref.name
    const headRows = await this.#rows(
      'SELECT TABLE_TYPE AS type, TABLE_COMMENT AS comment FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [database, name], signal,
    )
    const head = headRows[0]
    if (head === undefined) {
      throw new DriverFault('not-found', `Table "${name}" was not found in database "${database}", or the account cannot see it.`, { driverCode: 'DC_OBJECT_NOT_FOUND' })
    }
    const kind = objectKindOf(String(head.type ?? ''))
    const columnRows = await this.#rows(
      'SELECT COLUMN_NAME AS name, IS_NULLABLE AS nullable, COLUMN_TYPE AS columnType, DATA_TYPE AS dataType, EXTRA AS extra '
      + 'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
      [database, name], signal,
    )
    const columns: ColumnMetadata[] = columnRows.map((row, ordinal) => {
      const dataType = String(row.dataType ?? '').toLowerCase()
      const columnType = String(row.columnType ?? dataType)
      const extra = String(row.extra ?? '')
      const generated = isGeneratedExtra(extra)
      const logicalType = logicalTypeForDataType(dataType, columnType)
      return {
        name: String(row.name),
        ordinal,
        nativeType: columnType,
        logicalType,
        nullable: String(row.nullable ?? '').toUpperCase() === 'YES',
        editable: !generated && logicalType !== 'unknown',
        generated,
        identity: /auto_increment/i.test(extra),
      }
    })

    const indexBase = 'SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS columnName, '
      + 'INDEX_TYPE AS indexType, SUB_PART AS subPart'
    const indexTail = ' FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX'
    let indexRows: ObjectRow[]
    try {
      indexRows = await this.#rows(`${indexBase}, EXPRESSION AS expression${indexTail}`, [database, name], signal)
    } catch (error) {
      if (errorCode(error) !== 'ER_BAD_FIELD_ERROR' && errorCode(error) !== 'ER_BAD_TABLE_ERROR' && errorCode(error) !== 'ER_NO_SUCH_TABLE') throw error
      indexRows = await this.#rows(`${indexBase}${indexTail}`, [database, name], signal)
    }
    const indexes = foldIndexes(indexRows)

    const foreignRows = await this.#rows(
      'SELECT CONSTRAINT_NAME AS name, COLUMN_NAME AS columnName, ORDINAL_POSITION AS ordinal, REFERENCED_TABLE_SCHEMA AS refSchema, '
      + 'REFERENCED_TABLE_NAME AS refTable, REFERENCED_COLUMN_NAME AS refColumn FROM information_schema.KEY_COLUMN_USAGE '
      + 'WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION',
      [database, name], signal,
    )
    const foreignKeys = foldForeignKeys(foreignRows)
    const { rowIdentity, rowIdentityCandidates } = deriveRowIdentity(indexes, columns)
    const comment = kind === 'table' ? textField(head.comment) : undefined
    return {
      ref: { namespace: [database], name, kind },
      kind, columns, indexes, foreignKeys, rowIdentity,
      ...(rowIdentityCandidates.length === 0 ? {} : { rowIdentityCandidates }),
      // CHECK constraints (8.0.16+ CHECK_CONSTRAINTS) and triggers are not read yet; empty when none or unqueried.
      checkConstraints: [], triggers: [],
      ...(comment === undefined ? {} : { comment }),
    }
  }

  async #ddl(ref: ObjectRef, signal: AbortSignal): Promise<string> {
    const database = this.#databaseFor(ref.namespace)
    const typeRows = await this.#rows(
      'SELECT TABLE_TYPE AS type FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [database, ref.name], signal,
    )
    if (typeRows[0] === undefined) {
      throw new DriverFault('not-found', `Table "${ref.name}" was not found in database "${database}", or the account cannot see it.`, { driverCode: 'DC_OBJECT_NOT_FOUND' })
    }
    const view = ref.kind === 'view' || String(typeRows[0]!.type ?? '').toUpperCase().includes('VIEW')
    const rows = await this.#rows(
      `SHOW CREATE ${view ? 'VIEW' : 'TABLE'} ${quoteIdentifier(database)}.${quoteIdentifier(ref.name)}`, undefined, signal,
    )
    const ddl = pickCreateSql(rows[0])
    if (ddl === undefined) throw new DriverFault('unsupported', `The server returned no DDL for "${ref.name}".`, { driverCode: 'DC_DDL_UNAVAILABLE' })
    return ddl
  }

  async #routines(namespace: readonly string[], options: CatalogRoutinesOptions, signal: AbortSignal): Promise<RoutineInfo[]> {
    const database = this.#databaseFor(namespace)
    const rows = await this.#rows(
      'SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_TYPE, ROUTINE_NAME',
      [database], signal,
    )
    return rows.flatMap((row): RoutineInfo[] => {
      const kind: RoutineKind = String(row.type ?? '').toUpperCase() === 'PROCEDURE' ? 'procedure' : 'function'
      // MySQL has procedures and functions only; packages are refused by the filter, never invented.
      if (options.kinds !== undefined && !options.kinds.includes(kind)) return []
      return [{ namespace: [database], name: String(row.name), kind }]
    })
  }

  async #routineSource(ref: ObjectRef, signal: AbortSignal): Promise<RoutineSource> {
    const database = this.#databaseFor(ref.namespace)
    let kind: 'procedure' | 'function' | undefined = ref.kind === 'procedure' || ref.kind === 'function' ? ref.kind : undefined
    if (kind === undefined) {
      const rows = await this.#rows(
        'SELECT ROUTINE_TYPE AS type FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_NAME = ?',
        [database, ref.name], signal,
      )
      const type = String(rows[0]?.type ?? '').toUpperCase()
      if (type === 'PROCEDURE') kind = 'procedure'
      else if (type === 'FUNCTION') kind = 'function'
      else throw new DriverFault('unknown', `Routine "${ref.name}" was not found in database "${database}".`, { driverCode: 'DC_ROUTINE_NOT_FOUND' })
    }
    const rows = await this.#rows(
      `SHOW CREATE ${kind.toUpperCase()} ${quoteIdentifier(database)}.${quoteIdentifier(ref.name)}`, undefined, signal,
    )
    const source = pickRoutineSource(rows[0])
    if (source === undefined) {
      throw new DriverFault('permission', `The server returned no source for ${kind} "${ref.name}". The account needs SHOW_ROUTINE (or SELECT on mysql.proc).`, { driverCode: 'DC_ROUTINE_SOURCE_UNAVAILABLE' })
    }
    return { ref: { namespace: [database], name: ref.name, kind }, source }
  }

  async #search(text: string, namespace: readonly string[] | undefined, limit: number, options: CatalogObjectsOptions, signal: AbortSignal): Promise<ObjectInfo[]> {
    this.#assertOpen()
    const max = intLimit(limit, 0)
    if (max === 0) return []
    const kinds = options.kinds
    const pattern = likePattern(text)
    const database = namespace !== undefined && namespace.length > 0 ? this.#databaseFor(namespace) : undefined
    const predicate = (column: string): { sql: string; values: unknown[] } => database === undefined
      ? { sql: `${column} NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')`, values: [] }
      : { sql: `${column} = ?`, values: [database] }
    const tableFilter = predicate('TABLE_SCHEMA')
    const routineFilter = predicate('ROUTINE_SCHEMA')
    const tableSql = `SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME AS name, IF(TABLE_TYPE = 'VIEW', 'view', 'table') AS kind `
      + `FROM information_schema.TABLES WHERE ${tableFilter.sql} AND TABLE_NAME LIKE ? ESCAPE '!'`
    const tableValues = [...tableFilter.values, pattern]
    const routineSql = `SELECT ROUTINE_SCHEMA AS schemaName, ROUTINE_NAME AS name, IF(ROUTINE_TYPE = 'PROCEDURE', 'procedure', 'function') AS kind `
      + `FROM information_schema.ROUTINES WHERE ${routineFilter.sql} AND ROUTINE_NAME LIKE ? ESCAPE '!'`
    const routineValues = [...routineFilter.values, pattern]
    const run = async (withRoutines: boolean): Promise<ObjectRow[]> => {
      const sql = withRoutines
        ? `${tableSql} UNION ALL ${routineSql} ORDER BY name, schemaName LIMIT ?`
        : `${tableSql} ORDER BY name, schemaName LIMIT ?`
      const values = withRoutines ? [...tableValues, ...routineValues, max] : [...tableValues, max]
      return await this.#rows(sql, values, signal)
    }
    // Routines are only worth asking for when the filter admits them.
    const routinesWanted = kinds === undefined || kinds.includes('procedure') || kinds.includes('function')
    const includeRoutines = routinesWanted && this.#routinesAvailable !== false
    let rows: ObjectRow[]
    try {
      rows = await run(includeRoutines)
    } catch (error) {
      if (!includeRoutines || signal.aborted || isConnectionFatal(error) || !isIntrospectionUnavailable(error)) throw error
      this.#routinesAvailable = false
      rows = await run(false)
    }
    return rows.flatMap((row) => {
      const kind = searchKindOf(String(row.kind ?? ''))
      if (kinds !== undefined && !kinds.includes(kind)) return []
      return [{ name: String(row.name), kind, schema: String(row.schemaName ?? '') }]
    })
  }

  async #planText(sql: string, signal: AbortSignal): Promise<string> {
    const [result] = await this.#invoke(sql, undefined, false, signal)
    if (!Array.isArray(result)) return ''
    const lines: string[] = []
    for (const row of result as ObjectRow[]) {
      const first = Object.values(row).find((value) => value !== null && value !== undefined)
      if (first === undefined) continue
      lines.push(typeof first === 'string' ? first : Buffer.isBuffer(first) ? first.toString('utf8') : String(first))
    }
    return lines.join('\n')
  }

  /**
   * `EXPLAIN [FORMAT=JSON]` for the estimated plan and `EXPLAIN ANALYZE` for the measured one. MySQL has no
   * EXPLAIN with binds and no planner flags, so `params`, `verbose`, `buffers`, `costs` and `timeoutMs` are
   * not honoured here; the statement is explained as written.
   */
  async #explain(sql: string, options: ExplainOptions): Promise<PlanOutcome> {
    this.#assertOpen()
    void options.params
    void options.verbose
    void options.buffers
    void options.costs
    void options.timeoutMs
    const signal = options.signal
    if (options.analyze) {
      const text = await this.#planText(`EXPLAIN ANALYZE ${sql}`, signal)
      return planOutcomeFromAnalyzeText(text)
    }
    try {
      return planOutcomeFromText(await this.#planText(`EXPLAIN FORMAT=JSON ${sql}`, signal))
    } catch (error) {
      if (signal.aborted || isConnectionFatal(error) || !isExplainFormatUnsupported(error)) throw error
      return { format: 'text', text: await this.#planText(`EXPLAIN ${sql}`, signal) }
    }
  }

  async #listSessions(signal: AbortSignal): Promise<ServerSession[]> {
    const rows = await this.#rows(
      'SELECT ID AS id, USER AS user, HOST AS host, DB AS db, COMMAND AS command, TIME AS time, STATE AS state, INFO AS info '
      + 'FROM information_schema.PROCESSLIST ORDER BY TIME DESC', undefined, signal,
    )
    return rows.map((row) => {
      const numericId = numberOf(row.id)
      const id: string | number = numericId !== undefined && Number.isSafeInteger(numericId) ? numericId : String(row.id ?? '')
      return {
        id,
        user: String(row.user ?? ''),
        host: String(row.host ?? ''),
        namespace: row.db === null || row.db === undefined ? null : String(row.db),
        command: String(row.command ?? ''),
        state: row.state === null || row.state === undefined ? null : String(row.state),
        elapsedSeconds: numberOf(row.time) ?? 0,
        statement: row.info === null || row.info === undefined ? null : String(row.info),
        ...(id === this.#threadId ? { self: true } : {}),
      }
    })
  }

  /**
   * `terminate` ends the session from a second connection (`KILL <id>` is `KILL CONNECTION`). `cancel`
   * (`KILL QUERY`) is not offered through session administration yet and refuses as `unsupported` with the
   * feature id; statement-level `cancel()` has its own, statement-verified path.
   */
  async #killSession(id: string | number, options: SessionKillOptions, signal: AbortSignal): Promise<void> {
    if (options.mode !== 'terminate') {
      throw new DriverFault('unsupported', `MySQL session administration cannot "${options.mode}" a session; only "terminate" is available.`, { featureId: 'session.kill' })
    }
    this.#assertOpen()
    const numericId = typeof id === 'number' ? id : (/^\d+$/.test(id.trim()) ? Number(id.trim()) : NaN)
    if (!Number.isSafeInteger(numericId) || numericId <= 0) {
      throw new DriverFault('protocol', 'A session id must be a positive integer.', { driverCode: 'DC_INVALID_SESSION_ID' })
    }
    if (numericId === this.#threadId) {
      throw new DriverFault('permission', 'The workbench cannot kill its own session through session administration.', { driverCode: 'DC_SELF_KILL' })
    }
    await this.#withSecondary(signal, async (conn) => { await conn.query(`KILL ${numericId}`) })
  }

  async close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closed = true
    this.#cursor = undefined
    this.#closePromise = (async () => {
      if (this.#broken || this.#activeQueries > 0) { this.#conn.destroy(); return }
      // A graceful end is preferred; a backend that does not answer it is dropped after the grace period.
      await closeWithGrace(
        () => this.#conn.end().catch((error: unknown) => { this.#conn.destroy(); throw error }),
        () => this.#conn.destroy(), 800,
      )
    })()
    return this.#closePromise
  }
}
