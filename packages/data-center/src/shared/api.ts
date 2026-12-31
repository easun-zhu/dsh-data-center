/**
 * SINGLE SOURCE OF TRUTH for the database Remote API.
 *
 * Host controller methods, parameter validation, result validation, Client descriptors, Client
 * method signatures and the error-code list are generated from this file by
 * `scripts/generate-api.mjs`. Do not hand-edit files under `generated/`.
 */
import { z } from 'zod'
import * as s from './schemas.ts'
import type * as T from './types.ts'
import type { EffectiveCapabilities, RoutineSource } from '@dsh-data-center/driver-sdk/wire'

export const API_VERSION = 1
export const REMOTE_NAMESPACE = 'database'
export const REMOTE_PACKAGE = 'dsh-data-center'

export { ERROR_CODES, type ErrorCode } from './error-codes.ts'

/**
 * Strongly typed function signatures. Implementations live in feature application services;
 * generated Controller and Client API are checked against this map at compile time.
 */
export interface ApiFunctions {
  bootstrap(): Promise<T.BootstrapView>
  listDrivers(): Promise<T.DriverCatalogView>
  /**
    * Read-only preflight of an external `node-pack`: validates its pure JSON manifest and returns a
    * short-lived one-time ticket bound to the canonical path and content digest. No pack code runs.
    */
  inspectExternalDriver(req: T.InspectExternalDriverRequest): Promise<T.ExternalDriverCandidateView>
  /**
    * Imports the inspected pack after the owner's trust decision. The ticket must match the canonical
    * path and unchanged digest; its module-level code runs on import and it is validated/registered.
    */
  loadExternalDriver(req: T.LoadExternalDriverRequest): Promise<T.DriverCatalogView>
  /** Unregisters a pack loaded through `loadExternalDriver`, evicting its sessions first. */
  unloadExternalDriver(req: T.UnloadExternalDriverRequest): Promise<T.DriverCatalogView>
  /** The 驱动 dialog's JDBC groups: database families, configured drivers, the Java runtime and the running JVMs. */
  jdbcSettings(): Promise<T.JdbcSettingsView>
  /**
   * Read-only preflight of JDBC JARs: reads their ServiceLoader entries and manifest, never loads a
   * class, and returns a one-time ticket bound to the JAR digests and driver class.
   */
  inspectJdbcDriver(req: T.InspectJdbcDriverRequest): Promise<T.JdbcDriverCandidateView>
  /** Loads the inspected JARs in a throwaway JVM after the owner's trust decision; nothing is registered. */
  testJdbcDriver(req: T.TestJdbcDriverRequest): Promise<T.JdbcLoadTestView>
  /** Detects the Java runtime the given settings resolve to, without saving them. */
  testJavaRuntime(req: T.TestJavaRuntimeRequest): Promise<T.JavaRuntimeView>
  /** Saves a JDBC driver after the owner's trust decision; the ticket must match the inspected JARs. */
  saveJdbcDriver(req: T.SaveJdbcDriverRequest): Promise<T.JdbcSettingsView>
  /** Unregisters a JDBC driver and forgets its configuration, evicting its sessions first. */
  unloadJdbcDriver(req: T.UnloadJdbcDriverRequest): Promise<T.JdbcSettingsView>
  /** The global 「Java 运行时」 settings (directory mode, heap cap, idle exit). */
  setJavaSettings(req: T.SetJavaSettingsRequest): Promise<T.JdbcSettingsView>
  listConnections(): Promise<readonly T.ConnectionView[]>
  listConnectionSessions(): Promise<readonly T.ConnectionSessionView[]>
  connectConnection(connectionId: T.ConnectionRecord['id'], expectedRevision: number | undefined): Promise<T.ConnectionSessionView>
  disconnectConnection(connectionId: T.ConnectionRecord['id']): Promise<void>
  saveConnection(input: T.ConnectionSaveInput): Promise<T.ConnectionView>
  deleteConnection(connectionId: T.ConnectionRecord['id'], expectedRevision: number): Promise<void>
  testConnection(input: T.ConnectionTestInput): Promise<T.ConnectionTestResult>
  exportConnections(): Promise<T.ConnectionsExport>
  /** `overwrite` replaces an existing connection with the same name (bumping its revision); otherwise duplicates are skipped. */
  importConnections(file: T.ConnectionsExport, options: T.ConnectionsImportOptions | undefined): Promise<T.ConnectionsImportResult>
  getCapabilities(target: T.TargetRequest): Promise<EffectiveCapabilities>
  getTargetSnapshot(target: T.TargetRequest): Promise<T.TargetSnapshot>

