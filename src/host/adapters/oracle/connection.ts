/**
 * Oracle connection (design §7.2, facts from S5 and the M3 probe):
 *  - node-oracledb in Thin mode: no Instant Client, no native binary, so it is bundled like mysql2 and
 *    runs under the Host's Electron; cancel is `connection.break()` on the busy connection (ORA-01013
 *    within a few hundred ms; another connection's break does nothing);
 *  - one execute is one statement: the splitter hands over the slice, PL/SQL blocks with their `;` and
 *    without the SQL*Plus `/` (M3 finding); metadata binds are named (`:owner`), since a positional `:1`
 *    written twice counts as two placeholders in Thin mode;
 *  - values come back exact through module-level fetch settings: NUMBER as text (never a JS number),
 *    DATE / TIMESTAMP as the session's text (NLS formats set on open), CLOB as text, RAW / BLOB as
 *    bytes → tagged `hex:`;
 *  - metadata reads the ALL_* views by owner (schema) — the "database" of a TableRef is the schema, the
 *    connection's service name comes from the record's database field (ResolvedConnection.service);
 *  - plans come from DBMS_XPLAN: `EXPLAIN PLAN FOR` + DISPLAY for the estimated plan, a real run with the
 *    GATHER_PLAN_STATISTICS hint + DISPLAY_CURSOR for the actual one (both answer PLAN_TABLE_OUTPUT);
 *  - sessions are V$SESSION (readable without a role in the Free image; ORA-00942 on it is a privilege
 *    problem) and `ALTER SYSTEM KILL SESSION` ends one;
 *  - no session-level read-only switch exists in Oracle: a read-only connection is enforced by the Domain
 *    policy alone (writes are refused before any statement leaves).
 */
import oracledb, { type BindParameters, type Connection as OraConnection } from 'oracledb'
import {
  DomainError, atTarget, compareVersions, parseVersion,
  type DatabaseObject, type DbSessionInfo, type EffectiveCapabilities, type ForeignKeyObject, type IndexKind, type IndexObject, type ObjectHit, type ObjectHitKind,
  type ResultCell, type ResultColumn, type ResultRow, type RoutineObject, type RoutineRef, type RoutineSource, type ServerInfo, type TableFacts, type TableObject, type TableRef,
} from '../../../shared/index.ts'
import { likePattern, type Connection, type ExecuteOptions, type ExecuteOutcome, type MetadataReader, type Planner, type ResolvedConnection, type SessionAdmin, type TxControl } from '../../ports/index.ts'
import { ABORTED, mapDriverError } from './errors.ts'

// Exact values (S5: the connection-level fetchAsString did not take effect, the module-level one does).
// Dates are NOT in the list: in Thin mode a DATE fetched "as string" comes back as Date.toString() (M3
// finding), so they arrive as JS Dates and are formatted by dateText() below, to the millisecond.
oracledb.fetchAsString = [oracledb.NUMBER, oracledb.CLOB, oracledb.NCLOB]
oracledb.fetchAsBuffer = [oracledb.BLOB]

/** DBeaver's NLS formats, so dates read as ISO-like text instead of `19-DEC-26`. */
const NLS_SESSION = "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF' NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'"

/** Every other client backend; this connection is left out by sid so it can never be listed (or killed). */
const SESSION_LIST_SQL =
  'SELECT s.sid AS sid, s.serial# AS serial, s.username AS username, s.machine AS machine, s.schemaname AS schemaname, s.status AS status, s.last_call_et AS last_call_et, '
  + '(SELECT q.sql_text FROM v$sql q WHERE q.sql_id = s.sql_id AND q.child_number = s.sql_child_number AND rownum = 1) AS sql_text '
  + 'FROM v$session s WHERE s.type = \'USER\' AND s.sid <> SYS_CONTEXT(\'USERENV\', \'SID\') ORDER BY s.last_call_et DESC'

type Row = Record<string, unknown>

function cancelled(): DomainError {
  return new DomainError('database/cancelled', 'The statement was cancelled.', {})
}

/**
 * A JS Date as the session's text: `YYYY-MM-DD HH24:MI:SS` in the wall clock Oracle sent (the Date was
 * built in the client's zone from a zone-less DATE, so local getters give those numbers back), plus
 * `.SSS` when the column carried a fraction — a TIMESTAMP(6) keeps milliseconds, not microseconds.
 */
