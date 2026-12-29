/**
 * Native-pack knowledge behind a JDBC connection (design §6.7, §8.1). The PostgreSQL and Oracle
 * facet factories are pure functions over a query callback; the bridge's `query` frame is that
 * callback. Here a `QueryReply` (plain JSON rows) becomes the shape each pack expects — pg's
 * `PostgresQueryResult` (row arrays + fields), Oracle's `OracleRow[]` (column-keyed objects) —
 * and bind values become `EncodedParam`s (a JS array binds as a text array through
 * `Connection.createArrayOf`). The dialects, lexical profiles and error tables are the packs'
 * own, so a JDBC connection classifies, quotes and lexes exactly like the native one.
 */
import { DriverFault, SidecarReplyError, type CatalogFacet, type DialectRuntime, type PlannerFacet, type SessionAdminFacet } from '@dsh-data-center/driver-sdk/runtime'
import type { SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { scanLexicalRun } from '@dsh-data-center/driver-sdk/sql'
import {
  createCatalogFacet as postgresCatalog, createPlannerFacet as postgresPlanner, createSessionAdminFacet as postgresSessions,
  postgresDialect, postgresAuthoring, type QueryRunner,
} from '@dsh-data-center/driver-postgres/knowledge'
import {
  createCatalogFacet as oracleCatalog, createSessionsFacet as oracleSessions, createPlannerFacet as oraclePlanner,
  oracleDialect, oracleEditFacet, createOracleEditFacet, oracleAuthoring, ORACLE_PROFILES, type OracleQuery, type OracleQueryContext,
} from '@dsh-data-center/database-kit/oracle'
import {
  createCatalogFacet as mysqlCatalog, createPlannerFacet as mysqlPlanner, createSessionAdminFacet as mysqlSessions,
  mysqlDialect, mysqlAuthoring, type MysqlQueryRunner,
} from '@dsh-data-center/database-kit/mysql-knowledge'
import type { EditFacet } from '@dsh-data-center/driver-sdk/runtime'
import type { EncodedParam, QueryReply } from './protocol.ts'
import { classifyJdbcError } from './errors.ts'
import { plainValueOf } from './values.ts'
import { oceanbaseOracleDialect } from './dialect.ts'

export interface QueryPort {
  /** Runs one read-only query through the bridge and answers its plain rows. */
  query(sql: string, params: readonly EncodedParam[], options?: { readonly maxRows?: number; readonly signal?: AbortSignal; readonly command?: boolean }): Promise<QueryReply>
}

/** A native facet's bind value as the bridge takes it: scalars as themselves, a JS array as a text array. */
export function encodedParamOf(value: unknown): EncodedParam {
  if (value === null || value === undefined) return null
  if (Array.isArray(value)) return { $array: value.map((item) => (item === null || item === undefined ? '' : String(item))) }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return { $int64: value.toString() }
  if (typeof value === 'object' && value !== null && 'kind' in value) {
    const cell = value as { kind: string; value?: unknown; base64?: string; raw?: string; subtype?: string }
    switch (cell.kind) {
      case 'null': return null
      case 'bool': return Boolean(cell.value)
      case 'number': return Number(cell.value)
      case 'int64': return { $int64: String(cell.value) }
      case 'decimal': return { $decimal: String(cell.value) }
      case 'text': return String(cell.value)
      case 'bytes': return { $bytes: String(cell.base64) }
      case 'json': return { $json: String(cell.raw) }
      case 'temporal': return { $temporal: (cell.subtype ?? 'timestamp') as 'date' | 'time' | 'timestamp' | 'timestamptz' | 'interval', value: String(cell.value) }
      default: break
    }
  }
  return String(value)
}

function pgQueryRunner(port: QueryPort): QueryRunner {
  return {
    async query(sql: string, values: readonly unknown[] = [], signal?: AbortSignal) {
      const reply = await port.query(sql, values.map(encodedParamOf), { signal })
      return {
        rows: reply.rows.map((row) => row.map((cell) => plainValueOf(cell))),
        fields: reply.columns.map((name) => ({ name, dataTypeID: 0 })),
        rowCount: reply.rows.length,
        command: null,
      }
    },
  }
}

/**
 * Oracle's native facets bind with `:1`, `:2`; OceanBase Connector/J's standard prepared-statement
 * markers are positional `?`. Rewrite only placeholders outside literals / comments and reorder
 * the binds to match their appearance, the same rule the PostgreSQL `$n` path uses.
 */
export function positionalOracleBinds(sql: string, binds: readonly unknown[]): { readonly sql: string; readonly binds: readonly unknown[] } {
  let out = ''
  let index = 0
  const ordered: unknown[] = []
  while (index < sql.length) {
    const lexical = scanLexicalRun(oracleAuthoring, sql, index)
    if (lexical !== undefined) {
      const end = Math.max(index + 1, lexical.end)
      out += sql.slice(index, end)
      index = end
      continue
    }
    const match = sql[index] === ':' ? /^:(\d+)/.exec(sql.slice(index)) : null
    if (match !== null) {
      const position = Number(match[1])
      if (Number.isSafeInteger(position) && position >= 1 && position <= binds.length) {
        out += '?'
        ordered.push(binds[position - 1])
        index += match[0].length
        continue
      }
    }
    out += sql[index]!
    index += 1
  }
  return { sql: out, binds: ordered }
}

function oracleQuery(port: QueryPort, positional = false): OracleQuery {
  return async (sql: string, binds: readonly unknown[] = [], signal?: AbortSignal, maxRows?: number) => {
    const converted = positional ? positionalOracleBinds(sql, binds) : { sql, binds }
    // EXPLAIN PLAN, its PLAN_TABLE cleanup and ALTER SYSTEM KILL SESSION return no result set:
    // ojdbc / OceanBase Connector/J reject them through executeQuery(). They must go through
    // Statement.execute() (with a PreparedStatement when binds are present).
    const command = /^(?:EXPLAIN\s+PLAN\b|DELETE\s+FROM\s+PLAN_TABLE\b|ALTER\s+SYSTEM\b)/i.test(converted.sql.trimStart())
    // Oracle's `oracledb` spells "unlimited" as maxRows = 0; the bridge reads 0 as one row, so only
    // a positive limit is sent (the bridge's own default caps the read).
    const reply = await port.query(converted.sql, converted.binds.map(encodedParamOf), {
      signal,
      ...(command ? { command: true } : {}),
      ...(maxRows !== undefined && maxRows > 0 ? { maxRows: Math.max(1, Math.floor(maxRows)) } : {}),
    })
    return reply.rows.map((row) => Object.fromEntries(reply.columns.map((column, index) => [column, plainValueOf(row[index]!)])))
  }
}

export interface NativeFacets {
  readonly catalog: CatalogFacet
  readonly planner: PlannerFacet
  readonly sessions: SessionAdminFacet
  readonly dialect: DialectRuntime
  readonly authoring: SqlAuthoringProfile
  readonly edit?: EditFacet
}

/** PostgreSQL through JDBC: the native catalog / planner / session facets over the bridge's query frame. */
export function postgresFacets(port: QueryPort, deps: { readonly defaultNamespace: readonly string[]; readonly currentPid: number }): NativeFacets {
  const run = pgQueryRunner(port)
  return {
    catalog: postgresCatalog(run, postgresDialect, { defaultNamespace: deps.defaultNamespace }),
    planner: postgresPlanner(run),
    sessions: postgresSessions(run, deps.currentPid),
    dialect: postgresDialect,
    authoring: postgresAuthoring,
  }
}

/** The native PostgreSQL session's own pid, for the sessions facet (`pg_backend_pid()`). */
export async function postgresCurrentPid(port: QueryPort): Promise<number> {
  const reply = await port.query('SELECT pg_backend_pid() AS pid', [])
  const value = reply.rows[0]?.[0]
  return typeof value === 'number' ? value : Number(value ?? 0)
}

/**
 * Oracle through JDBC: the native catalog / session facets and planner, the dialect and edit facet.
 * OceanBase Oracle mode shares those facets through its own profile — DDL fallback, NLS setup,
 * maintained-schema list and `SHOW CREATE` differences — and binds positionally.
 */
export function oracleFacets(port: QueryPort, deps: { readonly defaultSchema: string; readonly selfSid?: number; readonly profile?: 'oracle' | 'oceanbase-oracle' }): NativeFacets {
  const profile = deps.profile ?? 'oracle'
  const positional = profile === 'oceanbase-oracle'
  const query = oracleQuery(port, positional)
  const context: OracleQueryContext = {
    profile: ORACLE_PROFILES[profile], defaultSchema: deps.defaultSchema,
    ...(deps.selfSid === undefined ? {} : { selfSid: deps.selfSid }), query,
  }
  return {
    catalog: oracleCatalog(context),
    planner: oraclePlanner(context),
    sessions: oracleSessions(context),
    dialect: positional ? oceanbaseOracleDialect : oracleDialect,
    authoring: oracleAuthoring,
    edit: positional ? createOracleEditFacet(() => '?') : oracleEditFacet,
  }
}

/** The session's own SID, for the sessions facet (`SYS_CONTEXT('USERENV','SID')`). */
export async function oracleSelfSid(port: QueryPort): Promise<number | undefined> {
  const reply = await port.query("SELECT SYS_CONTEXT('USERENV', 'SID') AS sid FROM DUAL", []).catch(() => undefined)
  const value = reply?.rows[0]?.[0]
  if (value === undefined || value === null) return undefined
  const sid = Number(value)
  return Number.isFinite(sid) ? sid : undefined
}

/**
 * A mysql2-encoded bind as the bridge takes it: Buffers become `$bytes`, everything else goes
 * through the same conversion the native adapters use for CellValues and primitives.
 */
function encodedMysqlParam(value: unknown): EncodedParam {
  if (value === undefined || value === null) return null
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString('base64') }
  if (value instanceof Date) return { $temporal: 'timestamp', value: value.toISOString() }
  if (typeof value === 'bigint') return { $int64: value.toString() }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  return encodedParamOf(value)
}

