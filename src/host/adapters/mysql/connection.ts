/**
 * MySQL / OceanBase-MySQL connection (design §7.2, facts from S5):
 *  - every statement goes through the binary protocol (`execute()`), never `query()`: OceanBase CE
 *    executes multi-statement text regardless of the client flag, and the prepared path refuses it;
 *  - `supportBigNumbers/bigNumberStrings/dateStrings` keep values exact (integers arrive as strings);
 *  - cancel = `KILL QUERY <id>` from a second connection; the connection stays usable;
 *  - `@@sql_mode` decides the string-escape semantics the splitter is fed;
 *  - 8.x `caching_sha2_password` wants TLS, so `tls: 'unverified'` is the default form value.
 */
import { Types, type ExecuteValues } from 'mysql2'
import mysql, { type FieldPacket, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise'
import {
  DomainError, atTarget, compareVersions, parseVersion, quoteIdentifier,
  type DatabaseObject, type DbSessionInfo, type EffectiveCapabilities, type ForeignKeyObject, type IndexKind, type IndexObject, type ObjectHit, type ObjectHitKind,
  type ResultCell, type ResultColumn, type ResultRow, type RoutineObject, type RoutineRef, type RoutineSource,
  type ServerInfo, type TableFacts, type TableObject, type TableRef, type TlsMode,
} from '../../../shared/index.ts'
import { likePattern, type Connection, type ExecuteOptions, type ExecuteOutcome, type MetadataReader, type Planner, type ResolvedConnection, type ResultCursor, type SessionAdmin, type TxControl } from '../../ports/index.ts'
import { ABORTED, mapDriverError } from './errors.ts'

const FIDELITY = { supportBigNumbers: true, bigNumberStrings: true, dateStrings: true, rowsAsArray: true } as const

function sslOption(tls: TlsMode): mysql.ConnectionOptions {
  return tls === 'disabled' ? {} : { ssl: { rejectUnauthorized: tls === 'verified' } }
}

/** `@@sql_mode` containing NO_BACKSLASH_ESCAPES turns backslashes into plain characters (S5 probe). */
export function stringEscapesFromSqlMode(sqlMode: string): 'standard' | 'backslash' {
  const modes = sqlMode.split(',').map((mode) => mode.trim().toUpperCase())
  return modes.includes('NO_BACKSLASH_ESCAPES') ? 'standard' : 'backslash'
}

/**
 * Statements the prepared-statement protocol refuses (ER_UNSUPPORTED_PS) on MySQL and OceanBase alike:
 * routine bodies, databases, temporary tables, USE. They carry no bound values from the user (a run's
 * slices never have parameters), so the text protocol is safe for them — one slice, one statement.
 */
export const TEXT_PROTOCOL = /^\s*(?:CREATE\s+(?:PROCEDURE|FUNCTION|DATABASE|SCHEMA|TEMPORARY\s+TABLE)|DROP\s+(?:PROCEDURE|FUNCTION|DATABASE|SCHEMA)|ALTER\s+(?:PROCEDURE|FUNCTION)|USE\b)/i

/**
 * A plain read as the server caps it (design §8 止读): the user's slice becomes a derived table under a
 * LIMIT one row past the cap, so the server stops producing rows there and a million-row table costs the
 * cap, not the table. The slice is used verbatim — it never ends in `;` (the splitter cuts before it) and
 * the alias is the plugin's, never a column's.
 */
export function limitedSelect(sql: string, maxRows: number): string {
  return `SELECT * FROM (${sql}) AS \`dc_limit\` LIMIT ${maxRows + 1}`
}

/** The same slice re-run from `offset` for the next batch (M4 round 14, 续取): MySQL has no pausable cursor over this protocol. */
export function offsetSelect(sql: string, count: number, offset: number): string {
  return `SELECT * FROM (${sql}) AS \`dc_limit\` LIMIT ${count + 1} OFFSET ${offset}`
}

/**
 * Parser refusals that mean "this statement cannot be a derived table" — EXPLAIN, SHOW, SELECT … INTO —
 * not a fault in the user's SQL as such: the plain road then runs the same statement and reports whatever
 * the server says about it. Such statements return few rows, so the plain road is safe for them.
 */
export const WRAP_REFUSALS: ReadonlySet<string> = new Set(['ER_PARSE_ERROR', 'ER_SYNTAX_ERROR'])

export function isWrapRefusal(error: unknown): boolean {
  const code = (error as { details?: { code?: unknown } } | null)?.details?.code
  return error instanceof DomainError && typeof code === 'string' && WRAP_REFUSALS.has(code)
}

/** Driver values → ResultCell: binary becomes a tagged hex string, everything non-scalar is stringified. */
export function toCell(value: unknown): ResultCell {
  if (value === null || value === undefined) return null
  if (Buffer.isBuffer(value)) return `hex:${value.toString('hex')}`
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace('T', ' ')
  // JSON columns arrive parsed (jsonStrings is off); keep the text so the cell and an edit's bind value round-trip.
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function cancelled(): DomainError {
  return new DomainError('database/cancelled', 'The statement was cancelled.', {})
}

/** Vendor codes meaning "this account cannot read performance_schema": the PROCESSLIST view is the fallback. */
const THREADS_UNREADABLE = new Set(['ER_TABLEACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_NO_SUCH_TABLE', 'ER_SPECIFIC_ACCESS_DENIED_ERROR'])

/** information_schema counts/sizes arrive as BIGINT strings under the fidelity flags. */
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

/** The kind column of the object search (M4 round 6) as the four contract kinds; anything else reads as a table. */
function hitKind(value: unknown): ObjectHitKind {
  switch (String(value)) {
    case 'view': return 'view'
    case 'procedure': return 'procedure'
    case 'function': return 'function'
    default: return 'table'
  }
}

/** Defaults and other text columns: null stays null, binary arrives as hex, everything else as text. */
function scalar(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (Buffer.isBuffer(value)) return `hex:${value.toString('hex')}`
  return String(value)
}

/** One row of both session sources (performance_schema.threads and information_schema.PROCESSLIST aliases). */
function toSession(row: RowDataPacket, selfId: number): DbSessionInfo {
  return Object.freeze({
    id: Number(row.id ?? 0),
    user: String(row.user ?? ''),
    host: String(row.host ?? ''),
    database: text(row.db) ?? null,
    command: String(row.command ?? ''),
    timeSeconds: count(row.time) ?? 0,
    state: text(row.state) ?? null,
    statement: text(row.info) ?? null,
    ...(Number(row.id) === selfId ? { self: true } : {}),
  })
}

function indexKind(name: string, nonUnique: unknown, method: string): IndexKind {
  if (name === 'PRIMARY') return 'primary'
  const upper = method.toUpperCase()
  if (upper.includes('FULLTEXT')) return 'fulltext'
  if (upper.includes('SPATIAL') || upper.includes('RTREE')) return 'spatial'
  return Number(nonUnique) === 0 ? 'unique' : 'nonUnique'
}

/**
 * information_schema.STATISTICS has one row per key part; fold them into one IndexObject per index name
 * (names are unique within a table). A functional key part has no COLUMN_NAME and shows its expression.
 */
export function foldIndexRows(rows: readonly RowDataPacket[]): IndexObject[] {
  const out: { name: string; kind: IndexKind; method: string; columns: string[]; comment: string; partial: boolean }[] = []
  for (const row of rows) {
    const name = String(row.idxName ?? '')
    let index = out.find((candidate) => candidate.name === name)
    if (index === undefined) {
      const method = text(row.idxType) ?? ''
      index = { name, kind: indexKind(name, row.nonUnique, method), method, columns: [], comment: text(row.idxComment) ?? '', partial: false }
      out.push(index)
    }
    // SUB_PART is set on a prefix key part (`name(10)`): unique, but two rows may share the prefix.
    if (row.subPart !== null && row.subPart !== undefined) index.partial = true
    const part = text(row.expression) ?? text(row.colName)
    if (part !== undefined) index.columns.push(part)
  }
  return out.map((index) => Object.freeze({
    name: index.name, kind: index.kind, method: index.method, comment: index.comment, columns: Object.freeze([...index.columns]),
    ...(index.partial ? { partial: true } : {}),
  } satisfies IndexObject))
}

/** KEY_COLUMN_USAGE rows per constraint column, folded into one ForeignKeyObject per constraint name. */
export function foldForeignKeyRows(rows: readonly RowDataPacket[]): ForeignKeyObject[] {
  const out: { name: string; columns: string[]; referencesDatabase: string; referencesTable: string; referencedColumns: string[] }[] = []
  for (const row of rows) {
    const name = String(row.constraintName ?? '')
    let key = out.find((candidate) => candidate.name === name)
    if (key === undefined) {
      key = { name, columns: [], referencesDatabase: String(row.refDatabase ?? ''), referencesTable: String(row.refTable ?? ''), referencedColumns: [] }
      out.push(key)
    }
    const column = text(row.colName)
    const referenced = text(row.refColumn)
    if (column !== undefined) key.columns.push(column)
    if (referenced !== undefined) key.referencedColumns.push(referenced)
  }
  return out.map((key) => Object.freeze({
    ...key, columns: Object.freeze([...key.columns]), referencedColumns: Object.freeze([...key.referencedColumns]),
  } satisfies ForeignKeyObject))
}

/**
 * EXPLAIN answers one text column (`EXPLAIN` on MySQL, `Query Plan` on OceanBase); the plan is its rows
 * joined — a single JSON document under FORMAT=JSON on MySQL, plain lines on OceanBase (S5).
 */
function explainLines(rows: readonly RowDataPacket[]): string {
  return rows.map((row) => {
    const named = row.EXPLAIN ?? row['EXPLAIN'] ?? row['Query Plan'] ?? row['QUERY_PLAN']
    if (named !== undefined) return String(named)
    const values = Object.values(row as Record<string, unknown>)
    return values.length === 0 ? '' : String(values[0])
  }).join('\n')
}

/** FORMAT=JSON answers one document on MySQL; OceanBase answers a plain text tree under the same syntax. */
export function planFormatOf(plan: string): 'json' | 'text' {
  return plan.trimStart().startsWith('{') ? 'json' : 'text'
}

export class MySqlConnection implements Connection {
  readonly id: string
  readonly tx: TxControl
  readonly metadata: MetadataReader
  readonly sessions: SessionAdmin
  readonly planner: Planner
  readonly #resolved: ResolvedConnection
  readonly #conn: mysql.Connection
  readonly #serverId: number
  /** true after BEGIN, false after COMMIT/ROLLBACK, undefined ("ask the server") after anything else. */
  #inTransaction: boolean | undefined = undefined
  #caps: EffectiveCapabilities | undefined
  #closed = false

  private constructor(resolved: ResolvedConnection, conn: mysql.Connection, serverId: number) {
    this.#resolved = resolved
    this.#conn = conn
    this.#serverId = serverId
    this.id = resolved.id
    this.metadata = {
      // information_schema shows only what the account may see (same set as SHOW DATABASES).
      listDatabases: async () => (await this.#named('SELECT SCHEMA_NAME AS name, DEFAULT_CHARACTER_SET_NAME AS charset FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME'))
        .map((row) => Object.freeze({ name: String(row.name), defaultCharacterSet: String(row.charset ?? '') }) satisfies DatabaseObject),
      listTables: async (database) => (await this.#named(
        'SELECT TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine, TABLE_ROWS AS rowsEstimate, DATA_LENGTH AS dataBytes, '
        + 'INDEX_LENGTH AS indexBytes, TABLE_COLLATION AS collation, TABLE_COMMENT AS comment FROM information_schema.TABLES '
        + 'WHERE TABLE_SCHEMA = ? ORDER BY TABLE_TYPE, TABLE_NAME',
        [database],
      )).map((row) => Object.freeze({
        name: String(row.name),
        kind: row.type === 'VIEW' ? 'view' as const : 'table' as const,
        ...(text(row.engine) === undefined ? {} : { engine: text(row.engine) }),
        ...(count(row.rowsEstimate) === undefined ? {} : { rowsEstimate: count(row.rowsEstimate) }),
        ...(count(row.dataBytes) === undefined ? {} : { dataBytes: count(row.dataBytes) }),
        ...(count(row.indexBytes) === undefined ? {} : { indexBytes: count(row.indexBytes) }),
        ...(text(row.collation) === undefined ? {} : { collation: text(row.collation) }),
        ...(row.type === 'VIEW' || text(row.comment) === undefined ? {} : { comment: text(row.comment) }),
      }) satisfies TableObject),
      describeTable: async (ref) => {
        // information_schema only shows what the account may see; a missing row therefore means "no such
        // table or not visible", which is what the user needs to hear either way.
        const head = (await this.#named(
          'SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_COLLATION AS collation, TABLE_COMMENT AS comment, TABLE_ROWS AS rowsEstimate '
          + 'FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
          [ref.database, ref.table],
        ))[0]
        if (head === undefined) {
          throw new DomainError('database/object-not-found', `Table "${ref.table}" was not found in database "${ref.database}", or the account cannot see it.`, {
            database: ref.database, table: ref.table,
          })
        }
        const columnRows = await this.#named(
          'SELECT COLUMN_NAME AS name, ORDINAL_POSITION AS ordinal, COLUMN_DEFAULT AS defaultValue, IS_NULLABLE AS nullable, COLUMN_TYPE AS type, '
          + 'EXTRA AS extra, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS '
          + 'WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
          [ref.database, ref.table],
        )
        const indexRows = await this.#indexRows(ref)
        const keyRows = await this.#named(
          'SELECT CONSTRAINT_NAME AS constraintName, COLUMN_NAME AS colName, ORDINAL_POSITION AS ordinal, '
          + 'REFERENCED_TABLE_SCHEMA AS refDatabase, REFERENCED_TABLE_NAME AS refTable, REFERENCED_COLUMN_NAME AS refColumn '
          + 'FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL '
          + 'ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION',
          [ref.database, ref.table],
        )
        const primaryKey = new Map<string, number>()
        for (const row of indexRows) {
          if (row.idxName === 'PRIMARY' && typeof row.colName === 'string') primaryKey.set(row.colName, count(row.seq) ?? 0)
        }
        const rowsEstimate = count(head.rowsEstimate)
        const engine = text(head.engine)
        const collation = text(head.collation)
        return Object.freeze({
          database: ref.database,
          table: ref.table,
          kind: head.type === 'VIEW' ? 'view' as const : 'table' as const,
          ...(engine === undefined ? {} : { engine }),
          ...(collation === undefined ? {} : { collation }),
          comment: head.type === 'VIEW' ? '' : text(head.comment) ?? '',
          ...(rowsEstimate === undefined ? {} : { rowsEstimate }),
          columns: Object.freeze(columnRows.map((row) => {
            const position = primaryKey.get(String(row.name))
            return Object.freeze({
              name: String(row.name),
              ordinal: count(row.ordinal) ?? 0,
              type: String(row.type ?? ''),
              nullable: String(row.nullable).toUpperCase() === 'YES',
              defaultValue: scalar(row.defaultValue),
              extra: text(row.extra) ?? '',
              comment: text(row.comment) ?? '',
              ...(position === undefined ? {} : { primaryKeyPosition: position }),
            })
          })),
          indexes: Object.freeze(foldIndexRows(indexRows)),
          foreignKeys: Object.freeze(foldForeignKeyRows(keyRows)),
        } satisfies TableFacts)
      },
      listProcedures: async (database) => (await this.#named(
        'SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type, ROUTINE_COMMENT AS comment, DTD_IDENTIFIER AS returns '
        + 'FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_TYPE, ROUTINE_NAME',
        [database],
      )).map((row) => Object.freeze({
        name: String(row.name),
        kind: String(row.type).toUpperCase() === 'PROCEDURE' ? 'procedure' as const : 'function' as const,
        ...(text(row.returns) === undefined ? {} : { returns: text(row.returns) }),
        comment: text(row.comment) ?? '',
      }) satisfies RoutineObject),
      // Tables and routines of every non-system database (M4 round 6). `!` is the LIKE escape character:
      // it is one plain character under both sql_modes, whereas a backslash only is when NO_BACKSLASH_ESCAPES
      // is off. information_schema shows what the account may see, the same set as SHOW DATABASES.
      searchObjects: async (text, { limit }) => {
        const pattern = likePattern(text, '!')
        return (await this.#named(
          'SELECT TABLE_SCHEMA AS `database`, TABLE_NAME AS name, IF(TABLE_TYPE = \'VIEW\', \'view\', \'table\') AS kind '
          + 'FROM information_schema.TABLES WHERE TABLE_SCHEMA NOT IN (\'information_schema\', \'mysql\', \'performance_schema\', \'sys\') '
          + 'AND TABLE_NAME LIKE ? ESCAPE \'!\' '
          + 'UNION ALL SELECT ROUTINE_SCHEMA, ROUTINE_NAME, IF(ROUTINE_TYPE = \'PROCEDURE\', \'procedure\', \'function\') '
          + 'FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA NOT IN (\'information_schema\', \'mysql\', \'performance_schema\', \'sys\') '
          + 'AND ROUTINE_NAME LIKE ? ESCAPE \'!\' '
          + 'ORDER BY name, `database` LIMIT ?',
          [pattern, pattern, limit],
        )).map((row) => Object.freeze({ database: String(row.database), name: String(row.name), kind: hitKind(row.kind) }) satisfies ObjectHit)
      },
      getRoutineSource: async (ref) => {
        // SHOW CREATE PROCEDURE / FUNCTION gives the server's text with its sql_mode and character set
        // lines; it needs the routine to be visible (SHOW_ROUTINE or SELECT on mysql.proc). The column
        // name differs between the two kinds; without the privilege the server says so.
        const routine = `${quoteIdentifier('mysql', ref.database)}.${quoteIdentifier('mysql', ref.name)}`
        const label = ref.kind === 'procedure' ? 'Procedure' : 'Function'
        const rows = await this.#named(`SHOW CREATE ${ref.kind.toUpperCase()} ${routine}`)
        const row = rows[0] as Record<string, unknown> | undefined
        const source = row?.[`Create ${label}`]
        if (typeof source === 'string') return Object.freeze({ source, language: 'SQL' } satisfies RoutineSource)
        throw new DomainError('database/permission-denied', `The server returned no source for ${ref.kind} "${ref.name}": the account needs SHOW_ROUTINE (or SELECT on mysql.proc).`, {
          database: ref.database, routine: ref.name,
        })
      },
      getDdl: async (ref) => {
        // SHOW CREATE TABLE also serves views (then the text is in "Create View"); no parameters exist
        // for SHOW, so the identifiers are quoted (shared quoteIdentifier) rather than bound.
        const rows = await this.#named(`SHOW CREATE TABLE ${quoteIdentifier('mysql', ref.database)}.${quoteIdentifier('mysql', ref.table)}`)
        const row = rows[0] as Record<string, unknown> | undefined
        const ddl = row?.['Create Table'] ?? row?.['Create View']
        if (typeof ddl !== 'string') {
          throw new DomainError('database/unsupported', `The server returned no DDL for "${ref.table}".`, { database: ref.database, table: ref.table })
        }
        return ddl
      },
    }
    this.sessions = {
      list: async () => {
        // performance_schema.threads is the documented source on 8.x; accounts without SELECT on it
        // (or products without it) get the deprecated-but-present PROCESSLIST view instead.
        try {
          return (await this.#named(
            'SELECT PROCESSLIST_ID AS id, PROCESSLIST_USER AS user, PROCESSLIST_HOST AS host, PROCESSLIST_DB AS db, '
            + 'PROCESSLIST_COMMAND AS command, PROCESSLIST_TIME AS time, PROCESSLIST_STATE AS state, PROCESSLIST_INFO AS info '
            + 'FROM performance_schema.threads WHERE TYPE = \'FOREGROUND\' AND PROCESSLIST_USER IS NOT NULL ORDER BY PROCESSLIST_TIME DESC',
          )).map((row) => toSession(row, this.#serverId))
        } catch (error) {
          // #named already mapped the driver error; map again only for a raw driver error.
          const mapped = error instanceof DomainError ? error : mapDriverError(error)
          if (typeof mapped.details.code !== 'string' || !THREADS_UNREADABLE.has(mapped.details.code)) throw mapped
        }
        return (await this.#named(
          'SELECT ID AS id, USER AS user, HOST AS host, DB AS db, COMMAND AS command, TIME AS time, STATE AS state, INFO AS info '
          + 'FROM information_schema.PROCESSLIST ORDER BY TIME DESC',
        )).map((row) => toSession(row, this.#serverId))
      },
      kill: async (id) => {
        // KILL is a statement, not a query: the id is spliced in as a validated integer (there is no
        // placeholder for it) and the answer is an OK packet, not rows.
        if (!Number.isInteger(id) || id < 0) throw new DomainError('database/invalid-request', 'A session id is a non-negative integer.', { field: 'sessionId' })
        if (id === this.#serverId) {
          throw new DomainError('database/invalid-request', 'This is the workbench\'s own browsing session; it cannot be killed from here.', { sessionId: id })
        }
        await this.#command(`KILL ${id}`)
      },
    }
    this.planner = {
      explain: async (sql, { analyze, signal }) => {
        if (analyze) {
          // EXPLAIN ANALYZE really runs the statement (Domain: plain reads only) and answers the iterator
          // tree as one text column; it exists from 8.0.18 and only on native MySQL.
          if (!(await this.effectiveCapabilities()).explainAnalyze) {
            throw new DomainError('database/version-unsupported', 'EXPLAIN ANALYZE needs MySQL 8.0.18 or later.', { capability: 'explainAnalyze' })
          }
          const started = Date.now()
          const plan = await this.#planRows(`EXPLAIN ANALYZE ${sql}`, signal)
          return { format: 'text' as const, plan, durationMs: Date.now() - started }
        }
         const started = Date.now()
         const plan = await this.#planRows(`EXPLAIN FORMAT=JSON ${sql}`, signal)
         return { format: planFormatOf(plan), plan, durationMs: Date.now() - started }
      },
    }
    this.tx = {
      begin: async () => { await this.#probe('BEGIN'); this.#inTransaction = true },
      commit: async () => { await this.#probe('COMMIT'); this.#inTransaction = false },
      rollback: async () => { await this.#probe('ROLLBACK'); this.#inTransaction = false },
      inTransaction: () => this.#inTransaction === true,
      refresh: async () => {
        // OceanBase has no information_schema.innodb_trx: the cache is all there is.
        if (this.#resolved.flavor === 'oceanbase') return
        // A transaction that has not touched an InnoDB table yet is not in innodb_trx: the server can
        // confirm an open transaction, but an empty table only settles the "unknown" case, never a BEGIN
        // the Domain saw.
        const rows = await this.#named('SELECT COUNT(*) AS n FROM information_schema.innodb_trx WHERE trx_mysql_thread_id = CONNECTION_ID()')
        const open = Number(rows[0]?.n ?? 0) > 0
        if (open || this.#inTransaction === undefined) this.#inTransaction = open
      },
    }
  }

  static async open(resolved: ResolvedConnection, signal?: AbortSignal): Promise<MySqlConnection> {
    signal?.throwIfAborted()
    let conn: mysql.Connection
    try {
      conn = await mysql.createConnection({
        host: resolved.host,
        port: resolved.port,
        user: resolved.user,
        ...(resolved.password === undefined ? {} : { password: resolved.password }),
        ...(resolved.database === undefined || resolved.database === '' ? {} : { database: resolved.database }),
        ...FIDELITY,
        ...sslOption(resolved.tls),
        // One exact statement per round trip; the Domain never sends multi-statement text.
        multipleStatements: false,
      })
    } catch (error) {
      throw atTarget(mapDriverError(error), resolved)
    }
    let serverId: number
    try {
      const rows = await conn.query<RowDataPacket[]>({ sql: 'SELECT CONNECTION_ID() AS id', rowsAsArray: false })
      serverId = Number(rows[0][0]?.id)
      if (resolved.readOnly) await conn.query('SET SESSION TRANSACTION READ ONLY')
    } catch (error) {
      await conn.end().catch(() => undefined)
      throw atTarget(mapDriverError(error), resolved)
    }
    return new MySqlConnection(resolved, conn, serverId)
  }

  async execute(sql: string, options: ExecuteOptions): Promise<ExecuteOutcome> {
    const started = Date.now()
    // A plain read (the classifier's `transactionEffect: 'none'`) goes under the server-side cap first; a
    // statement the wrap cannot express comes back as a parser refusal and takes the plain road.
    if (options.transactionEffect === 'none' && options.params === undefined) {
      const capped = await this.#run(limitedSelect(sql, options.maxRows), sql, options, started, true)
      if (capped !== undefined) {
        // Cut by the server: the slice stays with the result as an offset source (a re-query per batch, in the SQL's own order).
        return capped.kind === 'rows' && capped.truncatedByDriver ? { ...capped, cursor: this.#offsetSource(sql, options.maxRows) } : capped
      }
    }
    return (await this.#run(sql, sql, options, started, false))!
  }

  /** The cut slice as the Domain's result source: each batch re-runs it from the offset, in the SQL's own order. */
  #offsetSource(sql: string, offset: number): ResultCursor {
    return {
      kind: 'offset',
      fetch: async (count, signal) => {
        const outcome = await this.#run(offsetSelect(sql, count, offset), sql, { maxRows: count, signal: signal ?? new AbortController().signal, transactionEffect: 'none' }, Date.now(), false)
        if (outcome === undefined || outcome.kind !== 'rows') throw new DomainError('database/internal', 'The offset fetch returned no rows outcome.', {})
        const rows = [...(outcome.rows as readonly ResultRow[])]
        offset += Math.min(rows.length, count)
        return { rows: rows.slice(0, count), hasMore: rows.length > count }
      },
      // Nothing is open on the server; the source just forgets where it was.
      close: async () => undefined,
    }
  }

  /**
   * One statement over its protocol. `text` is what runs, `protocolSql` decides the protocol (the text
   * protocol for what the prepared path refuses); `capped` reads the LIMIT one past the cap and reports the cut.
   * Returns undefined when a capped run was refused as unwrappable (see WRAP_REFUSALS).
   */
  async #run(text: string, protocolSql: string, options: ExecuteOptions, started: number, capped: boolean): Promise<ExecuteOutcome | undefined> {
    // BEGIN / START TRANSACTION and a few DDL statements are refused by the prepared-statement protocol
    // (ER_UNSUPPORTED_PS, M0 finding and M3 round 8). The Domain has already split and classified the
    // slice and it carries no user data, so those go over the text protocol; every other statement stays
    // on the binary protocol, bound parameters included (M3 table edits).
    const work = options.transactionEffect === 'begin'
      ? this.#conn.query(text)
      : TEXT_PROTOCOL.test(protocolSql) ? this.#conn.query({ sql: text, rowsAsArray: true })
      : options.params === undefined ? this.#conn.execute(text) : this.#conn.execute(text, options.params as ExecuteValues[])
    let result: unknown
    let fields: FieldPacket[] | undefined
    try {
      [result, fields] = await this.#race(work, options.signal)
    } catch (error) {
      if (capped && isWrapRefusal(error)) return undefined
      throw error
    }
    const durationMs = Date.now() - started
    this.#noteTransaction(options.transactionEffect)
    if (Array.isArray(result)) {
      const typeNames = Types as unknown as Record<number, string | undefined>
      const columns: ResultColumn[] = (fields ?? []).map((field) => Object.freeze({
        name: field.name,
        type: typeNames[field.type ?? -1] ?? String(field.type),
      }))
      const rows = (result as unknown[][]).map((row) => Object.freeze([...row].map(toCell)) as ResultRow)
      if (capped) {
        const truncatedByDriver = rows.length > options.maxRows
        return { kind: 'rows', columns: Object.freeze(columns), rows: rows.slice(0, options.maxRows), truncatedByDriver, durationMs }
      }
      return { kind: 'rows', columns: Object.freeze(columns), rows, truncatedByDriver: false, durationMs }
    }
    const header = result as ResultSetHeader
    return {
      kind: 'status',
      affectedRows: header.affectedRows,
      insertId: header.insertId === undefined || header.insertId === null ? null : String(header.insertId),
      warnings: header.warningStatus,
      durationMs,
    }
  }

  /** KILL QUERY from a second connection: the running statement stops, this connection stays usable (S5). */
  async cancel(): Promise<void> {
    if (this.#closed) return
    let killer: mysql.Connection | undefined
    try {
      killer = await mysql.createConnection({
        host: this.#resolved.host,
        port: this.#resolved.port,
        user: this.#resolved.user,
        ...(this.#resolved.password === undefined ? {} : { password: this.#resolved.password }),
        ...sslOption(this.#resolved.tls),
      })
      await killer.query('KILL QUERY ?', [this.#serverId])
    } catch {
      /* best effort: the server-side timeout still protects the connection */
    } finally {
      await killer?.end().catch(() => undefined)
    }
  }

  async serverInfo(): Promise<ServerInfo> {
    const product = this.#resolved.product
    const rows = await this.#named('SELECT VERSION() AS version, @@version_comment AS comment, @@sql_mode AS sqlMode')
    let version = String(rows[0]?.version ?? '')
    if (this.#resolved.flavor === 'oceanbase') {
      // The compatibility prefix is a trap (5.7.25-OceanBase-…); the real floor is ob_version().
      const ob = await this.#named('SELECT ob_version() AS v').catch(() => [{ v: version }])
      version = String(ob[0]?.v ?? version)
    }
    const sqlMode = String(rows[0]?.sqlMode ?? '')
    return Object.freeze({
      product: product.displayName,
      version,
      flavor: this.#resolved.flavor,
      supported: compareVersions(parseVersion(version), parseVersion(product.minimumVersion)) >= 0,
      minimumVersion: product.minimumVersion,
      ...(rows[0]?.comment === undefined ? {} : { versionComment: String(rows[0].comment) }),
      stringEscapes: stringEscapesFromSqlMode(sqlMode),
    })
  }

  async effectiveCapabilities(): Promise<EffectiveCapabilities> {
    if (this.#caps !== undefined) return this.#caps
    const info = await this.serverInfo()
    const native = this.#resolved.flavor === 'native'
    const caps: EffectiveCapabilities = Object.freeze({
      product: this.#resolved.product,
      version: info.version,
      supported: info.supported,
      stringEscapes: info.stringEscapes,
      readOnly: this.#resolved.readOnly,
      explainAnalyze: native && compareVersions(parseVersion(info.version), [8, 0, 18]) >= 0,
      planner: native ? 'actual' : 'estimated',
      sessions: true,
    })
    this.#caps = caps
    return caps
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    await this.#conn.end().catch(() => undefined)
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
      throw mapDriverError(error)
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  async #probe(sql: string): Promise<void> {
    await this.#conn.query(sql)
  }

  /** A statement that answers an OK packet (KILL): mapped like every other driver call. */
  async #command(sql: string): Promise<void> {
    try {
      await this.#conn.query(sql)
    } catch (error) {
      throw error instanceof DomainError ? error : mapDriverError(error)
    }
  }

  /** EXPLAIN over the text protocol (the wrapped statement has no parameters); the answer is named rows. */
  async #planRows(sql: string, signal: AbortSignal): Promise<string> {
    const [rows] = await this.#race(this.#conn.query({ sql, rowsAsArray: false }), signal)
    return explainLines(rows as RowDataPacket[])
  }

  /** STATISTICS rows of one table; EXPRESSION (functional key parts) exists from 8.0.13 and may be absent elsewhere. */
  async #indexRows(ref: TableRef): Promise<RowDataPacket[]> {
    const base = 'SELECT INDEX_NAME AS idxName, NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS colName, INDEX_TYPE AS idxType, INDEX_COMMENT AS idxComment, SUB_PART AS subPart'
    const from = ' FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX'
    const values = [ref.database, ref.table]
    try {
      return await this.#named(`${base}, EXPRESSION AS expression${from}`, values)
    } catch (error) {
      // #named already mapped the driver error; map again only for a raw driver error.
      const mapped = error instanceof DomainError ? error : mapDriverError(error)
      if (mapped.code !== 'database/driver' || mapped.details.code !== 'ER_BAD_FIELD_ERROR') throw mapped
      return this.#named(`${base}${from}`, values)
    }
  }

  async #named(sql: string, values?: unknown[]): Promise<RowDataPacket[]> {
    try {
      const [rows] = await this.#conn.query<RowDataPacket[]>({ sql, ...(values === undefined ? {} : { values }), rowsAsArray: false })
      return rows
    } catch (error) {
      throw error instanceof DomainError ? error : mapDriverError(error)
    }
  }

  #noteTransaction(effect: ExecuteOptions['transactionEffect']): void {
    if (effect === 'begin') this.#inTransaction = true
    else if (effect === 'end') this.#inTransaction = false
    else if (effect === 'unknown') this.#inTransaction = undefined // settled by refresh() from server truth
  }
}

export type { FieldPacket }
