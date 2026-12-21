/**
 * Wire contracts between the Host controller and the browser half. JSON-safe only: the Remote runs
 * in SRC mode (the Gateway reads parameter names and carries JSON values), so no functions, no
 * class instances, no Buffers. Driver values are normalised by adapters into ResultCell.
 */
import type { StringEscapes } from './categories.ts'

export type ConnectionId = string
export type RunId = string
export type ResultId = string
export type Engine = 'mysql' | 'postgres' | 'sqlite' | 'oracle'

/** Workbench formatting preferences (M4 round 4, D31), stored in `preferences.format`; absent means the defaults. */
export interface FormatPreferences {
  readonly keywordCase: 'upper' | 'lower' | 'preserve'
  readonly indent: 2 | 4 | 'tab'
}

/**
 * AI pane preferences (M4 round 13), stored in `preferences.ai`: the Workspace 「新对话」 creates a
 * conversation in; `''` follows the main view's current Workspace (M2 finding 19), the default.
 */
export interface AiPreferences {
  readonly workspaceId: string
}

/**
 * Result-set preferences (M4 round 14, 续取), stored in `preferences.results`: how many rows a run fetches
 * first and each 「下一页」 adds, and the most one result buffers before it is cut — rows and megabytes
 * (JSON bytes), whichever comes first. The Host clamps a stored value into `RESULTS_RANGES`.
 */
export interface ResultsPreferences {
  readonly fetchSize: number
  readonly maxRows: number
  readonly maxMb: number
}

export const RESULTS_DEFAULTS: Readonly<ResultsPreferences> = Object.freeze({ fetchSize: 200, maxRows: 100_000, maxMb: 64 })
/** `[min, max]` per field; the whole run of results may buffer four single-result budgets. */
export const RESULTS_RANGES: Readonly<Record<keyof ResultsPreferences, readonly [number, number]>> = Object.freeze({
  fetchSize: Object.freeze([50, 5_000]) as readonly [number, number],
  maxRows: Object.freeze([1_000, 1_000_000]) as readonly [number, number],
  maxMb: Object.freeze([8, 4_096]) as readonly [number, number],
})

export type Flavor = 'native' | 'oceanbase'

export type TlsMode = 'disabled' | 'unverified' | 'verified'

/**
 * Credentials are never part of a connection record (design §11). The record names a credential
 * reference — an environment-variable name — whose value lives in DSH's credential store or the
 * launch environment; a password typed in the form is written to that store and never persisted here.
 */
export type ConnectionAuth =
  | { readonly kind: 'none' }
  | { readonly kind: 'env'; readonly passwordRef: string }

/**
 * Environment label of a connection (M4 round 5, D27): a free word such as `prod` / `uat` / `dev`,
 * trimmed, at most `ENVIRONMENT_MAX_LENGTH` characters; empty = none. It is shown wherever the
 * connection is named — list, toolbar, AI panel, tool card, approval summary — so a production
 * target is recognisable before anything runs against it. Never guessed from the name.
 */
export const ENVIRONMENT_MAX_LENGTH = 30

/**
 * The five semantic tints of an environment (D27), mapped onto DSH's state palette: brand blue,
 * green, amber, red, grey. `neutral` is "no tint". Semantic tokens only, so light / dark follow DSH.
 */
export type ConnectionColor = 'business' | 'success' | 'warn' | 'error' | 'neutral'
export const CONNECTION_COLORS: readonly ConnectionColor[] = ['business', 'success', 'warn', 'error', 'neutral']

export interface ConnectionInput {
  readonly id?: ConnectionId
  readonly name: string
  readonly engine: Engine
  readonly flavor: Flavor
  readonly host: string
  readonly port: number
  readonly user: string
  readonly database?: string
  readonly auth: ConnectionAuth
  readonly tls: TlsMode
  readonly readOnly?: boolean
  /** D27: optional on input (absent = unchanged semantics: none / neutral). */
  readonly environment?: string
  readonly color?: ConnectionColor
}

