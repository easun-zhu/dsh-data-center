/**
 * One mysql2 DriverSession: bounded execution, offset continuation, multi-result `CALL` with OUT
 * parameters, warnings, protocol-backed transaction status, savepoints, cancel and the feature facets.
 */
import mysql from 'mysql2/promise'
import type { Connection as MysqlConnection, ConnectionOptions } from 'mysql2/promise'
import { rowBytes } from '@dsh-data-center/driver-sdk/cells'
import type {
  CellValue, ColumnMetadata, ContinueRequest, Diagnostic, FeatureState, IsolationLevel, ProbeResult, ResultSet, SqlAuthoringProfile,
  RowsChunk, StatementOutcome, TransactionStatus,
} from '@dsh-data-center/driver-sdk/wire'
import type {
  CatalogFacet, ContinuationFacet, DialectRuntime, DriverSessionFacets, EditFacet, ExecuteRequest, PlannerFacet, SessionAdminFacet,
  TransactionBeginOptions, TransactionFacet,
} from '@dsh-data-center/driver-sdk/runtime'
import { closeWithGrace, compareVersions, deriveFeatureStates, raceAbort, withSqlLexicalOverrides } from '@dsh-data-center/driver-sdk/runtime'
import { columnsFromFields, decodeRows, outParamColumns, truncateCell, valueCodec, type FieldLike } from './codec.ts'
import { buildBatchEditWith, buildEditWith, dialectForSqlMode, dialectRuntime, quoteIdentifier } from './dialect.ts'
import {
  DriverFault, cancelledFault, classifyMysqlError, errorCode, errorMessage, isConnectionFatal, isDriverError, isIntrospectionUnavailable,
  isUnsupportedPreparedError, isWrapUnsupported,
} from './errors.ts'
import {
  createCatalogFacet, createPlannerFacet, createSessionAdminFacet, intLimit, numberOf, textField,
} from './facets.ts'
import { mysqlAuthoring } from './authoring.ts'
import type { MysqlConnectConfig } from './config.ts'
import type { MysqlProductProfile } from './profiles.ts'
import {
  isolationFromSetTransaction, isolationLevelOfMysql, isPaginateCandidate, isTruthyFlag, leadingKeyword, mayChangeSqlMode, mysqlTransactionEffect,
  paginateRead, placeholderPositions, stringEscapesFromSqlMode, type StringEscapes,
} from './sql.ts'

export { stringEscapesFromSqlMode }
export {
  foldForeignKeys, foldIndexes, normalizeSignature, parseRoutineRef, rowIdentityOf, signatureOfParameters, uniqueKeyCandidatesOf,
} from './facets.ts'

type ObjectRow = Record<string, unknown>
type RawFields = readonly FieldLike[] | undefined
type RawResult = readonly [unknown, RawFields]

interface CursorState {
  readonly sql: string
  readonly columns: readonly ColumnMetadata[]
  /** Number of rows already handed to the caller; the next page starts here. */
  offset: number
  /** Encoded binds of a parameterised read, replayed on every page. */
  readonly values?: readonly unknown[]
  readonly maxCellBytes?: number
}

interface ActiveEntry { readonly sql: string; readonly call?: boolean }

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
  readonly maxCellBytes?: number
  readonly maxBytes?: number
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

/** A column of an object row by its name as the server spells it (`SHOW WARNINGS` uses `Level` / `Code` / `Message`). */
function fieldOf(row: ObjectRow, name: string): string | undefined {
  return textField(row[name] ?? row[name.toLowerCase()] ?? row[name.toUpperCase()])
}

/** Decode only the rows this page can carry. The first row is indivisible even when it exceeds the page budget. */
function boundedDecode(
  rawRows: readonly unknown[], columns: readonly ColumnMetadata[], maxRows: number, maxCellBytes: number | undefined, maxBytes: number | undefined,
): { readonly rows: CellValue[][]; readonly consumed: number } {
  const rows: CellValue[][] = []
  const budget = maxBytes !== undefined && Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : undefined
  let used = 0
  for (const raw of rawRows) {
    if (rows.length >= maxRows) break
    const row = decodeRows([raw], columns, maxCellBytes)[0]!
    const size = rowBytes(row)
    if (budget !== undefined && rows.length > 0 && used + size > budget) break
    rows.push(row)
    used += size
  }
  return { rows, consumed: rows.length }
}