  listNamespaces(req: T.CatalogListRequest): Promise<T.CatalogList>
  listObjects(req: T.CatalogObjectsRequest): Promise<T.CatalogObjects>
  describeObject(req: T.CatalogDescribeRequest): Promise<T.CatalogDescription>
  getDdl(req: T.CatalogDescribeRequest): Promise<T.CatalogDdl>
  listRoutines(req: T.CatalogListRequest): Promise<T.CatalogRoutines>
  getRoutineSource(req: T.CatalogRoutineSourceRequest): Promise<RoutineSource>
  searchObjects(req: T.CatalogSearchRequest): Promise<T.CatalogSearchHits>
  listServerSessions(req: T.CatalogListRequest): Promise<T.CatalogSessions>
  killServerSession(req: T.ServerSessionKillRequest): Promise<void>

  startRun(req: T.QueryRunRequest): Promise<T.RunStart>
  watchRun(runId: T.RunWatchRequest['runId'], afterSeq: number, signal: AbortSignal): AsyncIterable<T.RunEvent>
  runStatus(runId: T.RunWatchRequest['runId'], afterSeq: number): Promise<T.RunStatusView>
  cancelRun(runId: T.RunWatchRequest['runId']): Promise<T.RunCancelResult>
  resultPage(req: T.ResultPageRequest): Promise<T.ResultPage>
  fetchMore(req: T.ResultFetchRequest): Promise<T.ResultPage>
  releaseResult(req: T.ResultReleaseRequest): Promise<void>
  releaseRunResults(runId: T.RunWatchRequest['runId']): Promise<void>

  beginTransaction(req: T.TransactionBeginRequest): Promise<T.TransactionView>
  /** Establishes a savepoint inside the open transaction (limits `savepoints`). */
  savepointTransaction(req: T.TransactionSavepointRequest): Promise<T.TransactionView>
  /** Rolls the transaction back to a named savepoint; savepoints after it are dropped. */
  rollbackToSavepoint(req: T.TransactionRollbackToRequest): Promise<T.TransactionView>
  commitTransaction(ref: T.TransactionRef): Promise<T.TransactionView>
  rollbackTransaction(ref: T.TransactionRef): Promise<T.TransactionView>
  listTransactions(): Promise<readonly T.TransactionView[]>
  /** Ordered transaction state changes (settled, lost, idle-rolled-back, disposed), replayable from `afterSeq`. */
  watchTransactions(afterSeq: number, signal: AbortSignal): AsyncIterable<T.TransactionEvent>
  /** Delivered control-plane side effects (connection/credential/catalog/task/...), replayable from afterSeq. */
  watchControl(afterSeq: number, signal: AbortSignal): AsyncIterable<T.ControlInvalidationEvent>
  explain(req: T.ExplainRequest): Promise<T.ExplainResult>
  previewEdit(req: T.TableEditRequest): Promise<T.TableEditPreview>
  previewEditBatch(req: T.TableEditBatchRequest): Promise<T.TableEditPreview>
  applyEdit(req: T.TableEditApplyRequest): Promise<T.TableEditApplyResult>
  /** Resolves a single-table SELECT result to an editable base table, or explains why it stays read-only. */
  resolveResultEdit(req: T.ResultEditResolveRequest): Promise<T.ResultEditBinding>

  getPreferences(): Promise<T.PreferencesView>
  savePreferences(patch: T.PreferencesPatch): Promise<T.PreferencesView>
  /**
   * Persists deployment limits (`group.field` → value) into the profile patch through the DSH
   * config editor and answers with the limits now in effect; the runtime field is volatile, so
   * the change applies at the next operation boundary without remounting the plugin.
   */
  updateRuntimeLimits(patch: T.RuntimeLimitsPatch): Promise<T.RuntimeLimitsView>
  listHistory(req: T.HistoryListRequest): Promise<T.HistoryList>
  deleteHistory(id: T.HistoryRecord['id']): Promise<void>
  clearHistory(): Promise<void>
  /** Lists the `.sql` files under the configured scripts folder; no entries when no folder is set. */
  listScripts(): Promise<T.ScriptTree>
  readScript(path: string): Promise<T.ScriptFile>
  /** Writes one `.sql` file inside the scripts folder (missing parent folders are created); `path` is folder-rooted. */
  writeScript(path: string, content: string): Promise<T.ScriptFile>
  aiPolicy(): Promise<T.AiPolicy>
  updateAiPolicy(patch: Partial<T.AiPolicySettings>, expectedRevision: number): Promise<T.AiPolicy>