/** A connection as the UI sees it: no secret, plus whether the referenced credential is configured. */
export interface ConnectionView {
  readonly id: ConnectionId
  readonly name: string
  readonly engine: Engine
  readonly flavor: Flavor
  readonly host: string
  readonly port: number
  readonly user: string
  readonly database: string
  readonly auth: ConnectionAuth
  readonly credentialConfigured: boolean
  readonly tls: TlsMode
  readonly readOnly: boolean
  readonly revision: number
  /** Normalised: '' when the connection has no environment label (records from before D27 read as ''). */
  readonly environment: string
  /** Normalised: `neutral` when the connection carries no tint. */
  readonly color: ConnectionColor
}

export interface ServerInfo {
  readonly product: string
  readonly version: string
  readonly flavor: Flavor
  readonly supported: boolean
  readonly minimumVersion: string
  readonly versionComment?: string
  readonly stringEscapes: StringEscapes
}

/* ---------- browsing: object lists and sessions (design §6 listObjects / listDbSessions) ---------- */

/** A database (schema) as the account is allowed to see it. */
export interface DatabaseObject {
  readonly name: string
  readonly defaultCharacterSet: string
}

export type TableKind = 'table' | 'view'

export interface TableObject {
  /** Schema the table lives in (PostgreSQL); absent where the engine has no schema level inside a database (MySQL). */
  readonly schema?: string
  readonly name: string
  readonly kind: TableKind
  /** Storage engine of a base table (InnoDB…); absent for views. */
  readonly engine?: string
  /** The server's own estimate (information_schema), never a COUNT. */
  readonly rowsEstimate?: number
  readonly dataBytes?: number
  readonly indexBytes?: number
  readonly collation?: string
  readonly comment?: string
}

/** Identifies one table or view for describeTable / getDdl (design §6 `TableRef`); `schema` where the engine has one. */
export interface TableRef {
  readonly database: string
  readonly schema?: string
  readonly table: string
}

export interface ColumnObject {
  readonly name: string
  /** 1-based position in the CREATE TABLE column list. */
  readonly ordinal: number
  /** The type as the server prints it: `varchar(255)`, `int unsigned`, `decimal(10,2)`, `enum('a','b')`. */
  readonly type: string
  readonly nullable: boolean
  /** Text of the DEFAULT clause; null when the column has none. */
  readonly defaultValue: string | null
  /** Server extras verbatim (`auto_increment`, `on update CURRENT_TIMESTAMP`, `VIRTUAL GENERATED`…); empty when none. */
  readonly extra: string
  readonly comment: string
  /** 1-based position inside the PRIMARY KEY; absent when the column is not part of it. */
  readonly primaryKeyPosition?: number
}

export type IndexKind = 'primary' | 'unique' | 'nonUnique' | 'fulltext' | 'spatial'

export interface IndexObject {
  readonly name: string
  readonly kind: IndexKind
  /** Access method as the server reports it (BTREE, HASH, FULLTEXT, RTREE…). */
  readonly method: string
  /** Indexed columns in key order; a functional key part is its expression. */
  readonly columns: readonly string[]
  readonly comment: string
  /** true for a prefix (MySQL `col(10)`) or partial (PostgreSQL `WHERE …`) index: unique, but no row identity. */
  readonly partial?: boolean
}

export interface ForeignKeyObject {
  readonly name: string
  readonly columns: readonly string[]
  readonly referencesDatabase: string
  readonly referencesTable: string
  readonly referencedColumns: readonly string[]
}

/** What an adapter reads about one table or view (design §6 describeTable); the Domain adds `rowIdentity`. */
export interface TableFacts {
  readonly database: string
  readonly schema?: string
  readonly table: string
  readonly kind: TableKind
  readonly engine?: string
  readonly collation?: string
  readonly comment: string
  readonly rowsEstimate?: number
  readonly columns: readonly ColumnObject[]
  readonly indexes: readonly IndexObject[]
  readonly foreignKeys: readonly ForeignKeyObject[]
}

/**
 * Whether a row of this table can be located stably — the M3 table-editing reserve (design §14):
 * a primary key, or an enforced unique key all of whose columns are NOT NULL (MySQL lets a nullable
 * unique key repeat NULL, so it is no identity). Views and key-less tables are 'none'.
 */
export type RowIdentity = 'primary-key' | 'unique-key' | 'none'

export interface TableDescription extends TableFacts {
  readonly rowIdentity: RowIdentity
}

/* ---------- routines (stored procedures and functions, design §7.1 metadata `procedures`, M3) ---------- */