/** A bridge `query` plain value as mysql2 would hand it to a facet: numbers stay numbers, bytes become Buffers. */
function mysqlPlainValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  const tagged = value as Record<string, unknown>
  if (typeof tagged.$int64 === 'string') {
    const integer = BigInt(tagged.$int64)
    return integer >= BigInt(Number.MIN_SAFE_INTEGER) && integer <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(integer) : tagged.$int64
  }
  if (tagged.$float === 'NaN') return Number.NaN
  if (tagged.$float === 'Infinity') return Number.POSITIVE_INFINITY
  if (tagged.$float === '-Infinity') return Number.NEGATIVE_INFINITY
  if (typeof tagged.$bytes === 'string') return Buffer.from(tagged.$bytes, 'base64')
  if (typeof tagged.$decimal === 'string') return tagged.$decimal
  if (typeof tagged.$temporal === 'string' && 'value' in tagged) return tagged.value
  if (typeof tagged.$json === 'string') return tagged.$json
  if (typeof tagged.$text === 'string') return tagged.$text
  if (typeof tagged.$opaque === 'string') return tagged.display
  return value
}

/**
 * A facet query failure as a normal DriverError carrying the server's errno: the extracted MySQL
 * facets test errnos (like mysql2 error objects do) for their older-server fallbacks. The bridge
 * reply is classified through the preset's real table, never guessed from the message alone.
 */