  listSessionBindings(sessionId: string): Promise<readonly T.SessionBindingRecord[]>
  bindSession(input: T.SessionBindingInput): Promise<T.SessionBindingRecord>
  removeSessionBinding(sessionId: string, connectionId: string): Promise<void>

  startExport(req: T.ExportTaskRequest): Promise<T.TaskView>
  listTasks(): Promise<T.TaskList>
  getTask(req: T.TaskRequest): Promise<T.TaskStatusView>
  watchTask(req: T.TaskWatchRequest, signal: AbortSignal): AsyncIterable<T.TaskEvent>
  cancelTask(req: T.TaskRequest): Promise<T.TaskView>
  listTaskArtifacts(req: T.TaskRequest): Promise<T.TaskArtifactList>
  deleteArtifact(req: T.TaskArtifactDeleteRequest): Promise<void>
  downloadArtifact(req: T.DownloadArtifactRequest, signal: AbortSignal): AsyncIterable<T.ArtifactChunk>

  diagnostics(): Promise<T.DiagnosticsView>
}

export interface RouteParameter {
  readonly name: string
  readonly schema: z.ZodType
}
export interface RouteSpec {
  readonly key: keyof ApiFunctions
  readonly method: string
  readonly stream?: true
  /**
   * Audited actions: the Remote layer records actor, outcome, duration and error kind for these
   * routes around the handler call, so no security-relevant call can forget its audit entry.
   */
  readonly audit?: string
  /** Serializable parameters in call order; the injected trailing signal is not listed. */
  readonly params: readonly RouteParameter[]
  /** Unary result schema, or stream item schema when stream is true. */
  readonly result: z.ZodType
}

// Keep helper identifiers distinct from Remote parameter names. The Host gateway derives SRC
// parameter names from the bundled method source, and esbuild renames colliding identifiers
// (for example a parameter named `afterSeq` beside this helper).
const idSchema = () => z.string().min(1)
const afterSeqSchema = () => z.number().int().nonnegative()

/**
 * Positional wire names mirror the parameter names of `ApiFunctions` exactly. A missing/extra
 * parameter is rejected by generated code; secrets never have dedicated read routes.
 */