/** Apply a page budget to already decoded buffered rows (CALL results are materialised once by mysql2). */
function boundedCells(rows: readonly (readonly CellValue[])[], maxRows: number, maxBytes: number | undefined): CellValue[][] {
  const selected: CellValue[][] = []
  const budget = maxBytes !== undefined && Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : undefined
  let used = 0
  for (const source of rows) {
    if (selected.length >= maxRows) break
    const row = [...source]
    const size = rowBytes(row)
    if (budget !== undefined && selected.length > 0 && used + size > budget) break
    selected.push(row)
    used += size
  }
  return selected
}

function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** SQL exactly as mysql2's text protocol will put it on the wire (CALL parameters are interpolated client-side). */
function formattedQuery(conn: MysqlConnection, sql: string, values: readonly unknown[]): string {
  const core = (conn as unknown as { connection?: { format?: (text: string, params: readonly unknown[]) => string } }).connection
  if (typeof core?.format === 'function') return core.format(sql, values)
  const format = (mysql as unknown as { format?: (text: string, params: readonly unknown[]) => string }).format
  return typeof format === 'function' ? format(sql, values) : sql
}

function sameExecutedStatement(serverText: string, target: string): boolean {
  if (serverText === target) return true
  const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim()
  return normalize(serverText) !== '' && normalize(serverText) === normalize(target)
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

function isInTransactionUnavailable(error: unknown): boolean {
  const code = errorCode(error) ?? ''
  if (['ER_UNKNOWN_SYSTEM_VARIABLE', 'ER_BAD_FIELD_ERROR', 'ER_PARSE_ERROR', 'ER_SYNTAX_ERROR', 'ER_NOT_SUPPORTED_YET'].includes(code)) return true
  const message = errorMessage(error).toLowerCase()
  return message.includes('in_transaction') && (code === 'ER_UNKNOWN_ERROR' || message.includes('unknown') || message.includes('not supported'))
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
  /** The in-flight entry `KILL QUERY` was already confirmed for; a new entry is always a new cancellation. */
  #cancelConfirmedEntry: ActiveEntry | undefined
  /** A failed statement may roll back the whole transaction; the next status() must ask the server. */
  #transactionStateDirty = false
  /** Statements in flight on the connection, oldest first; the head is what the server is executing. */
  readonly #active: ActiveEntry[] = []
  /** Public execute() calls are serialised; their helper statements (SET OUT, SHOW WARNINGS) stay inside one turn. */
  #executeTail: Promise<void> = Promise.resolve()
  #lastCancelOutcome: CancelOutcome = 'idle'
  #cursor: CursorState | undefined
  /** Later result sets of a multi-result statement that still have unserved rows; the head is the one `fetch()` serves. */
  #pendingSets: BufferedSet[] = []
  /** The buffered set whose rows were handed out last; `next()` abandons its remainder. */
  #servedSet: BufferedSet | undefined
  #manualInTransaction = false
  #endedDisposition: Extract<TransactionStatus, { state: 'ended' }>['disposition'] | undefined
  #pendingEndDisposition: Extract<TransactionStatus, { state: 'ended' }>['disposition'] | undefined
  #lastTransactionError: unknown
  #inTransactionProbe: 'unknown' | 'server' | 'unavailable' = 'unknown'
  #readOnlyVerified = false
  #statementTimeout: 'server' | 'host' = 'host'
  /** Shared with the catalog facet (which sets it to false when the routines query fails). */
  readonly #routinesState: { value: boolean | undefined } = { value: undefined }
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
        this.#endedDisposition = 'committed'
        this.#pendingEndDisposition = undefined
        this.#lastTransactionError = undefined
        this.#txIsolation = undefined
        return { commandTag: 'COMMIT' as const }
      },
      rollback: async (signal: AbortSignal): Promise<void> => {
        await this.#command('ROLLBACK', undefined, signal)
        this.#manualInTransaction = false
        this.#endedDisposition = 'rolled-back'
        this.#pendingEndDisposition = undefined
        this.#lastTransactionError = undefined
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
    const run = async (sql: string, values: readonly unknown[] | undefined, signal: AbortSignal | undefined): Promise<readonly ObjectRow[]> =>
      await this.#rows(sql, values, signal)
    this.catalog = createCatalogFacet(run, {
      ...(this.#defaultDatabase === undefined ? {} : { defaultDatabase: this.#defaultDatabase }),
      assertOpen: () => this.#assertOpen(),
      routinesState: this.#routinesState,
    })
    this.planner = createPlannerFacet(run)
    this.sessions = createSessionAdminFacet(run, {
      selfId: this.#threadId,
      kill: async (id, mode, signal) => {
        await this.#withSecondary(signal, async (conn) => {
          await conn.query(mode === 'cancel' ? `KILL QUERY ${id}` : `KILL ${id}`)
        })
      },
    })
    this.edit = {
      build: async (request) => buildEditWith(this.#escapes)(request),
      buildBatch: async (requests) => buildBatchEditWith(this.#escapes)(requests),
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
  /** Live lexical facts; Host reclassifies every statement with this after the session is checked out. */
  get authoring(): SqlAuthoringProfile {
    const backslash = this.#escapes === 'backslash'
    return withSqlLexicalOverrides(mysqlAuthoring, {
      stringEscape: backslash ? 'backslash' : 'standard',
      extraStringQuotes: this.#sqlMode?.split(',').map((flag) => flag.trim().toUpperCase()).includes('ANSI_QUOTES') === true ? [] : mysqlAuthoring.extraStringQuotes,
    })
  }

  async initialize(signal: AbortSignal): Promise<void> {
    await this.#checkServer(signal)
    await this.#loadSqlMode(signal)
    if (this.#config.readOnly) await this.#establishReadOnly(signal)
    await this.#applyStatementTimeout(signal)
    await this.#loadSessionIsolation(signal)
  }

  /** Refuse a connection whose server compatibility mode does not match the selected product. */
  async #checkServer(signal?: AbortSignal): Promise<void> {
    const check = this.#profile.serverCheck
    if (check === undefined) return
    let rows: readonly ObjectRow[]
    try {
      rows = await this.#rows(check.sql, undefined, signal)
    } catch (error) {
      if (signal?.aborted === true || isConnectionFatal(error)) throw error
      throw new DriverFault('protocol', check.message, { driverCode: 'DC_SERVER_MODE_UNKNOWN', cause: error })
    }
    const actual = rows[0]?.[check.column]
    if (actual === undefined || actual === null || String(actual).trim().toUpperCase() !== check.expected.toUpperCase()) {
      throw new DriverFault('protocol', check.message, { driverCode: 'DC_SERVER_MODE_MISMATCH' })
    }
  }

  /** What the last `cancel()` did; `already-finished` means the target statement had ended before the kill was issued. */
  get lastCancelOutcome(): CancelOutcome { return this.#lastCancelOutcome }

  /** SessionRuntime may retire an idle warm lease before its next operation reports the broken socket. */
  get closed(): boolean { return this.#closed || this.#broken }

  #assertOpen(): void {
    if (this.#closed) throw new DriverFault('disconnect', 'The MySQL session is closed.', { driverCode: 'DC_SESSION_CLOSED' })
    if (this.#broken) throw new DriverFault('disconnect', 'The MySQL connection is no longer usable.', { driverCode: 'DC_CONNECTION_BROKEN' })
  }

  #releaseActive(entry: ActiveEntry): void {
    const index = this.#active.indexOf(entry)
    if (index >= 0) this.#active.splice(index, 1)
    this.#activeQueries = Math.max(0, this.#activeQueries - 1)
    if (this.#cancelConfirmedEntry === entry) this.#cancelConfirmedEntry = undefined
  }

  #track<T>(sql: string, start: () => Promise<T>, signal?: AbortSignal, snapshot?: string, call = false): Promise<T> {
    this.#activeQueries += 1
    // The entry identity is what cancellation follows; `sql` is the exact text the server will
    // report in PROCESSLIST.INFO (client-formatted text for CALL, prepared text for execute()).
    const entry: ActiveEntry = { sql: snapshot ?? sql, ...(call ? { call: true } : {}) }
    this.#active.push(entry)
    let raw: Promise<T>
    try { raw = start() } catch (error) {
      this.#releaseActive(entry)
      return Promise.reject(error)
    }
    const tracked = raw.then(
      (value) => { this.#releaseActive(entry); this.#transactionStateDirty = false; return value },
      (error: unknown) => {
        this.#releaseActive(entry)
        // mysql2 does not update connection.serverStatus from an ERR packet. A deadlock (or
        // innodb_rollback_on_timeout) can roll the whole transaction back, so the cached bits are
        // no longer evidence until a successful statement or an explicit probe refreshes them.
        this.#transactionStateDirty = true
        if (this.#manualInTransaction) this.#lastTransactionError = error
        if (!isDriverError(error)) {
          const kind = classifyMysqlError(error).kind
          if (kind === 'disconnect' || kind === 'protocol') this.#broken = true
        }
        throw error
      },
    )
    tracked.catch(() => undefined)
    return raceAbort(tracked, signal, {
      onAbort: () => {
        this.#transactionStateDirty = true
        if (this.#manualInTransaction) this.#lastTransactionError = cancelledFault()
        void this.cancel('target-invalidated').catch(() => undefined)
      },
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
    const snapshot = params === undefined ? sql : formattedQuery(this.#conn, sql, params)
    return await this.#track(sql, async () => {
      const options: Record<string, unknown> = { sql, rowsAsArray: true }
      if (params !== undefined) options.values = params
      return await (this.#conn.query(options as never) as unknown as Promise<RawResult>)
    }, signal, snapshot, true)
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

  /**
   * Reads `@@sql_mode` and rebuilds the dialect from it. After a statement that may have changed
   * lexing, an unreadable value makes the live lexical context unknown: retaining the previous mode
   * would let the safety gate trust rules the server may no longer use, so the session is broken.
   */
  async #loadSqlMode(signal?: AbortSignal): Promise<void> {
    try {
      const rows = await this.#rows('SELECT @@sql_mode AS sql_mode', undefined, signal)
      const mode = String(rows[0]?.sql_mode ?? '')
      this.#sqlMode = mode
      this.#dialect = dialectForSqlMode(mode)
    } catch (error) {
      if (aborted(signal) || isConnectionFatal(error)) throw error
      this.#broken = true
      throw error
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
        if (aborted(signal) || isConnectionFatal(error)) throw error
      }
    }
  }

  /** Mirrors the transaction effect of a statement the user ran through `execute()` (isolation facts; the open flag comes from the protocol). */
  #afterStatement(sql: string): Promise<void> {
    const effect = mysqlTransactionEffect(sql)
    const protocolOpen = this.#serverInTransaction()
    const keyword = leadingKeyword(sql)
    const effectEnd = keyword === 'COMMIT' ? 'committed' as const
      : keyword === 'ROLLBACK' ? 'rolled-back' as const : 'implicit-commit' as const
    if (effect === 'begin') {
      this.#manualInTransaction = true
      this.#endedDisposition = undefined
      this.#pendingEndDisposition = undefined
      this.#lastTransactionError = undefined
      this.#txIsolation = this.#nextIsolation ?? this.#sessionIsolation
      this.#nextIsolation = undefined
    } else if (effect === 'end') {
      // The protocol flag wins when available. `SET autocommit=1` can be written while a transaction
      // remains open, for example, and must not make the Host dispose a live transaction.
      if (protocolOpen !== true) {
        this.#manualInTransaction = false
        this.#endedDisposition = effectEnd
        this.#pendingEndDisposition = undefined
        this.#lastTransactionError = undefined
        this.#txIsolation = undefined
        this.#nextIsolation = undefined
      } else {
        // mysql2 updates serverStatus on the packet callback. If a wrapper/test exposes the old bit
        // until the next turn, remember the proved statement effect and consume it only when a later
        // status read actually observes the closed transaction.
        this.#pendingEndDisposition = effectEnd
      }
    } else if (protocolOpen === true) {
      this.#endedDisposition = undefined
      this.#pendingEndDisposition = undefined
      this.#lastTransactionError = undefined
    } else if (protocolOpen === false && this.#manualInTransaction) {
      // A successful statement ended the block without naming COMMIT/ROLLBACK: MySQL DDL and a few
      // maintenance commands implicitly commit. This is a proved disposition from server state.
      this.#manualInTransaction = false
      this.#endedDisposition = 'implicit-commit'
      this.#pendingEndDisposition = undefined
      this.#lastTransactionError = undefined
      this.#txIsolation = undefined
    }
    const isolation = isolationFromSetTransaction(sql)
    if (isolation?.scope === 'next') this.#nextIsolation = isolation.level
    else if (isolation !== undefined) this.#sessionIsolation = isolation.level
    if (mayChangeSqlMode(sql)) return this.#loadSqlMode()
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
    const wasTracked = this.#manualInTransaction
    if (this.#transactionStateDirty) {
      // ERR packets carry no server status flags. A deadlock (or innodb_rollback_on_timeout) may
      // have rolled the whole transaction back; ask the server for a fresh EOF/OK before answering.
      await this.#invoke('SELECT 1', undefined, false)
    }
    let open = this.#serverInTransaction()
    if (open === undefined) open = await this.#readInTransaction()
    this.#transactionStateDirty = false
    if (!open) {
      if (wasTracked && this.#endedDisposition === undefined) {
        const errno = Number((this.#lastTransactionError as { errno?: unknown } | undefined)?.errno)
        this.#manualInTransaction = false
        this.#endedDisposition = errno === 1213
          ? 'error-rollback'
          : this.#pendingEndDisposition ?? (this.#lastTransactionError === undefined ? 'unknown' : 'unknown')
      }
      this.#pendingEndDisposition = undefined
      this.#txIsolation = undefined
      if (this.#endedDisposition !== undefined) return { state: 'ended', disposition: this.#endedDisposition }
      return { state: 'none' }
    }
    this.#endedDisposition = undefined
    this.#pendingEndDisposition = undefined
    this.#lastTransactionError = undefined
    return { state: 'open', aborted: false, ...(this.#txIsolation === undefined ? {} : { isolation: this.#txIsolation }) }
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
    this.#endedDisposition = undefined
    this.#pendingEndDisposition = undefined
    this.#lastTransactionError = undefined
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
    const previous = this.#executeTail
    let release!: () => void
    this.#executeTail = new Promise<void>((resolve) => { release = resolve })
    await previous
    try { return await this.#executeNow(request) } finally { release() }
  }

  async #executeNow(request: ExecuteRequest): Promise<StatementOutcome> {
    this.#assertOpen()
    if (request.signal.aborted) throw cancelledFault()
    this.#clearContinuation()
    const maxRows = intLimit(request.maxRows, 0)
    const offset = intLimit(request.offset, 0)
    const params = request.params !== undefined && request.params.length > 0 ? request.params : undefined
    const maxCellBytes = request.maxCellBytes
    const modes = request.paramModes
    if (leadingKeyword(request.sql) === 'CALL' || (modes !== undefined && modes.some((mode) => mode !== 'in'))) {
      return await this.#executeCall(request, params, maxRows)
    }
    const values = params?.map((value) => valueCodec.encode(value))
    const pageable = isPaginateCandidate(request.sql)

    if (pageable) {
      const max = Math.min(maxRows, Number.MAX_SAFE_INTEGER - 1)
      const pageSql = paginateRead(request.sql, max, offset)
      let result: RawResult
      try {
        result = await this.#invoke(pageSql, values, true, request.signal)
      } catch (error) {
        if (request.signal.aborted || isDriverError(error)) throw error
        if (isWrapUnsupported(error)) {
          throw new DriverFault('unsupported', 'The statement cannot be bounded with the derived-table page wrapper; it is not run unbounded.', {
            driverCode: 'DC_PAGE_UNSUPPORTED', featureId: 'result.continue',
          })
        }
        // No whole-table fallback: a wrapper-level syntax / lookup error no longer re-runs the
        // original statement without a limit. The server's own error is classified as usual.
        throw error
      }
      const [raw, fields] = result
      if (!Array.isArray(raw)) {
        const warnings = await this.#warnings(numberOf((raw as HeaderLike).warningStatus) ?? 0, request.signal)
        await this.#afterStatement(request.sql)
        return { results: [this.#statusOutcome(request.sql, raw, warnings)] }
      }
      const columns = columnsFromFields(fields)
      const rawRows = raw as unknown[]
      // The LIMIT+1 probe: a row beyond the page means the server still has rows. `hasMore` reports that
      // data fact whatever the caller asked for; only a continuable run keeps the offset cursor for `fetch`.
      const decoded = boundedDecode(rawRows, columns, maxRows, maxCellBytes, request.maxBytes)
      const rows = decoded.rows
      const hasMore = rawRows.length > decoded.consumed
      if (hasMore && request.continuable) {
        this.#cursor = {
          sql: request.sql, columns, offset: offset + decoded.consumed,
          ...(values === undefined ? {} : { values }),
          ...(maxCellBytes === undefined ? {} : { maxCellBytes }),
        }
      }
      const warnings = await this.#warnings('always', request.signal)
      await this.#afterStatement(request.sql)
      return { results: [this.#rowsOutcome(request.sql, columns, rows, hasMore, warnings)] }
    }

    const [raw, fields] = await this.#invoke(request.sql, values, true, request.signal)
    if (!Array.isArray(raw)) {
      const warnings = await this.#warnings(numberOf((raw as HeaderLike).warningStatus) ?? 0, request.signal)
      await this.#afterStatement(request.sql)
      return { results: [this.#statusOutcome(request.sql, raw, warnings)] }
    }
    const columns = columnsFromFields(fields)
    const rawRows = raw as unknown[]
    const decoded = boundedDecode(rawRows, columns, maxRows, maxCellBytes, request.maxBytes)
    const rows = decoded.rows
    const hasMore = rawRows.length > decoded.consumed
    const warnings = await this.#warnings('always', request.signal)
    await this.#afterStatement(request.sql)
    return { results: [this.#rowsOutcome(request.sql, columns, rows, hasMore, warnings)] }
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
    const sets = this.#splitResultSets(raw, fields)
    let warningGate: 'always' | number = 0
    for (const set of sets) {
      if (!Array.isArray(set.rows)) warningGate = Math.max(warningGate as number, numberOf((set.rows as HeaderLike).warningStatus) ?? 0)
    }
    const warnings = await this.#warnings(warningGate, signal)
    await this.#afterStatement(request.sql)
    const results: ResultSet[] = []
    const buffers: BufferedSet[] = []
    const pageSize = Math.max(1, maxRows)
    for (const set of sets) {
      if (Array.isArray(set.rows)) {
        const columns = columnsFromFields(set.fields)
        const rows = decodeRows(set.rows as unknown[], columns, request.maxCellBytes)
        const page = boundedCells(rows, pageSize, request.maxBytes)
        const hasMore = rows.length > page.length
        if (hasMore && request.continuable) {
          buffers.push({
            columns, rows, position: page.length, pageSize,
            ...(request.maxCellBytes === undefined ? {} : { maxCellBytes: request.maxCellBytes }),
            ...(request.maxBytes === undefined ? {} : { maxBytes: request.maxBytes }),
          })
        }
        // Diagnostics belong to the statement once; Host concatenates every result's warnings.
        results.push(this.#rowsOutcome(request.sql, columns, page, hasMore, results.length === 0 ? warnings : []))
      } else {
        results.push(this.#statusOutcome(request.sql, set.rows, results.length === 0 ? warnings : []))
      }
    }
    this.#pendingSets = buffers
    this.#servedSet = buffers[0]
    let outParams: Record<string, CellValue> | undefined
    if (outs.length > 0) {
      const [rawOut, fieldsOut] = await this.#invoke(`SELECT ${outs.map((out) => `${out.variable} AS ${quoteIdentifier(out.name)}`).join(', ')}`, undefined, true, signal)
      const columns = outParamColumns(fieldsOut)
      const decoded = decodeRows(Array.isArray(rawOut) ? rawOut as unknown[] : [], columns, request.maxCellBytes)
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
      return this.#serveBuffered(buffered, intLimit(request.maxRows, 1), request.maxCellBytes, request.maxBytes)
    }
    const cursor = this.#cursor
    if (cursor === undefined) throw new DriverFault('unsupported', 'No paginated read is active on this session; continuation is unavailable.', { driverCode: 'DC_NO_CURSOR' })
    if (request.signal.aborted) { this.#cursor = undefined; throw cancelledFault() }
    const maxRows = intLimit(request.maxRows, 1)
    const maxCellBytes = request.maxCellBytes ?? cursor.maxCellBytes
    try {
      const [raw, fields] = await this.#invoke(paginateRead(cursor.sql, maxRows, cursor.offset), cursor.values, true, request.signal)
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
      const decoded = boundedDecode(rawRows, cursor.columns, maxRows, maxCellBytes, request.maxBytes)
      const rows = decoded.rows
      const hasMore = rawRows.length > decoded.consumed
      cursor.offset += decoded.consumed
      if (!hasMore) this.#cursor = undefined
      const warnings = await this.#warnings('always', request.signal)
      return { rows, hasMore, warnings }
    } catch (error) {
      this.#cursor = undefined
      if (request.signal.aborted) throw cancelledFault()
      throw error
    }
  }

  /** One page of a buffered result set; an exhausted set leaves the queue. */
  #serveBuffered(set: BufferedSet, size: number, maxCellBytes?: number, maxBytes?: number): RowsChunk {
    const limit = maxCellBytes ?? set.maxCellBytes
    const candidates = set.rows.slice(set.position, set.position + size)
      .map((row) => limit === undefined ? [...row] : row.map((cell) => truncateCell(cell, limit)))
    const page = boundedCells(candidates, size, maxBytes ?? set.maxBytes)
    set.position += page.length
    const hasMore = set.position < set.rows.length
    this.#servedSet = set
    if (!hasMore) this.#retireSet(set)
    return { rows: page, hasMore, warnings: [] }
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
    const entry = this.#active[0]
    if (entry === undefined) { this.#lastCancelOutcome = 'idle'; return }
    if (this.#cancelConfirmedEntry === entry) return
    if (this.#cancelPromise !== undefined) { await this.#cancelPromise; return }
    // The entry object, not a counter or a 100-character prefix, is the cancellation identity.
    const attempt = this.#killQuery(entry)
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
  async #killQuery(entry: ActiveEntry): Promise<void> {
    const threadId = this.#threadId
    if (!Number.isSafeInteger(threadId) || threadId <= 0) {
      this.#lastCancelOutcome = 'failed'
      this.#invalidateAfterCancelFailure()
      throw new DriverFault('disconnect', 'The MySQL query could not be cancelled: the connection has no usable thread id.', { driverCode: 'DC_CANCEL_FAILED' })
    }
    let killer: MysqlConnection | undefined
    let failure: unknown
    try {
      killer = await this.#connectSecondary(undefined)
      const [processRows] = await killer.query('SELECT INFO AS info FROM information_schema.PROCESSLIST WHERE ID = ?', [threadId]) as unknown as [ObjectRow[], unknown]
      const running = textField(processRows[0]?.info)
      // Entry identity plus the exact executed SQL (client-formatted text for CALL): if the entry
      // finished and another statement started in the meantime, active[0] is no longer this entry.
      // While a CALL runs, PROCESSLIST.INFO reports the statement inside the procedure (for example
      // `SELECT SLEEP(...)`), not the outer CALL. A text-protocol CALL entry is safe to kill once
      // it is still the active entry: public execute() is serialised, so no next statement can
      // have started through this session. All other protocols still require exact executed SQL.
      const ours = this.#active[0] === entry && (entry.call === true || (running !== undefined && sameExecutedStatement(running, entry.sql)))
      if (!ours) {
        this.#lastCancelOutcome = 'already-finished'
        return
      }
      await killer.query(`KILL QUERY ${threadId}`)
      this.#lastCancelOutcome = 'killed'
      this.#cancelConfirmedEntry = entry
    } catch (error) {
      failure = error
    } finally {
      const secondary = killer
      if (secondary !== undefined) await closeWithGrace(() => secondary.end(), () => secondary.destroy(), 250)
    }
    if (failure !== undefined) {
      this.#lastCancelOutcome = 'failed'
      this.#invalidateAfterCancelFailure()
      throw new DriverFault('disconnect', `The MySQL query could not be cancelled: ${failure instanceof Error ? failure.message : String(failure)}`, { driverCode: 'DC_CANCEL_FAILED' })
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
    } catch (error) {
      this.#readOnlyVerified = false
      if (aborted(signal) || isConnectionFatal(error)) throw error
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
      this.#routinesState.value = false
    } else {
      try {
        await this.#rows('SELECT ROUTINE_NAME FROM information_schema.ROUTINES LIMIT 1', undefined, signal)
        this.#routinesState.value = true
      } catch (error) {
        if (isConnectionFatal(error)) throw error
        this.#routinesState.value = false
        routines = signal.aborted
          ? unavailable('probe-failed', 'The probe was cancelled while checking routines.')
          : probeUnavailable(error, true)
      }
    }

    // Every declared feature gets an entry; only the three probed ones differ from their declaration.
    const features = deriveFeatureStates({ features: this.#profile.features }, {
      'catalog.routines': routines, 'planner.estimated': estimated, 'planner.analyze': analyze,
    })
    const facts: ProbeResult['facts'] = {
      readOnlyEnforcement, stringEscapes, statementTimeout: this.#statementTimeout,
      ...(this.#tls === undefined ? { tls: 'disabled' } : { tls: this.#tls }),
      ...(auroraVersion === undefined ? {} : { auroraVersion }),
    }
    return { serverVersion, features, facts }
  }

  /** Object rows of a plan statement (one object per line of output). */
  async #planRows(sql: string, signal: AbortSignal, values?: readonly unknown[]): Promise<{ readonly columns: string[]; readonly rows: ObjectRow[] }> {
    const [result] = await this.#invoke(sql, values, false, signal)
    if (!Array.isArray(result)) return { columns: [], rows: [] }
    const rows = result as ObjectRow[]
    const columns = rows.length === 0 ? [] : Object.keys(rows[0]!)
    return { columns, rows }
  }

  /** The first value of every output row joined by newlines: the one-column shape of `EXPLAIN FORMAT=JSON` and `EXPLAIN ANALYZE`. */
  async #planText(sql: string, signal: AbortSignal, values?: readonly unknown[]): Promise<string> {
    const { rows } = await this.#planRows(sql, signal, values)
    const lines: string[] = []
    for (const row of rows) {
      const first = Object.values(row).find((value) => value !== null && value !== undefined)
      if (first === undefined) continue
      lines.push(typeof first === 'string' ? first : Buffer.isBuffer(first) ? first.toString('utf8') : String(first))
    }
    return lines.join('\n')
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