function mysqlFault(error: unknown): unknown {
  if (!(error instanceof SidecarReplyError)) return error
  const classified = classifyJdbcError(error, 'mysql')
  const fault = new DriverFault(classified.kind, classified.message, {
    ...(classified.driverCode === undefined ? {} : { driverCode: classified.driverCode }),
    ...(classified.sqlState === undefined ? {} : { sqlState: classified.sqlState }),
    ...(classified.retryable ? { retryable: true } : {}),
    ...(classified.details === undefined ? {} : { details: classified.details }),
    cause: error,
  })
  const vendorCode = (error.reply as { vendorCode?: unknown }).vendorCode
  if (typeof vendorCode === 'number' && vendorCode !== 0) Object.assign(fault, { errno: vendorCode })
  return fault
}

/** The bridge's one-shot `query` frame as the extracted MySQL facet factory's `run(sql, values, signal)`. */
export function mysqlQueryRunner(port: QueryPort): MysqlQueryRunner {
  return async (sql, values, signal) => {
    let reply: QueryReply
    try {
      reply = await port.query(sql, (values ?? []).map(encodedMysqlParam), signal === undefined ? undefined : { signal })
    } catch (error) {
      throw mysqlFault(error)
    }
    return reply.rows.map((row) => {
      const object: Record<string, unknown> = {}
      reply.columns.forEach((column, index) => { object[column] = mysqlPlainValue(row[index]) })
      return object
    })
  }
}

/** MySQL through JDBC: the native catalog / planner / session facets over the bridge's query frame. */
export function mysqlFacets(port: QueryPort, deps: { readonly defaultDatabase?: string; readonly selfId?: number }): NativeFacets {
  const run = mysqlQueryRunner(port)
  return {
    catalog: mysqlCatalog(run, deps.defaultDatabase === undefined ? {} : { defaultDatabase: deps.defaultDatabase }),
    planner: mysqlPlanner(run),
    sessions: mysqlSessions(run, {
      ...(deps.selfId === undefined ? {} : { selfId: deps.selfId }),
      // KILL [QUERY] <id> is a command without a result set: the bridge's query frame supports that
      // through execute() when `command` is set. The same connection is fine (the target is another id).
      kill: async (id, mode, signal) => {
        await port.query(mode === 'cancel' ? `KILL QUERY ${id}` : `KILL ${id}`, [], { signal, command: true })
      },
    }),
    dialect: mysqlDialect,
    authoring: mysqlAuthoring,
  }
}

/** The connection's own MySQL thread id (`CONNECTION_ID()`), for the sessions facet's `self` marker. */
export async function mysqlCurrentConnectionId(port: QueryPort): Promise<number | undefined> {
  try {
    const reply = await port.query('SELECT CONNECTION_ID() AS id', [])
    const value = reply.rows[0]?.[0]
    const id = typeof value === 'number' ? value : Number(value)
    return Number.isSafeInteger(id) && id > 0 ? id : undefined
  } catch {
    return undefined
  }
}
