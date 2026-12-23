/**
 * Runtime schemas for every value that crosses the RPC boundary or a storage domain.
 * Each schema is exported beside the TypeScript type it validates.
 */
import { z } from 'zod'
import {
  cellValueSchema, columnMetadataSchema, effectiveCapabilitiesSchema, featureStateSchema, jsonObjectSchema,
  jsonValueSchema, localizedTextSchema, objectDescriptionSchema, objectInfoSchema, planOutcomeSchema,
  probeResultSchema, cellValueSchema as cellSchema,
  DRIVER_ERROR_KINDS,
} from '@dsh-data-center/driver-sdk/wire'
import { ERROR_CODES } from './error-codes.ts'
import type * as T from './types.ts'
import type { RoutineSource } from '@dsh-data-center/driver-sdk/wire'

const nonEmpty = z.string().min(1)
const id = <X>() => nonEmpty as unknown as z.ZodType<X>
const recordString = z.record(z.string(), z.string())

/* connections */
const connectionColorSchema = z.enum(['business', 'success', 'warn', 'error', 'neutral'])
const secretBindingSchema = z.union([
  z.object({ kind: z.literal('record') }),
  z.object({ kind: z.literal('env'), ref: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }),
])
export const connectionRecordSchema = z.object({
  schemaVersion: z.literal(1), id: z.string().min(1), name: z.string().min(1), driverId: z.string().min(1),
  productId: z.string().min(1), options: jsonObjectSchema, secretBindings: z.record(z.string(), secretBindingSchema),
  readOnly: z.boolean(), environment: z.string().max(60).optional(), color: connectionColorSchema,
  revision: z.number().int().nonnegative(), createdAt: z.number(), updatedAt: z.number(),
}) as unknown as z.ZodType<T.ConnectionRecord>
export const secretStatusSchema = z.object({
  slot: z.string(), configured: z.boolean(), source: z.enum(['record', 'env', 'missing']), writable: z.boolean(),
}) as unknown as z.ZodType<T.SecretStatus>
export const connectionViewSchema = z.object({
  id: z.string(), name: z.string(), driverId: z.string(), productId: z.string(), productLabel: localizedTextSchema.optional(),
  options: jsonObjectSchema, secretStatus: z.array(secretStatusSchema), readOnly: z.boolean(),
  environment: z.string().optional(), color: connectionColorSchema, revision: z.number(), createdAt: z.number(),
  updatedAt: z.number(), driverInstalled: z.boolean(),
}) as unknown as z.ZodType<T.ConnectionView>
export const connectionSessionViewSchema = z.object({
  connectionId: z.string(), state: z.literal('connected'), generationId: z.string(), connectedAt: z.number(),
  lastUsedAt: z.number(), expiresAt: z.number(), busy: z.boolean(),
}) as unknown as z.ZodType<T.ConnectionSessionView>
export const connectionSaveInputSchema = z.object({
  id: z.string().min(1).optional(), expectedRevision: z.number().int().nonnegative().optional(),
  name: z.string().trim().min(1).max(120), driverId: z.string().min(1),
  productId: z.string().min(1), options: jsonObjectSchema, readOnly: z.boolean(), environment: z.string().max(60).optional(),
  color: connectionColorSchema.optional(), secrets: z.record(z.string(), z.string()).optional(),
  clearSecrets: z.array(z.string()).optional(), secretBindings: z.record(z.string(), secretBindingSchema).optional(),
}) as unknown as z.ZodType<T.ConnectionSaveInput>
export const connectionTestInputSchema = z.object({
  id: z.string().min(1).optional(), driverId: z.string().min(1), productId: z.string().min(1), options: jsonObjectSchema,
  secrets: z.record(z.string(), z.string()).optional(), readOnly: z.boolean().optional(),
}) as unknown as z.ZodType<T.ConnectionTestInput>
export const connectionTestResultSchema = z.object({
  serverVersion: z.string(),
  effective: z.object({ serverVersion: z.string(), versionSupported: z.boolean(), facts: z.object({
    readOnlyEnforcement: z.enum(['server', 'policy-only']), stringEscapes: z.enum(['backslash', 'standard', 'unknown']),
  }).catchall(jsonValueSchema), features: z.record(z.string(), featureStateSchema), probedAt: z.number() }),
  probeMs: z.number(),
}) as unknown as z.ZodType<T.ConnectionTestResult>
const localizedText = localizedTextSchema
export const driverCatalogViewSchema = z.object({
  apiVersion: z.literal(1),
  packs: z.array(z.object({ id: z.string(), version: z.string(), label: localizedText, products: z.array(z.object({
    manifest: z.object({
      id: z.string(), label: localizedText, description: localizedText.optional(), namespaces: z.array(z.object({ key: z.string(), label: localizedText })),
      fields: z.array(z.unknown()), secretSlots: z.array(z.unknown()), authoring: z.unknown(), features: z.record(z.string(), z.unknown()),
      defaultOptions: jsonObjectSchema.optional(),
    }).passthrough(),
  })) })),
}) as unknown as z.ZodType<T.DriverCatalogView>
export const connectionsExportSchema = z.object({
  format: z.literal('dsh-data-center/connections'), version: z.literal(3), exportedAt: z.number(),
  connections: z.array(z.object({
    name: z.string(), driverId: z.string(), productId: z.string(), options: jsonObjectSchema,
    secretSlots: z.array(z.string().min(1)), readOnly: z.boolean(), environment: z.string().optional(), color: connectionColorSchema,
  })),
}) as unknown as z.ZodType<T.ConnectionsExport>
export const connectionsImportOptionsSchema = z.object({ overwrite: z.boolean().optional() }) as unknown as z.ZodType<T.ConnectionsImportOptions>
export const connectionsImportResultSchema = z.object({
  imported: z.array(connectionViewSchema),
  skipped: z.array(z.object({
    index: z.number().int().nonnegative(), name: z.string(), detail: z.string().optional(),
    reason: z.enum(['driver-missing', 'product-missing', 'invalid', 'duplicate-name']),
  })),
}) as unknown as z.ZodType<T.ConnectionsImportResult>

