/**
 * One MySQL-family DriverSession: bounded execution, offset continuation, multi-result `CALL` with OUT
 * parameters, warnings, protocol-backed transaction status, savepoints, cancel and the feature facets.
 */
import mysql from 'mysql2/promise'
import type { Connection as MysqlConnection, ConnectionOptions } from 'mysql2/promise'
import type {
  CellValue, ColumnMetadata, ContinueRequest, Diagnostic, FeatureState, ForeignKeyInfo, IndexColumn, IndexInfo, IsolationLevel,
  NamespaceInfo, ObjectDescription, ObjectInfo, ObjectKind, ObjectRef, PlanOutcome, ProbeResult, ResultSet, RoutineKind,
  RowsChunk, RoutineInfo, RoutineSource, RowIdentity, ServerSession, StatementOutcome, TransactionStatus, UniqueKeyCandidate,
} from '@dsh-data-center/driver-sdk/wire'
import type {
  CatalogFacet, CatalogObjectsOptions, CatalogRoutinesOptions, ContinuationFacet, DialectRuntime, DriverSessionFacets, EditFacet,
  ExplainOptions, ExecuteRequest, PlannerFacet, SessionAdminFacet, SessionKillOptions, TransactionBeginOptions, TransactionFacet,
} from '@dsh-data-center/driver-sdk/runtime'
import { closeWithGrace, compareVersions, deriveFeatureStates, deriveRowIdentity, groupRows, raceAbort, sameStatement } from '@dsh-data-center/driver-sdk/runtime'
import { catalogColumnBounds, columnsFromFields, decodeRows, isGeneratedExtra, logicalTypeForDataType, outParamColumns, valueCodec, type FieldLike } from './codec.ts'
import { buildEditWith, dialectForSqlMode, dialectRuntime, quoteIdentifier } from './dialect.ts'
import {
  DriverFault, cancelledFault, classifyMysqlError, errorCode, errorMessage, isConnectionFatal, isDriverError,
  isIntrospectionUnavailable, isUnsupportedPreparedError, isWrapRefusal,
} from './errors.ts'
import type { MysqlConnectConfig } from './config.ts'
import { declaredFeatures } from './manifest.ts'
import type { MysqlProductProfile } from './profiles.ts'
import {
  isolationFromSetTransaction, isolationLevelOfMysql, isPaginateCandidate, isTruthyFlag, leadingKeyword, mysqlTransactionEffect,
  paginateRead, placeholderPositions, setsSqlMode, stringEscapesFromSqlMode, type StringEscapes,
} from './sql.ts'
import { analyzeOutcome, planOutcomeFromLegacyTable, planOutcomeFromText } from './planner.ts'

export { stringEscapesFromSqlMode }

type ObjectRow = Record<string, unknown>
type RawFields = readonly FieldLike[] | undefined
type RawResult = readonly [unknown, RawFields]

interface CursorState {
  readonly sql: string
  readonly columns: readonly ColumnMetadata[]
  /** Number of rows already handed to the caller; the next page starts here. */
  offset: number
}

/**
 * One result set of a multi-result statement whose rows mysql2 already delivered in full: the first page
 * went out with `execute()`, the rest is served page by page from memory (the statement is never re-run).
 */
interface BufferedSet {
  readonly columns: readonly ColumnMetadata[]
  readonly rows: readonly (readonly CellValue[])[]
  /** Index of the first row not yet handed out. */
  position: number
  readonly pageSize: number
}

interface HeaderLike { readonly affectedRows?: unknown; readonly insertId?: unknown; readonly changedRows?: unknown; readonly warningStatus?: unknown; readonly fieldCount?: unknown }

/** `mysql2` keeps the server's status flags on the raw connection and updates them on every OK / EOF packet. */
const SERVER_STATUS_IN_TRANS = 1
const OUT_VAR_PREFIX = 'dc_out_'
/** Warning levels as `SHOW WARNINGS` spells them; the SDK has no `error` level, so server errors surface as warnings. */
const WARNING_LEVELS: Readonly<Record<string, Diagnostic['level']>> = { Note: 'info', Warning: 'warning', Error: 'warning' }

function plainRecord(value: unknown): ObjectRow | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as ObjectRow : undefined
}

function textField(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value)
  return text === '' ? undefined : text
}

/** A column of an object row by its name as the server spells it (`SHOW WARNINGS` uses `Level` / `Code` / `Message`). */
function fieldOf(row: ObjectRow, name: string): string | undefined {
  return textField(row[name] ?? row[name.toLowerCase()] ?? row[name.toUpperCase()])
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

/** The leading keyword of a statement, upper-cased, as the synthesised server command tag. */
function commandTagOf(sql: string): string {
  return leadingKeyword(sql) ?? 'SELECT'
}

/** A savepoint name as an unquoted identifier (ASCII letters, digits, `_`, `$`; starting with a letter, `_` or `$`; 1–64 characters), then back-quoted. */
function savepointIdentifier(name: string): string {
  if (typeof name !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name)) {
    throw new DriverFault('protocol', `A savepoint name must be 1–64 characters of letters, digits, "_" or "$" and start with a letter, "_" or "$"; got ${JSON.stringify(name)}.`, { driverCode: 'DC_SAVEPOINT_NAME' })
  }
  return quoteIdentifier(name)
}

/** `SET TRANSACTION ISOLATION LEVEL` spellings of the canonical isolation levels MySQL supports. */
const ISOLATION_SQL: Readonly<Partial<Record<IsolationLevel, string>>> = Object.freeze({
  'read-uncommitted': 'READ UNCOMMITTED',
  'read-committed': 'READ COMMITTED',
  'repeatable-read': 'REPEATABLE READ',
  'serializable': 'SERIALIZABLE',
})

/** `information_schema.STATISTICS` rows → indexes; `SEQ_IN_INDEX` is the column position (1-based), `COLLATION` the sort order. */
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
      if (column === undefined) return
      // `A` / `D` is the server's sort order; HASH indexes and expression-only entries carry none, so `direction` stays absent.
      const collation = textField(row.collation)?.toUpperCase()
      const direction = collation === 'A' ? 'asc' : collation === 'D' ? 'desc' : undefined
      columns.push({ name: column, position: numberOf(row.seq) ?? index + 1, ...(direction === undefined ? {} : { direction }) })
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

/** Referential actions are reported as the server spells them, except the default `NO ACTION`, which is omitted. */
function referentialAction(rule: string | undefined): string | undefined {
  if (rule === undefined) return undefined
  const upper = rule.toUpperCase()
  return upper === 'NO ACTION' ? undefined : upper
}

