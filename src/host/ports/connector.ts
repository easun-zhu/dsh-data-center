/**
 * Adapter ports (design §7.1): what a database connection can do for the Domain. Internal SPI, not a
 * compatibility promise. Optional facets are simply absent when a product lacks them.
 */
import type {
  DatabaseObject, DbSessionInfo, EffectiveCapabilities, Engine, Flavor, ObjectHit, ProductRef, ResultColumn, ResultContinuation, ResultRow, RoutineObject, RoutineRef, RoutineSource,
  ServerInfo, TableFacts, TableObject, TableRef, TlsMode,
} from '../../shared/index.ts'

/** Everything an adapter needs to open one connection; credentials are already resolved. */
export interface ResolvedConnection {
  readonly id: string
  readonly engine: Engine
  readonly flavor: Flavor
  /** Resolved by the Domain (design §7.2) so adapters never consult the product table themselves. */
  readonly product: ProductRef
  readonly host: string
  readonly port: number
  readonly user: string
  readonly password?: string
  readonly database?: string
  /** SQLite (M3): the database file the adapter opens — the record's `database`, whatever a picker chose. */
  readonly path?: string
  /** Oracle (M3): the service name the adapter dials — the record's `database`; the picker's choice is a schema, never the service. */
  readonly service?: string
  readonly tls: TlsMode
  readonly readOnly: boolean
}

export interface ExecuteOptions {
  readonly maxRows: number
  readonly signal: AbortSignal
  /** The classifier's verdict on transaction effect, so the driver-side flag stays truthful. */
  readonly transactionEffect?: 'begin' | 'end' | 'none' | 'unknown'
  /**
   * Bind parameters for a statement the plugin itself composed with placeholders (M3 table edits).
   * Never sent with user SQL: a run's slices carry no placeholders.
   */
  readonly params?: readonly unknown[]
}

export interface RowsOutcome {
  readonly kind: 'rows'
  readonly columns: readonly ResultColumn[]
  /** Buffered drivers hand over an array, streaming drivers an iterator; the runner accounts every row. */
  readonly rows: Iterable<ResultRow> | AsyncIterable<ResultRow>
  /** The driver itself cut the row source (server-side cap); the runner's own cap is reported separately. */
  readonly truncatedByDriver: boolean
  /**
   * The source the driver cut, still open (M4 round 14, 续取): absent when the rows handed over are all
   * there are. The Domain owns it from here — it closes with the result — and nothing else runs on the
   * connection while it is open.
   */
  readonly cursor?: ResultCursor
  readonly durationMs: number
}

/**
 * A result's source after the first capped read (M4 round 14, 续取): a server cursor (PostgreSQL, Oracle,
 * SQLite's kept statement) or a re-query by offset (MySQL, which has no pausable cursor over the text
 * protocol). `fetch` never returns more than `count` rows; the row past them that proved "more" stays
 * with the source.
 */
export interface ResultCursor {
  readonly kind: ResultContinuation
  fetch(count: number, signal?: AbortSignal): Promise<{ readonly rows: readonly ResultRow[]; readonly hasMore: boolean }>
  /** Ends the source: a server cursor is closed, an offset source forgets its statement. Never throws. */
  close(): Promise<void>
}

export interface StatusOutcome {
  readonly kind: 'status'
  readonly affectedRows: number
  readonly insertId?: string | null
  readonly warnings?: number
  readonly durationMs: number
}

export type ExecuteOutcome = RowsOutcome | StatusOutcome

/** Transaction facet; absent for products without transactions. */
export interface TxControl {
  begin(): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>
  /** Driver-reported truth (possibly cached; `refresh` re-reads it from the server). */
  inTransaction(): boolean
  refresh(): Promise<void>
}

export interface Connection {
  readonly id: string
  /** One exact statement slice, over the product's safest protocol. Never a re-print of the SQL. */
  execute(sql: string, options: ExecuteOptions): Promise<ExecuteOutcome>
  /** Stop this connection's running statement (from another connection); idempotent. */
  cancel(): Promise<void>
  serverInfo(): Promise<ServerInfo>
  effectiveCapabilities(): Promise<EffectiveCapabilities>
  close(): Promise<void>
  readonly tx?: TxControl
  /** Object metadata for the tree (design §7.1 `metadata`); adapter-internal queries, never user SQL. */
  readonly metadata?: MetadataReader
  /** Server sessions (design §7.1 `sessions`): listing and killing one of them (M3). */
  readonly sessions?: SessionAdmin
  /** Explain plans (design §7.1 `planner`); absent when the product cannot explain. */
  readonly planner?: Planner
}

export interface MetadataReader {
  listDatabases(): Promise<readonly DatabaseObject[]>
  listTables(database: string): Promise<readonly TableObject[]>
  /** Columns, indexes and foreign keys of one table or view (design §6 describeTable). */
  describeTable?(ref: TableRef): Promise<TableFacts>
  /** The server's own DDL text (`SHOW CREATE TABLE` and the like); absent when the product cannot produce one. */
  getDdl?(ref: TableRef): Promise<string>
  /** Stored procedures and functions of one database (M3); absent where the product has none (SQLite). */
  listProcedures?(database: string): Promise<readonly RoutineObject[]>
  /** The server's own source text of one routine (M3); absent with `listProcedures`. */
  getRoutineSource?(ref: RoutineRef): Promise<RoutineSource>
  /**
   * Tables, views, procedures and functions whose name contains `text` (M4 round 6, D28), over every
   * database the account may see — the match is pushed down as LIKE with the user's `%` / `_` escaped
   * (`likePattern` below). At most `options.limit` rows, sorted by name; the Domain reports
   * `database/unsupported` where the facet is absent.
   */
  searchObjects?(text: string, options: { readonly limit: number }): Promise<readonly ObjectHit[]>
}

/**
 * A substring search as a LIKE pattern: `%` on both sides, and the user's `%`, `_` and the escape
 * character itself made literal with `escape`. Every adapter passes the result as a bound parameter
 * and writes the matching `ESCAPE '<escape>'` clause, so the pattern never crosses a string literal.
 */
export function likePattern(text: string, escape: string): string {
  const literal = text.replaceAll(escape, escape + escape).replaceAll('%', escape + '%').replaceAll('_', escape + '_')
  return `%${literal}%`
}

export interface SessionAdmin {
  list(): Promise<readonly DbSessionInfo[]>
  /**
   * Ends another server session (M3). The adapter refuses the listing connection's own session; a
   * missing session is reported as `database/object-not-found`, a missing privilege as the driver says.
   */
  kill(id: number): Promise<void>
}

/** What `Planner.explain` hands back: the server's plan text, in the product's richest structured format. */
export interface PlanOutcome {
  readonly format: 'json' | 'text'
  readonly plan: string
  readonly durationMs: number
}

/**
 * Explain facet (design §7.1 `planner`): the adapter wraps the statement in its product's EXPLAIN.
 * `analyze` really executes the statement, so the Domain admits only plain reads for it (design §8).
 */
export interface Planner {
  explain(sql: string, options: { readonly analyze: boolean; readonly signal: AbortSignal }): Promise<PlanOutcome>
}

export interface Adapter {
  readonly engine: Engine
  readonly flavors: readonly Flavor[]
  connect(resolved: ResolvedConnection, signal?: AbortSignal): Promise<Connection>
}

/** What the Domain sees of the adapter table; `adapters/registry.ts` implements it. */
export interface AdapterResolver {
  resolve(engine: Engine, flavor: Flavor): Adapter
}
