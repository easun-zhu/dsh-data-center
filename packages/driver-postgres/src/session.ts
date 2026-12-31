/**
 * The single-connection PostgreSQL session: execute, server-side cursor continuation, cancel,
 * transactions (ReadyForQuery truth, savepoints), notice buffering, result column typing, probe.
 */
import { createHash } from 'node:crypto'
import { rowBytes } from '@dsh-data-center/driver-sdk/cells'
import type {
  CatalogFacet, ContinuationFacet, ContinueRequest, DialectRuntime, DriverSession, DriverSessionFacets, EditFacet, ExecuteRequest, PlannerFacet, ProbeResult,
  RowsChunk, SessionAdminFacet, StatementOutcome, TransactionBeginOptions, TransactionFacet, TransactionStatus,
} from '@dsh-data-center/driver-sdk/runtime'
import { deriveFeatureStates, leadingKeyword, leadingStatement, raceAbort, transactionEffect, withSqlLexicalOverrides } from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ColumnMetadata, Diagnostic, EffectiveCapabilities, FeatureState, IsolationLevel, ResultSet } from '@dsh-data-center/driver-sdk/wire'
import { closeClientQuietly, destroyClientStream } from './async-util.ts'
import { createPostgresDialect, cursorStatement, firstKeyword, POSTGRES_TRIVIA, quoteIdentifier, type CursorStatement } from './dialect.ts'
import { postgresProduct, MIN_SERVER_VERSION } from './manifest.ts'
import { createSessionAdminFacet } from './admin.ts'
import { createCatalogFacet } from './catalog.ts'
import {
  CANCEL_TIMEOUT_MS, CURSOR_CLOSE_TIMEOUT_MS, type PostgresClientLike, type PostgresCursorFactory, type PostgresCursorLike,
  type PostgresField, type PostgresNotice, type PostgresQueryResult, type QueryRunner,
} from './client.ts'
import {
  builtinTypeInfo, columnFromField, decodeCell, encodeCell, limitCell, serverBool, typeInfoFromRow, type PgTypeInfo, type PgTypeRow,
} from './codec.ts'
import { createPgCursor } from './cursor.ts'
import { createPostgresEditFacet } from './edit.ts'
import { postgresQueryTypes } from './pg-types.ts'
import { cancelledError, classifyError, classifyFault, makeDriverError } from './errors.ts'
import { createPlannerFacet } from './planner.ts'

export interface PostgresSessionOptions {
  readonly client: PostgresClientLike
  readonly pid: number
  readonly access: 'read-only' | 'read-write'
  readonly defaultNamespace?: readonly string[]
  readonly createCancelClient: () => PostgresClientLike
  /** Extra connection used to read pg_type / pg_attribute while the main client has a portal suspended. */
  readonly createLookupClient?: () => PostgresClientLike
  readonly cancelTimeoutMs?: number
  /** Deadline for closing a result portal (Close + Sync); a close that overruns it invalidates the session. */
  readonly closeTimeoutMs?: number
  /**
   * The server-side statement bound that took effect at connect (`SET statement_timeout`, milliseconds).
   * The Host's timer remains either way; a portal that stays open across pages lifts the bound (see
   * `#liftStatementTimeout`) because the server's timer keeps running while a portal is suspended.
   */
  readonly statementTimeoutMs?: number
  /** Initial session value; refreshed when the session itself changes it. Defaults to on (the PG default). */
  readonly standardConformingStrings?: boolean
  /** Test seam: replaces pg-cursor; production always uses the portal implementation. */
  readonly createCursor?: PostgresCursorFactory
}

interface CursorState {
  /** Statement text the portal was prepared from: what pg_stat_activity reports during a fetch. */
  readonly sql: string
  /** Page size used when a fetch asks for maxRows <= 0. */
  readonly limit: number
  columns: readonly ColumnMetadata[]
  /** Resolved type of every column (by OID), kept so later pages decode like the first. */
  infos: readonly (PgTypeInfo | undefined)[]
  /** RowDescription fields, kept so a portal that completes later can resolve its types. */
  readonly fields: readonly PostgresField[]
  readonly cursor: PostgresCursorLike
  /** Rows already read from the portal and not returned because a row or byte budget was reached. */
  pending: unknown[][]
  readonly maxCellBytes?: number
}

/** An ordinary (non-portal) row result held in memory so maxRows can page it like a portal. */
interface BufferedState {
  readonly sql: string
  readonly limit: number
  readonly columns: readonly ColumnMetadata[]
  readonly infos: readonly (PgTypeInfo | undefined)[]
  readonly raw: readonly (readonly unknown[])[]
  offset: number
  readonly maxCellBytes?: number
}

/** Mirrors the Host's savepoint-name rule; the name is quoted on the wire anyway. */
const SAVEPOINT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

const TYPE_SQL = 'SELECT t.oid, t.typname, t.typtype, COALESCE(t.typelem, 0), COALESCE(t.typbasetype, 0), n.nspname '
  + 'FROM pg_type t LEFT JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.oid = ANY($1::oid[])'
const SOURCE_SQL = 'SELECT a.attrelid, a.attnum, n.nspname, c.relname, a.attname '
  + 'FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace '
  + 'WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped'
/**
 * What our own backend is running, hashed over the whitespace-normalised full text so a long statement
 * is matched as a whole (the listing itself is cut at `track_activity_query_size`).
 */
const CANCEL_TARGET_SQL = "SELECT a.query, md5(regexp_replace(a.query, E'\\\\s+', ' ', 'g')), octet_length(a.query), "
  + 'pg_size_bytes(current_setting(\'track_activity_query_size\'))::int '
  + 'FROM pg_stat_activity a WHERE a.pid = $1 AND a.state = \'active\''

function nonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(Math.trunc(value), Number.MAX_SAFE_INTEGER - 1)
}