/* targets */
export const targetRequestSchema = z.object({
  connectionId: z.string().min(1), namespace: z.array(z.string()).optional(), expectedRevision: z.number().int().nonnegative().optional(),
}) as unknown as z.ZodType<T.TargetRequest>
export const targetScopeSchema = z.object({
  connectionId: z.string(), connectionRevision: z.number(), driverId: z.string(), productId: z.string(), driverVersion: z.string(),
  namespace: z.array(z.string()), access: z.enum(['read-write', 'read-only']), bindingRole: z.enum(['primary', 'comparison']).optional(),
}) as unknown as z.ZodType<T.TargetScope>
export const targetSnapshotSchema = z.object({
  scope: targetScopeSchema, generationId: z.string(), connectionName: z.string(), environment: z.string().optional(),
  capabilities: effectiveCapabilitiesSchema, catalogEpoch: z.number(),
}) as unknown as z.ZodType<T.TargetSnapshot>

/* query */
export const queryRunRequestSchema = z.object({
  target: targetRequestSchema, sql: z.string().min(1).max(4_000_000), transactionId: z.string().min(1).optional(),
  maxRows: z.number().int().positive().optional(), fetchSize: z.number().int().positive().optional(), maxMb: z.number().positive().optional(),
  cancelOnDetach: z.boolean().optional(), stopOnError: z.boolean().optional(),
}) as unknown as z.ZodType<T.QueryRunRequest>
const failureSchema = z.object({
  code: z.enum(ERROR_CODES), message: z.string(), kind: z.enum(DRIVER_ERROR_KINDS).optional(), driverCode: z.string().optional(),
  sqlState: z.string().optional(), retryable: z.boolean().optional(),
}) as unknown as z.ZodType<T.RunFailure>
const truncatedReason = z.enum(['row-limit', 'byte-limit', 'total-bytes', 'statement-limit', 'not-continuable', 'projection'])
const statementSummarySchema = z.object({
  index: z.number().int(), sql: z.string(), category: z.string(), risk: z.string(),
  status: z.enum(['pending', 'running', 'completed', 'failed', 'skipped']), resultId: z.string().optional(),
  affectedRows: z.number().optional(), rowCount: z.number().optional(), durationMs: z.number().optional(), error: failureSchema.optional(),
}) as unknown as z.ZodType<T.StatementSummary>
const eventBase = { seq: z.number().int().positive(), runId: z.string(), at: z.number() }
export const runEventSchema = z.union([
  z.object({ ...eventBase, type: z.literal('run/queued') }),
  z.object({ ...eventBase, type: z.literal('run/started'), generationId: z.string() }),
  z.object({ ...eventBase, type: z.literal('statement/started'), index: z.number().int() }),
  z.object({ ...eventBase, type: z.literal('result/created'), index: z.number().int(), resultId: z.string() }),
  z.object({ ...eventBase, type: z.literal('statement/completed'), index: z.number().int(), status: z.literal('completed'), affectedRows: z.number().optional(), rowCount: z.number(), hasMore: z.boolean(), truncated: z.array(truncatedReason) }),
  z.object({ ...eventBase, type: z.literal('statement/failed'), index: z.number().int(), error: failureSchema }),
  z.object({ ...eventBase, type: z.literal('run/stopping'), reason: z.enum(['user', 'timeout', 'target-invalidated', 'shutdown', 'client-disconnected']) }),
  z.object({ ...eventBase, type: z.literal('run/terminal'), state: z.enum(['completed', 'failed', 'cancelled']), leaseDisposition: z.enum(['released', 'rolled-back', 'destroyed', 'held-for-result-feed']), resultIds: z.array(z.string()), error: failureSchema.optional(), statements: z.array(statementSummarySchema) }),
]) as unknown as z.ZodType<T.RunEvent>
export const runStartSchema = z.object({ runId: z.string(), state: z.enum(['queued', 'running']) }) as unknown as z.ZodType<T.RunStart>
const actorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), id: z.string() }),
  z.object({ kind: z.literal('agent'), id: z.string(), sessionId: z.string() }),
  z.object({ kind: z.literal('task'), id: z.string() }),
  z.object({ kind: z.literal('tab'), id: z.string() }),
])
export const ownerRefSchema = actorSchema as unknown as z.ZodType<T.OwnerRef>
export const runSnapshotSchema = z.object({
  runId: z.string(), state: z.enum(['queued', 'running', 'stopping', 'completed', 'failed', 'cancelled']), target: targetScopeSchema,
  generationId: z.string(), createdAt: z.number(), startedAt: z.number().optional(), finishedAt: z.number().optional(),
  resultIds: z.array(z.string()), statements: z.array(statementSummarySchema), terminal: runEventSchema.optional(),
  transactionId: z.string().optional(), owner: actorSchema, approvalDigest: z.string().optional(),
}) as unknown as z.ZodType<T.RunSnapshot>
export const runStatusViewSchema = z.object({
  run: runSnapshotSchema, events: z.array(runEventSchema), minSeq: z.number(), nextSeq: z.number(), resyncRequired: z.boolean().optional(),
}) as unknown as z.ZodType<T.RunStatusView>
export const runCancelResultSchema = z.object({ accepted: z.boolean(), state: z.string() }) as unknown as z.ZodType<T.RunCancelResult>
export const runWatchRequestSchema = z.object({ runId: z.string(), afterSeq: z.number().int().nonnegative() }) as unknown as z.ZodType<T.RunWatchRequest>