export function dateText(date: Date): string {
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0')
  const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  return date.getMilliseconds() === 0 ? base : `${base}.${pad(date.getMilliseconds(), 3)}`
}

/** Driver values → ResultCell: bytes become a tagged hex string, Date as session text, scalars as they are. */
export function toCell(value: unknown): ResultCell {
  if (value === null || value === undefined) return null
  if (Buffer.isBuffer(value)) return `hex:${value.toString('hex')}`
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (value instanceof Date) return dateText(value)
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

/** The kind column of the object search (M4 round 6) as the four contract kinds; anything else reads as a table. */
function hitKind(value: unknown): ObjectHitKind {
  switch (String(value)) {
    case 'view': return 'view'
    case 'procedure': return 'procedure'
    case 'function': return 'function'
    default: return 'table'
  }
}

/** `NUMBER(10,2)`, `VARCHAR2(100)`, `TIMESTAMP(6)`, `FLOAT(126)`… as the dictionary spells them. */
export function oracleTypeName(row: Row): string {
  const type = String(row['DATA_TYPE'] ?? '').toUpperCase()
  const length = count(row['DATA_LENGTH'])
  const precision = count(row['DATA_PRECISION'])
  const scale = count(row['DATA_SCALE'])
  const charLength = count(row['CHAR_LENGTH'])
  if (type === 'NUMBER') return precision === undefined ? type : scale === 0 ? `${type}(${precision})` : `${type}(${precision},${scale ?? 0})`
  if (type === 'FLOAT') return precision === undefined ? type : `${type}(${precision})`
  if (type === 'VARCHAR2' || type === 'CHAR' || type === 'NVARCHAR2' || type === 'NCHAR') return charLength === undefined ? type : `${type}(${charLength})`
  if (type === 'RAW') return length === undefined ? type : `${type}(${length})`
  return type
}

/** A bind value the adapter accepts: bytes stay bytes, `hex:` text becomes bytes, everything else as is. */
function bindable(value: unknown): unknown {
  if (typeof value === 'string' && value.startsWith('hex:')) return Buffer.from(value.slice(4), 'hex')
  return value
}

export class OracleConnection implements Connection {
  readonly id: string
  readonly tx: TxControl
  readonly metadata: MetadataReader
  readonly sessions: SessionAdmin
  readonly planner: Planner
  readonly #resolved: ResolvedConnection
  readonly #conn: OraConnection
  #caps: EffectiveCapabilities | undefined
  #closed = false
  /** serial# per sid of the last listing, for KILL SESSION. */
  #serials = new Map<number, number>()
  /** This connection's own sid, so KILL SESSION can refuse it. */
  #sid: number | undefined

  private constructor(resolved: ResolvedConnection, conn: OraConnection) {
    this.#resolved = resolved
    this.#conn = conn
    this.id = resolved.id
    this.metadata = {
      // Oracle's nearest thing to "databases": the schemas (users) of the PDB the connection opened.
      listDatabases: async () => {
        const rows = await this.#query("SELECT username FROM all_users WHERE oracle_maintained = 'N' ORDER BY username")
        const names = new Set(rows.map((row) => String(row.USERNAME)))
        names.add(this.#resolved.user.toUpperCase())
        return [...names].sort().map((name) => Object.freeze({ name, defaultCharacterSet: 'AL32UTF8' } satisfies DatabaseObject))
      },
      listTables: async (owner) => {
        const rows = await this.#query(
          "SELECT t.table_name AS name, 'table' AS kind, t.num_rows AS num_rows, c.comments AS comments "
          + 'FROM all_tables t LEFT JOIN all_tab_comments c ON c.owner = t.owner AND c.table_name = t.table_name '
          + "WHERE t.owner = :owner AND t.nested = 'NO' AND t.dropped = 'NO' AND (t.iot_type IS NULL OR t.iot_type <> 'IOT_OVERFLOW') "
          + "UNION ALL SELECT v.view_name, 'view', NULL, c.comments FROM all_views v LEFT JOIN all_tab_comments c ON c.owner = v.owner AND c.table_name = v.view_name "
          + 'WHERE v.owner = :owner ORDER BY 2, 1',
          { owner },
        )
        return rows.map((row) => Object.freeze({
          name: String(row.NAME),
          kind: String(row.KIND) === 'view' ? 'view' as const : 'table' as const,
          ...(String(row.KIND) === 'view' ? {} : { engine: 'Oracle' }),
          ...(count(row.NUM_ROWS) === undefined ? {} : { rowsEstimate: count(row.NUM_ROWS) }),
          comment: text(row.COMMENTS) ?? '',
        } satisfies TableObject))
      },
      describeTable: async (ref) => {
        const kind = await this.#tableKind(ref)
        const columnRows = await this.#query(
          'SELECT c.column_name, c.column_id, c.data_type, c.data_length, c.data_precision, c.data_scale, c.char_length, c.nullable, c.data_default, m.comments '
          + 'FROM all_tab_columns c LEFT JOIN all_col_comments m ON m.owner = c.owner AND m.table_name = c.table_name AND m.column_name = c.column_name '
          + 'WHERE c.owner = :owner AND c.table_name = :name ORDER BY c.column_id',
          { owner: ref.database, name: ref.table },
        )
        const pkRows = await this.#query(
          'SELECT cc.column_name, cc.position FROM all_constraints c JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name '
          + "WHERE c.owner = :owner AND c.table_name = :name AND c.constraint_type = 'P' ORDER BY cc.position",
          { owner: ref.database, name: ref.table },
        )
        const primaryKey = new Map(pkRows.map((row) => [String(row.COLUMN_NAME), count(row.POSITION) ?? 0]))
        const indexRows = await this.#query(
          'SELECT i.index_name, i.uniqueness, i.index_type, ic.column_name, ic.column_position '
          + 'FROM all_indexes i JOIN all_ind_columns ic ON ic.index_owner = i.owner AND ic.index_name = i.index_name '
          + 'WHERE i.table_owner = :owner AND i.table_name = :name ORDER BY i.index_name, ic.column_position',
          { owner: ref.database, name: ref.table },
        )
        const fkRows = await this.#query(
          'SELECT c.constraint_name, cc.column_name, cc.position, rc.owner AS ref_owner, rc.table_name AS ref_table, rcc.column_name AS ref_column '
          + 'FROM all_constraints c JOIN all_cons_columns cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name '
          + 'JOIN all_constraints rc ON rc.owner = c.r_owner AND rc.constraint_name = c.r_constraint_name '
          + 'JOIN all_cons_columns rcc ON rcc.owner = rc.owner AND rcc.constraint_name = rc.constraint_name AND rcc.position = cc.position '
          + "WHERE c.owner = :owner AND c.table_name = :name AND c.constraint_type = 'R' ORDER BY c.constraint_name, cc.position",
          { owner: ref.database, name: ref.table },
        )
        const stats = kind === 'table' ? (await this.#query('SELECT num_rows FROM all_tables WHERE owner = :owner AND table_name = :name', { owner: ref.database, name: ref.table }))[0] : undefined
        const rowsEstimate = count(stats?.NUM_ROWS)
        return Object.freeze({
          database: ref.database, table: ref.table, kind, comment: '', ...(rowsEstimate === undefined ? {} : { rowsEstimate }),
          columns: Object.freeze(columnRows.map((row) => {
            const position = primaryKey.get(String(row.COLUMN_NAME))
            return Object.freeze({
              name: String(row.COLUMN_NAME), ordinal: count(row.COLUMN_ID) ?? 0, type: oracleTypeName(row),
              nullable: String(row.NULLABLE) === 'Y', defaultValue: text(row.DATA_DEFAULT) ?? null, extra: '', comment: text(row.COMMENTS) ?? '',
              ...(position === undefined ? {} : { primaryKeyPosition: position }),
            })
          })),
          indexes: Object.freeze(foldIndexes(indexRows, primaryKey)), foreignKeys: Object.freeze(foldForeignKeys(fkRows)),
        } satisfies TableFacts)
      },
      getDdl: async (ref) => {
        const kind = await this.#tableKind(ref)
        const rows = await this.#query('SELECT dbms_metadata.get_ddl(:kind, :name, :owner) AS ddl FROM dual', { kind: kind === 'view' ? 'VIEW' : 'TABLE', name: ref.table, owner: ref.database })
        const ddl = text(rows[0]?.DDL)
        if (ddl === undefined) throw new DomainError('database/unsupported', `The server returned no DDL for "${ref.table}".`, { database: ref.database, table: ref.table })
        return ddl
      },
      listProcedures: async (owner) => {
        const rows = await this.#query(
          "SELECT object_name, object_type FROM all_objects WHERE owner = :owner AND object_type IN ('PROCEDURE', 'FUNCTION', 'PACKAGE') ORDER BY object_type, object_name",
          { owner },
        )
        return rows.map((row) => Object.freeze({
          name: String(row.OBJECT_NAME),
          kind: String(row.OBJECT_TYPE) === 'FUNCTION' ? 'function' as const : 'procedure' as const,
          ...(String(row.OBJECT_TYPE) === 'PACKAGE' ? { comment: 'PACKAGE' } : {}),
        } satisfies RoutineObject))
      },
      // Every schema the account may see, filtered the way listDatabases filters it (M4 round 6):
      // Oracle-maintained schemas stay out, the account's own is always in, and ALL_OBJECTS itself hides
      // what the account cannot access. Identifiers are usually upper case, so both sides are uppercased;
      // the escape character is spelled out, and an Oracle string literal is taken as written.
      searchObjects: async (text, { limit }) => {
        const rows = await this.#query(
          "SELECT o.owner AS db_name, o.object_name AS name, "
          + "CASE o.object_type WHEN 'TABLE' THEN 'table' WHEN 'VIEW' THEN 'view' WHEN 'MATERIALIZED VIEW' THEN 'view' WHEN 'PROCEDURE' THEN 'procedure' WHEN 'PACKAGE' THEN 'procedure' ELSE 'function' END AS kind "
          + "FROM all_objects o WHERE o.object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW', 'PROCEDURE', 'FUNCTION', 'PACKAGE') "
          + "AND o.owner IN (SELECT username FROM all_users WHERE oracle_maintained = 'N' OR username = :owner) "
          + "AND UPPER(o.object_name) LIKE UPPER(:pattern) ESCAPE '\\' "
          + 'ORDER BY o.object_name, o.owner FETCH FIRST :limit ROWS ONLY',
          { owner: this.#resolved.user.toUpperCase(), pattern: likePattern(text, '\\'), limit },
        )
        return rows.map((row) => Object.freeze({ database: String(row.DB_NAME), name: String(row.NAME), kind: hitKind(row.KIND) }) satisfies ObjectHit)
      },
      getRoutineSource: async (ref) => {
        const type = (await this.#query(
          "SELECT object_type FROM all_objects WHERE owner = :owner AND object_name = :name AND object_type IN ('PROCEDURE', 'FUNCTION', 'PACKAGE', 'PACKAGE BODY') "
          + "ORDER BY DECODE(object_type, 'FUNCTION', 1, 'PROCEDURE', 2, 'PACKAGE', 3, 4)",
          { owner: ref.database, name: ref.name },
        ))[0]?.OBJECT_TYPE
        if (type === undefined) {
          throw new DomainError('database/object-not-found', `Routine "${ref.database}.${ref.name}" was not found, or the account cannot see it.`, { database: ref.database, routine: ref.name })
        }
        const lines = await this.#query<{ TEXT: unknown }>('SELECT text FROM all_source WHERE owner = :owner AND name = :name AND type = :type ORDER BY line', { owner: ref.database, name: ref.name, type })
        const source = lines.map((row) => String(row.TEXT ?? '')).join('')
        if (source === '') {
          throw new DomainError('database/permission-denied', `No source is visible for "${ref.database}.${ref.name}".`, { database: ref.database, routine: ref.name })
        }
        return Object.freeze({ source, language: 'PL/SQL' } satisfies RoutineSource)
      },
    }
    this.sessions = {
      list: async () => {
        this.#serials = new Map()
        let rows: Row[]
        try {
          rows = await this.#query(SESSION_LIST_SQL)
        } catch (error) {
          // An account without the dictionary privilege gets ORA-00942 on V$SESSION: a privilege problem, not a missing table.
          if (error instanceof DomainError && error.code === 'database/object-not-found') {
            throw new DomainError('database/permission-denied', 'V$SESSION is not visible to this account; listing sessions needs SELECT_CATALOG_ROLE.', error.details)
          }
          throw error
        }
        return rows.map((row) => {
          const sid = count(row.SID) ?? 0
          const serial = count(row.SERIAL)
          if (serial !== undefined) this.#serials.set(sid, serial)
          return Object.freeze({
            id: sid, user: String(row.USERNAME ?? ''), host: String(row.MACHINE ?? ''), database: text(row.SCHEMANAME) ?? null,
            command: '', timeSeconds: count(row.LAST_CALL_ET) ?? 0, state: text(row.STATUS) ?? null, statement: text(row.SQL_TEXT) ?? null,
          } satisfies DbSessionInfo)
        })
      },
      kill: async (id) => {
        if (!Number.isInteger(id) || id < 0) throw new DomainError('database/invalid-request', 'A session id is a non-negative integer.', { field: 'sessionId' })
        if (this.#sid === id) throw new DomainError('database/invalid-request', 'This is the workbench\'s own session; it cannot be killed from here.', { sessionId: id })
        const serial = this.#serials.get(id)
        if (serial === undefined) throw new DomainError('database/object-not-found', 'The session no longer exists (or was not in the last listing).', { sessionId: id })
        // ALTER SYSTEM takes no binds: both numbers are validated integers from the listing.
        await this.#query(`ALTER SYSTEM KILL SESSION '${id},${serial}' IMMEDIATE`)
      },
    }
    this.planner = {
      explain: async (sql, { analyze, signal }) => {
        if (analyze) {
          // Really runs the statement (Domain: plain reads only) with the statistics hint, then reads the
          // cursor's actual plan. The hint goes right after the leading SELECT so the plan is the statement's.
          const hinted = sql.replace(/^\s*select\s/i, 'SELECT /*+ GATHER_PLAN_STATISTICS */ ')
          const started = Date.now()
          await this.#race(this.#conn.execute(hinted, [], { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 1 }), signal)
          const rows = await this.#query("SELECT t.plan_table_output AS p FROM TABLE(dbms_xplan.display_cursor(NULL, NULL, 'ALLSTATS LAST')) t", {}, signal)
          return { format: 'text', plan: planText(rows), durationMs: Date.now() - started }
        }
        const started = Date.now()
        await this.#race(this.#conn.execute(`EXPLAIN PLAN FOR ${sql}`, [], {}), signal)
        const rows = await this.#query("SELECT t.plan_table_output AS p FROM TABLE(dbms_xplan.display(NULL, NULL, 'BASIC +ROWS +COST +PREDICATE')) t", {}, signal)
        return { format: 'text', plan: planText(rows), durationMs: Date.now() - started }
      },
    }
    this.tx = {
      // Oracle has no BEGIN: SET TRANSACTION opens one, and the driver reports the server's own flag.
      begin: async () => { await this.#probe('SET TRANSACTION READ WRITE') },
      commit: async () => { await this.#conn.commit() },
      rollback: async () => { await this.#conn.rollback() },
      inTransaction: () => this.#conn.transactionInProgress === true,
      refresh: async () => undefined,
    }
  }

  static async open(resolved: ResolvedConnection, signal?: AbortSignal): Promise<OracleConnection> {
    signal?.throwIfAborted()
    const service = resolved.service ?? ''
    if (service === '') {
      throw new DomainError('database/invalid-request', 'Oracle needs a service name in the connection\'s database field.', { field: 'database' })
    }
    let conn: OraConnection
    try {
      conn = await oracledb.getConnection({
        user: resolved.user,
        ...(resolved.password === undefined ? {} : { password: resolved.password }),
        connectionString: `${resolved.host}:${resolved.port}/${service}`,
        // Thin mode (the default): no Instant Client is ever loaded.
      })
    } catch (error) {
      throw atTarget(mapDriverError(error), resolved)
    }
    let connection: OracleConnection | undefined
    try {
      await conn.execute(NLS_SESSION)
      connection = new OracleConnection(resolved, conn)
      connection.#sid = count((await connection.#query('SELECT SYS_CONTEXT(\'USERENV\', \'SID\') AS sid FROM dual'))[0]?.SID)
      return connection
    } catch (error) {
      await (connection ?? { close: () => conn.close() }).close().catch(() => undefined)
      throw atTarget(mapDriverError(error), resolved)
    }
  }

  async execute(sql: string, options: ExecuteOptions): Promise<ExecuteOutcome> {
    const started = Date.now()
    // One statement per call, named rows, one row more than asked for so the driver cap is visible.
    // `extendedMetaData` gives each column its Oracle type name (the typings lag the runtime option).
    const executeOptions = { outFormat: oracledb.OUT_FORMAT_OBJECT, extendedMetaData: true, maxRows: options.maxRows + 1 }
    const result = await this.#race(this.#conn.execute(sql, (options.params ?? []).map(bindable), executeOptions), options.signal)
    const durationMs = Date.now() - started
    const columns: ResultColumn[] = (result.metaData ?? []).map((meta) => Object.freeze({ name: meta.name, type: String(meta.dbTypeName ?? '') }))
    if (columns.length > 0) {
      const rows = (result.rows ?? []) as Row[]
      const truncatedByDriver = rows.length > options.maxRows
      return {
        kind: 'rows', columns: Object.freeze(columns),
        rows: rows.slice(0, options.maxRows).map((row) => Object.freeze(columns.map((column) => toCell(row[column.name]))) as ResultRow),
        truncatedByDriver, durationMs,
      }
    }
    return { kind: 'status', affectedRows: result.rowsAffected ?? 0, insertId: result.lastRowid ?? null, durationMs }
  }

  /** `break()` on this busy connection: the running statement stops (ORA-01013), the connection stays usable (S5). */
  async cancel(): Promise<void> {
    if (this.#closed) return
    try {
      await this.#conn.break()
    } catch {
      /* best effort: the server-side timeout still protects the connection */
    }
  }

  async serverInfo(): Promise<ServerInfo> {
    const product = this.#resolved.product
    // The first row of the registry is the database itself ("Oracle AI Database 26ai Free", version 23.0.0.0.0).
    const rows = await this.#query("SELECT version FROM product_component_version WHERE product LIKE '%Database%' ORDER BY version DESC")
    const version = text(rows[0]?.VERSION) ?? ''
    const banner = await this.#query('SELECT banner FROM v$version WHERE banner LIKE \'Oracle%\'').then((found) => text(found[0]?.BANNER), () => undefined)
    return Object.freeze({
      product: product.displayName, version, flavor: this.#resolved.flavor,
      supported: version !== '' && compareVersions(parseVersion(version), parseVersion(product.minimumVersion)) >= 0,
      minimumVersion: product.minimumVersion, ...(banner === undefined ? {} : { versionComment: banner }), stringEscapes: 'standard',
    })
  }

  async effectiveCapabilities(): Promise<EffectiveCapabilities> {
    if (this.#caps !== undefined) return this.#caps
    const info = await this.serverInfo()
    const native = this.#resolved.flavor === 'native'
    // V$SESSION is what the session list and DBMS_XPLAN.DISPLAY_CURSOR read: without the dictionary
    // privilege (SELECT_CATALOG_ROLE) neither is possible, and the UI should not offer them.
    const dictionary = await this.#query('SELECT COUNT(*) AS n FROM v$session').then(() => true, () => false)
    this.#caps = Object.freeze({
      product: this.#resolved.product, version: info.version, supported: info.supported, stringEscapes: 'standard',
      readOnly: this.#resolved.readOnly, explainAnalyze: native && dictionary, planner: native ? 'actual' : 'estimated', sessions: dictionary,
    })
    return this.#caps
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    await this.#conn.close().catch(() => undefined)
  }

  /** `table` / `view` from the comments view, or object-not-found — the account may simply not see the table. */
  async #tableKind(ref: TableRef): Promise<TableFacts['kind']> {
    const type = (await this.#query('SELECT table_type FROM all_tab_comments WHERE owner = :owner AND table_name = :name', { owner: ref.database, name: ref.table }))[0]?.TABLE_TYPE
    if (type === undefined) {
      throw new DomainError('database/object-not-found', `Table "${ref.table}" was not found in schema "${ref.database}", or the account cannot see it.`, { database: ref.database, table: ref.table })
    }
    return String(type) === 'VIEW' ? 'view' : 'table'
  }

  /** One statement with named binds and named rows; no row cap besides the caller's. */
  async #query<T extends Row = Row>(sql: string, binds: Row = {}, signal?: AbortSignal): Promise<T[]> {
    const result = await this.#race(this.#conn.execute(sql, binds as BindParameters, { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 0 }), signal)
    return (result.rows ?? []) as T[]
  }

  async #probe(sql: string): Promise<void> {
    try {
      await this.#conn.execute(sql)
    } catch (error) {
      throw mapDriverError(error)
    }
  }

  async #race<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (signal === undefined) {
      try { return await work } catch (error) { throw mapDriverError(error) }
    }
    const theSignal = signal!
    if (theSignal.aborted) {
      work.catch(() => undefined)
      await this.cancel()
      throw cancelled()
    }
    let onAbort: () => void = () => undefined
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(ABORTED)
      theSignal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([work, aborted])
    } catch (error) {
      if (error === ABORTED || theSignal.aborted) {
        work.catch(() => undefined)
        await this.cancel()
        throw cancelled()
      }
      throw mapDriverError(error)
    } finally {
      theSignal.removeEventListener('abort', onAbort)
    }
  }
}

