/**
 * Shared schema primitives, connection/target schemas and feature-crossing building blocks.
 * Feature slices import these; nothing here belongs to one driver feature.
 */
import { z } from 'zod'
import { diagnosticsSchema } from '@dsh-data-center/driver-sdk/wire'
import {
  DRIVER_ERROR_KINDS, effectiveCapabilitiesSchema, featureStateSchema, jsonObjectSchema, jsonValueSchema, localizedTextSchema,
} from '@dsh-data-center/driver-sdk/wire'
import { ERROR_CODES } from '../error-codes.ts'
import type * as T from '../types.ts'

/** Host-assigned event identity makes output consumption idempotent across snapshots and replays. */
export const observedDiagnosticsSchema = z.array(diagnosticsSchema.element.extend({ eventId: z.string().min(1) }))

export const recordString = z.record(z.string(), z.string())
/** The structured server facts a driver failure may carry; kept verbatim for the Client's error card. */
export const driverErrorDetailsSchema = z.object({
  constraint: z.string().optional(), table: z.string().optional(), column: z.string().optional(),
  hint: z.string().optional(), position: z.number().int().positive().optional(),
})

/** Actor vocabulary shared by runs, transactions, tasks and bindings. */
export const actorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), id: z.string() }),
  z.object({ kind: z.literal('agent'), id: z.string(), sessionId: z.string() }),
  z.object({ kind: z.literal('task'), id: z.string() }),
  z.object({ kind: z.literal('tab'), id: z.string() }),
])
export const failureSchema = z.object({
  code: z.enum(ERROR_CODES), message: z.string(), kind: z.enum(DRIVER_ERROR_KINDS).optional(), driverCode: z.string().optional(),
  sqlState: z.string().optional(), retryable: z.boolean().optional(), details: driverErrorDetailsSchema.optional(),
}) as unknown as z.ZodType<T.RunFailure>
export const truncatedReason = z.enum(['row-limit', 'byte-limit', 'total-bytes', 'statement-limit', 'not-continuable', 'projection'])
/** Non-numeric deployment settings: `group.field` → the boolean / short text in effect. */
export const runtimeSettingValueSchema = z.union([z.boolean(), z.string().max(64)])
export const runtimeSettingsViewSchema = z.object({
  values: z.record(z.string(), runtimeSettingValueSchema), source: z.literal('config'),
})
export const runtimeLimitsViewSchema = z.object({
  limits: z.record(z.string(), z.number()), ranges: z.record(z.string(), z.object({ min: z.number(), max: z.number(), defaultValue: z.number() })),
  settings: runtimeSettingsViewSchema, source: z.literal('config'),
})
export const runtimeLimitsPatchSchema = z.record(z.string(), z.union([z.number(), runtimeSettingValueSchema])) as unknown as z.ZodType<T.RuntimeLimitsPatch>

/* connections */
const connectionColorSchema = z.enum(['business', 'success', 'warn', 'error', 'neutral'])
const secretBindingSchema = z.union([
  z.object({ kind: z.literal('record') }),
  z.object({ kind: z.literal('env'), ref: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }),
])
export const connectionRecordSchema = z.object({
  schemaVersion: z.literal(1), id: z.string().min(1), name: z.string().min(1), driverId: z.string().min(1),
  productId: z.string().min(1), options: jsonObjectSchema, secretBindings: z.record(z.string(), secretBindingSchema),
  credentialKeys: z.record(z.string(), z.string().min(1)).optional(),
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
/** Where a pack was loaded from; only packs imported through `loadExternalDriver` carry one. */
export const driverPackSourceSchema = z.object({ kind: z.literal('node-pack'), path: z.string().min(1), digest: z.string().regex(/^[0-9a-f]{64}$/) })
export const driverCatalogViewSchema = z.object({
  apiVersion: z.literal(3),
  packs: z.array(z.object({ id: z.string(), version: z.string(), label: localizedText, products: z.array(z.object({
    manifest: z.object({
      id: z.string(), label: localizedText, description: localizedText.optional(), namespaces: z.array(z.object({ key: z.string(), label: localizedText })),
      fields: z.array(z.unknown()), secretSlots: z.array(z.unknown()), authoring: z.unknown(), features: z.record(z.string(), z.unknown()),
      defaultOptions: jsonObjectSchema.optional(),
    }).passthrough(),
  })), source: driverPackSourceSchema.optional() })),
}) as unknown as z.ZodType<T.DriverCatalogView>
export const connectionsExportSchema = z.object({
  format: z.literal('dsh-data-center/connections'), version: z.literal(3), exportedAt: z.number(),
  connections: z.array(z.object({
    name: z.string(), driverId: z.string(), productId: z.string(), options: jsonObjectSchema,
    secretSlots: z.array(z.string().min(1)), readOnly: z.boolean(), environment: z.string().optional(), color: connectionColorSchema,
  })),
}) as unknown as z.ZodType<T.ConnectionsExport>
export const connectionsImportOptionsSchema = z.object({ overwrite: z.boolean().optional() }) as unknown as z.ZodType<T.ConnectionsImportOptions>
/** `path` must be absolute (checked on the Host, where the platform's path rules are known). */
export const inspectExternalDriverRequestSchema = z.object({ path: z.string().min(1).max(4_096) }) as unknown as z.ZodType<T.InspectExternalDriverRequest>
export const externalDriverCandidateViewSchema = z.object({
  ticket: z.string().min(1).max(256), path: z.string().min(1).max(4_096), driverId: z.string().min(1), version: z.string().min(1),
  label: localizedText, contentDigest: z.string().regex(/^[0-9a-f]{64}$/), expiresAt: z.number().finite(),
}) as unknown as z.ZodType<T.ExternalDriverCandidateView>
export const loadExternalDriverRequestSchema = z.object({
  path: z.string().min(1).max(4_096), ticket: z.string().min(1).max(256),
}) as unknown as z.ZodType<T.LoadExternalDriverRequest>
export const unloadExternalDriverRequestSchema = z.object({ driverId: z.string().min(1) }) as unknown as z.ZodType<T.UnloadExternalDriverRequest>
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

export { effectiveCapabilitiesSchema, probeResultSchema } from '@dsh-data-center/driver-sdk/wire'