/* results */
export const resultSetInfoSchema = z.object({
  resultId: z.string(), runId: z.string(), statementIndex: z.number(), columns: z.array(columnMetadataSchema), scope: targetScopeSchema,
  generationId: z.string(), affectedRows: z.number().optional(), rowCount: z.number(), byteCount: z.number(),
  hasMore: z.boolean(), sourceClosed: z.boolean(), sourceState: z.enum(['open', 'closed', 'expired', 'detached']),
  truncated: z.array(truncatedReason), createdAt: z.number(), expiresAt: z.number(), continuationMode: z.enum(['cursor', 'offset']).optional(), activeFetch: z.boolean(),
}) as unknown as z.ZodType<T.ResultSetInfo>
export const resultPageSchema = z.object({ result: resultSetInfoSchema, rows: z.array(z.array(cellValueSchema)), offset: z.number() }) as unknown as z.ZodType<T.ResultPage>
export const resultPageRequestSchema = z.object({ resultId: z.string(), offset: z.number().int().nonnegative(), limit: z.number().int().positive().max(5000) }) as unknown as z.ZodType<T.ResultPageRequest>
export const resultFetchRequestSchema = z.object({ resultId: z.string(), count: z.number().int().positive().max(5000).optional() }) as unknown as z.ZodType<T.ResultFetchRequest>
export const resultReleaseRequestSchema = z.object({ resultId: z.string() }) as unknown as z.ZodType<T.ResultReleaseRequest>

