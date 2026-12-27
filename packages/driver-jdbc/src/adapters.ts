/**
 * Native-pack knowledge behind a JDBC connection (design §6.7, §8.1). The PostgreSQL and Oracle
 * facet factories are pure functions over a query callback; the bridge's `query` frame is that
 * callback. Here a `QueryReply` (plain JSON rows) becomes the shape each pack expects — pg's
 * `PostgresQueryResult` (row arrays + fields), Oracle's `OracleRow[]` (column-keyed objects) —
 * and bind values become `EncodedParam`s (a JS array binds as a text array through
 * `Connection.createArrayOf`). The dialects, lexical profiles and error tables are the packs'
 * own, so a JDBC connection classifies, quotes and lexes exactly like the native one.
 */
import type { CatalogFacet, DialectRuntime, PlannerFacet, SessionAdminFacet } from '@dsh-data-center/driver-sdk/runtime'
import type { DriverErrorDetails, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import {
  createCatalogFacet as postgresCatalog, createPlannerFacet as postgresPlanner, createSessionAdminFacet as postgresSessions,
  postgresDialect, postgresAuthoring, kindForSqlState as pgKindForSqlState, pgErrorDetails, type QueryRunner,
} from '@dsh-data-center/driver-postgres/knowledge'
import {
  createCatalogFacet as oracleCatalog, createSessionsFacet as oracleSessions, createPlannerFacet as oraclePlanner,
  oracleDialect, oracleEditFacet, oracleAuthoring, ORACLE_PROFILES, kindForOracleNumber, oracleErrorDetails,
  type OracleQuery, type OracleQueryContext,
} from '@dsh-data-center/driver-oracle/knowledge'
import type { EditFacet } from '@dsh-data-center/driver-sdk/runtime'
import type { EncodedParam, PlainValue, QueryReply } from './protocol.ts'
import type { JdbcPreset } from './presets.ts'

export interface QueryPort {
  /** Runs one read-only query through the bridge and answers its plain rows. */
  query(sql: string, params: readonly EncodedParam[], options?: { readonly maxRows?: number; readonly signal?: AbortSignal }): Promise<QueryReply>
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
        rows: reply.rows.map((row) => row.map((cell) => plainValue(cell))),
        fields: reply.columns.map((name) => ({ name, dataTypeID: 0 })),
        rowCount: reply.rows.length,
        command: null,
      }
    },
  }
}

/** pg's facets read row arrays; a plain value is the JS number / string / boolean / null, int64 beyond the safe range its text. */
function plainValue(value: PlainValue): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return value
  if ('$int64' in value) return Number(value.$int64)
  if ('$float' in value) return value.$float === 'NaN' ? Number.NaN : value.$float === 'Infinity' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY
  return value.$bytes
}

function oracleQuery(port: QueryPort): OracleQuery {
  return async (sql: string, binds: readonly unknown[] = [], signal?: AbortSignal, maxRows?: number) => {
    const reply = await port.query(sql, binds.map(encodedParamOf), { signal, maxRows })
    return reply.rows.map((row) => Object.fromEntries(reply.columns.map((column, index) => [column, row[index]])))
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

/** Oracle through JDBC: the native catalog / session facets and planner, the dialect and edit facet. */
export function oracleFacets(port: QueryPort, deps: { readonly defaultSchema: string; readonly selfSid?: number }): NativeFacets {
  const query = oracleQuery(port)
  const context: OracleQueryContext = { profile: ORACLE_PROFILES.oracle, defaultSchema: deps.defaultSchema, ...(deps.selfSid === undefined ? {} : { selfSid: deps.selfSid }), query }
  return {
    catalog: oracleCatalog(context),
    planner: oraclePlanner({ query }),
    sessions: oracleSessions(context),
    dialect: oracleDialect,
    authoring: oracleAuthoring,
    edit: oracleEditFacet,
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

/** The error details / kind refinements of the native tables for a bridge reply. */
export function nativeErrorRefinement(presetId: JdbcPreset['id'], reply: { readonly sqlState?: string | null; readonly vendorCode?: number; readonly message: string }): { readonly kind?: import('@dsh-data-center/driver-sdk/wire').DriverErrorKind; readonly details?: DriverErrorDetails } {
  const position = /at character (\d+)/i.exec(reply.message)
  if (presetId === 'postgresql' && typeof reply.sqlState === 'string') {
    return {
      kind: pgKindForSqlState(reply.sqlState, reply.message),
      details: pgErrorDetails({ code: reply.sqlState, message: reply.message, ...(position === null ? {} : { position: Number(position[1]) }) }) ?? undefined,
    }
  }
  if (presetId === 'oracle' && typeof reply.vendorCode === 'number') {
    return { kind: kindForOracleNumber(reply.vendorCode), details: oracleErrorDetails(reply.vendorCode, reply.message, undefined) ?? undefined }
  }
  return {}
}