export function foldForeignKeys(rows: readonly ObjectRow[], rules: ReadonlyMap<string, { readonly onDelete?: string; readonly onUpdate?: string }> = new Map()): ForeignKeyInfo[] {
  const keys: ForeignKeyInfo[] = []
  for (const [name, parts] of groupRows(rows, (row) => String(row.name ?? ''))) {
    const schema = textField(parts[0]?.refSchema)
    const onDelete = referentialAction(rules.get(name)?.onDelete)
    const onUpdate = referentialAction(rules.get(name)?.onUpdate)
    keys.push({
      name,
      columns: parts.flatMap((row) => textField(row.columnName) ?? []),
      references: {
        namespace: schema === undefined ? [] : [schema], table: String(parts[0]?.refTable ?? ''),
        columns: parts.flatMap((row) => textField(row.refColumn) ?? []),
      },
      ...(onDelete === undefined ? {} : { onDelete }),
      ...(onUpdate === undefined ? {} : { onUpdate }),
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
    case 'trigger': return 'trigger'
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

/** `ref.name` as `name` or `name(signature)`: the identifier and, when given, the argument-type list. */
export function parseRoutineRef(name: string): { readonly name: string; readonly signature?: string } {
  const match = /^([\p{L}_][\p{L}\p{N}_$]*?)\s*(?:\((.*)\))?$/su.exec(name.trim())
  if (match === null) return { name: name.trim() }
  const signature = match[2]
  return { name: match[1]!, ...(signature === undefined ? {} : { signature }) }
}

/** A signature (`(int, VARCHAR(10))` or `int, varchar(10)`) in a form two spellings of the same types share: lower-case, no blanks around commas and parentheses, no back-ticks, no outer parentheses. */
export function normalizeSignature(signature: string): string {
  const body = signature.trim().replace(/^\((.*)\)$/s, '$1')
  return body.split(',').map((part) => part.trim().toLowerCase().replace(/`/g, '').replace(/\s+/g, ' ').replace(/\s*\(\s*/g, '(').replace(/\s*\)\s*/g, ')').replace(/\s*,\s*/g, ',')).filter((part) => part !== '').join(',')
}

/** `information_schema.PARAMETERS` rows of one routine → `(int, varchar(10))`; the function's return value (ordinal 0) is not an argument. */
export function signatureOfParameters(rows: readonly ObjectRow[]): string | undefined {
  const types = rows
    .filter((row) => numberOf(row.ordinal) !== 0)
    .sort((a, b) => (numberOf(a.ordinal) ?? 0) - (numberOf(b.ordinal) ?? 0))
    .map((row) => normalizeSignature(textField(row.dtd) ?? ''))
    .filter((type) => type !== '')
  return types.length === 0 ? undefined : `(${types.join(', ')})`
}

export interface MysqlSessionDeps {
  /** Test seam: replaces `mysql.createConnection` for the secondary (cancel / session-kill) connections. */
  readonly createSecondary?: (options: ConnectionOptions) => Promise<MysqlConnection>
  /** How the connection was established, for `probe().facts.tls`: `plaintext-fallback` after a `prefer` handshake downgrade. */
  readonly tls?: 'tls' | 'plaintext-fallback'
}

export type CancelOutcome = 'idle' | 'killed' | 'already-finished' | 'failed'

export class MysqlSession {
  readonly #conn: MysqlConnection
  readonly #config: MysqlConnectConfig
  readonly #profile: MysqlProductProfile
  readonly #connectionOptions: ConnectionOptions
  readonly #threadId: number
  readonly #defaultDatabase: string | undefined
  readonly #tls: 'tls' | 'plaintext-fallback' | undefined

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
  /** Later result sets of a multi-result statement that still have unserved rows; the head is the one `fetch()` serves. */
  #pendingSets: BufferedSet[] = []
  /** The buffered set whose rows were handed out last; `next()` abandons its remainder. */
  #servedSet: BufferedSet | undefined
  #manualInTransaction = false
  #inTransactionProbe: 'unknown' | 'server' | 'unavailable' = 'unknown'
  #readOnlyVerified = false
  #statementTimeout: 'server' | 'host' = 'host'
  #routinesAvailable: boolean | undefined
  readonly #createSecondary: (options: ConnectionOptions) => Promise<MysqlConnection>
  /** The session's `sql_mode` as last read; `undefined` until then (the default backslash dialect applies). */
  #sqlMode: string | undefined
  #dialect: DialectRuntime = dialectRuntime
  /** Local facts behind `status().isolation`: the session default, a level set for the next transaction only, and the open transaction's level. */
  #sessionIsolation: IsolationLevel | undefined
  #nextIsolation: IsolationLevel | undefined
  #txIsolation: IsolationLevel | undefined

  readonly continuation: ContinuationFacet
  readonly transaction: TransactionFacet
  readonly catalog: CatalogFacet
  readonly planner: PlannerFacet
  readonly sessions: SessionAdminFacet
  readonly edit: EditFacet
  readonly facets: DriverSessionFacets

  constructor(conn: MysqlConnection, config: MysqlConnectConfig, profile: MysqlProductProfile, connectionOptions: ConnectionOptions, deps: MysqlSessionDeps = {}) {
    this.#conn = conn
    this.#config = config
    this.#profile = profile
    this.#connectionOptions = connectionOptions
    this.#tls = deps.tls ?? (config.tls === 'disabled' ? undefined : 'tls')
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
      next: async (): Promise<ResultSet | undefined> => this.#nextSet(),
      close: async (): Promise<void> => { this.#clearContinuation() },
    }
    this.transaction = {
      begin: async (signal: AbortSignal, options?: TransactionBeginOptions): Promise<void> => {
        await this.#begin(signal, options)
      },
      commit: async (signal: AbortSignal): Promise<{ readonly commandTag: 'COMMIT' | 'ROLLBACK' }> => {
        await this.#command('COMMIT', undefined, signal)
        this.#manualInTransaction = false
        this.#txIsolation = undefined
        return { commandTag: 'COMMIT' as const }
      },
      rollback: async (signal: AbortSignal): Promise<void> => {
        await this.#command('ROLLBACK', undefined, signal)
        this.#manualInTransaction = false
        this.#txIsolation = undefined
      },
      status: async (): Promise<TransactionStatus> => this.#transactionStatus(),
      savepoint: async (name: string, signal: AbortSignal): Promise<void> => {
        await this.#command(`SAVEPOINT ${savepointIdentifier(name)}`, undefined, signal)
      },
      rollbackTo: async (name: string, signal: AbortSignal): Promise<void> => {
        await this.#command(`ROLLBACK TO SAVEPOINT ${savepointIdentifier(name)}`, undefined, signal)
      },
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
      build: async (request) => buildEditWith(this.#escapes)(request),
    }
    this.facets = {
      continuation: this.continuation, transaction: this.transaction, catalog: this.catalog,
      planner: this.planner, sessions: this.sessions, edit: this.edit,
    }
  }

  /** Session-bound dialect: literal escaping follows the `sql_mode` the session last read. */
  get dialect(): DialectRuntime { return this.#dialect }

  /** The string escaping the session's `sql_mode` allows; the default until the mode was read. */
  get #escapes(): StringEscapes { return this.#sqlMode === undefined ? 'backslash' : stringEscapesFromSqlMode(this.#sqlMode) }

  async initialize(signal: AbortSignal): Promise<void> {
    await this.#loadSqlMode(signal)
    if (this.#config.readOnly) await this.#establishReadOnly(signal)
    await this.#applyStatementTimeout(signal)
    await this.#loadSessionIsolation(signal)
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

  /**
   * A statement through the prepared-statement protocol (the binary protocol keeps exact types). `SHOW …` is
   * not preparable on the server ("not supported in the prepared statement protocol yet"), so those go over
   * the text protocol at once; a refusal of any other statement falls back to it the same way.
   */
  async #invoke(sql: string, values: readonly unknown[] | undefined, rowsAsArray: boolean, signal?: AbortSignal): Promise<RawResult> {
    this.#assertOpen()
    if (signal?.aborted === true) throw cancelledFault()
    const params = values !== undefined && values.length > 0 ? values : undefined
    if (leadingKeyword(sql) === 'SHOW' && params === undefined) {
      return await this.#track(sql, async () => await (this.#conn.query({ sql, rowsAsArray } as never) as unknown as Promise<RawResult>), signal)
    }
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

  /** The text protocol: values are escaped client-side (mysql2 honours `NO_BACKSLASH_ESCAPES`) and a `CALL` returns every result set at once. */
  async #queryText(sql: string, values: readonly unknown[] | undefined, signal?: AbortSignal): Promise<RawResult> {
    this.#assertOpen()
    if (signal?.aborted === true) throw cancelledFault()
    const params = values !== undefined && values.length > 0 ? values : undefined
    return await this.#track(sql, async () => {
      const options: Record<string, unknown> = { sql, rowsAsArray: true }
      if (params !== undefined) options.values = params
      return await (this.#conn.query(options as never) as unknown as Promise<RawResult>)
    }, signal)
  }

  async #rows(sql: string, values?: readonly unknown[], signal?: AbortSignal): Promise<ObjectRow[]> {
    const [result] = await this.#invoke(sql, values, false, signal)
    if (!Array.isArray(result)) return []
    return result as ObjectRow[]
  }

  async #command(sql: string, values?: readonly unknown[], signal?: AbortSignal): Promise<void> {
    await this.#invoke(sql, values, false, signal)
  }

  /* -------------------------------------------------------------------------- */
  /* Session state: sql_mode and transaction facts                              */
  /* -------------------------------------------------------------------------- */

  /** Reads `@@sql_mode` and rebuilds the dialect from it; a refusal that is not fatal keeps the previous mode. */
  async #loadSqlMode(signal?: AbortSignal): Promise<void> {
    try {
      const rows = await this.#rows('SELECT @@sql_mode AS sql_mode', undefined, signal)
      const mode = String(rows[0]?.sql_mode ?? '')
      this.#sqlMode = mode
      this.#dialect = dialectForSqlMode(mode)
    } catch (error) {
      if (aborted(signal) || isConnectionFatal(error)) throw error
    }
  }

  /** The session's default isolation level (`@@transaction_isolation`, `@@tx_isolation` before 5.7.20); best effort. */
  async #loadSessionIsolation(signal?: AbortSignal): Promise<void> {
    for (const name of ['transaction_isolation', 'tx_isolation']) {
      try {
        const rows = await this.#rows(`SELECT @@${name} AS v`, undefined, signal)
        this.#sessionIsolation = isolationLevelOfMysql(String(rows[0]?.v ?? ''))
        return
      } catch (error) {
        if (aborted(signal) || isConnectionFatal(error)) return
      }
    }
  }

  /** Mirrors the transaction effect of a statement the user ran through `execute()` (isolation facts; the open flag comes from the protocol). */
  #afterStatement(sql: string): Promise<void> {
    const effect = mysqlTransactionEffect(sql)
    if (effect === 'begin') {
      this.#manualInTransaction = true
      this.#txIsolation = this.#nextIsolation ?? this.#sessionIsolation
      this.#nextIsolation = undefined
    } else if (effect === 'end') {
      this.#manualInTransaction = false
      this.#txIsolation = undefined
      this.#nextIsolation = undefined
    }
    const isolation = isolationFromSetTransaction(sql)
    if (isolation?.scope === 'next') this.#nextIsolation = isolation.level
    else if (isolation !== undefined) this.#sessionIsolation = isolation.level
    if (setsSqlMode(sql)) return this.#loadSqlMode()
    return Promise.resolve()
  }

  /** The protocol's own flag (`SERVER_STATUS_IN_TRANS`), maintained by mysql2 on every OK / EOF packet; `undefined` when the library does not expose it. */
  #serverInTransaction(): boolean | undefined {
    const raw = (this.#conn as unknown as { connection?: { serverStatus?: unknown } }).connection
    const status = raw?.serverStatus
    return typeof status === 'number' && Number.isFinite(status) ? (status & SERVER_STATUS_IN_TRANS) !== 0 : undefined
  }

  async #transactionStatus(): Promise<TransactionStatus> {
    this.#assertOpen()
    const open = this.#serverInTransaction() ?? await this.#readInTransaction()
    if (!open) {
      this.#txIsolation = undefined
      return { open: false, aborted: false }
    }
    return { open: true, aborted: false, ...(this.#txIsolation === undefined ? {} : { isolation: this.#txIsolation }) }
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
    this.#txIsolation = isolation ?? this.#nextIsolation ?? this.#sessionIsolation
    this.#nextIsolation = undefined
  }

  /** A statement without a result set: the synthesised command tag and the server's counters. */
  #statusOutcome(sql: string, result: unknown, warnings: readonly Diagnostic[] = []): ResultSet {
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
      warnings: [...warnings],
    }
  }

  /** A read's page. `hasMore` is the data fact that the server has unfetched rows (the cursor is a separate, continuable-only concern). */
  #rowsOutcome(sql: string, columns: readonly ColumnMetadata[], rows: readonly (readonly CellValue[])[], hasMore: boolean, warnings: readonly Diagnostic[] = []): ResultSet {
    return { kind: 'rows', columns, rows, hasMore, commandTag: commandTagOf(sql), warnings: [...warnings] }
  }

  /**
   * `SHOW WARNINGS` after a statement. The OK packet of a status result carries the warning count, so the
   * round trip is made only when it is non-zero; a rows result's EOF count is not exposed by mysql2, so there
   * the warnings are always asked for. `SHOW WARNINGS` never clears the message list, and a statement that reads
   * no table (`SELECT 1`, `SELECT @v`) does not clear it either, so after a non-empty answer the list is reset
   * with a side-effect-free `DO 0`: the next statement cannot inherit these messages. A failure of either
   * follow-up is not fatal: the result is delivered without warnings.
   */
  async #warnings(gate: 'always' | number, signal?: AbortSignal): Promise<Diagnostic[]> {
    if (gate !== 'always' && !(gate > 0)) return []
    try {
      const rows = await this.#rows('SHOW WARNINGS', undefined, signal)
      const diagnostics: Diagnostic[] = []
      for (const row of rows) {
        const level = fieldOf(row, 'Level')?.replace(/_/g, ' ') ?? ''
        const message = fieldOf(row, 'Message')
        if (message === undefined) continue
        const code = numberOf(fieldOf(row, 'Code'))
        diagnostics.push({ level: WARNING_LEVELS[level] ?? 'warning', ...(code === undefined ? {} : { code: String(code) }), message })
      }
      if (diagnostics.length > 0) await this.#command('DO 0', undefined, signal).catch(() => undefined)
      return diagnostics
    } catch {
      return []
    }
  }

  /**
   * Asks the server while it exposes `@@session.in_transaction` (MySQL 5.7+, MariaDB and OceanBase-MySQL do;
   * a proxy or an older server answers "unknown system variable", after which this session relies on the
   * manual mirror that `execute()` maintains for good). Only reached when the protocol status flags are
   * not exposed by the library.
   */
  async #readInTransaction(): Promise<boolean> {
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

  /* -------------------------------------------------------------------------- */
  /* Execution                                                                  */
  /* -------------------------------------------------------------------------- */

  #clearContinuation(): void {
    this.#cursor = undefined
    this.#pendingSets = []
    this.#servedSet = undefined
  }

  async execute(request: ExecuteRequest): Promise<StatementOutcome> {
    this.#assertOpen()
    if (request.signal.aborted) throw cancelledFault()
    this.#clearContinuation()
    const maxRows = intLimit(request.maxRows, 0)
    const offset = intLimit(request.offset, 0)
    const params = request.params !== undefined && request.params.length > 0 ? request.params : undefined
    const modes = request.paramModes
    if (leadingKeyword(request.sql) === 'CALL' || (modes !== undefined && modes.some((mode) => mode !== 'in'))) {
      return await this.#executeCall(request, params, maxRows)
    }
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
          await this.#afterStatement(request.sql)
          return { results: [this.#statusOutcome(request.sql, raw, await this.#warnings(numberOf((raw as HeaderLike).warningStatus) ?? 0, request.signal))] }
        }
        const columns = columnsFromFields(fields)
        const rawRows = raw as unknown[]
        // The LIMIT+1 probe: a row beyond the page means the server still has rows. `hasMore` reports that
        // data fact whatever the caller asked for; only a continuable run keeps the offset cursor for `fetch`.
        const hasMore = rawRows.length > maxRows
        const pageRows = hasMore ? rawRows.slice(0, maxRows) : rawRows
        const rows = decodeRows(pageRows, columns)
        if (hasMore && request.continuable) this.#cursor = { sql: request.sql, columns, offset: offset + rows.length }
        await this.#afterStatement(request.sql)
        return { results: [this.#rowsOutcome(request.sql, columns, rows, hasMore, await this.#warnings('always', request.signal))] }
      }
    }

    const [raw, fields] = await this.#invoke(request.sql, values, true, request.signal)
    await this.#afterStatement(request.sql)
    if (!Array.isArray(raw)) {
      return { results: [this.#statusOutcome(request.sql, raw, await this.#warnings(numberOf((raw as HeaderLike).warningStatus) ?? 0, request.signal))] }
    }
    const columns = columnsFromFields(fields)
    const rows = decodeRows(raw as unknown[], columns)
    return { results: [this.#rowsOutcome(request.sql, columns, rows, false, await this.#warnings('always', request.signal))] }
  }

  /**
   * `CALL p(?, …)` over the text protocol: mysql2 hands back every result set of the procedure at once (a
   * `rows` array per set, an OK packet for the call itself), so each set's first page goes out in `results`
   * and the rows beyond it are buffered for `fetch()` / `next()` — the procedure is never run a second time.
   * `paramModes` `out` / `inout` parameters become session user variables (`CALL p(?, @dc_out_1)`): an `inout`
   * value is assigned first, `out` variables start NULL, and after the call `SELECT @dc_out_1 AS p2 …` yields
   * `outParams` by position among the out / inout parameters (`p1`, `p2`…).
   */
  async #executeCall(request: ExecuteRequest, params: readonly CellValue[] | undefined, maxRows: number): Promise<StatementOutcome> {
    const signal = request.signal
    const modes = request.paramModes
    const isCall = leadingKeyword(request.sql) === 'CALL'
    if (modes !== undefined && params !== undefined && modes.length !== params.length) {
      throw new DriverFault('protocol', `paramModes has ${modes.length} entries but the statement binds ${params.length} parameters.`, { driverCode: 'DC_PARAM_MODES' })
    }
    if (modes !== undefined && modes.some((mode) => mode !== 'in') && !isCall) {
      throw new DriverFault('unsupported', 'OUT and INOUT parameters are only available for CALL statements on MySQL.', { driverCode: 'DC_OUT_REQUIRES_CALL' })
    }
    let sql = request.sql
    let bound: unknown[] | undefined = params?.map((value) => valueCodec.encode(value))
    const outs: { readonly variable: string; readonly name: string }[] = []
    if (modes !== undefined && modes.some((mode) => mode !== 'in')) {
      const positions = placeholderPositions(sql)
      if (positions.length < modes.length) {
        throw new DriverFault('protocol', `paramModes names ${modes.length} parameters but the statement has ${positions.length} placeholders.`, { driverCode: 'DC_PARAM_MODES' })
      }
      let rewritten = ''
      let last = 0
      const inputs: unknown[] = []
      modes.forEach((mode, index) => {
        const at = positions[index]!
        rewritten += sql.slice(last, at)
        if (mode === 'in') { rewritten += '?'; if (params !== undefined) inputs.push(valueCodec.encode(params[index]!)) }
        else rewritten += `@${OUT_VAR_PREFIX}${index}`
        last = at + 1
      })
      rewritten += sql.slice(last)
      sql = rewritten
      bound = inputs.length > 0 ? inputs : undefined
      let ordinal = 0
      for (const [index, mode] of modes.entries()) {
        if (mode === 'in') continue
        ordinal += 1
        const variable = `@${OUT_VAR_PREFIX}${index}`
        if (mode === 'inout' && params !== undefined) await this.#command(`SET ${variable} = ?`, [valueCodec.encode(params[index]!)], signal)
        else await this.#command(`SET ${variable} = NULL`, undefined, signal)
        outs.push({ variable, name: `p${ordinal}` })
      }
    }

    const [raw, fields] = await this.#queryText(sql, bound, signal)
    await this.#afterStatement(request.sql)
    const sets = this.#splitResultSets(raw, fields)
    let warningGate: 'always' | number = 0
    for (const set of sets) {
      if (!Array.isArray(set.rows)) warningGate = Math.max(warningGate as number, numberOf((set.rows as HeaderLike).warningStatus) ?? 0)
    }
    const warnings = await this.#warnings(warningGate, signal)
    const results: ResultSet[] = []
    const buffers: BufferedSet[] = []
    const pageSize = Math.max(1, maxRows)
    for (const set of sets) {
      if (Array.isArray(set.rows)) {
        const columns = columnsFromFields(set.fields)
        const rows = decodeRows(set.rows as unknown[], columns)
        const page = rows.slice(0, pageSize)
        const hasMore = rows.length > pageSize
        if (hasMore && request.continuable) buffers.push({ columns, rows, position: page.length, pageSize })
        results.push(this.#rowsOutcome(request.sql, columns, page, hasMore, warnings))
      } else {
        results.push(this.#statusOutcome(request.sql, set.rows, warnings))
      }
    }
    this.#pendingSets = buffers
    this.#servedSet = buffers[0]
    let outParams: Record<string, CellValue> | undefined
    if (outs.length > 0) {
      const [rawOut, fieldsOut] = await this.#invoke(`SELECT ${outs.map((out) => `${out.variable} AS ${quoteIdentifier(out.name)}`).join(', ')}`, undefined, true, signal)
      const columns = outParamColumns(fieldsOut)
      const decoded = decodeRows(Array.isArray(rawOut) ? rawOut as unknown[] : [], columns)
      outParams = {}
      outs.forEach((out, index) => { outParams![out.name] = decoded[0]?.[index] ?? { kind: 'null' } })
    }
    return { results: results.length === 0 ? [this.#statusOutcome(request.sql, { affectedRows: 0 }, warnings)] : results, ...(outParams === undefined ? {} : { outParams }) }
  }

  /** mysql2's answer for a statement: `[rows, fields]`, or for several result sets `[rows₁, ok, rows₂…], [fields₁, undefined, fields₂…]`. */
  #splitResultSets(raw: unknown, fields: RawResult[1]): { readonly rows: unknown; readonly fields: RawFields }[] {
    const multi = Array.isArray(fields) && Array.isArray(raw) && fields.length > 0 && raw.length === fields.length
      && fields.every((entry) => entry === undefined || Array.isArray(entry))
    if (!multi) return [{ rows: raw, fields: fields as RawFields }]
    return raw.map((rows, index) => ({ rows, fields: (fields as readonly RawFields[])[index] }))
  }

  async #fetch(request: ContinueRequest): Promise<RowsChunk> {
    this.#assertOpen()
    const buffered = this.#pendingSets[0]
    if (buffered !== undefined) {
      if (request.signal.aborted) { this.#clearContinuation(); throw cancelledFault() }
      return this.#serveBuffered(buffered, intLimit(request.maxRows, 1))
    }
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
      const warnings = await this.#warnings('always', request.signal)
      return { rows, hasMore, ...(warnings.length === 0 ? {} : { warnings }) }
    } catch (error) {
      this.#cursor = undefined
      if (request.signal.aborted) throw cancelledFault()
      throw error
    }
  }

  /** One page of a buffered result set; an exhausted set leaves the queue. */
  #serveBuffered(set: BufferedSet, size: number): RowsChunk {
    const rows = set.rows.slice(set.position, set.position + size)
    set.position += rows.length
    const hasMore = set.position < set.rows.length
    this.#servedSet = set
    if (!hasMore) this.#retireSet(set)
    return { rows, hasMore }
  }

  #retireSet(set: BufferedSet): void {
    if (this.#pendingSets[0] === set) this.#pendingSets.shift()
    if (this.#servedSet === set) this.#servedSet = undefined
  }

  /**
   * Ends the current result set of a multi-result statement (its unserved rows are abandoned) and returns the
   * next page of the following set, or `undefined` when nothing is left. The set whose first page went out
   * with `execute()` is served from its second page on, so the host's queued sets receive their continuation.
   */
  async #nextSet(): Promise<ResultSet | undefined> {
    this.#assertOpen()
    if (this.#pendingSets[0] !== undefined && this.#servedSet === this.#pendingSets[0]) this.#pendingSets.shift()
    this.#servedSet = undefined
    const set = this.#pendingSets[0]
    if (set === undefined) return undefined
    const chunk = this.#serveBuffered(set, set.pageSize)
    return { kind: 'rows', columns: set.columns, rows: chunk.rows, hasMore: chunk.hasMore, commandTag: 'CALL', warnings: [] }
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
   * Bounds statements on the server itself from `timeouts.statementMs`, so a statement ends even when the
   * KILL QUERY path is slow (the killer has to dial first). MySQL's `max_execution_time` (milliseconds) covers
   * top-level SELECT statements only; OceanBase's `ob_query_timeout` is in microseconds per its manual (not yet
   * verified on a live tenant). A server without the variable (MariaDB, 5.7 before 5.7.8) or without the
   * privilege keeps the Host's timer as the only bound; the refusal is not a connection problem.
   */
  async #applyStatementTimeout(signal?: AbortSignal): Promise<void> {
    const kind = this.#profile.statementTimeout
    if (kind === 'none') return
    const ms = this.#config.statementMs
    // max_execution_time is an unsigned 32-bit millisecond value; DML, DDL and calls are not covered by it.
    if (!(ms > 0) || ms > 4_294_967_295) return
    const sql = kind === 'max_execution_time' ? `SET SESSION max_execution_time = ${ms}` : `SET SESSION ob_query_timeout = ${Math.min(ms * 1000, Number.MAX_SAFE_INTEGER)}`
    try {
      await this.#command(sql, undefined, signal)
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

    await this.#loadSqlMode(signal)
    const stringEscapes: ProbeResult['facts']['stringEscapes'] = this.#sqlMode === undefined ? 'unknown' : stringEscapesFromSqlMode(this.#sqlMode)

    // Aurora reports its own version next to the MySQL one it emulates; that version is no capability statement, so plans are probed there.
    let auroraVersion: string | undefined
    try {
      const rows = await this.#rows('SELECT @@aurora_version AS version', undefined, signal)
      auroraVersion = textField(rows[0]?.version)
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
    const gate = this.#profile.analyzeGate
    const versionGated = gate.kind === 'version' && auroraVersion === undefined && compareVersions(serverVersion, gate.minimum.join('.')) < 0
    if (signal.aborted) {
      analyze = unavailable('probe-failed', 'The probe was cancelled before EXPLAIN ANALYZE could be checked.')
    } else if (versionGated) {
      analyze = unavailable('version', `EXPLAIN ANALYZE requires MySQL ${gate.kind === 'version' ? gate.minimum.join('.') : ''} or later.`)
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
    const facts: ProbeResult['facts'] = {
      readOnlyEnforcement, stringEscapes, statementTimeout: this.#statementTimeout,
      ...(this.#tls === undefined ? { tls: 'disabled' } : { tls: this.#tls }),
      ...(auroraVersion === undefined ? {} : { auroraVersion }),
    }
    return { serverVersion, features, facts }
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

  /** Runs a catalog query and answers an empty list when the server has no such view or column (older versions, OceanBase). */
  async #optionalRows(sql: string, values: readonly unknown[], signal: AbortSignal): Promise<ObjectRow[]> {
    try {
      return await this.#rows(sql, values, signal)
    } catch (error) {
      if (signal.aborted || isConnectionFatal(error) || !isIntrospectionUnavailable(error)) throw error
      return []
    }
  }

  async #objects(namespace: readonly string[], options: CatalogObjectsOptions, signal: AbortSignal): Promise<ObjectInfo[]> {
    const database = this.#databaseFor(namespace)
    const kinds = options.kinds
    const wanted = (kind: ObjectKind): boolean => kinds === undefined || kinds.includes(kind)
    const objects: ObjectInfo[] = []
    if (wanted('table') || wanted('view') || wanted('other')) {
      const rows = await this.#rows(
        'SELECT TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_ROWS AS rowsEstimate, TABLE_COMMENT AS comment '
        + 'FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
        [database], signal,
      )
      for (const row of rows) {
        const comment = row.comment === null || row.comment === undefined ? '' : String(row.comment)
        const estimate = row.rowsEstimate === null || row.rowsEstimate === undefined ? undefined : Number(row.rowsEstimate)
        const kind = objectKindOf(String(row.type ?? ''))
        if (!wanted(kind)) continue
        objects.push({
          name: String(row.name), kind, schema: database,
          ...(comment === '' ? {} : { comment }),
          ...(estimate !== undefined && Number.isFinite(estimate) && estimate >= 0 ? { rowsEstimate: estimate } : {}),
        })
      }
    }
    if (wanted('trigger')) {
      // `table` is a reserved word on MySQL 8: the alias is spelled out and mapped back below.
      const rows = await this.#optionalRows(
        'SELECT TRIGGER_NAME AS name, EVENT_MANIPULATION AS event, ACTION_TIMING AS timing, EVENT_OBJECT_TABLE AS tableName '
        + 'FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME',
        [database], signal,
      )
      for (const row of rows) {
        objects.push({
          name: String(row.name), kind: 'trigger', schema: database,
          details: { event: textField(row.event) ?? '', timing: textField(row.timing) ?? '', table: textField(row.tableName) ?? '' },
        })
      }
    }
    if (wanted('sequence')) {
      // MariaDB 10.3+ only; MySQL and OceanBase answer "no such table", which is an empty list here.
      const rows = await this.#optionalRows(
        'SELECT SEQUENCE_NAME AS name, START_VALUE AS `start`, INCREMENT AS `increment`, MINIMUM_VALUE AS minValue, MAXIMUM_VALUE AS maxValue, CYCLE AS `cycle` '
        + 'FROM information_schema.SEQUENCES WHERE SEQUENCE_SCHEMA = ? ORDER BY SEQUENCE_NAME',
        [database], signal,
      )
      for (const row of rows) {
        objects.push({
          name: String(row.name), kind: 'sequence', schema: database,
          details: { start: numberOf(row.start) ?? 1, increment: numberOf(row.increment) ?? 1, ...(numberOf(row.minValue) === undefined ? {} : { minValue: numberOf(row.minValue) }), ...(numberOf(row.maxValue) === undefined ? {} : { maxValue: numberOf(row.maxValue) }), cycle: /^1|true|yes$/i.test(String(row.cycle ?? '')) },
        })
      }
    }
    return objects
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
      'SELECT COLUMN_NAME AS name, IS_NULLABLE AS nullable, COLUMN_TYPE AS columnType, DATA_TYPE AS dataType, EXTRA AS extra, '
      + 'COLUMN_DEFAULT AS defaultValue, COLUMN_COMMENT AS comment, NUMERIC_PRECISION AS numericPrecision, NUMERIC_SCALE AS numericScale, '
      + 'CHARACTER_MAXIMUM_LENGTH AS charMaxLength, DATETIME_PRECISION AS datetimePrecision '
      + 'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
      [database, name], signal,
    )
    const columns: ColumnMetadata[] = columnRows.map((row, ordinal) => {
      const dataType = String(row.dataType ?? '').toLowerCase()
      const columnType = String(row.columnType ?? dataType)
      const extra = String(row.extra ?? '')
      const generated = isGeneratedExtra(extra)
      const logicalType = logicalTypeForDataType(dataType, columnType)
      const defaultValue = row.defaultValue === null || row.defaultValue === undefined ? undefined : String(row.defaultValue)
      const comment = textField(row.comment)
      return {
        name: String(row.name),
        ordinal,
        nativeType: columnType,
        logicalType,
        nullable: String(row.nullable ?? '').toUpperCase() === 'YES',
        editable: !generated && logicalType !== 'unknown',
        generated,
        identity: /auto_increment/i.test(extra),
        ...catalogColumnBounds(dataType, columnType, row.numericPrecision, row.numericScale, row.charMaxLength, row.datetimePrecision),
        ...(defaultValue === undefined ? {} : { defaultValue }),
        ...(comment === undefined ? {} : { comment }),
      }
    })

    const indexBase = 'SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS columnName, '
      + 'INDEX_TYPE AS indexType, SUB_PART AS subPart'
    const indexTail = ' FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX'
    let indexRows: ObjectRow[]
    try {
      indexRows = await this.#rows(`${indexBase}, EXPRESSION AS expression, COLLATION AS collation${indexTail}`, [database, name], signal)
    } catch (error) {
      if (errorCode(error) !== 'ER_BAD_FIELD_ERROR' && errorCode(error) !== 'ER_BAD_TABLE_ERROR' && errorCode(error) !== 'ER_NO_SUCH_TABLE') throw error
      try {
        indexRows = await this.#rows(`${indexBase}, COLLATION AS collation${indexTail}`, [database, name], signal)
      } catch (nested) {
        if (errorCode(nested) !== 'ER_BAD_FIELD_ERROR') throw nested
        indexRows = await this.#rows(`${indexBase}${indexTail}`, [database, name], signal)
      }
    }
    const indexes = foldIndexes(indexRows)

    const foreignRows = await this.#rows(
      'SELECT CONSTRAINT_NAME AS name, COLUMN_NAME AS columnName, ORDINAL_POSITION AS ordinal, REFERENCED_TABLE_SCHEMA AS refSchema, '
      + 'REFERENCED_TABLE_NAME AS refTable, REFERENCED_COLUMN_NAME AS refColumn FROM information_schema.KEY_COLUMN_USAGE '
      + 'WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION',
      [database, name], signal,
    )
    const rules = new Map<string, { onDelete?: string; onUpdate?: string }>()
    for (const row of await this.#optionalRows(
      'SELECT CONSTRAINT_NAME AS name, DELETE_RULE AS onDelete, UPDATE_RULE AS onUpdate FROM information_schema.REFERENTIAL_CONSTRAINTS '
      + 'WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = ?',
      [database, name], signal,
    )) {
      rules.set(String(row.name), { onDelete: textField(row.onDelete)?.toUpperCase(), onUpdate: textField(row.onUpdate)?.toUpperCase() })
    }
    const foreignKeys = foldForeignKeys(foreignRows, rules)
    const { rowIdentity, rowIdentityCandidates } = deriveRowIdentity(indexes, columns)

    // CHECK constraints need 8.0.16+ (MariaDB 10.3+); triggers are standard. Both are empty where the server lacks the view.
    const checkRows = await this.#optionalRows(
      'SELECT tc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS expression FROM information_schema.TABLE_CONSTRAINTS tc '
      + 'JOIN information_schema.CHECK_CONSTRAINTS cc ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME '
      + 'WHERE tc.CONSTRAINT_SCHEMA = ? AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = \'CHECK\' ORDER BY tc.CONSTRAINT_NAME',
      [database, name], signal,
    )
    const checkConstraints = checkRows.flatMap((row): { name: string; expression: string }[] => {
      const constraint = textField(row.name)
      const expression = textField(row.expression)
      return constraint === undefined || expression === undefined ? [] : [{ name: constraint, expression: `CHECK ${expression}` }]
    })
    const triggerRows = await this.#optionalRows(
      'SELECT TRIGGER_NAME AS name, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event FROM information_schema.TRIGGERS '
      + 'WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE = ? ORDER BY TRIGGER_NAME',
      [database, name], signal,
    )
    const triggers = triggerRows.flatMap((row): { name: string; timing: string; event: string }[] => {
      const triggerName = textField(row.name)
      return triggerName === undefined ? [] : [{ name: triggerName, timing: textField(row.timing) ?? '', event: textField(row.event) ?? '' }]
    })
    const comment = kind === 'table' ? textField(head.comment) : undefined
    return {
      ref: { namespace: [database], name, kind },
      kind, columns, indexes, foreignKeys, rowIdentity,
      ...(rowIdentityCandidates.length === 0 ? {} : { rowIdentityCandidates }),
      checkConstraints, triggers,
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

  /** Routines with their argument signature (`(int, varchar(10))`) when `information_schema.PARAMETERS` is readable. */
  async #routines(namespace: readonly string[], options: CatalogRoutinesOptions, signal: AbortSignal): Promise<RoutineInfo[]> {
    const database = this.#databaseFor(namespace)
    const rows = await this.#rows(
      'SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_TYPE, ROUTINE_NAME',
      [database], signal,
    )
    const parameterRows = await this.#optionalRows(
      'SELECT SPECIFIC_NAME AS name, ORDINAL_POSITION AS ordinal, DTD_IDENTIFIER AS dtd FROM information_schema.PARAMETERS '
      + 'WHERE SPECIFIC_SCHEMA = ? ORDER BY SPECIFIC_NAME, ORDINAL_POSITION',
      [database], signal,
    )
    const parameters = groupRows(parameterRows, (row) => String(row.name ?? '').toLowerCase())
    return rows.flatMap((row): RoutineInfo[] => {
      const kind: RoutineKind = String(row.type ?? '').toUpperCase() === 'PROCEDURE' ? 'procedure' : 'function'
      // MySQL has procedures and functions only; packages are refused by the filter, never invented.
      if (options.kinds !== undefined && !options.kinds.includes(kind)) return []
      const signature = signatureOfParameters(parameters.get(String(row.name ?? '').toLowerCase()) ?? [])
      return [{ namespace: [database], name: String(row.name), kind, ...(signature === undefined ? {} : { signature }) }]
    })
  }

  /** The routines named `name` (case-insensitively like the server resolves them), with the kind the caller asked for when given. */
  async #findRoutines(database: string, name: string, kind: RoutineKind | undefined, signal: AbortSignal): Promise<{ name: string; kind: RoutineKind }[]> {
    const rows = await this.#rows(
      'SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND LOWER(ROUTINE_NAME) = LOWER(?) ORDER BY ROUTINE_TYPE',
      [database, name], signal,
    )
    return rows.flatMap((row): { name: string; kind: RoutineKind }[] => {
      const found: RoutineKind = String(row.type ?? '').toUpperCase() === 'PROCEDURE' ? 'procedure' : 'function'
      if (kind !== undefined && kind !== found) return []
      return [{ name: String(row.name), kind: found }]
    })
  }

  /**
   * `SHOW CREATE PROCEDURE / FUNCTION` for `name` or `name(signature)` (the signature is compared after
   * normalising case and blanks). A missing routine is `not-found`; one that exists under another signature
   * is `not-found` too, with the real signature in the message.
   */
  async #routineSource(ref: ObjectRef, signal: AbortSignal): Promise<RoutineSource> {
    const database = this.#databaseFor(ref.namespace)
    const parsed = parseRoutineRef(ref.name)
    const kind: RoutineKind | undefined = ref.kind === 'procedure' || ref.kind === 'function' ? ref.kind : undefined
    const candidates = await this.#findRoutines(database, parsed.name, kind, signal)
    if (candidates.length === 0) {
      throw new DriverFault('not-found', `Routine "${parsed.name}" was not found in database "${database}".`, { driverCode: 'DC_ROUTINE_NOT_FOUND' })
    }
    let chosen: { name: string; kind: RoutineKind; signature?: string } | undefined
    if (parsed.signature === undefined) {
      if (candidates.length > 1) {
        throw new DriverFault('not-found', `Routine "${parsed.name}" exists as ${candidates.map((candidate) => candidate.kind).join(' and ')}; name the kind.`, { driverCode: 'DC_ROUTINE_AMBIGUOUS' })
      }
      chosen = candidates[0]
    } else {
      const wanted = normalizeSignature(parsed.signature)
      const parameterRows = await this.#optionalRows(
        'SELECT SPECIFIC_NAME AS name, ORDINAL_POSITION AS ordinal, DTD_IDENTIFIER AS dtd FROM information_schema.PARAMETERS '
        + 'WHERE SPECIFIC_SCHEMA = ? AND LOWER(SPECIFIC_NAME) = LOWER(?) ORDER BY SPECIFIC_NAME, ORDINAL_POSITION',
        [database, parsed.name], signal,
      )
      const parameters = groupRows(parameterRows, (row) => String(row.name ?? '').toLowerCase())
      const signatures = candidates.map((candidate) => ({ ...candidate, signature: signatureOfParameters(parameters.get(candidate.name.toLowerCase()) ?? []) }))
      chosen = signatures.find((candidate) => candidate.signature !== undefined && normalizeSignature(candidate.signature) === wanted)
      if (chosen === undefined) {
        const real = signatures.map((candidate) => `${candidate.name}${candidate.signature ?? '()'}`)
        throw new DriverFault('not-found', `Routine "${parsed.name}" has no signature (${parsed.signature.trim()}); it is ${real.join(', ')}.`, { driverCode: 'DC_ROUTINE_NOT_FOUND' })
      }
    }
    const rows = await this.#rows(
      `SHOW CREATE ${chosen.kind.toUpperCase()} ${quoteIdentifier(database)}.${quoteIdentifier(chosen.name)}`, undefined, signal,
    )
    const source = pickRoutineSource(rows[0])
    if (source === undefined) {
      throw new DriverFault('permission', `The server returned no source for ${chosen.kind} "${chosen.name}". The account needs SHOW_ROUTINE (or SELECT on mysql.proc).`, { driverCode: 'DC_ROUTINE_SOURCE_UNAVAILABLE' })
    }
    return {
      ref: { namespace: [database], name: parsed.signature === undefined ? chosen.name : `${chosen.name}${chosen.signature ?? '()'}`, kind: chosen.kind },
      source,
    }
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
    const triggerFilter = predicate('TRIGGER_SCHEMA')
    const tableSql = `SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME AS name, IF(TABLE_TYPE = 'VIEW', 'view', 'table') AS kind `
      + `FROM information_schema.TABLES WHERE ${tableFilter.sql} AND TABLE_NAME LIKE ? ESCAPE '!'`
    const tableValues = [...tableFilter.values, pattern]
    const routineSql = `SELECT ROUTINE_SCHEMA AS schemaName, ROUTINE_NAME AS name, IF(ROUTINE_TYPE = 'PROCEDURE', 'procedure', 'function') AS kind `
      + `FROM information_schema.ROUTINES WHERE ${routineFilter.sql} AND ROUTINE_NAME LIKE ? ESCAPE '!'`
    const routineValues = [...routineFilter.values, pattern]
    const triggerSql = `SELECT TRIGGER_SCHEMA AS schemaName, TRIGGER_NAME AS name, 'trigger' AS kind `
      + `FROM information_schema.TRIGGERS WHERE ${triggerFilter.sql} AND TRIGGER_NAME LIKE ? ESCAPE '!'`
    const triggerValues = [...triggerFilter.values, pattern]
    const run = async (parts: ('routines' | 'triggers')[]): Promise<ObjectRow[]> => {
      const selects = [tableSql]
      const values = [...tableValues]
      if (parts.includes('routines')) { selects.push(routineSql); values.push(...routineValues) }
      if (parts.includes('triggers')) { selects.push(triggerSql); values.push(...triggerValues) }
      const sql = `${selects.join(' UNION ALL ')} ORDER BY name, schemaName LIMIT ?`
      return await this.#rows(sql, [...values, max], signal)
    }
    // Routines and triggers are only worth asking for when the filter admits them.
    const routinesWanted = kinds === undefined || kinds.includes('procedure') || kinds.includes('function')
    const triggersWanted = kinds === undefined || kinds.includes('trigger')
    const includeRoutines = routinesWanted && this.#routinesAvailable !== false
    const parts: ('routines' | 'triggers')[] = []
    if (includeRoutines) parts.push('routines')
    if (triggersWanted) parts.push('triggers')
    let rows: ObjectRow[]
    try {
      rows = await run(parts)
    } catch (error) {
      if (!includeRoutines || signal.aborted || isConnectionFatal(error) || !isIntrospectionUnavailable(error)) throw error
      this.#routinesAvailable = false
      rows = await run(parts.filter((part) => part !== 'routines'))
    }
    return rows.flatMap((row) => {
      const kind = searchKindOf(String(row.kind ?? ''))
      if (kinds !== undefined && !kinds.includes(kind)) return []
      return [{ name: String(row.name), kind, schema: String(row.schemaName ?? '') }]
    })
  }

  /** Object rows of a plan statement (one object per line of output). */
  async #planRows(sql: string, signal: AbortSignal): Promise<{ readonly columns: string[]; readonly rows: ObjectRow[] }> {
    const [result] = await this.#invoke(sql, undefined, false, signal)
    if (!Array.isArray(result)) return { columns: [], rows: [] }
    const rows = result as ObjectRow[]
    const columns = rows.length === 0 ? [] : Object.keys(rows[0]!)
    return { columns, rows }
  }

  /** The first value of every output row joined by newlines: the one-column shape of `EXPLAIN FORMAT=JSON` and `EXPLAIN ANALYZE`. */
  async #planText(sql: string, signal: AbortSignal): Promise<string> {
    const { rows } = await this.#planRows(sql, signal)
    const lines: string[] = []
    for (const row of rows) {
      const first = Object.values(row).find((value) => value !== null && value !== undefined)
      if (first === undefined) continue
      lines.push(typeof first === 'string' ? first : Buffer.isBuffer(first) ? first.toString('utf8') : String(first))
    }
    return lines.join('\n')
  }

  /**
   * `EXPLAIN [FORMAT=JSON]` for the estimated plan and `EXPLAIN ANALYZE` for the measured one. MySQL has no
   * EXPLAIN with binds and no planner flags, so `params`, `verbose`, `buffers`, `costs` and `timeoutMs` are
   * not honoured here; the statement is explained as written. A server without `FORMAT=JSON` answers with the
   * traditional table, which is rendered column-aligned and read into a tree of access types.
   */
  async #explain(sql: string, options: ExplainOptions): Promise<PlanOutcome> {
    this.#assertOpen()
    void options.params
    void options.verbose
    void options.buffers
    void options.costs
    void options.timeoutMs
    const signal = options.signal
    if (options.analyze) return analyzeOutcome(await this.#planText(`EXPLAIN ANALYZE ${sql}`, signal))
    try {
      return planOutcomeFromText(await this.#planText(`EXPLAIN FORMAT=JSON ${sql}`, signal))
    } catch (error) {
      if (signal.aborted || isConnectionFatal(error) || !isExplainFormatUnsupported(error)) throw error
      const table = await this.#planRows(`EXPLAIN ${sql}`, signal)
      return planOutcomeFromLegacyTable(table.rows, table.columns)
    }
  }

  /**
   * `information_schema.PROCESSLIST` for the listing; `STATE` is the wait event. Blockers come from
   * `performance_schema.data_lock_waits` (mapped to processlist ids through `performance_schema.threads`) and
   * are omitted when the account cannot read the performance schema or nobody is waiting.
   */
  async #listSessions(signal: AbortSignal): Promise<ServerSession[]> {
    const rows = await this.#rows(
      'SELECT ID AS id, USER AS user, HOST AS host, DB AS db, COMMAND AS command, TIME AS time, STATE AS state, INFO AS info '
      + 'FROM information_schema.PROCESSLIST ORDER BY TIME DESC', undefined, signal,
    )
    const sessions: ServerSession[] = rows.map((row) => {
      const numericId = numberOf(row.id)
      const id: string | number = numericId !== undefined && Number.isSafeInteger(numericId) ? numericId : String(row.id ?? '')
      const state = row.state === null || row.state === undefined ? null : String(row.state)
      return {
        id,
        user: String(row.user ?? ''),
        host: String(row.host ?? ''),
        namespace: row.db === null || row.db === undefined ? null : String(row.db),
        command: String(row.command ?? ''),
        state,
        elapsedSeconds: numberOf(row.time) ?? 0,
        statement: row.info === null || row.info === undefined ? null : String(row.info),
        ...(id === this.#threadId ? { self: true } : {}),
        // An idle connection's STATE is the empty string: no wait to report.
        waitEvent: state === null || state === '' ? null : state,
      }
    })
    if (sessions.some((session) => session.command !== 'Sleep' && session.command !== 'Daemon' && session.command !== '')) {
      const blockers = await this.#lockBlockers(signal)
      if (blockers.size > 0) {
        for (const [index, session] of sessions.entries()) {
          const ids = blockers.get(String(session.id))
          if (ids !== undefined && ids.length > 0) sessions[index] = { ...session, blockedBy: ids }
        }
      }
    }
    return sessions
  }

  /** processlist id → the ids of the sessions holding the locks it waits for; empty when the performance schema is unreadable. */
  async #lockBlockers(signal: AbortSignal): Promise<Map<string, (string | number)[]>> {
    const blockers = new Map<string, (string | number)[]>()
    try {
      const rows = await this.#rows(
        'SELECT waiter.PROCESSLIST_ID AS waiter, blocker.PROCESSLIST_ID AS blocker '
        + 'FROM performance_schema.data_lock_waits w '
        + 'JOIN performance_schema.threads waiter ON waiter.THREAD_ID = w.REQUESTING_THREAD_ID '
        + 'JOIN performance_schema.threads blocker ON blocker.THREAD_ID = w.BLOCKING_THREAD_ID '
        + 'WHERE waiter.PROCESSLIST_ID IS NOT NULL AND blocker.PROCESSLIST_ID IS NOT NULL',
        undefined, signal,
      )
      for (const row of rows) {
        const waiter = numberOf(row.waiter)
        const blocker = numberOf(row.blocker)
        if (waiter === undefined || blocker === undefined) continue
        const list = blockers.get(String(waiter)) ?? []
        if (!list.includes(blocker)) list.push(blocker)
        blockers.set(String(waiter), list)
      }
    } catch {
      // No privilege on the performance schema (or an older server): blockers are simply not reported.
    }
    return blockers
  }

  /**
   * `cancel` stops the statement of `id` (`KILL QUERY <id>`: the session stays), `terminate` ends the session
   * (`KILL <id>`). Both go through a second connection; the workbench refuses to kill its own session.
   */
  async #killSession(id: string | number, options: SessionKillOptions, signal: AbortSignal): Promise<void> {
    if (options.mode !== 'cancel' && options.mode !== 'terminate') {
      throw new DriverFault('unsupported', `MySQL session administration cannot "${String(options.mode)}" a session; cancel and terminate are available.`, { featureId: 'session.kill' })
    }
    this.#assertOpen()
    const numericId = typeof id === 'number' ? id : (/^\d+$/.test(id.trim()) ? Number(id.trim()) : NaN)
    if (!Number.isSafeInteger(numericId) || numericId <= 0) {
      throw new DriverFault('protocol', 'A session id must be a positive integer.', { driverCode: 'DC_INVALID_SESSION_ID' })
    }
    if (numericId === this.#threadId) {
      throw new DriverFault('permission', 'The workbench cannot kill its own session through session administration.', { driverCode: 'DC_SELF_KILL' })
    }
    await this.#withSecondary(signal, async (conn) => {
      await conn.query(options.mode === 'cancel' ? `KILL QUERY ${numericId}` : `KILL ${numericId}`)
    })
  }

  async close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closed = true
    this.#clearContinuation()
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