export type RoutineKind = 'procedure' | 'function'

/** One stored procedure or function of a database, as the account may see it. */
export interface RoutineObject {
  readonly schema?: string
  readonly name: string
  readonly kind: RoutineKind
  /** The function's return type as the server prints it; absent for procedures. */
  readonly returns?: string
  readonly comment?: string
}

/** Identifies one routine for getRoutineSource; `schema` where the engine has one. */
export interface RoutineRef {
  readonly database: string
  readonly schema?: string
  readonly name: string
  readonly kind: RoutineKind
}

/** The server's own source text of a routine (`SHOW CREATE PROCEDURE`, `pg_get_functiondef`…). */
export interface RoutineSource {
  readonly source: string
  /** The language the server reports (SQL, PL/pgSQL…); absent when it does not. */
  readonly language?: string
}

/* ---------- table data editing (design D17, M3): the owner's edit set, its preview and the apply ---------- */

export type EditValue = string | number | boolean | null
/** One row as column → value: the result cells exactly as the grid received them (binary as a `hex:` string). */
export type EditRow = Readonly<Record<string, EditValue>>

export type EditOperation =
  | { readonly kind: 'update'; readonly original: EditRow; readonly changes: EditRow }
  | { readonly kind: 'delete'; readonly original: EditRow }
  | { readonly kind: 'insert'; readonly values: EditRow }

/** One statement of a preview. Cell values are only ever bound parameters, never printed into the SQL. */
export interface EditStatement {
  readonly operation: EditOperation['kind']
  readonly sql: string
  readonly params: readonly EditValue[]
  readonly expectedRows: 1
  /** UPDATE / DELETE carry the whole old row in WHERE; INSERT has no prior row. */
  readonly optimisticConcurrency: boolean
}

/** How a row of the edited table is located: the primary key, or a unique key the owner confirmed (D17). */
export interface StableKey {
  readonly kind: 'primary-key' | 'confirmed-unique'
  readonly columns: readonly string[]
}

/** What the Host will run for one edit set; `digest` is what `applyTableEdit` must be given back. */
export interface TableEditPreview {
  readonly connectionId: ConnectionId
  readonly engine: Engine
  readonly table: { readonly schema?: string; readonly table: string }
  readonly key: StableKey
  readonly statements: readonly EditStatement[]
  readonly digest: string
}

export interface TableEditRequest {
  readonly connectionId: ConnectionId
  readonly ref: TableRef
  readonly operations: readonly EditOperation[]
  /** The unique key the owner confirmed for a table without a primary key (D17). */
  readonly confirmedKey?: readonly string[]
  /** `applyTableEdit` only runs what was previewed: the digest of that preview. */
  readonly previewDigest?: string
}

export interface TableEditResult {
  /** Per statement, in preview order; always 1 when the call succeeded. */
  readonly affectedRows: readonly number[]
}

/** The first rows of one table for the editing grid (`SELECT * … LIMIT n` over the only road), as column → value objects. */
export interface TableRowPage {
  readonly columns: readonly ResultColumn[]
  readonly rows: readonly EditRow[]
  readonly truncated: boolean
  readonly durationMs: number
}

/** One server session as the account is allowed to see it (only its own without the PROCESS privilege). */
export interface DbSessionInfo {
  readonly id: number
  readonly user: string
  readonly host: string
  readonly database: string | null
  readonly command: string
  /** Seconds in the current command (running or idle). */
  readonly timeSeconds: number
  readonly state: string | null
  /** The statement being run, as the server truncates it; null when idle. */
  readonly statement: string | null
  /** true for the listing connection's own session: it cannot be killed from here (M3). */
  readonly self?: boolean
}

export type BrowseStateKind = 'disconnected' | 'connecting' | 'connected' | 'error'

/**
 * State of the connection the Host holds open for browsing one saved connection (库 / 表 / 会话).
 * Runs never use it: a run still opens its own dedicated connection (design §6).
 */
export interface BrowseState {
  readonly state: BrowseStateKind
  readonly info?: ServerInfo
  readonly error?: ErrorInfo
}

export interface ResultColumn {
  readonly name: string
  readonly type: string
}

/** Drivers normalise BIGINT/DECIMAL to strings and binary to a tagged string; NULL stays null. */
export type ResultCell = string | number | boolean | null
export type ResultRow = readonly ResultCell[]

