/**
 * Workbench DTOs. Wire contracts are made of SDK value/object types and these
 * per-feature request/response records. Every type here has a zod schema in
 * `schemas.ts`; `api.ts` is the single RPC source of truth.
 */
import type { ErrorCode } from './error-codes.ts'
import type {
  CellValue, ColumnMetadata, ConnectionId, Diagnostic, DriverManifest, EditOperation, EffectiveCapabilities, JsonObject, JsonValue,
  DriverErrorDetails, DriverErrorKind,
  ObjectDescription, ObjectInfo, ObjectKind, ObjectRef, PlanOutcome, RoutineInfo, RoutineSource, RunId, ResultId,
  ServerSession, StatementCategory, TaskId, TransactionId, ArtifactId, ColumnMetadata as Column, IsolationLevel,
} from '@dsh-data-center/driver-sdk/wire'

export type {
  ArtifactId, CellValue, ColumnMetadata, ConnectionId, Diagnostic, DriverManifest, EditOperation, EffectiveCapabilities, JsonObject, JsonValue,
  DriverErrorDetails, ObjectDescription, ObjectInfo, ObjectKind, ObjectRef, PlanOutcome, ResultId, RoutineInfo, RoutineSource, RunId, ServerSession, StatementCategory,
  TaskId, TransactionId, IsolationLevel,
}

/* ------------------------------ connections ------------------------------ */

export type ConnectionColor = 'business' | 'success' | 'warn' | 'error' | 'neutral'
export type SecretBinding = { readonly kind: 'record' } | { readonly kind: 'env'; readonly ref: string }