/* transactions */
export const transactionViewSchema = z.object({
  id: z.string(), owner: actorSchema, target: targetScopeSchema, generationId: z.string(),
  state: z.enum(['active', 'settling', 'disposed', 'lost']), inTransaction: z.boolean(), statementCount: z.number(),
  busy: z.boolean(), createdAt: z.number(), lastUsedAt: z.number(), idleExpiresAt: z.number(), error: failureSchema.optional(),
}) as unknown as z.ZodType<T.TransactionView>
export const transactionBeginRequestSchema = z.object({ target: targetRequestSchema, label: z.string().optional() }) as unknown as z.ZodType<T.TransactionBeginRequest>
export const transactionRefSchema = z.object({ transactionId: z.string() }) as unknown as z.ZodType<T.TransactionRef>
export const transactionEventSchema = z.object({
  seq: z.number().int().nonnegative(), at: z.number(), type: z.literal('tx/state'), transactionId: z.string(),
  state: z.enum(['active', 'settling', 'disposed', 'lost']), action: z.enum(['begin', 'commit', 'rollback', 'idle-rollback', 'lost']), error: failureSchema.optional(),
}) as unknown as z.ZodType<T.TransactionEvent>

/* catalog */
export const catalogListRequestSchema = z.object({ target: targetRequestSchema }) as unknown as z.ZodType<T.CatalogListRequest>
export const catalogObjectsRequestSchema = z.object({ target: targetRequestSchema, namespace: z.array(z.string()).optional(), limit: z.number().int().positive().max(10000).optional() }) as unknown as z.ZodType<T.CatalogObjectsRequest>
export const catalogDescribeRequestSchema = z.object({ target: targetRequestSchema, object: z.object({ namespace: z.array(z.string()), name: z.string(), kind: z.string().optional() }) }) as unknown as z.ZodType<T.CatalogDescribeRequest>
export const catalogRoutineSourceRequestSchema = catalogDescribeRequestSchema as unknown as z.ZodType<T.CatalogRoutineSourceRequest>
export const catalogSearchRequestSchema = z.object({ target: targetRequestSchema, text: z.string().trim().min(1).max(200), namespace: z.array(z.string()).optional(), limit: z.number().int().positive().max(200).optional() }) as unknown as z.ZodType<T.CatalogSearchRequest>
export const catalogListSchema = z.object({ items: z.array(z.string()) }) as unknown as z.ZodType<T.CatalogList>
export const catalogObjectsSchema = z.object({ items: z.array(objectInfoSchema), truncated: z.boolean().optional() }) as unknown as z.ZodType<T.CatalogObjects>
export const catalogDescriptionSchema = z.object({ object: objectDescriptionSchema, ddlAvailable: z.boolean() }) as unknown as z.ZodType<T.CatalogDescription>
export const catalogDdlSchema = z.object({ ddl: z.string() }) as unknown as z.ZodType<T.CatalogDdl>
export const catalogRoutinesSchema = z.object({ items: z.array(z.object({ namespace: z.array(z.string()), name: z.string(), kind: z.enum(['procedure', 'function']), signature: z.string().optional() })) }) as unknown as z.ZodType<T.CatalogRoutines>
export const routineSourceSchema = z.object({
  ref: z.object({ namespace: z.array(z.string()), name: z.string(), kind: z.string().optional() }), source: z.string(),
}) as unknown as z.ZodType<RoutineSource>
export const catalogSearchHitsSchema = z.object({ items: z.array(objectInfoSchema), maybeMore: z.boolean() }) as unknown as z.ZodType<T.CatalogSearchHits>
export const serverSessionSchema = z.object({
  id: z.union([z.string(), z.number()]), user: z.string().optional(), host: z.string().optional(), namespace: z.string().nullable().optional(),
  command: z.string().optional(), state: z.string().nullable().optional(), elapsedSeconds: z.number().optional(), statement: z.string().nullable().optional(), self: z.boolean().optional(),
}) as unknown as z.ZodType<T.ServerSession>
export const catalogSessionsSchema = z.object({ items: z.array(serverSessionSchema) }) as unknown as z.ZodType<T.CatalogSessions>
export const serverSessionKillRequestSchema = z.object({ target: targetRequestSchema, sessionId: z.union([z.string(), z.number()]) }) as unknown as z.ZodType<T.ServerSessionKillRequest>