/** A positive byte limit or undefined (absent / disabled / nonsense means no truncation). */
function byteLimit(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return Math.floor(value)
}

function textOf(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  return String(value)
}

/** Whitespace collapsed and trimmed: how two spellings of one statement are compared. */
export function normalizeStatement(text: string): string { return text.replace(/\s+/g, ' ').trim() }

/** The md5 PostgreSQL computes over `regexp_replace(query, '\s+', ' ', 'g')` (not trimmed). */
export function statementMd5(text: string): string { return createHash('md5').update(text.replace(/\s+/g, ' ')).digest('hex') }

/**
 * Whether one `pg_stat_activity` row (`query, md5, octet_length, track_size`) describes `target`.
 * The md5 of the server's whitespace-normalised text decides. Only when the listing was cut at
 * `track_activity_query_size` (the byte length says so) may the surviving text be a prefix; a
 * different complete statement that merely happens to be a prefix must not match.
 */
export function cancelTargetMatches(row: readonly unknown[], target: string): boolean {
  const [queryText, serverMd5] = row
  if (typeof queryText !== 'string' || queryText === '') return false
  const normalized = normalizeStatement(target)
  if (normalized === '') return false
  if (typeof serverMd5 === 'string' && serverMd5.toLowerCase() === statementMd5(target)) return true
  const listed = normalizeStatement(queryText)
  if (listed === '') return false
  // A whitespace-only spelling difference still describes the same statement.
  if (listed === normalized) return true
  const bytes = Number(row[2])
  const track = Number(row[3])
  if (!Number.isFinite(bytes) || !Number.isFinite(track) || track <= 0 || bytes < track) return false
  return normalized.startsWith(listed)
}

/** A protocol notice as a statement diagnostic: NOTICE → notice, WARNING → warning, INFO / LOG / DEBUG → info. */
export function noticeDiagnostic(notice: PostgresNotice): Diagnostic | undefined {
  const message = typeof notice.message === 'string' ? notice.message : ''
  const severity = (typeof notice.severity === 'string' ? notice.severity : '').toUpperCase()
  if (message === '' && severity === '') return undefined
  const level: Diagnostic['level'] = severity === 'WARNING' ? 'warning' : severity === 'NOTICE' ? 'notice' : 'info'
  const code = typeof notice.code === 'string' && notice.code !== '' ? notice.code : undefined
  return { level, message, ...(code === undefined ? {} : { code, sqlState: code }) }
}

/** The server's command tag (`SELECT 3`, `INSERT 0 1`, `CREATE TABLE`); the leading keyword when the driver has none. */
function leadingTag(sql: string): string {
  return leadingKeyword(sql, POSTGRES_TRIVIA) ?? ''
}

