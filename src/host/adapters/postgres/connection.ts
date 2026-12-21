/**
 * PostgreSQL connection (design §7.2, facts from S5):
 *  - every statement goes through the extended protocol (`queryMode: 'extended'`): the simple protocol
 *    runs multi-statement text, and `values: []` does not switch protocols;
 *  - date / timestamp / timestamptz keep their exact server text (type parsers are overridden once);
 *    bigint and numeric arrive as strings, bytea as a Buffer → tagged hex;
 *  - cancel = `pg_cancel_backend(pid)` from a second client; the server answers SQLSTATE 57014 and the
 *    connection stays usable;
 *  - `standard_conforming_strings` decides the string-escape semantics the splitter is fed;
 *  - catalogs are per database: metadata about another database goes over a side connection opened with
 *    the same credentials and closed together with the parent (DBeaver does the same).
 */
import pg, { type Client, type QueryArrayConfig, type QueryArrayResult } from 'pg'
import { randomBytes } from 'node:crypto'
import {
  DomainError, atTarget, compareVersions, parseVersion, quoteIdentifier,
  type DatabaseObject, type DbSessionInfo, type EffectiveCapabilities, type ForeignKeyObject, type IndexKind, type IndexObject, type ObjectHit, type ObjectHitKind,
  type ResultCell, type ResultColumn, type ResultRow, type RoutineObject, type RoutineRef, type RoutineSource,
  type ServerInfo, type TableFacts, type TableObject, type TableRef, type TlsMode,
} from '../../../shared/index.ts'
import { likePattern, type Connection, type ExecuteOptions, type ExecuteOutcome, type MetadataReader, type Planner, type ResolvedConnection, type ResultCursor, type SessionAdmin, type TxControl } from '../../ports/index.ts'
import { buildTableDdl, buildViewDdl } from './ddl.ts'
import { ABORTED, mapDriverError } from './errors.ts'

/** Date/timestamp OIDs keep the exact server text; pg would otherwise rebuild a JS Date in local time (S5). */
const EXACT_TEXT_TYPES = [1082, 1114, 1184] as const
for (const oid of EXACT_TEXT_TYPES) pg.types.setTypeParser(oid, (text) => text)

/** pg's builtin OID table inverted, so result columns can carry `VARCHAR` instead of a bare number. */
const OID_NAMES = new Map<number, string>(
  Object.entries((pg.types as unknown as { builtins: Record<string, number> }).builtins).map(([name, oid]) => [oid, name.toUpperCase()]),
)

function sslOption(tls: TlsMode): boolean | { rejectUnauthorized: boolean } {
  if (tls === 'disabled') return false
  return tls === 'verified' ? true : { rejectUnauthorized: false }
}

/** `standard_conforming_strings = on` → backslashes are plain characters (S5 probe). */
export function stringEscapesFromStandardConformingStrings(setting: string): 'standard' | 'backslash' {
  return setting.trim().toLowerCase() === 'on' ? 'standard' : 'backslash'
}

/**
 * PostgreSQL array literal (`{a,"b c",3}`): what `col = $1` binds back as text and what psql shows.
 * Elements with `,` `{` `"` `\` or spaces, empty ones and the word NULL are quoted.
 */