/* explain */
export const explainRequestSchema = z.object({ target: targetRequestSchema, sql: z.string().min(1), analyze: z.boolean().optional() }) as unknown as z.ZodType<T.ExplainRequest>
export const explainResultSchema = z.object({
  format: z.enum(['text', 'json']), text: z.string(),
  summary: z.object({ totalCost: z.number().optional(), estimatedRows: z.number().optional(), actualRows: z.number().optional(), actualTimeMs: z.number().optional(), text: z.string() }).optional(),
  tree: z.object({
    nodes: z.array(z.object({
      depth: z.number().int().nonnegative(), operation: z.string(), table: z.string().optional(), index: z.string().optional(),
      estimatedRows: z.number().optional(), actualRows: z.number().optional(), cost: z.number().optional(), actualTimeMs: z.number().optional(),
    })),
    tables: z.array(z.object({ name: z.string(), index: z.string().optional(), estimatedRows: z.number().optional(), actualRows: z.number().optional() })),
  }).optional(),
  raw: jsonValueSchema.optional(), analyze: z.boolean(), scope: targetScopeSchema, generationId: z.string(),
}) as unknown as z.ZodType<T.ExplainResult>

/* editing */
export const editOperationSchema = z.union([
  z.object({ kind: z.literal('insert'), values: z.record(z.string(), cellSchema) }),
  z.object({ kind: z.literal('update'), key: z.record(z.string(), cellSchema), values: z.record(z.string(), cellSchema), expected: z.record(z.string(), cellSchema).optional() }),
  z.object({ kind: z.literal('delete'), key: z.record(z.string(), cellSchema), expected: z.record(z.string(), cellSchema).optional() }),
]) as unknown as z.ZodType<T.EditOperation>
const confirmedKeySchema = z.array(z.string().min(1)).min(1).max(64).optional()
export const tableEditRequestSchema = z.object({ target: targetRequestSchema, object: z.object({ namespace: z.array(z.string()), name: z.string(), kind: z.string().optional() }), operation: editOperationSchema, confirmedKey: confirmedKeySchema }) as unknown as z.ZodType<T.TableEditRequest>
export const tableEditBatchRequestSchema = z.object({ target: targetRequestSchema, object: z.object({ namespace: z.array(z.string()), name: z.string(), kind: z.string().optional() }), operations: z.array(editOperationSchema).min(1).max(1000), confirmedKey: confirmedKeySchema }) as unknown as z.ZodType<T.TableEditBatchRequest>
export const tableEditPreviewSchema = z.object({
  previewId: z.string(), expiresAt: z.number(), statements: z.array(z.object({ sql: z.string(), preview: z.string(), summary: z.string() })),
  scope: targetScopeSchema, generationId: z.string(), digest: z.string(),
}) as unknown as z.ZodType<T.TableEditPreview>
export const tableEditApplyRequestSchema = z.object({ previewId: z.string(), digest: z.string() }) as unknown as z.ZodType<T.TableEditApplyRequest>
export const tableEditApplyResultSchema = z.object({ applied: z.boolean(), affectedRows: z.number(), replayed: z.boolean() }) as unknown as z.ZodType<T.TableEditApplyResult>