/** Affected rows of a status result: pg's parsed row count, else the count inside the command tag, else 0. */
function affectedRowsOf(rowCount: number | null, commandTag: string): number {
  if (typeof rowCount === 'number' && Number.isFinite(rowCount) && rowCount >= 0) return rowCount
  const match = /^(?:INSERT \d+ |UPDATE |DELETE |MERGE |SELECT |FETCH |MOVE |COPY )(\d+)$/.exec(commandTag)
  return match === null ? 0 : Number(match[1])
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

function savepointStatement(action: 'SAVEPOINT' | 'ROLLBACK TO SAVEPOINT', name: string): string {
  if (typeof name !== 'string' || !SAVEPOINT_NAME.test(name)) {
    throw makeDriverError('unsupported', `A PostgreSQL savepoint name must match ${SAVEPOINT_NAME.source}.`, { driverCode: 'DC_SAVEPOINT_NAME', retryable: false })
  }
  return `${action} ${quoteIdentifier(name)}`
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
  get authoring() {
    return withSqlLexicalOverrides(postgresProduct.authoring, {
      stringEscape: this.#standardConformingStrings ? 'standard' : 'backslash',
    })
  }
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
  readonly #createLookupClient: (() => PostgresClientLike) | undefined
  readonly #cancelTimeoutMs: number
  readonly #closeTimeoutMs: number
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
  /** A statement failed while the server transaction was open; cleared only by a successful statement. */
  #statementAborted = false
  #endedDisposition: Extract<TransactionStatus, { state: 'ended' }>['disposition'] | undefined
  #isolation: IsolationLevel | undefined
  #cursor: CursorState | undefined
  #buffer: BufferedState | undefined
  #lookupClient: PostgresClientLike | undefined
  #refreshingStandardStrings = false
  #standardConformingStrings: boolean
  #fetching = false
  #cancelInFlight: Promise<void> | undefined
  /** Statements in flight on the backend, oldest first; the head is what the backend is executing. */
  readonly #active: string[] = []
  /** Server notices not yet attached to a statement; the next user statement takes them all. */
  readonly #notices: Diagnostic[] = []
  /** Verbatim `CommandComplete` text of the statement that just finished on this connection. */
  #commandTag: string | undefined
  /** User types resolved from pg_type, by OID (built-in OIDs come from the codec table). */
  readonly #typeByOid = new Map<number, PgTypeInfo>()
  readonly #typeRows = new Map<number, PgTypeRow>()
  /** `attrelid` → (`attnum` → table / column names); an empty map means "looked up, nothing visible". */
  readonly #sources = new Map<number, Map<number, ColumnMetadata['source']>>()

  constructor(options: PostgresSessionOptions) {
    this.#client = options.client
    this.#pid = options.pid
    this.#access = options.access
    this.#defaultNamespace = options.defaultNamespace === undefined ? [] : [...options.defaultNamespace]
    this.#createCancelClient = options.createCancelClient
    this.#createLookupClient = options.createLookupClient
    this.#cancelTimeoutMs = options.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS
    this.#closeTimeoutMs = options.closeTimeoutMs ?? CURSOR_CLOSE_TIMEOUT_MS
    this.#statementTimeoutMs = options.statementTimeoutMs
    this.#standardConformingStrings = options.standardConformingStrings !== false
    this.#createCursor = options.createCursor ?? createPgCursor
    this.dialect = createPostgresDialect(() => this.#standardConformingStrings)
    this.continuation = {
      fetch: (request) => this.#fetchContinuation(request),
      close: () => this.#closeCursor(),
    }
    this.transaction = {
      begin: async (signal, options) => {
        await this.#closeCursor()
        await this.#transactionQuery(beginStatement(options), signal)
        this.#inTransaction = true
        this.#statementAborted = false
        this.#endedDisposition = undefined
        this.#isolation = options?.isolation
      },
      commit: async (signal) => {
        await this.#closeCursor()
        try {
          const result = await this.#transactionQuery('COMMIT', signal)
          // ReadyForQuery says whether the transaction ended; the command tag says how (an aborted
          // transaction answers COMMIT with ROLLBACK, not with an error).
          this.#refreshTransaction()
          this.#statementAborted = false
          this.#isolation = undefined
          const tag = this.#commandTagOf(result.command, 'COMMIT')
          if (tag === 'COMMIT') {
            this.#endedDisposition = 'committed'
            return { commandTag: tag }
          }
          if (tag === 'ROLLBACK') {
            this.#endedDisposition = 'rolled-back'
            return { commandTag: tag }
          }
          throw makeDriverError('disconnect', `PostgreSQL answered COMMIT with "${tag}"; whether the transaction was committed is unknown.`, { driverCode: 'DC_COMMIT_UNKNOWN' })
        } catch (error) {
          this.#refreshTransaction()
          throw error
        }
      },
      rollback: async (signal) => {
        await this.#closeCursor()
        try {
          await this.#transactionQuery('ROLLBACK', signal)
          this.#inTransaction = false
          this.#statementAborted = false
          this.#endedDisposition = 'rolled-back'
          this.#isolation = undefined
        } catch (error) {
          this.#refreshTransaction()
          throw error
        }
      },
      status: async (): Promise<TransactionStatus> => {
        const open = this.#readInTransaction()
        if (open) {
          return {
            state: 'open', aborted: this.#readAborted() || this.#statementAborted,
            ...(this.#isolation === undefined ? {} : { isolation: this.#isolation }),
          }
        }
        if (this.#endedDisposition !== undefined) return { state: 'ended', disposition: this.#endedDisposition }
        return { state: 'none' }
      },
      savepoint: async (name, signal) => {
        const sql = savepointStatement('SAVEPOINT', name)
        await this.#closeCursor()
        await this.#transactionQuery(sql, signal)
      },
      rollbackTo: async (name, signal) => {
        const sql = savepointStatement('ROLLBACK TO SAVEPOINT', name)
        await this.#closeCursor()
        await this.#transactionQuery(sql, signal)
      },
    }
    const runner: QueryRunner = { query: (sql, values = [], signal) => this.#rawQuery(sql, values, signal) }
    this.catalog = createCatalogFacet(runner, this.dialect, { defaultNamespace: this.#defaultNamespace })
    this.planner = createPlannerFacet(runner)
    this.sessions = createSessionAdminFacet(runner, this.#pid)
    this.edit = createPostgresEditFacet(this.dialect)
    this.facets = {
      continuation: this.continuation, transaction: this.transaction, catalog: this.catalog,
      planner: this.planner, sessions: this.sessions, edit: this.edit,
    }
    this.#client.on('error', (error: unknown) => { this.#fatalError = error })
    this.#client.on('notice', (notice: PostgresNotice) => {
      const diagnostic = noticeDiagnostic(notice)
      if (diagnostic !== undefined) this.#notices.push(diagnostic)
    })
    // pg keeps only the first word of a command tag; the verbatim tag (`INSERT 0 3`) is read off the wire.
    this.#client.connection?.on?.('commandComplete', (message) => {
      if (typeof message?.text === 'string') this.#commandTag = message.text
    })
  }

  /** SessionRuntime may retire an idle warm lease before its next operation reports the fatal socket error. */
  get closed(): boolean { return this.#closed || this.#invalidated || this.#fatalError !== undefined }

  #assertUsable(): void {
    if (this.#closed) throw makeDriverError('protocol', 'The PostgreSQL session is closed.', { driverCode: 'DC_SESSION_CLOSED', retryable: false })
    if (this.#invalidated) {
      throw makeDriverError('disconnect', this.#invalidReason ?? 'The PostgreSQL session is no longer usable.', { driverCode: 'DC_SESSION_INVALIDATED', retryable: false })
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
    if (status === 'I' || status === 'T' || status === 'E') {
      const was = this.#inTransaction
      this.#inTransaction = status !== 'I'
      if (status === 'I' || !was) this.#isolation = undefined
    }
  }

  #settleTransaction(sql: string, succeeded: boolean): void {
    const status = this.#client.getTransactionStatus?.()
    if (status === 'I' || status === 'T' || status === 'E') {
      const was = this.#inTransaction
      this.#inTransaction = status !== 'I'
      if (status === 'I' || !was) this.#isolation = undefined
      if (status === 'I' && was) {
        const effect = transactionEffect(sql, TRANSACTION_RULES)
        const keyword = leadingKeyword(sql, POSTGRES_TRIVIA)
        this.#endedDisposition = effect === 'end'
          ? keyword === 'COMMIT' || keyword === 'END' ? 'committed' : keyword === 'ROLLBACK' || keyword === 'ABORT' ? 'rolled-back' : 'unknown'
          : 'unknown'
      }
      return
    }
    if (!succeeded) return
    const effect = transactionEffect(sql, TRANSACTION_RULES)
    if (effect === 'begin') { this.#inTransaction = true; this.#endedDisposition = undefined }
    else if (effect === 'end') {
      const keyword = leadingKeyword(sql, POSTGRES_TRIVIA)
      this.#inTransaction = false
      this.#endedDisposition = keyword === 'COMMIT' || keyword === 'END' ? 'committed' : keyword === 'ROLLBACK' || keyword === 'ABORT' ? 'rolled-back' : 'unknown'
      this.#isolation = undefined
    }
  }

  /** Every notice buffered so far, detached from the session. */
  #takeNotices(): Diagnostic[] {
    return this.#notices.splice(0, this.#notices.length)
  }

  /**
   * Transaction control statements have no result channel for diagnostics. Drop only what those
   * statements themselves produced; notices already buffered before the call still belong to the
   * next user statement.
   */
  async #transactionQuery(sql: string, signal?: AbortSignal): Promise<PostgresQueryResult> {
    const mark = this.#notices.length
    try {
      return await this.#rawQuery(sql, [], signal)
    } finally {
      if (this.#notices.length > mark) this.#notices.splice(mark)
    }
  }

  /** pg's first word of the tag, else the leading keyword (the verbatim wire tag is read where the statement resolves). */
  #commandTagOf(command: string | null | undefined, sql: string): string {
    const tag = typeof command === 'string' ? command.trim() : ''
    return tag !== '' ? tag.toUpperCase() : leadingTag(sql)
  }

  /** The verbatim tag the wire listener recorded (a method so control-flow analysis does not pin the field to its reset value). */
  #wireTag(): string | undefined {
    const tag = this.#commandTag
    return typeof tag === 'string' && tag.trim() !== '' ? tag.trim() : undefined
  }

  /** A failure leaves the session as a DriverFault (kind, codes, server details), the raw error as its cause. */
  #asFault(error: unknown): unknown {
    return classifyFault(error)
  }

  /* -------------------------------------------------------------------------- */
  /* Result column typing                                                      */
  /* -------------------------------------------------------------------------- */

  #infoFor(oid: number): PgTypeInfo | undefined {
    return this.#typeByOid.get(oid) ?? builtinTypeInfo(oid)
  }

  #sourceFor(field: PostgresField): ColumnMetadata['source'] | undefined {
    const tableID = Number(field.tableID ?? 0)
    const columnID = Number(field.columnID ?? 0)
    if (!(tableID > 0) || !(columnID > 0)) return undefined
    return this.#sources.get(tableID)?.get(columnID)
  }

  #columnsFromCache(fields: readonly PostgresField[]): { columns: ColumnMetadata[]; infos: (PgTypeInfo | undefined)[] } {
    const infos = fields.map((field) => this.#infoFor(Number(field.dataTypeID)))
    const columns = fields.map((field, index) => {
      const source = this.#sourceFor(field)
      return columnFromField(field, index, { info: infos[index], ...(source === undefined ? {} : { source }) })
    })
    return { columns, infos }
  }

  /**
   * Resolve user types (pg_type) and table columns (pg_attribute) for a finished statement. Only
   * callable while the connection is idle (no suspended portal); a lookup that fails leaves the
   * columns as the built-in table knows them ("拿不到省略").
   */
  async #resolveColumns(fields: readonly PostgresField[], external = false): Promise<{ columns: ColumnMetadata[]; infos: (PgTypeInfo | undefined)[] }> {
    const unknownTypes = new Set<number>()
    const unknownTables = new Set<number>()
    for (const field of fields) {
      const oid = Number(field.dataTypeID)
      if (!Number.isInteger(oid) || oid <= 0) continue
      if (this.#infoFor(oid) === undefined) unknownTypes.add(oid)
      const tableID = Number(field.tableID ?? 0)
      if (tableID > 0 && !this.#sources.has(tableID)) unknownTables.add(tableID)
    }
    if (unknownTypes.size > 0) await this.#loadTypes([...unknownTypes], external)
    if (unknownTables.size > 0) await this.#loadSources([...unknownTables], external)
    return this.#columnsFromCache(fields)
  }

  /** Best-effort catalog lookup: only a dead session is remembered (the next call reports it). */
  async #lookup(sql: string, oids: readonly number[]): Promise<readonly unknown[][] | undefined> {
    try {
      return (await this.#rawQuery(sql, [oids])).rows
    } catch (error) {
      const kind = classifyError(error).kind
      if (kind === 'disconnect' || kind === 'protocol') this.#fatalError = error
      return undefined
    }
  }

  /** Lazily dial the lookup connection; undefined means "not configured or not available". */
  async #ensureLookupClient(): Promise<PostgresClientLike | undefined> {
    if (this.#lookupClient !== undefined) return this.#lookupClient
    if (this.#createLookupClient === undefined) return undefined
    let client: PostgresClientLike | undefined
    try {
      client = this.#createLookupClient()
      client.on('error', () => undefined)
      await client.connect()
      this.#lookupClient = client
      return client
    } catch {
      if (client !== undefined) await closeClientQuietly(client, 100).catch(() => undefined)
      return undefined
    }
  }

  /** pg_type / pg_attribute read on the auxiliary connection while the main one owns a suspended portal. */
  async #lookupExternal(sql: string, oids: readonly number[]): Promise<readonly unknown[][] | undefined> {
    const client = await this.#ensureLookupClient()
    if (client === undefined) return undefined
    try {
      const result = await client.query({ text: sql, values: [oids], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes })
      return result.rows
    } catch (error) {
      const kind = classifyError(error).kind
      if (kind === 'disconnect' || kind === 'protocol') {
        this.#lookupClient = undefined
        await closeClientQuietly(client, 100).catch(() => undefined)
      }
      return undefined
    }
  }

  async #loadTypes(oids: readonly number[], external = false): Promise<void> {
    const fetch = (target: readonly number[]): Promise<readonly unknown[][] | undefined> =>
      external ? this.#lookupExternal(TYPE_SQL, target) : this.#lookup(TYPE_SQL, target)
    const rows = await fetch(oids)
    if (rows === undefined) return
    const remember = (row: readonly unknown[]): void => {
      const oid = Number(row[0])
      const name = row[1]
      const kind = row[2]
      if (!Number.isInteger(oid) || oid <= 0 || typeof name !== 'string' || name === '' || typeof kind !== 'string' || kind === '') return
      this.#typeRows.set(oid, { oid, name, kind, elementOid: Number(row[3]) || 0, baseOid: Number(row[4]) || 0, ...(typeof row[5] === 'string' ? { schema: row[5] } : {}) })
    }
    for (const row of rows) remember(row)
    // Element / base types the first batch depends on (arrays of user types, domains) are fetched too.
    const dependencies = new Set<number>()
    this.#resolveTypeRows()
    for (const row of this.#typeRows.values()) {
      if (this.#typeByOid.has(row.oid)) continue
      if (row.name.startsWith('_') && row.elementOid > 0 && !this.#knownType(row.elementOid)) dependencies.add(row.elementOid)
      if (row.kind === 'd' && row.baseOid > 0 && !this.#knownType(row.baseOid)) dependencies.add(row.baseOid)
    }
    if (dependencies.size > 0) {
      const more = await fetch([...dependencies])
      if (more !== undefined) for (const row of more) remember(row)
    }
    this.#resolveTypeRows()
  }

  #knownType(oid: number): boolean { return this.#infoFor(oid) !== undefined }

  /** Resolve in dependency order: a pass fills what its dependencies already know; three passes cover array-of-domain depth. */
  #resolveTypeRows(): void {
    for (let pass = 0; pass < 3; pass += 1) {
      for (const [oid, row] of this.#typeRows) {
        if (this.#typeByOid.has(oid)) continue
        const info = typeInfoFromRow(row, (dependency) => this.#infoFor(dependency))
        if (info !== undefined) this.#typeByOid.set(oid, info)
      }
    }
  }

  async #loadSources(tableOids: readonly number[], external = false): Promise<void> {
    const rows = external ? await this.#lookupExternal(SOURCE_SQL, tableOids) : await this.#lookup(SOURCE_SQL, tableOids)
    if (rows === undefined) return
    for (const oid of tableOids) if (!this.#sources.has(oid)) this.#sources.set(oid, new Map())
    for (const row of rows) {
      const tableID = Number(row[0])
      const columnID = Number(row[1])
      const namespace = row[2]
      const table = row[3]
      const column = row[4]
      if (!Number.isInteger(tableID) || !Number.isInteger(columnID)) continue
      if (typeof namespace !== 'string' || typeof table !== 'string' || typeof column !== 'string') continue
      const columns = this.#sources.get(tableID) ?? new Map<number, ColumnMetadata['source']>()
      columns.set(columnID, { namespace, table, column })
      this.#sources.set(tableID, columns)
    }
  }

  #decodeRows(
    rows: readonly (readonly unknown[])[], columns: readonly ColumnMetadata[], infos: readonly (PgTypeInfo | undefined)[], maxCellBytes?: number,
  ): CellValue[][] {
    return rows.map((row) => columns.map((column, index) => limitCell(decodeCell(row[index], column, infos[index]), maxCellBytes)))
  }

  /**
   * Decode only as many rows as this page's row and byte budgets admit. The first row is always
   * returned even when indivisible and larger than the budget; the Host then marks the result cut.
   */
  #decodePage(
    rows: readonly (readonly unknown[])[], columns: readonly ColumnMetadata[], infos: readonly (PgTypeInfo | undefined)[],
    maxRows: number, maxBytes: number | undefined, maxCellBytes: number | undefined,
  ): { readonly rows: CellValue[][]; readonly consumed: number } {
    const decoded: CellValue[][] = []
    const budget = maxBytes !== undefined && Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : undefined
    let used = 0
    for (const raw of rows) {
      if (decoded.length >= maxRows) break
      const row = this.#decodeRows([raw], columns, infos, maxCellBytes)[0]!
      const size = rowBytes(row)
      if (budget !== undefined && decoded.length > 0 && used + size > budget) break
      decoded.push(row)
      used += size
    }
    return { rows: decoded, consumed: decoded.length }
  }

  /* -------------------------------------------------------------------------- */
  /* Statement plumbing                                                        */
  /* -------------------------------------------------------------------------- */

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
  async #liftStatementTimeout(): Promise<void> {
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

  /** The restore after a failure must never mask the failure itself; a dead session is remembered. */
  async #restoreStatementTimeoutBestEffort(): Promise<void> {
    try { await this.#restoreStatementTimeout() } catch (error) { this.#fatalError = error }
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
    this.#commandTag = undefined
    const release = (): void => { const index = this.#active.indexOf(text); if (index >= 0) this.#active.splice(index, 1) }
    const promise = this.#client.query({ text, values: [...values], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes })
    const wasOpen = this.#readInTransaction()
    let result: PostgresQueryResult
    try {
      result = await raceAbort(promise, signal, {
        onAbort: () => { void this.cancel('user').catch(() => undefined) },
        abortedError: () => cancelledError(),
      })
      this.#settleTransaction(text, true)
      this.#statementAborted = false
      // The wire listener saw the verbatim tag (`INSERT 0 3`) where pg kept only its first word; read it
      // now, before any catalog lookup runs another statement over the same listener.
      const wireTag = this.#wireTag()
      const finalResult = wireTag === undefined ? result : { ...result, command: wireTag }
      await this.#refreshStandardStrings(text)
      return finalResult
    } catch (error) {
      this.#settleTransaction(text, false)
      // pg can reject the query promise just before its ReadyForQuery callback updates the cached
      // status. A server-side error in an open transaction still puts the block in E for every
      // subsequent command except ROLLBACK TO / ROLLBACK; retain that fact until success proves recovery.
      if (wasOpen && this.#readInTransaction()) this.#statementAborted = true
      throw this.#asFault(error)
    } finally {
      release()
    }
  }

  /**
   * `standard_conforming_strings` decides how literals are rendered and how the SDK splits SQL.
   * The driver sets it to on at connect. Whenever a statement may mutate session GUCs, read the real
   * value back and adapt the dialect. If that proof fails, retain neither the old profile nor the
   * connection: the Host safety gate cannot split SQL under an unknown lexical mode.
   */
  async #refreshStandardStrings(sql: string): Promise<void> {
    if (this.#refreshingStandardStrings) return
    const keyword = leadingKeyword(sql, POSTGRES_TRIVIA)
    const gucStatement = keyword === 'SET' || keyword === 'RESET' || keyword === 'DISCARD'
    const mayChange = (gucStatement && (
      /\bstandard_conforming_strings\b/i.test(sql) || /\b(?:RESET|DISCARD)\s+ALL\b/i.test(sql)
    )) || keyword === 'CALL' || keyword === 'DO' || keyword === 'EXECUTE' || /\bset_config\s*\(/i.test(sql)
    if (!mayChange) return
    this.#refreshingStandardStrings = true
    try {
      const shown = await this.#rawQuery('SHOW standard_conforming_strings', [], undefined)
      const value = shown.rows[0]?.[0]
      if (typeof value !== 'string' || (value.toLowerCase() !== 'on' && value.toLowerCase() !== 'off')) {
        throw new Error('SHOW standard_conforming_strings returned no boolean GUC value')
      }
      this.#standardConformingStrings = value.toLowerCase() !== 'off'
    } catch (error) {
      this.#invalidated = true
      this.#invalidReason = 'The session lexical mode could not be refreshed after a GUC-changing statement.'
      throw makeDriverError('protocol', `The session lexical mode is unknown: ${error instanceof Error ? error.message : String(error)}`, {
        driverCode: 'DC_LEXICAL_CONTEXT_UNKNOWN', retryable: false,
      })
    } finally {
      this.#refreshingStandardStrings = false
    }
  }

  /**
   * Fetch the next batch from the portal. While the read is in flight the statement is registered
   * as active so the cancel path can match pg_stat_activity.query (the portal's original SQL).
   */
  async #readCursor(cursor: PostgresCursorLike, sql: string, rows: number, signal: AbortSignal): Promise<{ rows: unknown[][]; tag: string | undefined }> {
    this.#assertUsable()
    if (signal.aborted) throw cancelledError()
    this.#active.push(sql)
    this.#commandTag = undefined
    const release = (): void => { const index = this.#active.indexOf(sql); if (index >= 0) this.#active.splice(index, 1) }
    try {
      const batch = await raceAbort(cursor.read(rows), signal, {
        onAbort: () => { void this.cancel('user').catch(() => undefined) },
        abortedError: () => cancelledError(),
      })
      // Captured before anything else runs on the connection (a completed portal has answered CommandComplete).
      return { rows: batch, tag: this.#wireTag() }
    } catch (error) {
      throw this.#asFault(error)
    } finally {
      release()
    }
  }

  /**
   * Close one portal under a short deadline of its own: the close runs on the caller's path (next
   * statement, transaction control, continuation close) and a portal that stays open across pages has
   * no server-side bound. A close that fails or overruns leaves the protocol state unknown, so the
   * session is invalidated and the socket dropped.
   */
  async #closePortal(cursor: PostgresCursorLike): Promise<void> {
    try {
      await raceAbort(cursor.close(), undefined, {
        timeoutMs: Math.max(50, this.#closeTimeoutMs),
        onTimeout: () => destroyClientStream(this.#client),
        timeoutError: () => makeDriverError('disconnect', 'Closing the result cursor timed out.', { driverCode: 'DC_CURSOR_CLOSE_TIMEOUT' }),
      })
    } catch (error) {
      this.#invalidReason = 'The result cursor could not be closed; the PostgreSQL session is no longer usable.'
      this.#invalidated = true
      throw error
    }
  }

  /** Close the open portal (if any) and settle whether a transaction is still open. */
  async #closeCursor(): Promise<void> {
    // A buffered (non-portal) result holds no wire resource, but a new statement releases it too.
    this.#buffer = undefined
    const state = this.#cursor
    if (state === undefined) return
    // Closing talks to the server: say so at once on a closed or invalidated session instead of waiting on it.
    this.#assertUsable()
    this.#cursor = undefined
    try {
      await this.#closePortal(state.cursor)
    } finally {
      this.#refreshTransaction()
      await this.#restoreStatementTimeout()
    }
  }

  async execute(request: ExecuteRequest): Promise<StatementOutcome> {
    this.#assertUsable()
    // One continuation per session: a new statement releases the previous portal/buffer before it runs.
    if (this.#cursor !== undefined || this.#buffer !== undefined) await this.#closeCursor()
    if (request.signal.aborted) throw cancelledError()
    const maxRows = nonNegativeInt(request.maxRows)
    const maxCellBytes = byteLimit(request.maxCellBytes)
    // Unbindable values are refused before any SQL runs (opaque → unsupported, malformed numbers → data).
    const values = (request.params ?? []).map((cell) => encodeCell(cell))
    const statement = cursorStatement(request.sql)
    try {
      if (statement?.plan !== undefined) {
        const result = await this.#executeCursor(request.sql, statement, values, maxRows, request.continuable, request.signal, maxCellBytes, request.maxBytes)
        return { results: [{ ...result, warnings: this.#takeNotices() }] }
      }
      const result = await this.#rawQuery(request.sql, values, request.signal)
      const { columns, infos } = await this.#resolveColumns(result.fields)
      const commandTag = this.#commandTagOf(result.command, request.sql)
      if (columns.length === 0) {
        const status: Extract<ResultSet, { kind: 'status' }> = { kind: 'status', commandTag, affectedRows: affectedRowsOf(result.rowCount, commandTag), warnings: this.#takeNotices() }
        return { results: [status] }
      }
      // Ordinary (non-portal) statements can still return many rows (SHOW ALL, EXPLAIN, CALL …).
      // Apply maxRows and keep a continuable in-memory tail so the same hasMore/fetch contract holds.
      const decoded = this.#decodePage(result.rows, columns, infos, maxRows, request.maxBytes, maxCellBytes)
      const hasMore = result.rows.length > decoded.consumed
      if (hasMore && request.continuable) {
        this.#buffer = { sql: request.sql, limit: maxRows, columns, infos, raw: result.rows, offset: decoded.consumed, ...(maxCellBytes === undefined ? {} : { maxCellBytes }) }
      }
      const rows: Extract<ResultSet, { kind: 'rows' }> = {
        kind: 'rows', columns, rows: decoded.rows, hasMore, commandTag, warnings: this.#takeNotices(),
      }
      return { results: [rows] }
    } catch (error) {
      // A failed statement's notices describe the failure; they must not surface on the next statement.
      this.#takeNotices()
      throw error
    }
  }

  /**
   * Run a row-returning statement through a named portal. The statement is parsed and bound once and the
   * server keeps its snapshot and cursor position, so later batches neither re-execute the query nor
   * skip/duplicate rows when the data changes. maxRows+1 is the look-ahead that detects hasMore.
   */
  async #executeCursor(
    sql: string, statement: CursorStatement, values: readonly unknown[], maxRows: number, continuable: boolean, signal: AbortSignal,
    maxCellBytes?: number, maxBytes?: number,
  ): Promise<Extract<ResultSet, { kind: 'rows' }>> {
    if (continuable) await this.#liftStatementTimeout()
    let cursor: PostgresCursorLike
    try {
      cursor = this.#createCursor(this.#client, sql, values)
    } catch (error) {
      // A factory failure before the portal exists must not leave statement_timeout lifted at 0.
      await this.#restoreStatementTimeoutBestEffort()
      throw this.#asFault(error)
    }
    let batch: { rows: unknown[][]; tag: string | undefined }
    try {
      batch = await this.#readCursor(cursor, sql, maxRows + 1, signal)
    } catch (error) {
      await this.#closePortal(cursor).catch(() => undefined)
      await this.#restoreStatementTimeoutBestEffort()
      this.#settleTransaction(sql, false)
      throw error
    }
    this.#settleTransaction(sql, true)
    const rawRows = batch.rows
    const wireTag = batch.tag
    // The portal's own command tag and the catalog lookups are only available once the statement
    // completed (the connection is idle again); a suspended portal keeps the client busy.
    const completed = cursor.done ?? rawRows.length < maxRows + 1
    const fields = cursor.fields
    // A suspended portal owns the main client, so user types / table sources are resolved on the
    // auxiliary lookup connection rather than freezing unknown OIDs as `oid:<n>` for every page.
    const { columns, infos } = completed ? await this.#resolveColumns(fields) : await this.#resolveColumns(fields, true)
    // `hasMore` is a data fact: the look-ahead row says the server has more, whether or not the
    // caller asked for a continuable result. Only a continuable request keeps the portal open.
    const decoded = this.#decodePage(rawRows, columns, infos, maxRows, maxBytes, maxCellBytes)
    const rows = decoded.rows
    const hasMore = rawRows.length > decoded.consumed
    // While the portal is suspended the server has not answered CommandComplete: the tag is the
    // primary statement's keyword (`SELECT` for `WITH … SELECT`, `INSERT` for `… RETURNING`).
    const commandTag = wireTag ?? (completed ? this.#commandTagOf(cursor.command, sql) : statement.keyword)
    if (!hasMore || !continuable) {
      // An exhausted page (or a non-continuable request) must not leave the portal open on the wire.
      try { await this.#closePortal(cursor) } finally { this.#refreshTransaction(); await this.#restoreStatementTimeout() }
      return { kind: 'rows', columns, rows, hasMore, commandTag, warnings: [] }
    }
    this.#cursor = {
      sql, limit: maxRows, columns, infos, fields, cursor, pending: rawRows.slice(decoded.consumed),
      ...(maxCellBytes === undefined ? {} : { maxCellBytes }),
    }
    return { kind: 'rows', columns, rows, hasMore, commandTag, warnings: [] }
  }

  async #fetchContinuation(request: ContinueRequest): Promise<RowsChunk> {
    this.#assertUsable()
    if (request.signal.aborted) throw cancelledError()
    if (this.#fetching) {
      throw makeDriverError('protocol', 'A continuation fetch is already in progress.', { driverCode: 'DC_CONTINUATION_BUSY', retryable: false })
    }
    this.#fetching = true
    try {
      const requested = nonNegativeInt(request.maxRows)
      const state = this.#cursor
      if (state === undefined) {
        const buffered = this.#buffer
        if (buffered === undefined) {
          throw makeDriverError('unsupported', 'No continuation cursor is active for this session.', { driverCode: 'DC_NO_ACTIVE_CURSOR', retryable: false })
        }
        const limit = requested > 0 ? requested : buffered.limit
        if (limit <= 0) throw makeDriverError('protocol', 'A continuation fetch needs a positive maxRows.', { driverCode: 'DC_CONTINUATION_EMPTY', retryable: false })
        const end = Math.min(buffered.offset + limit, buffered.raw.length)
        const maxCellBytes = request.maxCellBytes === undefined ? buffered.maxCellBytes : byteLimit(request.maxCellBytes)
        const decoded = this.#decodePage(buffered.raw.slice(buffered.offset, end), buffered.columns, buffered.infos, limit, request.maxBytes, maxCellBytes)
        buffered.offset += decoded.consumed
        const hasMore = buffered.offset < buffered.raw.length
        if (!hasMore && this.#buffer === buffered) this.#buffer = undefined
        return {
          rows: decoded.rows,
          hasMore, warnings: this.#takeNotices(),
        }
      }
      const limit = requested > 0 ? requested : state.limit
      if (limit <= 0) throw makeDriverError('protocol', 'A continuation fetch needs a positive maxRows.', { driverCode: 'DC_CONTINUATION_EMPTY', retryable: false })
      const maxCellBytes = request.maxCellBytes === undefined ? state.maxCellBytes : byteLimit(request.maxCellBytes)
      let raw: unknown[][] = []
      // Keep at most one look-ahead row beyond this page. A previous byte-budget cut may already
      // leave enough buffered rows, in which case no portal read is needed.
      const wanted = Math.max(0, limit + 1 - state.pending.length)
      if (wanted > 0) {
        try {
          raw = (await this.#readCursor(state.cursor, state.sql, wanted, request.signal)).rows
        } catch (error) {
          // A cancelled or failed fetch kills the portal with the statement; drop it either way.
          if (this.#cursor === state) this.#cursor = undefined
          await this.#closePortal(state.cursor).catch(() => undefined)
          await this.#restoreStatementTimeoutBestEffort()
          this.#refreshTransaction()
          throw error
        }
      }
      const all = [...state.pending, ...raw]
      const decoded = this.#decodePage(all, state.columns, state.infos, limit, request.maxBytes, maxCellBytes)
      const remaining = all.slice(decoded.consumed)
      const hasMore = remaining.length > 0
      state.pending = remaining
      if (!hasMore) {
        if (this.#cursor === state) this.#cursor = undefined
        try { await this.#closePortal(state.cursor) } finally { this.#refreshTransaction(); await this.#restoreStatementTimeout() }
        // The statement is complete and the main client is idle again: an auxiliary lookup that was
        // unavailable on the first page can still upgrade the remaining pages before decoding them.
        if (state.infos.some((info) => info === undefined)) {
          try {
            const resolved = await this.#resolveColumns(state.fields)
            state.columns = resolved.columns
            state.infos = resolved.infos
          } catch { /* keep the cached columns; a later statement retries the lookups */ }
        }
      }
      return { rows: decoded.rows, hasMore, warnings: this.#takeNotices() }
    } catch (error) {
      this.#takeNotices()
      throw error
    } finally {
      this.#fetching = false
    }
  }

  /**
   * Cancelling dials a *second* client, which takes time; the statement this cancel is about may have
   * completed meanwhile and the backend may be executing the next one. `pg_cancel_backend(pid)` knows
   * nothing about statements, so the killer first reads what our own pid runs (hashed over the full
   * normalised text) and compares it with the statement snapshot this cancel was taken for. Only a
   * match is cancelled; a different or idle backend means the target already finished.
   */
  async #doCancel(target: string): Promise<void> {
    if (this.#closed) return
    let killer: PostgresClientLike | undefined
    let outcome: 'cancelled' | 'finished' | 'failed' | 'timeout' = 'failed'
    try {
      killer = this.#createCancelClient()
      const client = killer
      client.on('error', () => undefined)
      const work = (async (): Promise<'cancelled' | 'finished'> => {
        await client.connect()
        const running = await client.query({
          text: CANCEL_TARGET_SQL, values: [this.#pid], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes,
        })
        if (!cancelTargetMatches(running.rows[0] ?? [], target)) return 'finished'
        const result = await client.query({
          text: 'SELECT pg_cancel_backend($1)', values: [this.#pid], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes,
        })
        if (!serverBool(result.rows[0]?.[0])) throw new Error('pg_cancel_backend returned false')
        return 'cancelled'
      })()
      void work.catch(() => undefined)
      try {
        outcome = await raceAbort(work, undefined, {
          timeoutMs: Math.max(50, this.#cancelTimeoutMs),
          onTimeout: () => destroyClientStream(client),
          timeoutError: () => makeDriverError('timeout', 'The cancel deadline passed.', { driverCode: 'DC_CANCEL_DEADLINE', retryable: true }),
        })
      } catch (error) {
        const driver = classifyError(error)
        outcome = driver.driverCode === 'DC_CANCEL_DEADLINE' ? 'timeout' : 'failed'
      }
    } catch {
      this.#invalidReason = 'The statement cancellation could not be sent.'
      this.#invalidated = true
      outcome = 'failed'
    } finally {
      if (killer !== undefined) await closeClientQuietly(killer, 250)
    }
    if (outcome === 'finished' || outcome === 'cancelled') return
    this.#invalidReason = outcome === 'timeout'
      ? 'The statement cancellation could not be confirmed before the cancel deadline.'
      : 'The statement cancellation could not be sent.'
    this.#invalidated = true
    throw makeDriverError('disconnect', this.#invalidReason, {
      driverCode: outcome === 'timeout' ? 'DC_CANCEL_TIMEOUT' : 'DC_CANCEL_UNCONFIRMED', retryable: false,
    })
  }

  cancel(_reason: 'user' | 'timeout' | 'target-invalidated' | 'shutdown' | 'client-disconnected'): Promise<void> {
    if (this.#closed) return Promise.resolve()
    if (this.#cancelInFlight !== undefined) return this.#cancelInFlight
    // Nothing in flight: nothing to cancel, and no killer connection is dialled for an idle backend.
    if (this.#active.length === 0) return Promise.resolve()
    const pending = this.#doCancel(this.#active[0]!)
    this.#cancelInFlight = pending
    return pending.finally(() => { if (this.#cancelInFlight === pending) this.#cancelInFlight = undefined })
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closed = true
    // Ending a client with a suspended portal destroys the socket, which releases the portal too.
    this.#cursor = undefined
    this.#buffer = undefined
    const lookup = this.#lookupClient
    this.#lookupClient = undefined
    this.#closePromise = Promise.all([
      closeClientQuietly(this.#client),
      ...(lookup === undefined ? [] : [closeClientQuietly(lookup, 200)]),
    ]).then(() => undefined)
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
    if (standardConforming === 'on' || standardConforming === 'off') this.#standardConformingStrings = standardConforming === 'on'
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