export interface ResultPage {
  readonly rows: readonly ResultRow[]
  readonly nextCursor: string | null
  readonly bufferedRows: number
  readonly truncated: boolean
  readonly truncationReason?: TruncationReason
  /** The result's source still has rows to fetch (a held cursor, an offset to re-query from). */
  readonly hasMore: boolean
}

export type TruncationReason = 'rows' | 'result-bytes' | 'total-bytes'

/**
 * How far a result has been fetched (M4 round 14, 续取): what the store holds and whether the source
 * still has rows. `truncated` means the budget was hit — the fetch stopped there and says why.
 */
export interface ResultProgress {
  readonly bufferedRows: number
  readonly hasMore: boolean
  readonly truncated: boolean
  readonly truncationReason?: TruncationReason
}

/** What one 「下一页」 answered: the progress plus how many rows this fetch appended. */
export interface ResultAppend extends ResultProgress {
  readonly appended: number
}

/** The `fetchResults` stream: one event per batch appended, the last one with `hasMore` false or `truncated` true. */
export interface ResultFetchEvent extends ResultProgress {
  readonly type: 'result/appended'
  readonly runId: RunId
  readonly resultId: ResultId
  readonly statementIndex: number
}

export interface ResultDescription {
  readonly resultId: ResultId
  readonly columns: readonly ResultColumn[]
  readonly bufferedRows: number
  readonly bufferedBytes: number
  readonly truncated: boolean
  readonly truncationReason?: TruncationReason
}

export type StatementStatus = 'pending' | 'running' | 'done' | 'error' | 'skipped'

export interface StatementReport {
  readonly index: number
  readonly rawSql: string
  readonly categories: readonly string[]
  readonly status: StatementStatus
  readonly affectedRows?: number
  readonly durationMs?: number
  readonly resultId?: ResultId
  readonly rows?: number
  readonly truncated?: boolean
  /** The result's source is still open and can be fetched further (rows outcomes only). */
  readonly hasMore?: boolean
  /** How the source continues: a server cursor, or (MySQL) a re-query by offset whose order is only as stable as the SQL's ORDER BY. */
  readonly continuation?: ResultContinuation
  readonly error?: ErrorInfo
}

export type ResultContinuation = 'cursor' | 'offset'

/* ---------- streaming export (M4 round 14): a result's statement off a fresh cursor, as a file, unbounded by the result budget ---------- */

/** The text formats a stream can write row by row; HTML / XML / XLSX need the whole result and stay on the client. */
export type StreamExportFormat = 'csv' | 'json' | 'insert'

export interface ExportStreamRequest {
  readonly runId: RunId
  readonly resultId: ResultId
  readonly format: StreamExportFormat
  /** The INSERT target as typed (`table`, `db.table`); required for `insert`. */
  readonly table?: string
}

/** The `exportStream` events: the file's shape, its bytes in base64 chunks, then the tally. */
export type ExportStreamEvent =
  | { readonly type: 'export/started'; readonly columns: readonly ResultColumn[]; readonly filename: string; readonly mime: string }
  | { readonly type: 'export/chunk'; readonly data: string }
  | { readonly type: 'export/done'; readonly rows: number; readonly bytes: number; readonly durationMs: number }

export interface ErrorInfo {
  readonly code: string
  readonly message: string
  readonly details: Readonly<Record<string, unknown>>
}

/** Owner manual run. No origin, no session id, no transaction id: the Host derives all of them. */
export interface RunRequest {
  readonly connectionId: ConnectionId
  readonly sql: string
  readonly maxRows?: number
  readonly stopOnError?: boolean
  /**
   * The database the run executes in (design §6, M3 round 1): the SQL tab's chosen database. Absent =
   * the connection's configured default database; the adapter connects with it, so unqualified names
   * resolve there. Never a `USE` in the script — a run's dedicated connection dies with the run.
   */
  readonly database?: string
  /** Identifies the editor tab that started the run, for transaction ownership; never a transaction id. */
  readonly tabId?: string
}

export type RunState = 'running' | 'completed' | 'cancelled' | 'failed'