/* history and preferences */
export const historyRecordSchema = z.object({
  schemaVersion: z.literal(1), id: z.string(), at: z.number(), connectionId: z.string(), connectionName: z.string(),
  sql: z.string().max(200_000), durationMs: z.number().nonnegative(), outcome: z.enum(['completed', 'failed', 'cancelled']),
  errorKind: z.string().optional(), truncated: z.boolean().optional(),
}) as unknown as z.ZodType<T.HistoryRecord>
export const historyListRequestSchema = z.object({ connectionId: z.string().optional(), before: z.string().optional(), limit: z.number().int().positive().max(500).optional() }) as unknown as z.ZodType<T.HistoryListRequest>
export const historyListSchema = z.object({ items: z.array(historyRecordSchema), nextBefore: z.string().optional() }) as unknown as z.ZodType<T.HistoryList>
const formatPreferencesObjectSchema = z.object({ keywordCase: z.enum(['upper', 'lower', 'preserve']), indent: z.union([z.literal(2), z.literal(4), z.literal('tab')]) })
const resultsPreferencesObjectSchema = z.object({ fetchSize: z.number().int().min(50).max(5000), maxRows: z.number().int().min(1000).max(1_000_000), maxMb: z.number().int().min(8).max(4096) })
export const formatPreferencesSchema = formatPreferencesObjectSchema as unknown as z.ZodType<T.FormatPreferences>
export const resultsPreferencesSchema = resultsPreferencesObjectSchema as unknown as z.ZodType<T.ResultsPreferences>
export const editorTabRecordSchema = z.object({
  id: z.string().min(1).max(64), title: z.string().max(200), text: z.string().max(1_000_000), targetRef: targetRequestSchema.optional(), createdAt: z.number(),
}) as unknown as z.ZodType<T.EditorTabRecord>
export const workspaceDocumentSchema = z.object({
  schemaVersion: z.literal(1), tabs: z.array(editorTabRecordSchema).max(100), activeTabId: z.string().nullable(),
  detailTabs: z.array(z.object({ id: z.string().min(1).max(64), connectionId: z.string().min(1), title: z.string().max(200) })).max(100).optional(),
  activeDetailId: z.string().nullable().optional(),
}) as unknown as z.ZodType<T.WorkspaceDocument>
export const workspacePreferencesSchema = z.object({
  schemaVersion: z.literal(1), format: formatPreferencesSchema, results: resultsPreferencesSchema, historyEnabled: z.boolean(),
  language: z.enum(['zh', 'en']), layout: z.record(z.string(), z.string()),
}) as unknown as z.ZodType<T.WorkspacePreferences>
export const preferencesPatchSchema = z.object({
  workspace: workspaceDocumentSchema.optional(), format: formatPreferencesObjectSchema.partial().optional(),
  results: resultsPreferencesObjectSchema.partial().optional(), historyEnabled: z.boolean().optional(),
  language: z.enum(['zh', 'en']).optional(), layout: z.record(z.string(), z.string()).optional(),
}) as unknown as z.ZodType<T.PreferencesPatch>
const runtimeLimitsViewSchema = z.object({ limits: z.record(z.string(), z.number()), ranges: z.record(z.string(), z.object({ min: z.number(), max: z.number(), defaultValue: z.number() })), source: z.literal('config') })
export const runtimeLimitsViewSchemaTyped = runtimeLimitsViewSchema as unknown as z.ZodType<T.RuntimeLimitsView>
export const preferencesViewSchema = z.object({ workspace: workspaceDocumentSchema, preferences: workspacePreferencesSchema, runtime: runtimeLimitsViewSchema }) as unknown as z.ZodType<T.PreferencesView>

/* policy */
export const aiPolicySchema = z.object({
  schemaVersion: z.literal(1), revision: z.number().int().nonnegative(), updatedAt: z.number(),
  allowInsert: z.boolean(), allowUpdate: z.boolean(), allowDelete: z.boolean(), allowCreate: z.boolean(), allowAlter: z.boolean(),
  allowDrop: z.boolean(), allowGrant: z.boolean(), allowCall: z.boolean(), allowMaintain: z.boolean(), allowOther: z.boolean(),
  confirmBeforeRun: z.boolean(), confirmNoWhere: z.boolean(),
}) as unknown as z.ZodType<T.AiPolicy>
export const aiPolicyPatchSchema = z.object({
  allowInsert: z.boolean().optional(), allowUpdate: z.boolean().optional(), allowDelete: z.boolean().optional(),
  allowCreate: z.boolean().optional(), allowAlter: z.boolean().optional(), allowDrop: z.boolean().optional(),
  allowGrant: z.boolean().optional(), allowCall: z.boolean().optional(), allowMaintain: z.boolean().optional(),
  allowOther: z.boolean().optional(), confirmBeforeRun: z.boolean().optional(), confirmNoWhere: z.boolean().optional(),
}) as unknown as z.ZodType<Partial<T.AiPolicySettings>>

/* bindings */
export const sessionBindingRecordSchema = z.object({
  schemaVersion: z.literal(1), sessionId: z.string().min(1), connectionId: z.string().min(1), namespace: z.array(z.string()),
  role: z.enum(['primary', 'comparison']), boundAt: z.number(),
}) as unknown as z.ZodType<T.SessionBindingRecord>
export const sessionBindingInputSchema = z.object({
  sessionId: z.string().min(1), connectionId: z.string().min(1), namespace: z.array(z.string()).optional(), role: z.enum(['primary', 'comparison']).optional(),
}) as unknown as z.ZodType<T.SessionBindingInput>
export const sessionBindingListSchema = z.object({
  sessionId: z.string().min(1),
}) as unknown as z.ZodType<{ readonly sessionId: string }>