/** DBMS_XPLAN answers one text column; blank trailing lines are dropped. */
function planText(rows: readonly Row[]): string {
  return rows.map((row) => String(row.P ?? '')).join('\n').replace(/\s+$/, '')
}

/** all_ind_columns rows folded into one IndexObject per index; the index backing the primary key is `primary`. */
export function foldIndexes(rows: readonly Row[], primaryKey: ReadonlyMap<string, number>): IndexObject[] {
  const out: { name: string; unique: boolean; type: string; columns: string[] }[] = []
  for (const row of rows) {
    const name = String(row.INDEX_NAME)
    let index = out.find((candidate) => candidate.name === name)
    if (index === undefined) {
      index = { name, unique: String(row.UNIQUENESS) === 'UNIQUE', type: String(row.INDEX_TYPE ?? ''), columns: [] }
      out.push(index)
    }
    const column = text(row.COLUMN_NAME)
    if (column !== undefined) index.columns.push(column)
  }
  const pkColumns = [...primaryKey.entries()].sort((left, right) => left[1] - right[1]).map(([name]) => name)
  const rank: Record<IndexKind, number> = { primary: 0, unique: 1, nonUnique: 2, fulltext: 3, spatial: 4 }
  return out.map((index) => {
    const isPrimary = index.unique && pkColumns.length > 0 && pkColumns.every((name, position) => index.columns[position] === name)
    const kind: IndexKind = isPrimary ? 'primary' : index.unique ? 'unique' : 'nonUnique'
    return Object.freeze({
      name: index.name, kind, method: index.type || 'BTREE', columns: Object.freeze([...index.columns]), comment: '',
      // A function-based index has expressions instead of columns: no row identity.
      ...(/FUNCTION-BASED/i.test(index.type) ? { partial: true } : {}),
    } satisfies IndexObject)
  // The primary key first, then unique, then the rest — the identity the grid relies on reads first.
  }).sort((left, right) => rank[left.kind] - rank[right.kind] || left.name.localeCompare(right.name))
}

/** Constraint rows (one per constraint column) folded into one ForeignKeyObject per constraint name. */
export function foldForeignKeys(rows: readonly Row[]): ForeignKeyObject[] {
  const out: { name: string; columns: string[]; referencesDatabase: string; referencesTable: string; referencedColumns: string[] }[] = []
  for (const row of rows) {
    const name = String(row.CONSTRAINT_NAME)
    let key = out.find((candidate) => candidate.name === name)
    if (key === undefined) {
      key = { name, columns: [], referencesDatabase: String(row.REF_OWNER ?? ''), referencesTable: String(row.REF_TABLE ?? ''), referencedColumns: [] }
      out.push(key)
    }
    const column = text(row.COLUMN_NAME)
    const referenced = text(row.REF_COLUMN)
    if (column !== undefined) key.columns.push(column)
    if (referenced !== undefined) key.referencedColumns.push(referenced)
  }
  return out.map((key) => Object.freeze({
    ...key, columns: Object.freeze(key.columns), referencedColumns: Object.freeze(key.referencedColumns),
  } satisfies ForeignKeyObject))
}

export type { RoutineRef }