export const ROUTES = [
  { key: 'bootstrap', method: 'bootstrap', params: [], result: s.bootstrapViewSchema },
  { key: 'listDrivers', method: 'listDrivers', params: [], result: s.driverCatalogViewSchema },
  { key: 'inspectExternalDriver', method: 'inspectExternalDriver', audit: 'driver.inspect', params: [{ name: 'req', schema: s.inspectExternalDriverRequestSchema }], result: s.externalDriverCandidateViewSchema },
  { key: 'loadExternalDriver', method: 'loadExternalDriver', audit: 'driver.load', params: [{ name: 'req', schema: s.loadExternalDriverRequestSchema }], result: s.driverCatalogViewSchema },
  { key: 'unloadExternalDriver', method: 'unloadExternalDriver', audit: 'driver.unload', params: [{ name: 'req', schema: s.unloadExternalDriverRequestSchema }], result: s.driverCatalogViewSchema },
  { key: 'jdbcSettings', method: 'jdbcSettings', params: [], result: s.jdbcSettingsViewSchema },
  { key: 'inspectJdbcDriver', method: 'inspectJdbcDriver', audit: 'driver.inspect', params: [{ name: 'req', schema: s.inspectJdbcDriverRequestSchema }], result: s.jdbcDriverCandidateViewSchema },
  { key: 'testJdbcDriver', method: 'testJdbcDriver', audit: 'driver.load', params: [{ name: 'req', schema: s.testJdbcDriverRequestSchema }], result: s.jdbcLoadTestViewSchema },
  { key: 'testJavaRuntime', method: 'testJavaRuntime', params: [{ name: 'req', schema: s.testJavaRuntimeRequestSchema }], result: s.javaRuntimeViewSchema },
  { key: 'saveJdbcDriver', method: 'saveJdbcDriver', audit: 'driver.load', params: [{ name: 'req', schema: s.saveJdbcDriverRequestSchema }], result: s.jdbcSettingsViewSchema },
  { key: 'unloadJdbcDriver', method: 'unloadJdbcDriver', audit: 'driver.unload', params: [{ name: 'req', schema: s.unloadJdbcDriverRequestSchema }], result: s.jdbcSettingsViewSchema },
  { key: 'setJavaSettings', method: 'setJavaSettings', audit: 'config.update', params: [{ name: 'req', schema: s.setJavaSettingsRequestSchema }], result: s.jdbcSettingsViewSchema },
  { key: 'listConnections', method: 'listConnections', params: [], result: z.array(s.connectionViewSchema) },
  { key: 'listConnectionSessions', method: 'listConnectionSessions', params: [], result: z.array(s.connectionSessionViewSchema) },
  { key: 'connectConnection', method: 'connectConnection', params: [{ name: 'connectionId', schema: idSchema() }, { name: 'expectedRevision', schema: z.number().int().nonnegative().optional() }], result: s.connectionSessionViewSchema },
  { key: 'disconnectConnection', method: 'disconnectConnection', params: [{ name: 'connectionId', schema: idSchema() }], result: z.undefined() },
  { key: 'saveConnection', method: 'saveConnection', audit: 'connection.save', params: [{ name: 'input', schema: s.connectionSaveInputSchema }], result: s.connectionViewSchema },
  { key: 'deleteConnection', method: 'deleteConnection', audit: 'connection.delete', params: [{ name: 'connectionId', schema: idSchema() }, { name: 'expectedRevision', schema: z.number().int().nonnegative() }], result: z.undefined() },
  { key: 'testConnection', method: 'testConnection', audit: 'connection.test', params: [{ name: 'input', schema: s.connectionTestInputSchema }], result: s.connectionTestResultSchema },
  { key: 'exportConnections', method: 'exportConnections', audit: 'connection.export', params: [], result: s.connectionsExportSchema },
  { key: 'importConnections', method: 'importConnections', audit: 'connection.import', params: [{ name: 'file', schema: s.connectionsExportSchema }, { name: 'options', schema: s.connectionsImportOptionsSchema.optional() }], result: s.connectionsImportResultSchema },
  { key: 'getCapabilities', method: 'getCapabilities', params: [{ name: 'target', schema: s.targetRequestSchema }], result: s.effectiveCapabilitiesSchema },
  { key: 'getTargetSnapshot', method: 'getTargetSnapshot', params: [{ name: 'target', schema: s.targetRequestSchema }], result: s.targetSnapshotSchema },

  { key: 'listNamespaces', method: 'listNamespaces', params: [{ name: 'req', schema: s.catalogListRequestSchema }], result: s.catalogListSchema },
  { key: 'listObjects', method: 'listObjects', params: [{ name: 'req', schema: s.catalogObjectsRequestSchema }], result: s.catalogObjectsSchema },
  { key: 'describeObject', method: 'describeObject', params: [{ name: 'req', schema: s.catalogDescribeRequestSchema }], result: s.catalogDescriptionSchema },
  { key: 'getDdl', method: 'getDdl', params: [{ name: 'req', schema: s.catalogDescribeRequestSchema }], result: s.catalogDdlSchema },
  { key: 'listRoutines', method: 'listRoutines', params: [{ name: 'req', schema: s.catalogListRequestSchema }], result: s.catalogRoutinesSchema },
  { key: 'getRoutineSource', method: 'getRoutineSource', params: [{ name: 'req', schema: s.catalogRoutineSourceRequestSchema }], result: s.routineSourceSchema },
  { key: 'searchObjects', method: 'searchObjects', params: [{ name: 'req', schema: s.catalogSearchRequestSchema }], result: s.catalogSearchHitsSchema },
  { key: 'listServerSessions', method: 'listServerSessions', params: [{ name: 'req', schema: s.catalogListRequestSchema }], result: s.catalogSessionsSchema },
  { key: 'killServerSession', method: 'killServerSession', audit: 'session.kill', params: [{ name: 'req', schema: s.serverSessionKillRequestSchema }], result: z.undefined() },

  { key: 'startRun', method: 'startRun', params: [{ name: 'req', schema: s.queryRunRequestSchema }], result: s.runStartSchema },
  { key: 'watchRun', method: 'watchRun', stream: true, params: [{ name: 'runId', schema: idSchema() }, { name: 'afterSeq', schema: afterSeqSchema() }], result: s.runEventSchema },
  { key: 'runStatus', method: 'runStatus', params: [{ name: 'runId', schema: idSchema() }, { name: 'afterSeq', schema: afterSeqSchema() }], result: s.runStatusViewSchema },
  { key: 'cancelRun', method: 'cancelRun', params: [{ name: 'runId', schema: idSchema() }], result: s.runCancelResultSchema },
  { key: 'resultPage', method: 'resultPage', params: [{ name: 'req', schema: s.resultPageRequestSchema }], result: s.resultPageSchema },
  { key: 'fetchMore', method: 'fetchMore', params: [{ name: 'req', schema: s.resultFetchRequestSchema }], result: s.resultPageSchema },
  { key: 'releaseResult', method: 'releaseResult', params: [{ name: 'req', schema: s.resultReleaseRequestSchema }], result: z.undefined() },
  { key: 'releaseRunResults', method: 'releaseRunResults', params: [{ name: 'runId', schema: idSchema() }], result: z.undefined() },

  { key: 'beginTransaction', method: 'beginTransaction', params: [{ name: 'req', schema: s.transactionBeginRequestSchema }], result: s.transactionViewSchema },
  { key: 'savepointTransaction', method: 'savepointTransaction', audit: 'transaction.savepoint', params: [{ name: 'req', schema: s.transactionSavepointRequestSchema }], result: s.transactionViewSchema },
  { key: 'rollbackToSavepoint', method: 'rollbackToSavepoint', audit: 'transaction.rollback-to', params: [{ name: 'req', schema: s.transactionRollbackToRequestSchema }], result: s.transactionViewSchema },
  { key: 'commitTransaction', method: 'commitTransaction', audit: 'transaction.commit', params: [{ name: 'ref', schema: s.transactionRefSchema }], result: s.transactionViewSchema },
  { key: 'rollbackTransaction', method: 'rollbackTransaction', audit: 'transaction.rollback', params: [{ name: 'ref', schema: s.transactionRefSchema }], result: s.transactionViewSchema },
  { key: 'listTransactions', method: 'listTransactions', params: [], result: z.array(s.transactionViewSchema) },
  { key: 'watchTransactions', method: 'watchTransactions', stream: true, params: [{ name: 'afterSeq', schema: afterSeqSchema() }], result: s.transactionEventSchema },
  { key: 'watchControl', method: 'watchControl', stream: true, params: [{ name: 'afterSeq', schema: afterSeqSchema() }], result: s.controlInvalidationEventSchema },
  { key: 'explain', method: 'explain', audit: 'explain', params: [{ name: 'req', schema: s.explainRequestSchema }], result: s.explainResultSchema },
  { key: 'previewEdit', method: 'previewEdit', params: [{ name: 'req', schema: s.tableEditRequestSchema }], result: s.tableEditPreviewSchema },
  { key: 'previewEditBatch', method: 'previewEditBatch', params: [{ name: 'req', schema: s.tableEditBatchRequestSchema }], result: s.tableEditPreviewSchema },
  { key: 'applyEdit', method: 'applyEdit', audit: 'edit.apply', params: [{ name: 'req', schema: s.tableEditApplyRequestSchema }], result: s.tableEditApplyResultSchema },
  { key: 'resolveResultEdit', method: 'resolveResultEdit', params: [{ name: 'req', schema: s.resultEditResolveRequestSchema }], result: s.resultEditBindingSchema },

  { key: 'getPreferences', method: 'getPreferences', params: [], result: s.preferencesViewSchema },
  { key: 'savePreferences', method: 'savePreferences', params: [{ name: 'patch', schema: s.preferencesPatchSchema }], result: s.preferencesViewSchema },
  { key: 'updateRuntimeLimits', method: 'updateRuntimeLimits', audit: 'config.update', params: [{ name: 'patch', schema: s.runtimeLimitsPatchSchema }], result: s.runtimeLimitsViewSchema },
  { key: 'listHistory', method: 'listHistory', params: [{ name: 'req', schema: s.historyListRequestSchema }], result: s.historyListSchema },
  { key: 'deleteHistory', method: 'deleteHistory', params: [{ name: 'id', schema: idSchema() }], result: z.undefined() },
  { key: 'clearHistory', method: 'clearHistory', params: [], result: z.undefined() },
  { key: 'listScripts', method: 'listScripts', params: [], result: s.scriptTreeSchema },
  { key: 'readScript', method: 'readScript', params: [{ name: 'path', schema: idSchema() }], result: s.scriptFileSchema },
  { key: 'writeScript', method: 'writeScript', audit: 'script.write', params: [{ name: 'path', schema: idSchema() }, { name: 'content', schema: z.string().max(2_000_000) }], result: s.scriptFileSchema },
  { key: 'aiPolicy', method: 'aiPolicy', params: [], result: s.aiPolicySchema },
  { key: 'updateAiPolicy', method: 'updateAiPolicy', audit: 'policy.update', params: [{ name: 'patch', schema: s.aiPolicyPatchSchema }, { name: 'expectedRevision', schema: z.number().int().nonnegative() }], result: s.aiPolicySchema },

  { key: 'listSessionBindings', method: 'listSessionBindings', params: [{ name: 'sessionId', schema: idSchema() }], result: z.array(s.sessionBindingRecordSchema) },
  { key: 'bindSession', method: 'bindSession', audit: 'binding.bind', params: [{ name: 'input', schema: s.sessionBindingInputSchema }], result: s.sessionBindingRecordSchema },
  { key: 'removeSessionBinding', method: 'removeSessionBinding', audit: 'binding.remove', params: [{ name: 'sessionId', schema: idSchema() }, { name: 'connectionId', schema: idSchema() }], result: z.undefined() },

  { key: 'startExport', method: 'startExport', audit: 'task.export.start', params: [{ name: 'req', schema: s.exportTaskRequestSchema }], result: s.taskViewSchema },
  { key: 'listTasks', method: 'listTasks', params: [], result: s.taskListSchema },
  { key: 'getTask', method: 'getTask', params: [{ name: 'req', schema: s.taskRequestSchema }], result: s.taskStatusViewSchema },
  { key: 'watchTask', method: 'watchTask', stream: true, params: [{ name: 'req', schema: s.taskWatchRequestSchema }], result: s.taskEventSchema },
  { key: 'cancelTask', method: 'cancelTask', audit: 'task.cancel', params: [{ name: 'req', schema: s.taskRequestSchema }], result: s.taskViewSchema },
  { key: 'listTaskArtifacts', method: 'listTaskArtifacts', params: [{ name: 'req', schema: s.taskRequestSchema }], result: s.taskArtifactListSchema },
  { key: 'deleteArtifact', method: 'deleteArtifact', audit: 'artifact.delete', params: [{ name: 'req', schema: s.taskArtifactDeleteRequestSchema }], result: z.undefined() },
  { key: 'downloadArtifact', method: 'downloadArtifact', audit: 'artifact.download', stream: true, params: [{ name: 'req', schema: s.downloadArtifactRequestSchema }], result: s.artifactChunkSchema },

  { key: 'diagnostics', method: 'diagnostics', params: [], result: s.diagnosticsViewSchema },
] as const satisfies readonly RouteSpec[]

export type ApiKey = (typeof ROUTES)[number]['key']
/** Compile-time guard: every ApiFunctions key has exactly one route (object literal check below). */
type MissingRoute = Exclude<keyof ApiFunctions, ApiKey>
type ExtraRoute = Exclude<ApiKey, keyof ApiFunctions>
export const API_COVERAGE: MissingRoute extends never ? (ExtraRoute extends never ? true : never) : never = true

export interface RemoteResult<T> {
  readonly ok: boolean
  readonly value?: T
  readonly error?: { readonly code: string; readonly message: string; readonly details?: unknown }
}
export interface StreamHandle<T> extends AsyncIterable<T> {
  dispose?(): void
}