/* tasks */
const taskArtifactRawSchema = z.object({
  id: z.string(), taskId: z.string(), kind: z.literal('export'), filename: z.string(), mime: z.string(), bytes: z.number(),
  createdAt: z.number(), expiresAt: z.number(), state: z.literal('ready'),
})
const taskViewRawSchema = z.object({
  id: z.string(), kind: z.literal('export'), title: z.string(), owner: actorSchema, scope: targetScopeSchema,
  generationId: z.string(), createdAt: z.number(), startedAt: z.number().optional(), finishedAt: z.number().optional(),
  state: z.enum(['queued', 'running', 'stopping', 'succeeded', 'failed', 'cancelled', 'interrupted']), progress: z.number(),
  message: z.string(), error: failureSchema.optional(), counters: z.object({ rows: z.number().optional(), bytes: z.number().optional() }),
  artifacts: z.array(taskArtifactRawSchema),
})
export const taskViewSchema = taskViewRawSchema as unknown as z.ZodType<T.TaskView>
export const persistedTaskRecordSchema = taskViewSchema.and(z.object({ schemaVersion: z.literal(1) })) as unknown as z.ZodType<T.PersistedTaskRecord>
const taskEventBase = { seq: z.number().int().positive(), taskId: z.string(), at: z.number() }
export const taskEventSchema = z.union([
  z.object({ ...taskEventBase, type: z.literal('task/state'), state: z.string(), message: z.string(), progress: z.number() }),
  z.object({ ...taskEventBase, type: z.literal('task/log'), level: z.enum(['info', 'warn', 'error']), text: z.string(), lossy: z.boolean().optional() }),
  z.object({ ...taskEventBase, type: z.literal('task/artifact'), artifact: z.object({}).passthrough() }),
  z.object({ ...taskEventBase, type: z.literal('task/terminal'), state: z.enum(['succeeded', 'failed', 'cancelled', 'interrupted']), error: failureSchema.optional(), artifacts: z.array(z.object({}).passthrough()) }),
]) as unknown as z.ZodType<T.TaskEvent>
export const taskStatusViewSchema = z.object({ task: taskViewSchema, events: z.array(taskEventSchema), nextSeq: z.number(), minSeq: z.number(), resyncRequired: z.boolean().optional() }) as unknown as z.ZodType<T.TaskStatusView>
export const exportTaskRequestSchema = z.object({
  target: targetRequestSchema, sql: z.string().min(1), format: z.enum(['csv', 'jsonl', 'json', 'insert']), filename: z.string().max(120).optional(),
  maxRows: z.number().int().positive().optional(), table: z.string().max(256).optional(), rowsPerInsert: z.number().int().min(1).max(1000).optional(),
}) as unknown as z.ZodType<T.ExportTaskRequest>
export const taskRequestSchema = z.object({ taskId: z.string() }) as unknown as z.ZodType<T.TaskRequest>
export const taskListSchema = z.object({ tasks: z.array(taskViewSchema) }) as unknown as z.ZodType<T.TaskList>
export const taskArtifactListSchema = z.object({ items: taskViewRawSchema.shape.artifacts }) as unknown as z.ZodType<T.TaskArtifactList>
export const taskArtifactDeleteRequestSchema = z.object({ artifactId: z.string() }) as unknown as z.ZodType<T.TaskArtifactDeleteRequest>
export const taskWatchRequestSchema = z.object({ taskId: z.string(), afterSeq: z.number().int().nonnegative() }) as unknown as z.ZodType<T.TaskWatchRequest>
export const artifactChunkSchema = z.object({
  artifact: taskArtifactRawSchema, offset: z.number(), nextOffset: z.number(), done: z.boolean(), base64: z.string(),
}) as unknown as z.ZodType<T.ArtifactChunk>
export const downloadArtifactRequestSchema = z.object({ artifactId: z.string(), offset: z.number().int().nonnegative().optional() }) as unknown as z.ZodType<T.DownloadArtifactRequest>