export interface ConnectionRecord {
  readonly schemaVersion: 1
  readonly id: ConnectionId
  readonly name: string
  readonly driverId: string
  readonly productId: string
  readonly options: JsonObject
  readonly secretBindings: Readonly<Record<string, SecretBinding>>
  /**
   * Host-only credential record keys for `kind: 'record'` bindings. A key changes whenever the
   * credential value is replaced, so publishing the connection record is the atomic switch between
   * credential generations. Never returned in views or exports.
   */
  readonly credentialKeys?: Readonly<Record<string, string>>
  readonly readOnly: boolean
  readonly environment?: string
  readonly color: ConnectionColor
  readonly revision: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface SecretStatus {
  readonly slot: string
  readonly configured: boolean
  readonly source: 'record' | 'env' | 'missing'
  readonly writable: boolean
}

export interface ConnectionView {
  readonly id: ConnectionId
  readonly name: string
  readonly driverId: string
  readonly productId: string
  readonly productLabel?: string
  readonly options: JsonObject
  readonly secretStatus: readonly SecretStatus[]
  readonly readOnly: boolean
  readonly environment?: string
  readonly color: ConnectionColor
  readonly revision: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly driverInstalled: boolean
}

/** Host-owned warm browse session. It never represents a transaction, cursor or task lease. */
export interface ConnectionSessionView {
  readonly connectionId: ConnectionId
  readonly state: 'connected'
  readonly generationId: string
  readonly connectedAt: number
  readonly lastUsedAt: number
  readonly expiresAt: number
  readonly busy: boolean
}

export interface ConnectionSaveInput {
  readonly id?: ConnectionId
  /** Required when editing an existing connection; protects the whole record and credential transition. */
  readonly expectedRevision?: number
  readonly name: string
  readonly driverId: string
  readonly productId: string
  readonly options: JsonObject
  readonly readOnly: boolean
  readonly environment?: string
  readonly color?: ConnectionColor
  /** Plain values are accepted only by this dedicated save call and immediately sent to credentials. */
  readonly secrets?: Readonly<Record<string, string>>
  readonly clearSecrets?: readonly string[]
  readonly secretBindings?: Readonly<Record<string, SecretBinding>>
}

export interface ConnectionTestInput {
  readonly id?: ConnectionId
  readonly driverId: string
  readonly productId: string
  readonly options: JsonObject
  readonly secrets?: Readonly<Record<string, string>>
  readonly readOnly?: boolean
}

export interface ConnectionTestResult {
  readonly serverVersion: string
  readonly effective: Omit<EffectiveCapabilities, 'driverId' | 'productId' | 'productLabel' | 'driverVersion'>
  readonly probeMs: number
}

export interface DriverProductView {
  readonly manifest: DriverManifest['products'][number]
}
/** Where a `node-pack` came from: the directory the user imported and the digest of its snapshot. */
export interface NodePackSource {
  readonly kind: 'node-pack'
  /** Absolute directory the pack was imported from. */
  readonly path: string
  /** SHA-256 of the immutable content snapshot registered for this pack. */
  readonly digest: string
}
/** One trusted JAR of a JDBC pack: the path the user chose plus the digest of the bytes that were inspected. */
export interface JdbcJarRef {
  readonly path: string
  readonly digest: string
  readonly size: number
  /** File name of the JAR (`ojdbc11-23.5.0.jar`); what the settings table shows when the path is too long. */
  readonly name: string
}
/** Where a JDBC pack came from: the trusted snapshot of each JAR and the driver class it loads. */
export interface JdbcPackSource {
  readonly kind: 'jdbc'
  readonly jars: readonly JdbcJarRef[]
  /** SHA-256 over the sorted JAR digests: identifies the exact bytes the pack runs. */
  readonly digest: string
  readonly driverClass: string
}
/** Where a DriverPack came from; absent for the packs the Host itself mounts. */
export type DriverPackSource = NodePackSource | JdbcPackSource
export interface DriverPackView {
  readonly id: string
  readonly version: string
  readonly label: DriverManifest['label']
  readonly products: readonly DriverProductView[]
  readonly source?: DriverPackSource
}
export interface DriverCatalogView {
  readonly packs: readonly DriverPackView[]
  readonly apiVersion: 3
}
/** Read-only preflight of an external `node-pack`: parses its pure JSON manifest, validates it and computes its content digest without importing code. */
export interface InspectExternalDriverRequest { readonly path: string }
/** One-time, short-lived approval bound to a canonical path and content digest. Loading also requires this ticket. */
export interface ExternalDriverCandidateView {
  readonly ticket: string
  readonly path: string
  readonly driverId: string
  readonly version: string
  readonly label: DriverManifest['label']
  readonly contentDigest: string
  readonly expiresAt: number
}
/** Imports the inspected `node-pack` only when the one-time ticket still matches its canonical path and unchanged content digest. */
export interface LoadExternalDriverRequest { readonly path: string; readonly ticket: string }
/** Unregisters a pack that was loaded through `loadExternalDriver`; its open sessions are evicted first. */
export interface UnloadExternalDriverRequest { readonly driverId: string }

/* -------------------------------- JDBC drivers -------------------------------- */

/** What the Host found when it looked for a Java runtime (design: docs/JDBC驱动接入设计 §4.1). */
export interface JavaRuntimeView {
  readonly source: 'setting' | 'driver-override' | 'JAVA_HOME' | 'PATH' | 'common-dir' | 'none'
  readonly javaHome?: string
  readonly version?: string
  readonly vendor?: string
  readonly ok: boolean
  readonly problem?: 'not-found' | 'too-old' | 'no-java-binary'
}
/** The global 「Java 运行时」 settings; a single driver may override the directory through `javaHome`. */
export interface JavaSettings {
  readonly mode: 'auto' | 'manual'
  readonly javaHome?: string
  readonly maxHeapMb: number
  readonly idleMinutes: number
}
/** One configured JDBC driver = one `driverId` in the catalog; connections reference it like any pack. */
export interface JdbcDriverConfig {
  /** Stable id; also the `driverId` (`jdbc-postgresql-42-7-4`). */
  readonly id: string
  /** Database type: a built-in family id (`postgresql`) or a custom one (`custom-dm8`). */
  readonly familyId: string
  /** Display name of a custom database; built-in families take theirs from the preset. */
  readonly familyLabel?: DriverManifest['label']
  /** The preset whose catalog / planner / session knowledge the connections reuse (the compatibility mode). */
  readonly presetId: string
  readonly driverClass: string
  readonly driverVersion: string
  /** The JAR's Implementation-Title (`pgjdbc`, `Connector/J`); shown before the version. */
  readonly driverTitle: string
  readonly jars: readonly JdbcJarRef[]
  readonly urlTemplate: string
  readonly defaultPort?: number
  /** Connection properties, each inside the preset's allowlist. */
  readonly properties: Readonly<Record<string, string>>
  /** Overrides the global Java runtime for this driver; such a driver gets its own JVM. */
  readonly javaHome?: string
  readonly jvmOptions: readonly string[]
  readonly enabled: boolean
  readonly createdAt: number
}
/** The persisted JDBC settings: `controlState.drivers`. */
export interface JdbcDriversState {
  readonly schemaVersion: 1
  readonly java: JavaSettings
  readonly jdbc: readonly JdbcDriverConfig[]
}
/** One database type the 驱动 dialog lists: a built-in product (native driver plus optional JDBC) or a custom one. */
export interface JdbcFamilyView {
  readonly id: string
  readonly label: DriverManifest['label']
  readonly builtIn: boolean
  readonly presetId: string
  readonly badge?: { readonly code: string; readonly color: string }
  readonly urlTemplate: string
  readonly defaultPort?: number
  readonly driverClasses: readonly string[]
  readonly propertyAllowlist: readonly string[]
  readonly propertyDefaults: Readonly<Record<string, string>>
}
/** A compatibility mode for custom databases: how deep the JDBC connection goes (design §2.2). */
export interface JdbcCompatModeView {
  readonly id: string
  readonly label: DriverManifest['label']
  readonly hint: DriverManifest['label']
  readonly urlTemplate: string
  readonly defaultPort?: number
  readonly propertyAllowlist: readonly string[]
  readonly propertyDefaults: Readonly<Record<string, string>>
}
/** What a read-only JAR inspection reports: the ServiceLoader entries and the implementation version. */
export interface JdbcJarCandidate {
  readonly driverClass: string
  readonly driverVersion: string
  readonly title: string
  readonly classes: readonly string[]
}
/**
 * `ready` once the pack is registered; `needs-confirm` when a JAR changed since it was trusted (not
 * registered until re-inspected); `java-missing` / `unavailable` when nothing can start it yet.
 */
export type JdbcDriverStatus = 'ready' | 'needs-confirm' | 'java-missing' | 'disabled' | 'unavailable'
export interface JdbcDriverView extends JdbcDriverConfig {
  readonly status: JdbcDriverStatus
}
/** One JVM process = one driver group (design §4.4): the drivers sharing it, its state and footprint. */
export interface JvmProcessView {
  readonly key: string
  readonly driverIds: readonly string[]
  readonly state: 'running' | 'starting' | 'idle'
  readonly pid?: number
  readonly rssMb?: number
}
export interface JdbcSettingsView {
  /** False when the `driver-jdbc` bundle is not installed: families are then empty and nothing can be saved. */
  readonly providerInstalled: boolean
  readonly families: readonly JdbcFamilyView[]
  readonly compatModes: readonly JdbcCompatModeView[]
  readonly drivers: readonly JdbcDriverView[]
  readonly java: JavaRuntimeView
  readonly javaSettings: JavaSettings
  readonly jvms: readonly JvmProcessView[]
}
/** Read-only preflight: reads the JAR entries (ServiceLoader files, manifest) without loading any class. */
export interface InspectJdbcDriverRequest { readonly jars: readonly string[]; readonly presetId: string }
/** Loads the inspected JARs in a throwaway JVM after the owner's trust decision; the ticket must match them. */
export interface TestJdbcDriverRequest { readonly input: JdbcDriverInput; readonly ticket: string }
export interface JdbcLoadTestView { readonly ok: boolean; readonly url?: string; readonly problem?: string }
/** Detects the Java runtime the given settings resolve to, without saving them (the dialog's 「测试」 button). */
export interface TestJavaRuntimeRequest { readonly settings: JavaSettings }
/** One-time, short-lived approval bound to the inspected JAR digests and driver class; saving needs it. */
export interface JdbcDriverCandidateView {
  readonly ticket: string
  readonly jars: readonly JdbcJarRef[]
  readonly digest: string
  readonly driverClass: string
  readonly driverVersion: string
  readonly driverTitle: string
  readonly classes: readonly string[]
  readonly expiresAt: number
}
/** What the add / edit / new-custom-database forms submit; `jars` must be the inspected references. */
export interface JdbcDriverInput {
  readonly id?: string
  readonly familyId: string
  readonly familyLabel?: DriverManifest['label']
  readonly presetId: string
  readonly driverClass: string
  readonly driverVersion: string
  readonly driverTitle: string
  readonly jars: readonly JdbcJarRef[]
  readonly urlTemplate: string
  readonly defaultPort?: number
  readonly properties: Readonly<Record<string, string>>
  readonly javaHome?: string
  readonly jvmOptions: readonly string[]
}
/** Saves (or re-saves) a driver after the owner's trust decision; the ticket must match the inspected JARs. */
export interface SaveJdbcDriverRequest { readonly input: JdbcDriverInput; readonly ticket: string }
/** Unregisters a JDBC driver and forgets its configuration; its open sessions are evicted first. */
export interface UnloadJdbcDriverRequest { readonly driverId: string }
export interface SetJavaSettingsRequest { readonly settings: JavaSettings }

export interface ConnectionsExport {
  readonly format: 'dsh-data-center/connections'
  readonly version: 3
  readonly exportedAt: number
  readonly connections: readonly ConnectionExportItem[]
}
export interface ConnectionExportItem {
  readonly name: string
  readonly driverId: string
  readonly productId: string
  readonly options: JsonObject
  /** Slots the imported connection needs configured; credentials and Host references never travel. */
  readonly secretSlots: readonly string[]
  readonly readOnly: boolean
  readonly environment?: string
  readonly color: ConnectionColor
}
/** One connection of an import file that was not imported, with the reason the user can act on. */
export interface ConnectionImportSkip {
  readonly index: number
  readonly name: string
  readonly reason: 'driver-missing' | 'product-missing' | 'invalid' | 'duplicate-name'
  readonly detail?: string
}
export interface ConnectionsImportResult {
  readonly imported: readonly ConnectionView[]
  readonly skipped: readonly ConnectionImportSkip[]
}
export interface ConnectionsImportOptions {
  /** Replace an existing connection of the same name (its revision bumps, old generations drain); default skip it. */
  readonly overwrite?: boolean
}

/* -------------------------------- targets -------------------------------- */

export interface TargetRequest {
  readonly connectionId: string
  readonly namespace?: readonly string[]
  readonly expectedRevision?: number
}

export interface TargetScope {
  readonly connectionId: string
  readonly connectionRevision: number
  readonly driverId: string
  readonly productId: string
  readonly driverVersion: string
  readonly namespace: readonly string[]
  readonly access: 'read-write' | 'read-only'
  readonly bindingRole?: 'primary' | 'comparison'
}

export interface TargetSnapshot {
  readonly scope: TargetScope
  readonly generationId: string
  readonly connectionName: string
  readonly environment?: string
  readonly capabilities: EffectiveCapabilities
  readonly catalogEpoch: number
}

/* --------------------------------- query --------------------------------- */

export interface QueryRunRequest {
  readonly target: TargetRequest
  readonly sql: string
  /** An existing managed transaction. Its pinned lease is used; the run never commits it. */
  readonly transactionId?: TransactionId
  readonly maxRows?: number
  readonly fetchSize?: number
  readonly maxMb?: number
  /** UI subscriptions disconnect -> cancel. Tools/tasks can explicitly choose background. */
  readonly cancelOnDetach?: boolean
  /** Stop at the first failed statement (default) or run every statement and report each outcome. */
  readonly stopOnError?: boolean
}

export interface QueryRunOptions {
  readonly maxRows: number
  readonly fetchSize: number
  readonly maxBytes: number
  readonly statementTimeoutMs: number
  readonly runTimeoutMs: number
  readonly cancelGraceMs: number
  readonly cancelOnDetach: boolean
  /** Stop at the first failed statement (default) or record each failure and run the rest. */
  readonly stopOnError?: boolean
}

export type RunState = 'queued' | 'running' | 'stopping' | 'completed' | 'failed' | 'cancelled'

export type RunFailureKind = 'database' | 'permission-denied' | 'cancelled' | 'timeout' | 'busy' | 'stale' | 'policy'
export interface RunFailure {
  readonly code: ErrorCode
  readonly message: string
  readonly kind?: DriverErrorKind
  readonly driverCode?: string
  readonly sqlState?: string
  readonly retryable?: boolean
  /** Structured server facts of a driver failure (constraint, table, column, hint, position). */
  readonly details?: DriverErrorDetails
}

export type TruncatedReason = 'row-limit' | 'byte-limit' | 'total-bytes' | 'statement-limit' | 'not-continuable' | 'projection'
/** A server message with the Host-assigned identity the Client uses for idempotent output. */
export interface ObservedDiagnostic extends Diagnostic { readonly eventId: string }
export type LeaseDisposition = 'released' | 'rolled-back' | 'destroyed' | 'held-for-result-feed'
export type CancelReason = 'user' | 'timeout' | 'target-invalidated' | 'shutdown' | 'client-disconnected'
export type StatementStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped'

export interface StatementSummary {
  readonly index: number
  readonly sql: string
  readonly category: StatementCategory
  readonly risk: RiskLevel
  readonly status: StatementStatus
  /** First result set (kept for single-result consumers); `resultIds` lists every set. */
  readonly resultId?: ResultId
  /** Every result set of the statement in server order. */
  readonly resultIds?: readonly ResultId[]
  readonly affectedRows?: number
  /** Rows actually changed where the product reports it separately from matched rows (MySQL). */
  readonly changedRows?: number
  /** Server command tag of the primary result (`SELECT 3`, `INSERT`, `CREATE TABLE`). */
  readonly commandTag?: string
  /** OUT / INOUT parameters of a `CALL` or anonymous block, by the driver's names. */
  readonly outParams?: Readonly<Record<string, CellValue>>
  /** Server messages raised by the statement (notices, warnings), merged from every result set. */
  readonly diagnostics?: readonly ObservedDiagnostic[]
  /** True when a successful execution ends an open transaction (COMMIT / ROLLBACK, or DDL on a product that commits implicitly). */
  readonly endsTransaction?: boolean
  readonly rowCount?: number
  readonly durationMs?: number
  readonly error?: RunFailure
}

export interface RunEventBase { readonly seq: number; readonly runId: RunId; readonly at: number; readonly traceId: string }
export interface RunQueuedEvent extends RunEventBase { readonly type: 'run/queued' }
export interface RunStartedEvent extends RunEventBase { readonly type: 'run/started'; readonly generationId: string }
export interface StatementStartedEvent extends RunEventBase { readonly type: 'statement/started'; readonly index: number }
export interface ResultCreatedEvent extends RunEventBase { readonly type: 'result/created'; readonly index: number; readonly resultId: ResultId; readonly resultIndex?: number }
export interface StatementCompletedEvent extends RunEventBase {
  readonly type: 'statement/completed'; readonly index: number; readonly status: 'completed'; readonly affectedRows?: number; readonly changedRows?: number
  readonly commandTag?: string
  readonly resultIds?: readonly ResultId[]
  readonly outParams?: Readonly<Record<string, CellValue>>
  readonly diagnostics?: readonly ObservedDiagnostic[]
  readonly rowCount: number; readonly hasMore: boolean; readonly truncated: readonly TruncatedReason[]
}
export interface StatementFailedEvent extends RunEventBase { readonly type: 'statement/failed'; readonly index: number; readonly error: RunFailure }
export interface RunStoppingEvent extends RunEventBase { readonly type: 'run/stopping'; readonly reason: CancelReason }
export interface RunTerminalEvent extends RunEventBase {
  readonly type: 'run/terminal'; readonly state: 'completed' | 'failed' | 'cancelled'; readonly leaseDisposition: LeaseDisposition
  readonly resultIds: readonly ResultId[]; readonly error?: RunFailure; readonly statements: readonly StatementSummary[]
}
export type RunEvent =
  | RunQueuedEvent | RunStartedEvent | StatementStartedEvent | ResultCreatedEvent | StatementCompletedEvent
  | StatementFailedEvent | RunStoppingEvent | RunTerminalEvent

export interface RunStart {
  readonly runId: RunId
  readonly state: 'queued' | 'running'
}
export interface RunSnapshot {
  readonly runId: RunId
  readonly state: RunState
  readonly target: TargetScope
  readonly generationId: string
  /** Structured trace of the invocation that started this run; stamped on every event. */
  readonly traceId: string
  readonly createdAt: number
  readonly startedAt?: number
  readonly finishedAt?: number
  readonly resultIds: readonly ResultId[]
  readonly statements: readonly StatementSummary[]
  readonly terminal?: RunTerminalEvent
  readonly transactionId?: TransactionId
  readonly owner: OwnerRef
  readonly approvalDigest?: string
}
export interface RunStatusView {
  readonly run: RunSnapshot
  readonly events: readonly RunEvent[]
  readonly minSeq: number
  readonly nextSeq: number
  readonly resyncRequired?: boolean
}
export interface RunCancelResult { readonly accepted: boolean; readonly state: RunState }

/* ------------------------------- results --------------------------------- */

export interface ResultSetInfo {
  readonly resultId: ResultId
  readonly runId: RunId
  readonly statementIndex: number
  /** Position of this set among the statement's results (0 for a single-result statement). */
  readonly resultIndex: number
  readonly columns: readonly ColumnMetadata[]
  readonly scope: TargetScope
  readonly generationId: string
  readonly affectedRows?: number
  /** Server command tag of the statement's primary result (`SELECT 3`, `INSERT 0 3`). */
  readonly commandTag?: string
  readonly rowCount: number
  readonly byteCount: number
  readonly hasMore: boolean
  readonly sourceClosed: boolean
  readonly sourceState: 'open' | 'closed' | 'expired' | 'detached'
  readonly truncated: readonly TruncatedReason[]
  readonly createdAt: number
  readonly expiresAt: number
  readonly continuationMode?: 'cursor' | 'offset'
  readonly activeFetch: boolean
}
export interface ResultPage {
  readonly result: ResultSetInfo
  readonly rows: readonly (readonly CellValue[])[]
  readonly offset: number
  /** Server messages raised while fetching this page (notices, warnings). */
  readonly diagnostics?: readonly ObservedDiagnostic[]
  /**
   * Sibling result sets changed by the same `fetchMore` call: a queued set that became active,
   * rows appended while advancing to it, or a set dynamically revealed by `continuation.next()`.
   * Each entry has the same shape as a page and uses its own result id and append offset.
   */
  readonly related?: readonly ResultPage[]
}
export interface ResultPageRequest { readonly resultId: ResultId; readonly offset: number; readonly limit: number }
export interface ResultFetchRequest { readonly resultId: ResultId; readonly count?: number }
export interface ResultReleaseRequest { readonly resultId: ResultId }

/* ----------------------------- transactions ------------------------------ */

export type TransactionState = 'active' | 'settling' | 'disposed' | 'lost'
/** What the server did when asked to commit: `ROLLBACK` when it refused an aborted transaction. */
export type TransactionOutcome = 'COMMIT' | 'ROLLBACK'
export interface TransactionView {
  readonly id: TransactionId
  readonly owner: OwnerRef
  readonly target: TargetScope
  readonly generationId: string
  /** Structured trace of the invocation that began this transaction. */
  readonly traceId: string
  readonly state: TransactionState
  readonly inTransaction: boolean
  readonly statementCount: number
  /**
   * As of the last status read (after BEGIN, after every statement, after a savepoint command): a
   * statement failed and the server now only accepts ROLLBACK (an aborted transaction block). A commit
   * is still sent and the server decides (`outcome`). False when the product has no such state.
   */
  readonly aborted: boolean
  /** Isolation level in effect: what the driver reports after BEGIN, else what was requested. */
  readonly isolation?: IsolationLevel
  readonly readOnly?: boolean
  /** Savepoints still established, oldest first; rolling back to one drops those after it. */
  readonly savepoints: readonly string[]
  readonly busy: boolean
  readonly createdAt: number
  readonly lastUsedAt: number
  readonly idleExpiresAt: number
  readonly error?: RunFailure
  /** Only on the view `commitTransaction` returns: what the server did. */
  readonly outcome?: TransactionOutcome
}
export interface TransactionBeginRequest {
  readonly target: TargetRequest
  readonly label?: string
  /** Must be one of the product's `transaction.managed` limits `isolations`. */
  readonly isolation?: IsolationLevel
  /** Needs limits `readOnlyBegin`. */
  readonly readOnly?: boolean
}
export interface TransactionRef { readonly transactionId: TransactionId }
export interface TransactionSavepointRequest { readonly target: TargetRequest; readonly transactionId: TransactionId; readonly name: string }
export interface TransactionRollbackToRequest { readonly target: TargetRequest; readonly transactionId: TransactionId; readonly name: string }
/** Ordered state changes of every managed transaction, replayable from `afterSeq` like run events. */
export interface TransactionEvent {
  readonly seq: number
  readonly at: number
  readonly traceId: string
  readonly type: 'tx/state'
  readonly transactionId: TransactionId
  readonly state: TransactionState
  /**
   * What caused the state: a user commit/rollback, the idle sweeper, an invalidation or a failure;
   * `implicit-commit` when a statement ended the transaction on its own (DDL on products that
   * commit implicitly), `savepoint` / `rollback-to` for the savepoint commands, `aborted` when the
   * aborted flag changed (see `aborted`).
   */
  readonly action: 'begin' | 'commit' | 'rollback' | 'idle-rollback' | 'implicit-commit' | 'savepoint' | 'rollback-to' | 'aborted' | 'lost'
  /** Server label of a commit (`ROLLBACK` when it refused an aborted transaction). */
  readonly outcome?: TransactionOutcome
  /** The savepoint a `savepoint` / `rollback-to` event names. */
  readonly savepoint?: string
  /** The aborted flag after this change. */
  readonly aborted?: boolean
  readonly error?: RunFailure
}

/* -------------------------------- catalog -------------------------------- */

export interface CatalogListRequest { readonly target: TargetRequest }
export interface CatalogObjectsRequest extends CatalogListRequest {
  readonly namespace?: readonly string[]
  readonly limit?: number
  /** Keep only objects of these manifest `ObjectKind`s (`table`, `view`, `sequence`, `trigger`, `type`, `synonym`, `package`, …); absent lists everything. */
  readonly kinds?: readonly string[]
}
export interface CatalogDescribeRequest extends CatalogListRequest { readonly object: ObjectRef }
export interface CatalogRoutineSourceRequest extends CatalogListRequest { readonly object: ObjectRef }
export interface CatalogSearchRequest extends CatalogListRequest {
  readonly text: string
  readonly namespace?: readonly string[]
  readonly limit?: number
  /** Keep only hits of these manifest `ObjectKind`s; absent searches every kind. */
  readonly kinds?: readonly string[]
}
export interface CatalogList { readonly items: readonly string[] }
export interface CatalogObjects { readonly items: readonly ObjectInfo[]; readonly truncated?: boolean }
export interface CatalogDescription { readonly object: ObjectDescription; readonly ddlAvailable: boolean }
export interface CatalogDdl { readonly ddl: string }
export interface CatalogRoutines { readonly items: readonly RoutineInfo[] }
export interface CatalogSearchHits { readonly items: readonly ObjectInfo[]; readonly maybeMore: boolean }
export interface CatalogSessions { readonly items: readonly ServerSession[] }
/** `mode` defaults to `terminate`; `cancel` stops the running statement only where the product supports it. */
export interface ServerSessionKillRequest extends CatalogListRequest { readonly sessionId: string | number; readonly mode?: 'cancel' | 'terminate' }

/* -------------------------------- explain -------------------------------- */

export interface ExplainRequest {
  readonly target: TargetRequest
  readonly sql: string
  readonly analyze?: boolean
  /** Positional parameter values for placeholders in `sql`; omitted when the statement has none. */
  readonly params?: readonly CellValue[]
  /** Include driver-supported detail (plan output, join buffers, and similar). */
  readonly verbose?: boolean
  readonly buffers?: boolean
  /** False suppresses estimated cost output where the planner supports toggling it. */
  readonly costs?: boolean
  /** Per-request planner deadline; Host's runtime deadline is always also enforced. */
  readonly timeoutMs?: number
}
export interface ExplainResult extends PlanOutcome { readonly analyze: boolean; readonly scope: TargetScope; readonly generationId: string }

/* -------------------------------- editing -------------------------------- */

export interface EditColumnTrait { readonly name: string; readonly logicalType: Column['logicalType']; readonly editable: boolean; readonly generated: boolean; readonly identity: boolean; readonly nullable: boolean }
/**
 * `confirmedKey` is the owner's explicit choice among `rowIdentityCandidates` when the object has no
 * primary key / trusted rowid. Host re-describes the object and rejects an omitted, stale or
 * unqualified key; a client-supplied key can never widen what the database considers unique.
 */
export interface TableEditRequest { readonly target: TargetRequest; readonly object: ObjectRef; readonly operation: EditOperation; readonly confirmedKey?: readonly string[] }
export interface TableEditBatchRequest { readonly target: TargetRequest; readonly object: ObjectRef; readonly operations: readonly EditOperation[]; readonly confirmedKey?: readonly string[] }
export interface TableEditPreview {
  readonly previewId: string
  readonly expiresAt: number
  readonly statements: readonly { readonly sql: string; readonly preview: string; readonly summary: string }[]
  readonly scope: TargetScope
  readonly generationId: string
  readonly digest: string
}
export interface TableEditApplyRequest { readonly previewId: string; readonly digest: string }
export interface TableEditApplyResult { readonly applied: boolean; readonly affectedRows: number; readonly replayed: boolean }

/* ---------------------------- history/preferences ------------------------ */

export type HistoryOutcome = 'completed' | 'failed' | 'cancelled'
export interface HistoryRecord {
  readonly schemaVersion: 2
  readonly id: string
  readonly at: number
  /** Trace of the run invocation whose terminal event produced this history entry; absent for untraced entries. */
  readonly traceId?: string
  readonly connectionId: string
  readonly connectionName: string
  readonly sql: string
  readonly durationMs: number
  readonly outcome: HistoryOutcome
  /** Structured failure (classification, vendor code, SQLSTATE, server facts) for history replay. */
  readonly error?: RunFailure
  readonly truncated?: boolean
}
export interface HistoryListRequest { readonly connectionId?: string; readonly before?: string; readonly limit?: number }
export interface HistoryList { readonly items: readonly HistoryRecord[]; readonly nextBefore?: string }

export interface FormatPreferences { readonly keywordCase: 'upper' | 'lower' | 'preserve'; readonly indent: 2 | 4 | 'tab' }
export interface ResultsPreferences { readonly fetchSize: number; readonly maxRows: number; readonly maxMb: number }
export interface EditorTabRecord {
  readonly id: string
  readonly title: string
  readonly text: string
  readonly targetRef?: TargetRequest
  /** Folder-rooted `/`-separated path of the saved script; set by the first save or when opened from the script tree. */
  readonly scriptPath?: string
  readonly createdAt: number
}
export interface DetailTabRecord {
  readonly id: string
  readonly connectionId: string
  readonly title: string
}
export interface WorkspaceDocument {
  readonly schemaVersion: 1
  readonly tabs: readonly EditorTabRecord[]
  readonly activeTabId: string | null
  readonly detailTabs?: readonly DetailTabRecord[]
  readonly activeDetailId?: string | null
}
export interface WorkspacePreferences {
  readonly schemaVersion: 1
  readonly format: FormatPreferences
  readonly results: ResultsPreferences
  readonly historyEnabled: boolean
  readonly language: 'zh' | 'en'
  readonly layout: Readonly<Record<string, string>>
  /** Absolute folder the script tree lists and Ctrl+S saves into; absent until the user picks one. */
  readonly scriptsFolder?: string
}
export interface PreferencesView {
  readonly workspace: WorkspaceDocument
  readonly preferences: WorkspacePreferences
  readonly runtime: RuntimeLimitsView
}
export interface PreferencesPatch {
  readonly workspace?: WorkspaceDocument
  readonly format?: Partial<FormatPreferences>
  readonly results?: Partial<ResultsPreferences>
  readonly historyEnabled?: boolean
  readonly language?: 'zh' | 'en'
  readonly layout?: Readonly<Record<string, string>>
  /** Picks the scripts folder; `null` clears it. */
  readonly scriptsFolder?: string | null
}

/* --------------------------------- scripts -------------------------------- */

/** One node of the scripts folder tree: folders carry their children, files are the `.sql` entries. */
export interface ScriptNode {
  readonly name: string
  /** Folder-rooted with `/` separators; never absolute. */
  readonly path: string
  readonly kind: 'file' | 'folder'
  readonly children?: readonly ScriptNode[]
}
export interface ScriptTree {
  /** The configured folder; absent (with no entries) when the user has not picked one. */
  readonly folder?: string
  readonly entries: readonly ScriptNode[]
}
export interface ScriptFile {
  /** Folder-rooted with `/` separators. */
  readonly path: string
  readonly name: string
  readonly content: string
}
export type RuntimeSettingValue = boolean | string
/** Strongly typed non-numeric deployment settings, separate from the numeric limit/range table. */
export interface RuntimeSettingsView {
  readonly values: Readonly<Record<string, RuntimeSettingValue>>
  readonly source: 'config'
}
export interface RuntimeLimitsView {
  readonly limits: Readonly<Record<string, number>>
  readonly ranges: Readonly<Record<string, { readonly min: number; readonly max: number; readonly defaultValue: number }>>
  /** Boolean switches / short texts by `group.field`, kept out of the numeric limits and ranges. */
  readonly settings: RuntimeSettingsView
  readonly source: 'config'
}
/**
 * Deployment limit changes keyed by the flat `group.field` names of `RuntimeLimitsView.limits` /
 * `.settings.values` (for example `query.statementTimeoutMs`, `exports.csvFormulaGuard`). The Host
 * validates every key against its declared range, kind and length.
 */
export type RuntimeLimitsPatch = Readonly<Record<string, number | boolean | string>>

/* --------------------------------- policy -------------------------------- */

export type RiskLevel = 'read' | 'write' | 'danger' | 'maintain' | 'unknown'
/**
 * Which Standard-mode capability groups the `database-dba` preset mounts. The DBA persona and the db_* tools
 * are never switched; a group that is off removes its Standard rows from the next composition.
 */
export interface PresetCapabilities {
  /** pwsh / bash. */
  readonly shell: boolean
  /** File read, write, edit, glob and grep. */
  readonly files: boolean
  /** The skill filesystem and the skill tool. */
  readonly skills: boolean
  /** Web search and fetch. */
  readonly web: boolean
  /** Subagents (spawn, fork) and the workflow engine. */
  readonly subagents: boolean
  /** Plan mode. */
  readonly planMode: boolean
  /** Context compaction. */
  readonly compaction: boolean
  /** Goals, background jobs and schedules. */
  readonly automation: boolean
  /** Repository instructions (AGENTS.md and friends) and the time context. */
  readonly agentContext: boolean
  /** ask_user_question and todo_write. */
  readonly interaction: boolean
  /** cordis_inspect, present, the document tool and the plugin manager tools. */
  readonly extras: boolean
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
  /** Standard-mode capabilities the workbench preset mounts; a change applies to the next conversation at once. */
  readonly presetCapabilities: PresetCapabilities
}
export interface AiPolicy extends AiPolicySettings {
  readonly schemaVersion: 1
  readonly revision: number
  readonly updatedAt: number
}

/* ----------------------------- session bindings -------------------------- */

export interface SessionBindingRecord {
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly connectionId: string
  readonly namespace: readonly string[]
  readonly role: 'primary' | 'comparison'
  readonly boundAt: number
}
export interface SessionBindingInput { readonly sessionId: string; readonly connectionId: string; readonly namespace?: readonly string[]; readonly role?: 'primary' | 'comparison' }

/* ---------------------------------- tasks -------------------------------- */

export type OwnerRef =
  | { readonly kind: 'user'; readonly id: string }
  | { readonly kind: 'agent'; readonly id: string; readonly sessionId: string }
  | { readonly kind: 'task'; readonly id: string }
  | { readonly kind: 'tab'; readonly id: string }

export type TaskKind = 'export'
export type TaskState = 'queued' | 'running' | 'stopping' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
export interface TaskArtifact {
  readonly id: ArtifactId
  readonly taskId: TaskId
  readonly kind: 'export'
  readonly filename: string
  readonly mime: string
  readonly bytes: number
  readonly createdAt: number
  readonly expiresAt: number
  readonly state: 'ready'
}
export interface TaskCounters { readonly rows?: number; readonly bytes?: number }
export interface TaskView {
  readonly id: TaskId
  readonly kind: TaskKind
  readonly title: string
  readonly owner: OwnerRef
  readonly scope: TargetScope
  readonly generationId: string
  /** Structured trace of the invocation that created this export task. */
  readonly traceId: string
  readonly createdAt: number
  readonly startedAt?: number
  readonly finishedAt?: number
  readonly state: TaskState
  readonly progress: number
  readonly message: string
  readonly error?: RunFailure
  readonly counters: TaskCounters
  readonly artifacts: readonly TaskArtifact[]
}
/** Task record version 2: a terminal `error` may carry the driver's structured `details`. */
export interface PersistedTaskRecord extends TaskView { readonly schemaVersion: 2 }
export type TaskEvent =
  | { readonly seq: number; readonly taskId: TaskId; readonly at: number; readonly traceId: string; readonly type: 'task/state'; readonly state: TaskState; readonly message: string; readonly progress: number }
  | { readonly seq: number; readonly taskId: TaskId; readonly at: number; readonly traceId: string; readonly type: 'task/log'; readonly level: 'info' | 'warn' | 'error'; readonly text: string; readonly lossy?: boolean }
  | { readonly seq: number; readonly taskId: TaskId; readonly at: number; readonly traceId: string; readonly type: 'task/artifact'; readonly artifact: TaskArtifact }
  | { readonly seq: number; readonly taskId: TaskId; readonly at: number; readonly traceId: string; readonly type: 'task/terminal'; readonly state: Exclude<TaskState, 'queued' | 'running' | 'stopping'>; readonly error?: RunFailure; readonly artifacts: readonly TaskArtifact[] }
export interface TaskStatusView {
  readonly task: TaskView
  readonly events: readonly TaskEvent[]
  readonly nextSeq: number
  readonly minSeq: number
  readonly resyncRequired?: boolean
}
export interface ExportTaskRequest {
  readonly target: TargetRequest
  readonly sql: string
  readonly format: 'csv' | 'jsonl' | 'json' | 'markdown' | 'html' | 'xml' | 'insert'
  readonly filename?: string
  readonly maxRows?: number
  /** INSERT target as typed by the user; required when `format` is `insert`. */
  readonly table?: string
  /** Rows per INSERT statement (1–1000, default 100). */
  readonly rowsPerInsert?: number
}
export interface TaskRequest { readonly taskId: TaskId }
export interface TaskList { readonly tasks: readonly TaskView[] }
export interface TaskArtifactList { readonly items: readonly TaskArtifact[] }
export interface TaskArtifactDeleteRequest { readonly artifactId: ArtifactId }
/** `requester` is set by the Host from the authenticated caller, never sent by the client. */
export interface DownloadArtifactRequest { readonly artifactId: ArtifactId; readonly offset?: number; readonly requester?: OwnerRef }
export interface ArtifactChunk {
  readonly artifact: TaskArtifact
  readonly offset: number
  readonly nextOffset: number
  readonly done: boolean
  readonly base64: string
}
export interface TaskWatchRequest { readonly taskId: TaskId; readonly afterSeq: number }
export interface RunWatchRequest { readonly runId: RunId; readonly afterSeq: number }

/* ------------------------- durable control plane ------------------------- */

export interface SessionBindingSetRecord {
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly revision: number
  readonly updatedAt: number
  readonly bindings: readonly SessionBindingRecord[]
}

export type ControlOutboxEvent =
  | {
      readonly type: 'connection.saved'
      readonly connectionId: string
      readonly revision: number
      /** Record keys that are no longer referenced by the saved aggregate and are safe to GC. */
      readonly obsoleteCredentialKeys: readonly string[]
    }
  | {
      readonly type: 'connection.deleted'
      readonly connectionId: string
      readonly credentialKeys: readonly string[]
    }
  | { readonly type: 'credential.changed'; readonly subject: string; readonly reference: boolean }
  | { readonly type: 'binding.changed'; readonly sessionId: string; readonly revision: number }
  | { readonly type: 'policy.changed'; readonly revision: number }
  | { readonly type: 'catalog.invalidated'; readonly connectionId: string }
  | { readonly type: 'run.terminal'; readonly snapshot: RunSnapshot }
  | { readonly type: 'task.terminal'; readonly task: TaskView }

export interface OutboxRecordBase {
  readonly schemaVersion: 1
  readonly seq: number
  readonly at: number
  readonly attempts: number
  readonly nextAttemptAt?: number
  readonly lastError?: string
}

export interface ControlOutboxRecord extends OutboxRecordBase {
  readonly event: ControlOutboxEvent
}

export type WorkspaceOutboxEvent = {
  readonly type: 'workspace.changed'
  readonly documentRevision?: number
  readonly preferencesRevision?: number
}

export interface WorkspaceOutboxRecord extends OutboxRecordBase {
  readonly event: WorkspaceOutboxEvent
}

export interface ControlStateRecord {
  readonly schemaVersion: 2
  readonly connections: Readonly<Record<string, ConnectionRecord>>
  readonly policy: AiPolicy
  readonly bindings: Readonly<Record<string, SessionBindingSetRecord>>
  /** Durable intent for credentials staged before their connection record commits. */
  readonly credentialIntents: readonly CredentialIntentRecord[]
  /** JDBC driver configurations and the shared Java runtime settings; absent in records written before it existed. */
  readonly drivers: JdbcDriversState
  readonly outbox: readonly ControlOutboxRecord[]
  readonly nextOutboxSeq: number
}

export interface CredentialIntentRecord {
  readonly schemaVersion: 1
  readonly id: string
  readonly connectionId: string
  readonly keys: readonly string[]
  readonly createdAt: number
}

export interface WorkspaceAggregateRecord<T> {
  readonly schemaVersion: 1
  readonly revision: number
  readonly updatedAt: number
  readonly value: T
}

export interface WorkspaceStateRecord {
  readonly schemaVersion: 2
  readonly document: WorkspaceAggregateRecord<WorkspaceDocument>
  readonly preferences: WorkspaceAggregateRecord<WorkspacePreferences>
  readonly outbox: readonly WorkspaceOutboxRecord[]
  readonly nextOutboxSeq: number
}

/* --------------------------- control invalidation ------------------------ */

export type ControlInvalidationKind = 'connection' | 'credential' | 'binding' | 'policy' | 'catalog' | 'workspace' | 'run' | 'task'

/**
 * One delivered control-plane side effect, replayable from the Host's invalidation journal.
 * `id` carries the affected entity (connection id, session id, task id, …) when there is one.
 */
export interface ControlInvalidationEvent {
  readonly seq: number
  readonly at: number
  readonly kind: ControlInvalidationKind
  readonly id?: string
  readonly revision?: number
  /** Originating trace when the side effect came from a traced invocation. */
  readonly traceId?: string
}

/* ------------------------------- observability --------------------------- */

export interface MetricsSnapshot {
  readonly at: number
  readonly openSessions: number
  readonly busySessions: number
  readonly idleSessions: number
  /** Sessions whose driver never confirmed close; abandoned, counted until shutdown releases them. */
  readonly zombieSessions: number
  readonly activeRuns: number
  readonly queuedRuns: number
  readonly resultSources: number
  readonly activeTransactions: number
  readonly taskQueue: number
  readonly generations: readonly { readonly id: string; readonly connectionId: string; readonly state: string; readonly leases: number }[]
  readonly counters: Readonly<Record<string, number>>
}
export interface DiagnosticsView {
  readonly metrics: MetricsSnapshot
  readonly config: RuntimeLimitsView
  readonly drivers: DriverCatalogView
  readonly version: string
}

/* -------------------------------- bootstrap ------------------------------ */

export interface BootstrapView {
  readonly version: string
  readonly connections: readonly ConnectionView[]
  readonly drivers: DriverCatalogView
  readonly preferences: PreferencesView
  readonly policy: AiPolicy
  readonly diagnostics: DiagnosticsView
}

export interface EmptyRequest {}
export type { JsonObject as JsonObjectType }