export interface RunStatus {
  readonly runId: RunId
  readonly connectionId: ConnectionId
  readonly state: RunState
  readonly startedAt: number
  readonly durationMs?: number
  readonly statements: readonly StatementReport[]
  readonly error?: ErrorInfo
  /** What happened to the connection when the run ended (only reported when it was not simply released). */
  readonly release?: 'released' | 'rolled-back' | 'destroyed'
}

export type RunEvent =
  | { readonly type: 'run/started'; readonly runId: RunId; readonly connectionId: ConnectionId; readonly statementCount: number }
  | { readonly type: 'statement/started'; readonly runId: RunId; readonly index: number }
  | { readonly type: 'result/created'; readonly runId: RunId; readonly resultId: ResultId; readonly statementIndex: number; readonly columns: readonly ResultColumn[] }
  | {
    readonly type: 'statement/completed'
    readonly runId: RunId
    readonly index: number
    readonly affectedRows?: number
    readonly durationMs: number
    readonly resultId?: ResultId
    readonly rows?: number
    readonly truncated?: boolean
    readonly hasMore?: boolean
    readonly continuation?: ResultContinuation
  }
  | { readonly type: 'statement/failed'; readonly runId: RunId; readonly index: number; readonly error: ErrorInfo }
  | { readonly type: 'run/completed'; readonly runId: RunId; readonly durationMs: number; readonly release?: 'released' | 'rolled-back' | 'destroyed'; readonly status: RunStatus }
  | { readonly type: 'run/cancelled'; readonly runId: RunId; readonly status: RunStatus }
  | { readonly type: 'run/failed'; readonly runId: RunId; readonly error: ErrorInfo; readonly status: RunStatus }

/* ---------- managed transactions (design D12, §12 store `transactions`, M3): a lease is addressed by its tab, never by an id ---------- */

/** The transaction one SQL tab holds: a pinned connection in the given database; nothing here is persisted. */
export interface TxView {
  readonly tabId: string
  readonly connectionId: ConnectionId
  /** The database the pinned connection was opened in; null = the connection's configured default. */
  readonly database: string | null
  readonly startedAt: number
  /** Statements run on the lease so far (runs, not individual slices). */
  readonly statements: number
  /** A run is using the lease right now. */
  readonly busy: boolean
}

/**
 * `watch` stream events (design §12 `tx/changed`): the Host's transaction state as it moves. `snapshot`
 * carries every lease of the owner, so a client that missed earlier events catches up on every event.
 */
export type TxEvent =
  | { readonly type: 'tx/begun'; readonly tx: TxView; readonly snapshot: readonly TxView[] }
  | { readonly type: 'tx/changed'; readonly tx: TxView; readonly snapshot: readonly TxView[] }
  | { readonly type: 'tx/committed' | 'tx/rolled-back' | 'tx/destroyed'; readonly tabId: string; readonly connectionId: ConnectionId; readonly snapshot: readonly TxView[] }

export type WorkbenchEvent = RunEvent | TxEvent

/* ---------- EXPLAIN from the workbench toolbar (M3 计划树): one statement through the planner facet ---------- */

export interface WorkbenchExplainRequest {
  readonly connectionId: ConnectionId
  /** Exactly one statement; EXPLAIN takes no script. */
  readonly sql: string
  /** EXPLAIN ANALYZE really runs the statement: plain reads only (design §8). */
  readonly analyze?: boolean
  /** The database the tab runs in (absent = the connection's configured default). */
  readonly database?: string
}

/** The plan as the server printed it, plus the Domain's compact tree when the format is JSON (the workbench's own result; the Agent's is ExplainResult). */
export interface WorkbenchExplainResult {
  readonly connectionId: ConnectionId
  readonly sql: string
  readonly analyze: boolean
  readonly format: 'json' | 'text'
  readonly plan: string
  readonly summary?: PlanSummary
  readonly durationMs: number
}

export interface AiPolicySettings {
  readonly allowInsert: boolean
  readonly allowUpdate: boolean
  readonly allowDelete: boolean
  readonly allowCreate: boolean
  readonly allowAlter: boolean
  readonly allowDrop: boolean
  readonly allowGrant: boolean
  readonly allowCall: boolean
  readonly allowMaintain: boolean
  readonly allowOther: boolean
  readonly confirmBeforeRun: boolean
  readonly confirmNoWhere: boolean
}

export interface AiPolicy extends AiPolicySettings {
  readonly revision: number
}

