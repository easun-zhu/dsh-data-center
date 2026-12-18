/**
 * Adapter ports (design §7.1): what a database connection can do for the Domain. Internal SPI, not a
 * compatibility promise. Optional facets are simply absent when a product lacks them.
 */
import type {
  DatabaseObject, DbSessionInfo, EffectiveCapabilities, Engine, Flavor, ProductRef, ResultColumn, ResultRow, ServerInfo,
  TableFacts, TableObject, TableRef, TlsMode,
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
  readonly durationMs: number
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
  /** Server sessions (design §7.1 `sessions`): listing only for now; kill arrives with M3. */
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
}

export interface SessionAdmin {
  list(): Promise<readonly DbSessionInfo[]>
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