/* durable control plane */
const outboxRecordBaseSchema = z.object({
  schemaVersion: z.literal(1), seq: z.number().int().positive(), at: z.number(), attempts: z.number().int().nonnegative(),
  nextAttemptAt: z.number().optional(), lastError: z.string().optional(),
})
export const controlOutboxEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('connection.saved'), connectionId: z.string(), revision: z.number().int().positive(),
    obsoleteCredentialKeys: z.array(z.string()),
  }),
  z.object({
    type: z.literal('connection.deleted'), connectionId: z.string(), credentialKeys: z.array(z.string()),
  }),
  z.object({ type: z.literal('credential.changed'), subject: z.string(), reference: z.boolean() }),
  z.object({ type: z.literal('binding.changed'), sessionId: z.string(), revision: z.number().int().nonnegative() }),
  z.object({ type: z.literal('policy.changed'), revision: z.number().int().nonnegative() }),
  z.object({ type: z.literal('catalog.invalidated'), connectionId: z.string() }),
  z.object({ type: z.literal('run.terminal'), snapshot: runSnapshotSchema }),
  z.object({ type: z.literal('task.terminal'), task: taskViewSchema }),
]) as unknown as z.ZodType<T.ControlOutboxEvent>
export const controlOutboxRecordSchema = z.object({
  ...outboxRecordBaseSchema.shape, event: controlOutboxEventSchema,
}) as unknown as z.ZodType<T.ControlOutboxRecord>
export const workspaceOutboxRecordSchema = z.object({
  ...outboxRecordBaseSchema.shape,
  event: z.object({
    type: z.literal('workspace.changed'), documentRevision: z.number().int().nonnegative().optional(),
    preferencesRevision: z.number().int().nonnegative().optional(),
  }),
}) as unknown as z.ZodType<T.WorkspaceOutboxRecord>
export const sessionBindingSetRecordSchema = z.object({
  schemaVersion: z.literal(1), sessionId: z.string().min(1), revision: z.number().int().nonnegative(), updatedAt: z.number(),
  bindings: z.array(sessionBindingRecordSchema),
}) as unknown as z.ZodType<T.SessionBindingSetRecord>
export const controlStateSchema = z.object({
  schemaVersion: z.literal(2), connections: z.record(z.string(), connectionRecordSchema), policy: aiPolicySchema,
  bindings: z.record(z.string(), sessionBindingSetRecordSchema), outbox: z.array(controlOutboxRecordSchema),
  nextOutboxSeq: z.number().int().positive(),
}) as unknown as z.ZodType<T.ControlStateRecord>
const workspaceAggregateSchema = <V>(value: z.ZodType<V>) => z.object({
  schemaVersion: z.literal(1), revision: z.number().int().nonnegative(), updatedAt: z.number(), value,
})
export const workspaceStateSchema = z.object({
  schemaVersion: z.literal(2), document: workspaceAggregateSchema(workspaceDocumentSchema),
  preferences: workspaceAggregateSchema(workspacePreferencesSchema), outbox: z.array(workspaceOutboxRecordSchema),
  nextOutboxSeq: z.number().int().positive(),
}) as unknown as z.ZodType<T.WorkspaceStateRecord>

/* observability */
export const metricsSnapshotSchema = z.object({
  at: z.number(), openSessions: z.number(), busySessions: z.number(), idleSessions: z.number(), zombieSessions: z.number(), activeRuns: z.number(),
  queuedRuns: z.number(), resultSources: z.number(), activeTransactions: z.number(), taskQueue: z.number(),
  generations: z.array(z.object({ id: z.string(), connectionId: z.string(), state: z.string(), leases: z.number() })),
  counters: z.record(z.string(), z.number()),
}) as unknown as z.ZodType<T.MetricsSnapshot>
export const diagnosticsViewSchema = z.object({ metrics: metricsSnapshotSchema, config: runtimeLimitsViewSchema, drivers: driverCatalogViewSchema, version: z.string() }) as unknown as z.ZodType<T.DiagnosticsView>
export const bootstrapViewSchema = z.object({
  version: z.string(), connections: z.array(connectionViewSchema), drivers: driverCatalogViewSchema,
  preferences: preferencesViewSchema, policy: aiPolicySchema, diagnostics: diagnosticsViewSchema,
}) as unknown as z.ZodType<T.BootstrapView>
export const emptyRequestSchema = z.object({})

export { probeResultSchema, effectiveCapabilitiesSchema, recordString }
