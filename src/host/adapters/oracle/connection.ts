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
 *
 * OceanBase in Oracle mode (M4 round 13, `oracle+oceanbase`) reuses every path above through OBProxy or the
 * observer, but cannot be assumed to carry Oracle's whole dictionary: the version gate reads ob_version(),
 * and each Oracle-only read (ALL_USERS.ORACLE_MAINTAINED, the NESTED / DROPPED / IOT_TYPE filters, the V$SQL
 * join, DBMS_METADATA, DBMS_XPLAN, SET TRANSACTION) falls back to a simpler statement the first time the
 * server refuses it as unknown (ORA-00904 / PLS-00201 → `database/driver`) — never on a privilege problem,
 * which still surfaces. The statement that worked is remembered for the connection's life. These paths are
 * written from OceanBase's compatibility documentation and verified only by the unit tests;
 * test/adapters/oceanbase-oracle.test.ts runs them against a live tenant where one exists.
 */
import oracledb, { type BindParameters, type Connection as OraConnection } from 'oracledb'
import {
  DomainError, atTarget, compareVersions, parseVersion,
  type DatabaseObject, type DbSessionInfo, type EffectiveCapabilities, type ForeignKeyObject, type IndexKind, type IndexObject, type ObjectHit, type ObjectHitKind,
  type ResultCell, type ResultColumn, type ResultRow, type RoutineObject, type RoutineRef, type RoutineSource, type ServerInfo, type TableFacts, type TableObject, type TableRef,
} from '../../../shared/index.ts'
import { likePattern, type Connection, type ExecuteOptions, type ExecuteOutcome, type MetadataReader, type Planner, type ResolvedConnection, type ResultCursor, type SessionAdmin, type TxControl } from '../../ports/index.ts'
import { ABORTED, mapDriverError } from './errors.ts'

// Exact values (S5: the connection-level fetchAsString did not take effect, the module-level one does).
// Dates are NOT in the list: in Thin mode a DATE fetched "as string" comes back as Date.toString() (M3
// finding), so they arrive as JS Dates and are formatted by dateText() below, to the millisecond.
oracledb.fetchAsString = [oracledb.NUMBER, oracledb.CLOB, oracledb.NCLOB]
oracledb.fetchAsBuffer = [oracledb.BLOB]

/** DBeaver's NLS formats, so dates read as ISO-like text instead of `19-DEC-26`. */
const NLS_SESSION = "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS' NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF' NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'"
/** The same three settings one by one: OceanBase takes them separately, and each is best effort there. */
const NLS_STATEMENTS = [
  "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS'",
  "ALTER SESSION SET NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF'",
  "ALTER SESSION SET NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'",
] as const

/** Every other client backend; this connection is left out by sid so it can never be listed (or killed). */
const SESSION_LIST_SQL =
  'SELECT s.sid AS sid, s.serial# AS serial, s.username AS username, s.machine AS machine, s.schemaname AS schemaname, s.status AS status, s.last_call_et AS last_call_et, '
  + '(SELECT q.sql_text FROM v$sql q WHERE q.sql_id = s.sql_id AND q.child_number = s.sql_child_number AND rownum = 1) AS sql_text '
  + 'FROM v$session s WHERE s.type = \'USER\' AND s.sid <> SYS_CONTEXT(\'USERENV\', \'SID\') ORDER BY s.last_call_et DESC'

/**
 * OceanBase's session listing: V$SESSION without the SQL_CHILD_NUMBER column, the statement text joined by
 * SQL_ID alone; `ownSid` (the workbench's own sid when the server told us) leaves this connection out where
 * SYS_CONTEXT('USERENV', 'SID') may not exist. Used only after the Oracle statement above was refused.
 */
function obSessionListSql(withText: boolean, ownSid: number | undefined): string {
  return 'SELECT s.sid AS sid, s.serial# AS serial, s.username AS username, s.machine AS machine, s.schemaname AS schemaname, s.status AS status, s.last_call_et AS last_call_et '
    + (withText ? '(SELECT q.sql_text FROM v$sql q WHERE q.sql_id = s.sql_id AND rownum = 1) AS sql_text ' : '')
    + 'FROM v$session s WHERE s.type = \'USER\''
    + (ownSid === undefined ? '' : ' AND s.sid <> :sid')
    + ' ORDER BY s.last_call_et DESC'
}

/** The schemas OceanBase keeps to itself when ALL_USERS has no ORACLE_MAINTAINED column to ask. */
const OB_MAINTAINED_SCHEMAS = ['SYS', 'SYSTEM', 'ORAAUDITOR', 'LBACSYS', 'MDSYS', 'DBSNMP', 'OUTLN', 'AUDSYS', 'WMSYS', 'XDB', 'CTXSYS', 'ORDSYS'] as const