export function pgArrayLiteral(value: readonly unknown[]): string {
  const item = (entry: unknown): string => {
    if (entry === null || entry === undefined) return 'NULL'
    if (Array.isArray(entry)) return pgArrayLiteral(entry)
    const text = typeof entry === 'object' ? JSON.stringify(entry) : String(entry)
    return text === '' || /^null$/i.test(text) || /[,{}"\\\s]/.test(text) ? `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"` : text
  }
  return `{${value.map(item).join(',')}}`
}

const JSON_OIDS = new Set([114, 3802])

/**
 * Driver values → ResultCell: binary becomes a tagged hex string, json / jsonb keep their text, arrays
 * become PostgreSQL array literals, everything non-scalar is stringified. `oid` tells a JSON document
 * (also parsed to an array / object by pg) apart from a real array column.
 */
export function toCell(value: unknown, oid?: number): ResultCell {
  if (value === null || value === undefined) return null
  if (Buffer.isBuffer(value)) return `hex:${value.toString('hex')}`
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace('T', ' ')
  if (Array.isArray(value)) return oid !== undefined && JSON_OIDS.has(oid) ? JSON.stringify(value) : pgArrayLiteral(value)
  // json / jsonb objects arrive parsed; keep the text so the cell and an edit's bind value round-trip.
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function count(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function text(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  const string = String(value)
  return string === '' ? undefined : string
}

function cancelled(): DomainError {
  return new DomainError('database/cancelled', 'The statement was cancelled.', {})
}

/** A cursor over the user's exact slice; the name is the plugin's (lower-case hex, quoted either way). */
export function cursorDeclare(cursor: string, sql: string): string {
  return `DECLARE "${cursor}" NO SCROLL CURSOR FOR ${sql}`
}

/** One capped read of a cursor: one row past the cap, which is how "there are more" is known without counting. */
export function cursorFetch(cursor: string, count: number): string {
  return `FETCH ${count} FROM "${cursor}"`
}

/**
 * SQLSTATEs meaning "this statement cannot be a cursor" — EXPLAIN, SHOW, DESCRIBE — not a fault in the
 * user's SQL as such: the plain road then runs the same statement and reports whatever the server says
 * about it. Such statements return few rows, so the plain road is safe for them.
 */
export const CURSOR_REFUSALS: ReadonlySet<string> = new Set(['42601', '0A000'])

export function isCursorRefusal(error: unknown): boolean {
  const sqlState = (error as { details?: { sqlState?: unknown } } | null)?.details?.sqlState
  return error instanceof DomainError && typeof sqlState === 'string' && CURSOR_REFUSALS.has(sqlState)
}

/**
 * A cursor the server does not know any more: 34000 invalid_cursor_name (the user's transaction that held
 * it ended) or 25P02 in_failed_sql_transaction (a statement in that transaction failed). The result cannot
 * be continued; the Domain reports it as a closed source, not a driver fault.
 */
const CURSOR_LOST: ReadonlySet<string> = new Set(['34000', '25P02'])

function sourceClosedIfLost(error: unknown): unknown {
  const sqlState = (error as { details?: { sqlState?: unknown } } | null)?.details?.sqlState
  if (error instanceof DomainError && typeof sqlState === 'string' && CURSOR_LOST.has(sqlState)) {
    return new DomainError('database/result-source-closed', 'The result\'s source is closed; run the query again to fetch more rows.', error.details)
  }
  return error
}

/**
 * One statement over the extended protocol, rows as arrays. Metadata queries bind their parameters;
 * user SQL carries none (the Domain sends exact slices without placeholders).
 */
async function extended<T extends unknown[] = unknown[]>(client: Client, text: string, values: readonly unknown[] = []): Promise<QueryArrayResult<T>> {
  try {
    return await client.query({ text, values: [...values], queryMode: 'extended', rowMode: 'array' } as QueryArrayConfig) as QueryArrayResult<T>
  } catch (error) {
    throw error instanceof DomainError ? error : mapDriverError(error)
  }
}

/** A client for the resolved target, optionally pointed at another database of the same server. */
async function dial(resolved: ResolvedConnection, database: string | undefined): Promise<Client> {
  const client = new pg.Client({
    host: resolved.host,
    port: resolved.port,
    user: resolved.user,
    ...(resolved.password === undefined ? {} : { password: resolved.password }),
    ...(database === undefined || database === '' ? {} : { database }),
    ssl: sslOption(resolved.tls),
    application_name: 'dsh-data-center',
  })
  // A backend the server terminates (pg_terminate_backend from the session list, a failover, a network
  // drop) makes pg emit `error` on the idle client; without a listener that event is an uncaught exception
  // in the Host. The next query reports the loss; here it is only kept from crashing the process.
  client.on('error', () => undefined)
  try {
    await client.connect()
    return client
  } catch (error) {
    throw atTarget(mapDriverError(error), resolved)
  }
}

interface Relkind {
  kind: TableFacts['kind']
  /** Stored relations can be sized; views and foreign tables cannot. */
  stored: boolean
  materialized: boolean
}

function relkind(code: string): Relkind {
  switch (code) {
    case 'v': return { kind: 'view', stored: false, materialized: false }
    case 'm': return { kind: 'view', stored: true, materialized: true }
    default: return { kind: 'table', stored: code === 'r', materialized: false }
  }
}

/** The kind column of the object search (M4 round 6) as the four contract kinds; anything else reads as a table. */
function hitKind(value: unknown): ObjectHitKind {
  switch (String(value)) {
    case 'view': return 'view'
    case 'procedure': return 'procedure'
    case 'function': return 'function'
    default: return 'table'
  }
}

export class PostgresConnection implements Connection {
  readonly id: string
  readonly tx: TxControl
  readonly metadata: MetadataReader
  readonly sessions: SessionAdmin
  readonly planner: Planner
  readonly #resolved: ResolvedConnection
  readonly #client: Client
  readonly #pid: number
  /** Catalog connections to other databases of the same server (listTables / describeTable / getDdl). */
  readonly #sides = new Map<string, Client>()
  /** true after BEGIN, false after COMMIT/ROLLBACK, undefined ("ask the server") after anything else. */
  #inTransaction: boolean | undefined = undefined
  #caps: EffectiveCapabilities | undefined
  #closed = false

  private constructor(resolved: ResolvedConnection, client: Client, pid: number) {
    this.#resolved = resolved
    this.#client = client
    this.#pid = pid
    this.id = resolved.id
    this.tx = {
      begin: async () => { await this.#query('BEGIN'); this.#inTransaction = true },
      commit: async () => { await this.#query('COMMIT'); this.#inTransaction = false },
      rollback: async () => { await this.#query('ROLLBACK'); this.#inTransaction = false },
      inTransaction: () => this.#inTransaction === true,
      refresh: async () => {
        // ReadyForQuery carries the backend's own status: 'T' in a transaction block, 'E' in a failed
        // one, 'I' between statements (an implicit one-statement transaction reports 'I'). No round
        // trip: timestamp tricks are unreliable under the extended protocol, where Bind and Execute
        // set different statement timestamps even for an implicit transaction.
        const status = this.#client.getTransactionStatus()
        const open = status === 'T' || status === 'E'
        if (open || this.#inTransaction === undefined) this.#inTransaction = open
      },
    }
    this.metadata = {
      listDatabases: async () => (await this.#query('SELECT d.datname, pg_encoding_to_char(d.encoding) FROM pg_database d WHERE NOT d.datistemplate AND d.datallowconn ORDER BY d.datname'))
        .rows.map((row) => Object.freeze({ name: String(row[0]), defaultCharacterSet: String(row[1] ?? '') } satisfies DatabaseObject)),
      listTables: async (database) => (await this.#query(
        'SELECT n.nspname, c.relname, c.relkind, c.reltuples::bigint, '
        + 'CASE WHEN c.relkind IN (\'r\', \'m\') THEN pg_total_relation_size(c.oid) END, '
        + 'obj_description(c.oid, \'pg_class\') '
        + 'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace '
        + 'WHERE n.nspname NOT IN (\'pg_catalog\', \'information_schema\') AND n.nspname NOT LIKE \'pg_toast%\' '
        + 'AND c.relkind IN (\'r\', \'p\', \'v\', \'m\', \'f\') ORDER BY n.nspname, c.relname',
        [], await this.#forDatabase(database),
      )).rows.map((row) => {
        const kind = relkind(String(row[2]))
        const rowsEstimate = count(row[3])
        const dataBytes = count(row[4])
        return Object.freeze({
          schema: String(row[0]),
          name: String(row[1]),
          kind: kind.kind,
          ...(rowsEstimate === undefined || rowsEstimate < 0 ? {} : { rowsEstimate }),
          ...(dataBytes === undefined ? {} : { dataBytes }),
          ...(text(row[5]) === undefined ? {} : { comment: text(row[5]) }),
        } satisfies TableObject)
      }),
      describeTable: async (ref) => (await this.#describe(ref)).facts,
      getDdl: async (ref) => {
        const { client, oid, facts, materialized } = await this.#describe(ref)
        if (facts.kind === 'view') {
          const rows = await this.#query<[string]>('SELECT pg_get_viewdef($1::oid, true)', [oid], client)
          return buildViewDdl(facts, String(rows.rows[0]?.[0] ?? ''), materialized)
        }
        return buildTableDdl(facts)
      },
      listProcedures: async (database) => (await this.#query(
        // prokind: 'p' procedure (11+), 'f' ordinary function; aggregates, window and trigger functions are skipped.
        'SELECT n.nspname, p.proname, p.prokind, pg_get_function_result(p.oid), d.description, l.lanname '
        + 'FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace LEFT JOIN pg_language l ON l.oid = p.prolang '
        + 'LEFT JOIN pg_description d ON d.objoid = p.oid AND d.objsubid = 0 '
        + 'WHERE n.nspname NOT IN (\'pg_catalog\', \'information_schema\') AND n.nspname NOT LIKE \'pg_toast%\' AND p.prokind IN (\'p\', \'f\') '
        + 'ORDER BY n.nspname, p.prokind, p.proname',
        [], await this.#forDatabase(database),
      )).rows.map((row) => Object.freeze({
        schema: String(row[0]),
        name: String(row[1]),
        kind: String(row[2]) === 'p' ? 'procedure' as const : 'function' as const,
        ...(text(row[3]) === undefined ? {} : { returns: text(row[3]) }),
        comment: text(row[4]) ?? '',
      }) satisfies RoutineObject),
      // The current database only (M4 round 6): the catalogs are per database, and a side connection to
      // every database for a search-as-you-type is not worth it — the UI says so. The relations and the
      // routines follow listTables / listProcedures (same namespace filter, prokind p = procedure); LIKE's
      // default escape is the backslash and the pattern is bound, so no literal parsing is involved.
      searchObjects: async (text, { limit }) => {
        const pattern = likePattern(text, '\\')
        const visible = 'n.nspname NOT IN (\'pg_catalog\', \'information_schema\') AND n.nspname NOT LIKE \'pg_toast%\''
        return (await this.#query(
          'SELECT current_database(), n.nspname, c.relname, CASE c.relkind WHEN \'v\' THEN \'view\' WHEN \'m\' THEN \'view\' ELSE \'table\' END '
          + `FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${visible} AND c.relkind IN ('r', 'v', 'm', 'p') AND c.relname ILIKE $1 `
          + 'UNION ALL SELECT current_database(), n.nspname, p.proname, CASE p.prokind WHEN \'p\' THEN \'procedure\' ELSE \'function\' END '
          + `FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${visible} AND p.prokind IN ('p', 'f') AND p.proname ILIKE $1 `
          + 'ORDER BY 3, 2 LIMIT $2',
          [pattern, limit],
        )).rows.map((row) => Object.freeze({
          database: String(row[0]), schema: String(row[1]), name: String(row[2]), kind: hitKind(row[3]),
        }) satisfies ObjectHit)
      },
      getRoutineSource: async (ref) => {
        // pg_get_functiondef prints CREATE [OR REPLACE] {PROCEDURE|FUNCTION} with the body for both kinds.
        const kind = ref.kind === 'procedure' ? 'p' : 'f'
        const rows = await this.#query<[string, string]>(
          'SELECT pg_get_functiondef(p.oid), l.lanname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace '
          + 'LEFT JOIN pg_language l ON l.oid = p.prolang WHERE n.nspname = $1 AND p.proname = $2 AND p.prokind = $3',
          [ref.schema ?? 'public', ref.name, kind], await this.#forDatabase(ref.database),
        )
        const source = rows.rows[0]
        if (source === undefined) {
          throw new DomainError('database/object-not-found', `The ${ref.kind} "${ref.schema ?? 'public'}.${ref.name}" was not found in database "${ref.database}", or the account cannot see it.`, {
            database: ref.database, schema: ref.schema, routine: ref.name,
          })
        }
        return Object.freeze({ source: source[0], language: source[1] } satisfies RoutineSource)
      },
    }
    this.sessions = {
      list: async () => (await this.#query(
        'SELECT a.pid, a.usename, COALESCE(host(a.client_addr), \'local\'), a.datname, a.state, a.wait_event, '
        + 'CASE WHEN a.state = \'active\' THEN EXTRACT(EPOCH FROM now() - a.query_start) ELSE EXTRACT(EPOCH FROM now() - a.state_change) END::bigint, '
        + 'a.query FROM pg_stat_activity a WHERE a.pid <> pg_backend_pid() AND a.backend_type = \'client backend\' '
        + 'ORDER BY 7 DESC NULLS LAST, a.pid',
      )).rows.map((row) => Object.freeze({
        id: Number(row[0]),
        user: String(row[1] ?? ''),
        host: String(row[2] ?? ''),
        database: text(row[3]) ?? null,
        // PostgreSQL has no MySQL-style COMMAND column; the session state (active / idle / idle in
        // transaction…) is the closest, and the wait event is what it is doing right now.
        command: String(row[4] ?? ''),
        state: text(row[5]) ?? null,
        timeSeconds: Math.max(0, count(row[6]) ?? 0),
        statement: text(row[7]) ?? null,
      } satisfies DbSessionInfo)),
      kill: async (id) => {
        // The listing never shows this connection's own backend; pg_terminate_backend answers false
        // (with a warning) for a backend that is gone already, which is the same outcome for the user.
        if (!Number.isInteger(id) || id < 0) throw new DomainError('database/invalid-request', 'A session id is a non-negative integer.', { field: 'sessionId' })
        if (id === this.#pid) {
          throw new DomainError('database/invalid-request', 'This is the workbench\'s own browsing session; it cannot be killed from here.', { sessionId: id })
        }
        const rows = await this.#query<[boolean]>('SELECT pg_terminate_backend($1)', [id])
        if (rows.rows[0]?.[0] !== true) {
          throw new DomainError('database/object-not-found', 'The session no longer exists.', { sessionId: id })
        }
      },
    }
    this.planner = {
      explain: async (sql, { analyze, signal }) => {
        // EXPLAIN (ANALYZE, BUFFERS) really runs the statement (Domain: plain reads only). FORMAT JSON
        // answers one `QUERY PLAN` column; pg parses the json type into a value, older servers hand out
        // text lines — both end up as one JSON document.
        const started = Date.now()
        const options = analyze ? 'ANALYZE, BUFFERS, FORMAT JSON' : 'FORMAT JSON'
        const result = await this.#race(this.#query<[unknown]>(`EXPLAIN (${options}) ${sql}`), signal)
        const plan = result.rows.map((row) => (typeof row[0] === 'string' ? row[0] : JSON.stringify(row[0]))).join('\n')
        return { format: 'json', plan, durationMs: Date.now() - started }
      },
    }
  }

  static async open(resolved: ResolvedConnection, signal?: AbortSignal): Promise<PostgresConnection> {
    signal?.throwIfAborted()
    const client = await dial(resolved, resolved.database)
    let pid: number
    try {
      const rows = await extended<[number]>(client, 'SELECT pg_backend_pid()')
      pid = Number(rows.rows[0]?.[0] ?? 0)
      if (resolved.readOnly) await extended(client, 'SET default_transaction_read_only = on')
    } catch (error) {
      await client.end().catch(() => undefined)
      throw atTarget(mapDriverError(error), resolved)
    }
    return new PostgresConnection(resolved, client, pid)
  }

  async execute(sql: string, options: ExecuteOptions): Promise<ExecuteOutcome> {
    const started = Date.now()
    // A plain read (the classifier's `transactionEffect: 'none'`) goes under a server-side cap first (design
    // §8 止读): a cursor over the exact slice, FETCHed one row past the cap, closed again. A statement a
    // cursor cannot wrap comes back as a parser refusal and takes the plain road.
    if (options.transactionEffect === 'none' && options.params === undefined) {
      const capped = await this.#cursorRead(sql, options, started)
      if (capped !== undefined) return capped
    }
    const result = await this.#race(this.#query(sql, options.params ?? []), options.signal)
    const durationMs = Date.now() - started
    this.#noteTransaction(options.transactionEffect)
    return this.#rowsOutcome(result, options.maxRows, false, durationMs)
  }

  #rowsOutcome(result: QueryArrayResult<unknown[]>, maxRows: number, capped: boolean, durationMs: number): ExecuteOutcome {
    if (result.fields.length === 0) return { kind: 'status', affectedRows: result.rowCount ?? 0, insertId: null, durationMs }
    const columns: ResultColumn[] = result.fields.map((field) => Object.freeze({
      name: field.name,
      type: OID_NAMES.get(field.dataTypeID) ?? String(field.dataTypeID),
    }))
    const rows = this.#mapRows(result)
    if (!capped) return { kind: 'rows', columns: Object.freeze(columns), rows, truncatedByDriver: false, durationMs }
    const truncatedByDriver = rows.length > maxRows
    return { kind: 'rows', columns: Object.freeze(columns), rows: rows.slice(0, maxRows), truncatedByDriver, durationMs }
  }

  #mapRows(result: QueryArrayResult<unknown[]>): ResultRow[] {
    return (result.rows as unknown[][]).map((row) => Object.freeze([...row].map((cell, index) => toCell(cell, result.fields[index]?.dataTypeID))) as ResultRow)
  }

  /**
   * The capped road. A cursor needs a transaction block: the backend's own status says whose transaction
   * this is — one opened here is rolled back here (a read-only block), a transaction the user opened (a
   * script lease) is left as it is and only the cursor is closed. Returns undefined when the server
   * refused the cursor as unwrappable (see CURSOR_REFUSALS), after undoing its own block. A cursor that
   * was cut stays open for 续取 (M4 round 14) and closes with the result.
   */
  async #cursorRead(sql: string, options: ExecuteOptions, started: number): Promise<ExecuteOutcome | undefined> {
    const cursor = `dc_${randomBytes(8).toString('hex')}`
    const own = this.#client.getTransactionStatus() === 'I'
    let held = false
    try {
      if (own) await this.#race(this.#query('BEGIN'), options.signal)
      await this.#race(this.#query(cursorDeclare(cursor, sql)), options.signal)
      const result = await this.#race(this.#query(cursorFetch(cursor, options.maxRows + 1)), options.signal)
      const outcome = this.#rowsOutcome(result, options.maxRows, true, Date.now() - started)
      if (outcome.kind !== 'rows' || !outcome.truncatedByDriver) return outcome
      held = true
      // The row past the cap — the proof of "more" — stays with the source for the next batch.
      return { ...outcome, cursor: this.#cursorSource(cursor, own, (result.rows as unknown[][])[options.maxRows] as unknown[] | undefined) }
    } catch (error) {
      if (isCursorRefusal(error)) return undefined
      throw error
    } finally {
      // ROLLBACK closes the cursor with the block and clears an aborted one; CLOSE only in the user's block.
      if (!held) await this.#endCursor(cursor, own)
    }
  }

  async #endCursor(cursor: string, own: boolean): Promise<void> {
    try {
      await (own ? this.#query('ROLLBACK') : this.#query(`CLOSE "${cursor}"`))
      // The block was this cursor's: nothing of the user's ran on the connection while it was held, so the
      // rollback is the truth — refresh() alone would never unmark a transaction it had seen open.
      if (own) this.#inTransaction = false
    } catch {
      /* best effort: the connection is on its way out anyway */
    }
  }

  /**
   * The open cursor as the Domain's result source, closed with the result. `pending` is the row the
   * first read fetched past its cap; each batch hands it out first and FETCHes `count` rows behind it,
   * so the row past the count is always kept for the next batch and never fetched twice.
   */
  #cursorSource(cursor: string, own: boolean, pending: unknown[] | undefined): ResultCursor {
    let closed = false
    let held: unknown[] | undefined = pending
    return {
      kind: 'cursor',
      fetch: async (count, signal) => {
        if (closed) throw new DomainError('database/result-source-closed', 'The result\'s source is closed; run the query again to fetch more rows.', {})
        let result: QueryArrayResult<unknown[]>
        try {
          result = await this.#race(this.#query(cursorFetch(cursor, count)), signal ?? new AbortController().signal)
        } catch (error) {
          throw sourceClosedIfLost(error)
        }
        const all = held === undefined ? [] : [held]
        held = undefined
        all.push(...(result.rows as unknown[][]))
        const hasMore = all.length > count
        if (hasMore) held = all[count]
        return {
          rows: all.slice(0, count).map((row) => Object.freeze([...row].map((cell, index) => toCell(cell, result.fields[index]?.dataTypeID))) as ResultRow),
          hasMore,
        }
      },
      close: async () => {
        if (closed) return
        closed = true
        await this.#endCursor(cursor, own)
      },
    }
  }

  /** pg_cancel_backend from a second client: the running statement ends with SQLSTATE 57014, this connection stays usable (S5). */
  async cancel(): Promise<void> {
    if (this.#closed) return
    let killer: Client | undefined
    try {
      killer = await dial(this.#resolved, this.#resolved.database)
      await extended(killer, 'SELECT pg_cancel_backend($1)', [this.#pid])
    } catch {
      /* best effort: the server-side timeout still protects the connection */
    } finally {
      await killer?.end().catch(() => undefined)
    }
  }

  async serverInfo(): Promise<ServerInfo> {
    const product = this.#resolved.product
    const rows = await this.#query<[string]>(
      'SHOW server_version',
    )
    // "17.12 (Debian 17.12-1.pgdg120+1)" → 17.12; the comparable floor lives in product-profile.ts.
    const version = String(rows.rows[0]?.[0] ?? '').split(/\s+/)[0] ?? ''
    const settings = await this.#query<[string]>("SELECT current_setting('standard_conforming_strings')")
    return Object.freeze({
      product: product.displayName,
      version,
      flavor: this.#resolved.flavor,
      supported: compareVersions(parseVersion(version), parseVersion(product.minimumVersion)) >= 0,
      minimumVersion: product.minimumVersion,
      stringEscapes: stringEscapesFromStandardConformingStrings(String(settings.rows[0]?.[0] ?? 'on')),
    })
  }

  async effectiveCapabilities(): Promise<EffectiveCapabilities> {
    if (this.#caps !== undefined) return this.#caps
    const info = await this.serverInfo()
    this.#caps = Object.freeze({
      product: this.#resolved.product,
      version: info.version,
      supported: info.supported,
      stringEscapes: info.stringEscapes,
      readOnly: this.#resolved.readOnly,
      explainAnalyze: true,
      planner: 'actual',
      sessions: true,
    } satisfies EffectiveCapabilities)
    return this.#caps
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    const sides = [...this.#sides.values()]
    this.#sides.clear()
    await Promise.all(sides.map((side) => side.end().catch(() => undefined)))
    await this.#client.end().catch(() => undefined)
  }

  /** Columns, indexes and foreign keys of one relation, looked up by schema and name (never by regclass text). */
  async #describe(ref: TableRef): Promise<{ client: Client; oid: number; facts: TableFacts; materialized: boolean }> {
    const client = await this.#forDatabase(ref.database)
    const schema = ref.schema ?? 'public'
    const head = await this.#query('SELECT c.oid, c.relkind, c.reltuples::bigint, obj_description(c.oid, \'pg_class\') '
      + 'FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2', [schema, ref.table], client)
    const row = head.rows[0]
    if (row === undefined) {
      throw new DomainError('database/object-not-found', `Relation "${schema}.${ref.table}" was not found in database "${ref.database}", or the account cannot see it.`, {
        database: ref.database, schema, table: ref.table,
      })
    }
    const oid = Number(row[0])
    const kind = relkind(String(row[1]))
    const columnRows = await this.#query(
      'SELECT a.attname, a.attnum, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid), '
      + 'col_description(a.attrelid, a.attnum), a.attidentity, a.attgenerated '
      + 'FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum '
      + 'WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum',
      [oid], client,
    )
    const primaryKey = new Map<number, number>()
    for (const keyRow of (await this.#query(
      'SELECT k.attnum, k.ord FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) WHERE i.indrelid = $1 AND i.indisprimary',
      [oid], client,
    )).rows) primaryKey.set(Number(keyRow[0]), Number(keyRow[1]))
    const indexRows = await this.#query(
      'SELECT i.relname, ix.indisunique, ix.indisprimary, am.amname, obj_description(i.oid, \'pg_class\'), pg_get_indexdef(ix.indexrelid, k.ord::int, true) '
      + ', ix.indpred IS NOT NULL '
      + 'FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid JOIN pg_am am ON am.oid = i.relam '
      + 'CROSS JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) '
      + 'WHERE ix.indrelid = $1 AND k.ord <= ix.indnkeyatts ORDER BY i.relname, k.ord',
      [oid], client,
    )
    const indexes: { name: string; kind: IndexKind; method: string; columns: string[]; comment: string; partial: boolean }[] = []
    for (const indexRow of indexRows.rows) {
      const name = String(indexRow[0])
      let index = indexes.find((candidate) => candidate.name === name)
      if (index === undefined) {
        const kindOf: IndexKind = indexRow[2] === true ? 'primary' : indexRow[1] === true ? 'unique' : 'nonUnique'
        // A partial index (`WHERE …`) is unique only within its predicate: no row identity.
        index = { name, kind: kindOf, method: String(indexRow[3] ?? ''), columns: [], comment: text(indexRow[4]) ?? '', partial: indexRow[6] === true }
        indexes.push(index)
      }
      const part = text(indexRow[5])
      if (part !== undefined) index.columns.push(part)
    }
    const foreignKeys: { name: string; columns: string[]; referencesDatabase: string; referencesTable: string; referencedColumns: string[] }[] = []
    for (const keyRow of (await this.#query(
      'SELECT con.conname, src.attname, tn.nspname, tgt.relname, tatt.attname '
      + 'FROM pg_constraint con JOIN pg_class sc ON sc.oid = con.conrelid JOIN pg_class tgt ON tgt.oid = con.confrelid '
      + 'JOIN pg_namespace tn ON tn.oid = tgt.relnamespace '
      + 'CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(src_attnum, tgt_attnum, ord) '
      + 'JOIN pg_attribute src ON src.attrelid = con.conrelid AND src.attnum = k.src_attnum '
      + 'JOIN pg_attribute tatt ON tatt.attrelid = tgt.oid AND tatt.attnum = k.tgt_attnum '
      + 'WHERE con.contype = \'f\' AND con.conrelid = $1 ORDER BY con.conname, k.ord',
      [oid], client,
    )).rows) {
      const name = String(keyRow[0])
      let key = foreignKeys.find((candidate) => candidate.name === name)
      if (key === undefined) {
        key = { name, columns: [], referencesDatabase: ref.database, referencesTable: String(keyRow[3] ?? ''), referencedColumns: [] }
        foreignKeys.push(key)
      }
      const column = text(keyRow[1])
      const referenced = text(keyRow[4])
      if (column !== undefined) key.columns.push(column)
      if (referenced !== undefined) key.referencedColumns.push(referenced)
    }
    const rowsEstimate = count(row[2])
    const comment = text(row[3]) ?? ''
    const facts: TableFacts = Object.freeze({
      database: ref.database,
      schema,
      table: ref.table,
      kind: kind.kind,
      comment,
      ...(rowsEstimate === undefined || rowsEstimate < 0 ? {} : { rowsEstimate }),
      columns: Object.freeze(columnRows.rows.map((column) => {
        const position = primaryKey.get(Number(column[1]))
        const identity = String(column[6] ?? '')
        const generated = String(column[7] ?? '')
        return Object.freeze({
          name: String(column[0]),
          ordinal: Number(column[1]),
          type: String(column[2] ?? ''),
          nullable: column[3] !== true,
          defaultValue: text(column[4]) ?? null,
          extra: identity === 'a' ? 'generated always as identity' : identity === 'd' ? 'generated by default as identity' : generated === 's' ? 'STORED GENERATED' : '',
          comment: text(column[5]) ?? '',
          ...(position === undefined ? {} : { primaryKeyPosition: position }),
        })
      })),
      indexes: Object.freeze(indexes.map((index) => Object.freeze({
        name: index.name, kind: index.kind, method: index.method, comment: index.comment, columns: Object.freeze([...index.columns]),
        ...(index.partial ? { partial: true } : {}),
      } satisfies IndexObject))),
      foreignKeys: Object.freeze(foreignKeys.map((key) => Object.freeze({
        ...key, columns: Object.freeze([...key.columns]), referencedColumns: Object.freeze([...key.referencedColumns]),
      } satisfies ForeignKeyObject))),
    })
    return { client, oid, facts, materialized: kind.materialized }
  }

  /** The client that sees `database`'s catalogs: the main one, or a side connection to that database. */
  async #forDatabase(database: string | undefined): Promise<Client> {
    if (database === undefined || database === this.#resolved.database) return this.#client
    let side = this.#sides.get(database)
    if (side === undefined) {
      side = await dial(this.#resolved, database)
      this.#sides.set(database, side)
    }
    return side
  }

  async #race<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      work.catch(() => undefined)
      await this.cancel()
      throw cancelled()
    }
    let onAbort: () => void = () => undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(ABORTED)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([work, aborted])
    } catch (error) {
      if (error === ABORTED || signal.aborted) {
        work.catch(() => undefined)
        await this.cancel()
        throw cancelled()
      }
      throw error
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  async #query<T extends unknown[] = unknown[]>(sql: string, values: readonly unknown[] = [], client: Client = this.#client): Promise<QueryArrayResult<T>> {
    return extended<T>(client, sql, values)
  }

  #noteTransaction(effect: ExecuteOptions['transactionEffect']): void {
    if (effect === 'begin') this.#inTransaction = true
    else if (effect === 'end') this.#inTransaction = false
    else if (effect === 'unknown') this.#inTransaction = undefined // settled by refresh() from server truth
  }
}