export interface ExecutionLimits {
  readonly maxRows: number
  readonly maxCellBytes: number
  readonly queryTimeoutMs: number
  readonly txIdleMs: number
}

/* ---------- workbench conversation ↔ connection binding (design §5.2, D15) ---------- */

/**
 * How a bound connection serves the conversation (D21): `primary` is the one target writes and
 * approvals refer to — exactly one per conversation; `comparison` connections are mentioned with `@`
 * for cross-environment analysis and are read-only by construction.
 */
export type BindingRole = 'primary' | 'comparison'

/**
 * One conversation bound to one connection for its whole lifetime (D15), optionally narrowed to one
 * database of that connection (M3 round 1: changeable, unlike the connection). Since D21 a
 * conversation has one `primary` binding and any number of `comparison` bindings; `database: null` =
 * the connection's configured default database. Stored in the `ai_sessions` table, one row per
 * conversation and connection.
 */
export interface SessionBinding {
  readonly sessionId: string
  readonly connectionId: ConnectionId
  readonly boundAt: number
  readonly database: string | null
  readonly role: BindingRole
}

/* ---------- Workbench preferences (design §12 store `editor` / `layout`): what the user left and finds again ---------- */

/** A SQL editor tab as persisted: its text and the database it runs in. Runtime state (transactions, runs) never lands here. */
export interface EditorTabSql {
  readonly kind: 'sql'
  readonly id: string
  readonly title: string
  readonly text: string
  /** The database picked for this tab and the connection it belongs to; null = the connection's configured default. */
  readonly database: { readonly connectionId: string; readonly name: string } | null
}

/** A connection detail tab (库 / 表 / 会话) as persisted. */
export interface EditorTabConnection {
  readonly kind: 'connection'
  readonly id: string
  readonly title: string
  readonly connectionId: string
}

export type EditorTabRecord = EditorTabSql | EditorTabConnection

/** The editor strip as the user left it: the tabs in order and the active one; an empty strip is `tabs: []`, `activeId: null`. */
export interface EditorLayout {
  readonly tabs: readonly EditorTabRecord[]
  readonly activeId: string | null
}

/* ---------- Agent tool results (design §10): JSON-safe canonical values the four db_* tools return ---------- */

export type InspectAction = 'serverInfo' | 'objects' | 'describe' | 'ddl' | 'routines' | 'sessions'

/** The bound connection as the Agent may see it: coordinates only, never a credential reference. */
export interface AgentConnectionView {
  readonly id: ConnectionId
  readonly name: string
  readonly engine: Engine
  readonly flavor: Flavor
  readonly host: string
  readonly port: number
  readonly user: string
  readonly database: string
  readonly readOnly: boolean
  /** primary or a read-only comparison connection (D21). */
  readonly role: BindingRole
  /** The environment label the user gave the connection (D27); absent when there is none. */
  readonly environment?: string
  /** The label's tint (D27); absent when `neutral`. */
  readonly color?: ConnectionColor
}

export interface InspectResult {
  readonly action: InspectAction
  readonly connection: AgentConnectionView
  readonly server?: ServerInfo
  /** The live AI policy, so the model reads the switches that are on right now. */
  readonly policy?: AiPolicy
  readonly databases?: readonly DatabaseObject[]
  readonly tables?: readonly TableObject[]
  readonly description?: TableDescription
  readonly ddl?: string
  /** The routines of `database` (M3 `routines` action). */
  readonly database?: string
  readonly routines?: readonly RoutineObject[]
  readonly sessions?: readonly DbSessionInfo[]
}

/** Rows of one statement as handed to the model: bounded by the tool's maxRows, cells already normalised. */
export interface AgentResultRows {
  readonly columns: readonly ResultColumn[]
  readonly rows: readonly ResultRow[]
  readonly rowCount: number
  readonly truncated: boolean
}

export interface AgentStatementReport {
  readonly index: number
  readonly sql: string
  readonly categories: readonly string[]
  readonly status: StatementStatus
  readonly affectedRows?: number
  readonly rows?: number
  readonly durationMs?: number
  /** Position of this statement's row set in the run's `results`. */
  readonly resultId?: ResultId
  readonly truncated?: boolean
  readonly error?: ErrorInfo
}