type Row = Record<string, unknown>

function cancelled(): DomainError {
  return new DomainError('database/cancelled', 'The statement was cancelled.', {})
}

/** A statement the server does not know (ORA-00904 invalid identifier, PLS-00201 undefined): the OceanBase fallbacks try their simpler form; anything else is the caller's to raise. */
function unknownToServer(error: unknown): boolean {
  return error instanceof DomainError && error.code === 'database/driver'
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
  /** The OceanBase flavor: the Oracle-only reads below fall back to simpler statements there. */
  readonly #ob: boolean
  /** serial# per sid of the last listing, for KILL SESSION. */
  #serials = new Map<number, number>()
  /** This connection's own sid, so KILL SESSION can refuse it. */
  #sid: number | undefined
  /** OceanBase: the session listing that worked (`withText` and whether it binds the own sid). */
  #sessionList: { sql: string; binds: Row } | undefined
  /** OceanBase: 'plan_table' while DBMS_XPLAN answers, 'explain' once EXPLAIN alone has to do. */
  #explainMode: 'plan_table' | 'explain' | undefined
  /** OceanBase: the statement `begin` runs — SET TRANSACTION where it parses, else a liveness probe. */
  #beginSql: string | undefined

  private constructor(resolved: ResolvedConnection, conn: OraConnection) {
    this.#resolved = resolved
    this.#conn = conn
    this.#ob = resolved.flavor === 'oceanbase'
    this.id = resolved.id
    this.metadata = {
      // Oracle's nearest thing to "databases": the schemas (users) of the PDB the connection opened.
      listDatabases: async () => {
        const names = new Set(await this.#schemas())
        names.add(this.#resolved.user.toUpperCase())
        return [...names].sort().map((name) => Object.freeze({ name, defaultCharacterSet: 'AL32UTF8' } satisfies DatabaseObject))
      },
      listTables: async (owner) => {
        const rows = await this.#query(
          "SELECT t.table_name AS name, 'table' AS kind, t.num_rows AS num_rows, c.comments AS comments "
          + 'FROM all_tables t LEFT JOIN all_tab_comments c ON c.owner = t.owner AND c.table_name = t.table_name '
          + (this.#ob
            ? "WHERE t.owner = :owner AND t.table_name NOT LIKE 'BIN$%' "
            : "WHERE t.owner = :owner AND t.nested = 'NO' AND t.dropped = 'NO' AND (t.iot_type IS NULL OR t.iot_type <> 'IOT_OVERFLOW') ")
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
        let ddl: string | undefined
        try {
          const rows = await this.#query('SELECT dbms_metadata.get_ddl(:kind, :name, :owner) AS ddl FROM dual', { kind: kind === 'view' ? 'VIEW' : 'TABLE', name: ref.table, owner: ref.database })
          ddl = text(rows[0]?.DDL)
        } catch (error) {
          // OceanBase builds without DBMS_METADATA answer "PLS-00201: identifier 'DBMS_METADATA' must be declared".
          if (!this.#ob || !unknownToServer(error)) throw error
          const shown = await this.#query(`SHOW CREATE ${kind === 'view' ? 'VIEW' : 'TABLE'} ${ref.database}.${ref.table}`)
          ddl = text(Object.values(shown[0] ?? {})[1])
        }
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
        const binds = { owner: this.#resolved.user.toUpperCase(), pattern: likePattern(text, '\\'), limit }
        const rows = await this.#query(
          this.#ob
            // No FETCH FIRST with a bind, and ORACLE_MAINTAINED may be missing: the fixed list stands in, inside a subquery so ROWNUM limits the sorted set.
            ? "SELECT db_name, name, kind FROM (SELECT o.owner AS db_name, o.object_name AS name, "
              + "CASE o.object_type WHEN 'TABLE' THEN 'table' WHEN 'VIEW' THEN 'view' WHEN 'MATERIALIZED VIEW' THEN 'view' WHEN 'PROCEDURE' THEN 'procedure' WHEN 'PACKAGE' THEN 'procedure' ELSE 'function' END AS kind "
              + "FROM all_objects o WHERE o.object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW', 'PROCEDURE', 'FUNCTION', 'PACKAGE') "
              + `AND (o.owner = :owner OR o.owner NOT IN (${OB_MAINTAINED_SCHEMAS.map((schema) => `'${schema}'`).join(', ')})) `
              + "AND UPPER(o.object_name) LIKE UPPER(:pattern) ESCAPE '\\' ORDER BY o.object_name, o.owner) WHERE ROWNUM <= :limit"
            : "SELECT o.owner AS db_name, o.object_name AS name, "
              + "CASE o.object_type WHEN 'TABLE' THEN 'table' WHEN 'VIEW' THEN 'view' WHEN 'MATERIALIZED VIEW' THEN 'view' WHEN 'PROCEDURE' THEN 'procedure' WHEN 'PACKAGE' THEN 'procedure' ELSE 'function' END AS kind "
              + "FROM all_objects o WHERE o.object_type IN ('TABLE', 'VIEW', 'MATERIALIZED VIEW', 'PROCEDURE', 'FUNCTION', 'PACKAGE') "
              + "AND o.owner IN (SELECT username FROM all_users WHERE oracle_maintained = 'N' OR username = :owner) "
              + "AND UPPER(o.object_name) LIKE UPPER(:pattern) ESCAPE '\\' "
              + 'ORDER BY o.object_name, o.owner FETCH FIRST :limit ROWS ONLY',
          binds,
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
          rows = await this.#sessionRows()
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
          if (this.#ob) {
            // OceanBase has no DBMS_XPLAN.DISPLAY_CURSOR; the capability says so too, this is the adapter's own guard.
            throw new DomainError('database/version-unsupported', 'OceanBase in Oracle mode has no actual-plan view; ask for the estimated plan.', { capability: 'explainAnalyze' })
          }
          // Really runs the statement (Domain: plain reads only) with the statistics hint, then reads the
          // cursor's actual plan. The hint goes right after the leading SELECT so the plan is the statement's.
          const hinted = sql.replace(/^\s*select\s/i, 'SELECT /*+ GATHER_PLAN_STATISTICS */ ')
          const started = Date.now()
          await this.#race(this.#conn.execute(hinted, [], { outFormat: oracledb.OUT_FORMAT_OBJECT, maxRows: 1 }), signal)
          const rows = await this.#query("SELECT t.plan_table_output AS p FROM TABLE(dbms_xplan.display_cursor(NULL, NULL, 'ALLSTATS LAST')) t", {}, signal)
          return { format: 'text', plan: planText(rows), durationMs: Date.now() - started }
        }
        if (this.#explainMode === 'explain') return this.#explainStatement(sql, signal)
        const started = Date.now()
        try {
          await this.#race(this.#conn.execute(`EXPLAIN PLAN FOR ${sql}`, [], {}), signal)
          const rows = await this.#query("SELECT t.plan_table_output AS p FROM TABLE(dbms_xplan.display(NULL, NULL, 'BASIC +ROWS +COST +PREDICATE')) t", {}, signal)
          if (this.#ob) this.#explainMode = 'plan_table'
          return { format: 'text', plan: planText(rows), durationMs: Date.now() - started }
        } catch (error) {
          // OceanBase builds without DBMS_XPLAN answer the EXPLAIN result set alone.
          if (!this.#ob || this.#explainMode === 'plan_table' || !unknownToServer(error)) throw error
          this.#explainMode = 'explain'
          return this.#explainStatement(sql, signal)
        }
      },
    }
    this.tx = {
      // Oracle has no BEGIN: SET TRANSACTION opens one, and the driver reports the server's own flag.
      // OceanBase may not take SET TRANSACTION: the first begin keeps the statement where it parses, else a
      // liveness probe — its transactions start with the first statement and the driver flag reports them.
      begin: async () => {
        if (this.#beginSql !== undefined) { await this.#probe(this.#beginSql); return }
        try {
          await this.#probe('SET TRANSACTION READ WRITE')
          this.#beginSql = 'SET TRANSACTION READ WRITE'
        } catch (error) {
          if (!this.#ob || !unknownToServer(error)) throw error
          this.#beginSql = 'SELECT 1 FROM dual'
          await this.#probe(this.#beginSql)
        }
      },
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
      if (resolved.flavor === 'native') {
        await conn.execute(NLS_SESSION)
      } else {
        for (const statement of NLS_STATEMENTS) await conn.execute(statement).catch(() => undefined)
      }
      connection = new OracleConnection(resolved, conn)
      // SYS_CONTEXT('USERENV', 'SID') may be unknown to OceanBase: then only the listing's own exclusion protects this session.
      connection.#sid = await connection.#query('SELECT SYS_CONTEXT(\'USERENV\', \'SID\') AS sid FROM dual').then(
        (rows) => count(rows[0]?.SID),
        (error: unknown) => {
          if (resolved.flavor === 'native' || !unknownToServer(error)) throw error
          return undefined
        },
      )
      return connection
    } catch (error) {
      await (connection ?? { close: () => conn.close() }).close().catch(() => undefined)
      throw atTarget(mapDriverError(error), resolved)
    }
  }

  async execute(sql: string, options: ExecuteOptions): Promise<ExecuteOutcome> {
    const started = Date.now()
    // A plain read goes through a result set (M4 round 14, 续取): the driver steps it in batches, so the
    // first batch is all the server computes until the Domain asks for more.
    if (options.transactionEffect === 'none' && options.params === undefined) {
      const resultSetRead = await this.#resultSetRead(sql, options, started)
      if (resultSetRead !== undefined) return resultSetRead
    }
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

  /** The result-set road; undefined when the statement answered a status (no result set). */
  async #resultSetRead(sql: string, options: ExecuteOptions, started: number): Promise<ExecuteOutcome | undefined> {
    // `extendedMetaData` gives each column its Oracle type name (the typings lag the runtime option).
    const executeOptions = { outFormat: oracledb.OUT_FORMAT_OBJECT, extendedMetaData: true, resultSet: true }
    const result = await this.#race(this.#conn.execute(sql, [], executeOptions), options.signal)
    const columns: ResultColumn[] = (result.metaData ?? []).map((meta) => Object.freeze({ name: meta.name, type: String(meta.dbTypeName ?? '') }))
    if (columns.length === 0 || result.resultSet === undefined) {
      await result.resultSet?.close().catch(() => undefined)
      return undefined
    }
    const resultSet = result.resultSet
    const first = await this.#race(resultSet.getRows(options.maxRows + 1), options.signal)
    const rows = first as Row[]
    const cells = (row: Row): ResultRow => Object.freeze(columns.map((column) => toCell(row[column.name]))) as ResultRow
    const outcome: ExecuteOutcome = {
      kind: 'rows', columns: Object.freeze(columns), rows: rows.slice(0, options.maxRows).map(cells),
      truncatedByDriver: rows.length > options.maxRows, durationMs: Date.now() - started,
    }
    if (!outcome.truncatedByDriver) {
      await resultSet.close().catch(() => undefined)
      return outcome
    }
    // The row past the cap stays with the source; the result set closes with the result.
    let pending: Row | undefined = rows[options.maxRows]
    let closed = false
    const close = async (): Promise<void> => {
      if (closed) return
      closed = true
      pending = undefined
      await resultSet.close().catch(() => undefined)
    }
    const cursor: ResultCursor = {
      kind: 'cursor',
      fetch: async (count, signal) => {
        if (closed) throw new DomainError('database/result-source-closed', 'The result\'s source is closed; run the query again to fetch more rows.', {})
        // The pending row is the one past the count: `count` rows behind it make a full batch, the last of
        // which is the next pending — a row is never fetched twice.
        const batch = (await this.#race(resultSet.getRows(count), signal ?? new AbortController().signal)) as Row[]
        const all = pending === undefined ? batch : [pending, ...batch]
        pending = undefined
        const hasMore = all.length > count
        if (hasMore) pending = all[count]
        else await close()
        return { rows: all.slice(0, count).map(cells), hasMore }
      },
      close,
    }
    return { ...outcome, cursor }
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
    if (this.#ob) {
      // OceanBase reports its own version: ob_version() where it exists, else the component registry, else the banner.
      const version = await this.#firstText([
        'SELECT ob_version() AS v FROM dual',
        'SELECT version FROM product_component_version ORDER BY version DESC',
        "SELECT banner FROM v$version WHERE banner LIKE 'OceanBase%'",
      ]) ?? ''
      const banner = await this.#firstText(["SELECT banner FROM v$version WHERE banner LIKE 'OceanBase%'"])
      return Object.freeze({
        product: product.displayName, version, flavor: this.#resolved.flavor,
        supported: version !== '' && compareVersions(parseVersion(version), parseVersion(product.minimumVersion)) >= 0,
        minimumVersion: product.minimumVersion, ...(banner === undefined ? {} : { versionComment: banner }), stringEscapes: 'standard',
      })
    }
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
    // privilege (SELECT_CATALOG_ROLE) neither is possible, and the UI should not offer them. OceanBase has
    // no actual-plan view at all (estimated plans only), so explainAnalyze stays off there whatever the probe says.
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

  /** The user schemas: ALL_USERS without the Oracle-maintained ones; OceanBase without ORACLE_MAINTAINED filters the fixed list instead. */
  async #schemas(): Promise<string[]> {
    try {
      return (await this.#query("SELECT username FROM all_users WHERE oracle_maintained = 'N' ORDER BY username")).map((row) => String(row.USERNAME))
    } catch (error) {
      if (!this.#ob || !unknownToServer(error)) throw error
      const maintained = new Set<string>(OB_MAINTAINED_SCHEMAS)
      return (await this.#query('SELECT username FROM all_users ORDER BY username')).map((row) => String(row.USERNAME)).filter((name) => !maintained.has(name))
    }
  }

  /** The first of these single-cell queries the server answers with text; a query it does not know is skipped. */
  async #firstText(queries: readonly string[]): Promise<string | undefined> {
    for (const sql of queries) {
      const value = await this.#query(sql).then((rows) => text(Object.values(rows[0] ?? {})[0]), () => undefined)
      if (value !== undefined) return value
    }
    return undefined
  }

  /**
   * The session listing: the Oracle statement once and for all; on OceanBase, the first listing tries the
   * statement with the SQL text, then without it, then without the own-session exclusion, and keeps the first
   * the server accepts. A privilege problem (ORA-00942 / ORA-01031) is not "unknown" and propagates.
   */
  async #sessionRows(): Promise<Row[]> {
    if (this.#sessionList !== undefined) return this.#query(this.#sessionList.sql, this.#sessionList.binds)
    if (!this.#ob) return this.#query(SESSION_LIST_SQL)
    const candidates: { sql: string; binds: Row }[] = [
      { sql: obSessionListSql(true, this.#sid), binds: this.#sid === undefined ? {} : { sid: this.#sid } },
      { sql: obSessionListSql(false, this.#sid), binds: this.#sid === undefined ? {} : { sid: this.#sid } },
      { sql: obSessionListSql(false, undefined), binds: {} },
    ]
    for (const [index, candidate] of candidates.entries()) {
      try {
        const rows = await this.#query(candidate.sql, candidate.binds)
        this.#sessionList = candidate
        return rows
      } catch (error) {
        if (!unknownToServer(error) || index === candidates.length - 1) throw error
      }
    }
    throw new DomainError('database/driver', 'No session listing was accepted.', {})
  }

  /** OceanBase's own `EXPLAIN`: a result set, rendered as the text the plan tab shows. */
  async #explainStatement(sql: string, signal?: AbortSignal): Promise<{ format: 'text'; plan: string; durationMs: number }> {
    const started = Date.now()
    const rows = await this.#query(`EXPLAIN ${sql}`, {}, signal)
    return { format: 'text', plan: explainTable(rows), durationMs: Date.now() - started }
  }

  /** `table` / `view` from the comments view, or object-not-found — the account may simply not see the table. */
  async #tableKind(ref: TableRef): Promise<TableFacts['kind']> {
    // OceanBase's ALL_TAB_COMMENTS may carry no TABLE_TYPE; ALL_OBJECTS names the kind on both.
    const type = this.#ob
      ? (await this.#query("SELECT object_type FROM all_objects WHERE owner = :owner AND object_name = :name AND object_type IN ('TABLE', 'VIEW')", { owner: ref.database, name: ref.table }))[0]?.OBJECT_TYPE
      : (await this.#query('SELECT table_type FROM all_tab_comments WHERE owner = :owner AND table_name = :name', { owner: ref.database, name: ref.table }))[0]?.TABLE_TYPE
    if (type === undefined) {
      throw new DomainError('database/object-not-found', `Table "${ref.table}" was not found in schema "${ref.database}", or the account cannot see it.`, { database: ref.database, table: ref.table })
    }
    return String(type).toUpperCase() === 'VIEW' ? 'view' : 'table'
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

/**
 * OceanBase's EXPLAIN answers a result set: one text column (the server's own drawing) is joined as it is,
 * several columns (ID, OPERATION, NAME, EST.ROWS, COST, …) become a `|` table with a rule under the header.
 */
export function explainTable(rows: readonly Row[]): string {
  if (rows.length === 0) return ''
  const keys = Object.keys(rows[0]!)
  const cell = (value: unknown): string => value === null || value === undefined ? '' : String(value)
  if (keys.length === 1) return rows.map((row) => cell(row[keys[0]!])).join('\n').replace(/\s+$/, '')
  const widths = keys.map((key, column) => Math.max(key.length, ...rows.map((row) => cell(Object.values(row)[column]).length)))
  const line = (cells: readonly string[]): string => `| ${cells.map((value, column) => value.padEnd(widths[column]!)).join(' | ')} |`
  return [line(keys), line(widths.map((width) => '-'.repeat(width))), ...rows.map((row) => line(Object.values(row).map(cell)))].join('\n')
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