export interface AgentRunResult {
  readonly runId: RunId
  readonly connection: AgentConnectionView
  /** `ask`: a confirmation was granted for exactly this run before it executed. */
  readonly decision: 'allow' | 'ask'
  readonly state: RunState
  readonly statements: readonly AgentStatementReport[]
  /** Row sets in statement order (only statements that produced rows). */
  readonly results: readonly AgentResultRows[]
  readonly durationMs?: number
  readonly release?: 'released' | 'rolled-back' | 'destroyed'
}

/** One node of the compact plan tree the model reads; `operation` is the server's own words. */
export interface PlanNode {
  readonly depth: number
  readonly operation: string
  readonly table?: string
  readonly index?: string
  readonly rows?: number
  readonly cost?: number
}

export interface PlanTable {
  readonly name: string
  readonly rows?: number
  /** The access path the server chose (index name or scan type). */
  readonly index?: string
}

export interface PlanSummary {
  readonly nodes: readonly PlanNode[]
  readonly tables: readonly PlanTable[]
}

export interface ExplainResult {
  readonly connection: AgentConnectionView
  readonly sql: string
  readonly analyze: boolean
  readonly format: 'json' | 'text'
  /** The server's plan text verbatim (JSON document when `format` is json). */
  readonly plan: string
  readonly summary?: PlanSummary
  readonly durationMs?: number
}

/* ---------- object search (M4 round 6, D28): tables, views, procedures and functions by name, over every database the account sees ---------- */

export type ObjectHitKind = 'table' | 'view' | 'procedure' | 'function'

/**
 * One object whose name contains the search text. `database` means what it means for `listTables` on
 * that engine: the schema (database) name on MySQL / OceanBase, the current database on PostgreSQL
 * (its catalogs are per database, so the search never crosses databases there), `main` on SQLite and
 * the owner (schema) on Oracle. `schema` is set only where the engine has a schema level inside a
 * database (PostgreSQL).
 */
export interface ObjectHit {
  readonly database: string
  readonly schema?: string
  readonly name: string
  readonly kind: ObjectHitKind
}

export interface ObjectSearchRequest {
  /** Trimmed; `%` and `_` are matched literally (every adapter escapes them before pushing LIKE down). */
  readonly text: string
  /** At most `limit` hits, sorted by name; absent = OBJECT_SEARCH_LIMIT. `hits.length === limit` may mean "there are more". */
  readonly limit?: number
}

/** Shorter texts would match half of a real catalog; longer ones are a paste gone wrong. */
export const OBJECT_SEARCH_MIN_TEXT = 2
export const OBJECT_SEARCH_MAX_TEXT = 200
export const OBJECT_SEARCH_LIMIT = 200

/* ---------- execution history (M4 round 6, D29): the owner's manual runs, a ring of the last HISTORY_KEEP rows ---------- */

export type HistoryState = 'running' | 'completed' | 'cancelled' | 'failed'

/**
 * One execution-history row as it is stored. The key is not part of the record: it is
 * `<startedAt, 13 digits>-<seq, 4 digits>` (domain/history.ts `historyKey`), so key order is time order.
 * Only the owner's manual runs land here — Agent runs are already in the conversation log, and a table
 * edit's apply and the grid's own SELECT are the plugin's statements, not the user's.
 */
export interface HistoryRecord {
  /** When the run started (epoch milliseconds). */
  readonly at: number
  readonly connectionId: ConnectionId
  /** The database the run executed in: the tab's choice or the connection's default. */
  readonly database: string
  /** The script as sent, clipped to HISTORY_SQL_MAX bytes of UTF-8 (never inside a code point); `truncated` says whether it was. */
  readonly sql: string
  /** Absent while the run is still going. */
  readonly durationMs?: number
  readonly state: HistoryState
  /** The Domain error code of a failed run (`database/…`). */
  readonly error?: { readonly code: string }
  readonly truncated: boolean
}

/** A history row as the UI reads it: the record plus its key — the cursor for "more" and the id to delete. */
export interface HistoryEntry extends HistoryRecord {
  readonly key: string
}

export const HISTORY_SQL_MAX = 65_536
export const HISTORY_KEEP = 500

/** The history switch (design: `preferences.history.enabled`, on by default). */
export interface HistoryOptions {
  readonly enabled: boolean
}
