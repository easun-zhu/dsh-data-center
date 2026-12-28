/**
 * JDBC driver settings: the Java runtime, the driver configurations persisted in
 * `controlState.drivers`, the view the 驱动 dialog renders and the inspection / save requests
 * (design: docs/design/2026-12-27-jdbc-driver-integration.md §2–§4). Every type here lives in `types.ts`.
 */
import { z } from 'zod'
import { localizedTextSchema } from '@dsh-data-center/driver-sdk/wire'
import type * as T from '../types.ts'

// Descriptive names on purpose: a short module-level name (`id`, `port`) would collide with RPC
// parameter names once bundled, and the wire check (R10) reads those names from the built text.
const digestSchema = z.string().regex(/^[0-9a-f]{64}$/)
const jdbcIdSchema = z.string().min(1).max(128)
const absolutePathSchema = z.string().min(1).max(4_096)
const portSchema = z.number().int().min(1).max(65_535)
const propertiesSchema = z.record(z.string().min(1), z.string().max(4_096))

const jdbcJarRefObject = z.object({
  path: absolutePathSchema, digest: digestSchema, size: z.number().int().nonnegative(), name: z.string().min(1),
  /** The trusted copy under the data directory; absent on an inspection. */
  snapshot: absolutePathSchema.optional(),
})
export const jdbcJarRefSchema = jdbcJarRefObject as unknown as z.ZodType<T.JdbcJarRef>
export const nodePackSourceSchema = z.object({ kind: z.literal('node-pack'), path: z.string().min(1), digest: digestSchema })
const jdbcPackSourceObject = z.object({ kind: z.literal('jdbc'), jars: z.array(jdbcJarRefObject).min(1), digest: digestSchema, driverClass: z.string().min(1) })
export const jdbcPackSourceSchema = jdbcPackSourceObject as unknown as z.ZodType<T.JdbcPackSource>
export const driverPackSourceSchema = z.discriminatedUnion('kind', [nodePackSourceSchema, jdbcPackSourceObject]) as unknown as z.ZodType<T.DriverPackSource>

export const JAVA_SETTINGS_DEFAULTS: T.JavaSettings = Object.freeze({ mode: 'auto', maxHeapMb: 512, idleMinutes: 5 })
export const javaRuntimeProblemSchema = z.enum(['not-found', 'too-old', 'no-java-binary'])
export const javaRuntimeViewSchema = z.object({
  source: z.enum(['setting', 'driver-override', 'JAVA_HOME', 'PATH', 'common-dir', 'none']),
  javaHome: absolutePathSchema.optional(), version: z.string().min(1).optional(), vendor: z.string().min(1).optional(),
  ok: z.boolean(), problem: javaRuntimeProblemSchema.optional(),
}) as unknown as z.ZodType<T.JavaRuntimeView>
export const javaSettingsSchema = z.object({
  mode: z.enum(['auto', 'manual']), javaHome: absolutePathSchema.optional(),
  maxHeapMb: z.number().int().min(128).max(8192), idleMinutes: z.number().int().min(1).max(240),
}) as unknown as z.ZodType<T.JavaSettings>

const jdbcDriverConfigObject = z.object({
  id: jdbcIdSchema, familyId: jdbcIdSchema, familyLabel: localizedTextSchema.optional(), presetId: jdbcIdSchema,
  driverClass: z.string().min(1), driverVersion: z.string().min(1), driverTitle: z.string().min(1),
  jars: z.array(jdbcJarRefObject).min(1),
  urlTemplate: z.string().min(1).max(4_096), defaultPort: portSchema.optional(),
  properties: propertiesSchema,
  javaHome: absolutePathSchema.optional(), jvmOptions: z.array(z.string().min(1).max(4_096)).max(64),
  enabled: z.boolean(), createdAt: z.number().int().nonnegative(),
})
export const jdbcDriverConfigSchema = jdbcDriverConfigObject as unknown as z.ZodType<T.JdbcDriverConfig>
/** `drivers` is backfilled with the defaults when a record written before the JDBC settings is read. */
export const jdbcDriversStateSchema = z.object({
  schemaVersion: z.literal(1), java: javaSettingsSchema, jdbc: z.array(jdbcDriverConfigObject),
}).default({ schemaVersion: 1, java: JAVA_SETTINGS_DEFAULTS, jdbc: [] }) as unknown as z.ZodType<T.JdbcDriversState>

const jdbcFamilyViewObject = z.object({
  id: jdbcIdSchema, label: localizedTextSchema, builtIn: z.boolean(), presetId: jdbcIdSchema,
  badge: z.object({ code: z.string().regex(/^[A-Z0-9]{1,3}$/), color: z.string().regex(/^#[0-9a-fA-F]{6}$/) }).optional(),
  urlTemplate: z.string().max(4_096), defaultPort: portSchema.optional(),
  driverClasses: z.array(z.string().min(1)), propertyAllowlist: z.array(z.string().min(1)), propertyDefaults: z.record(z.string(), z.string()),
})
export const jdbcFamilyViewSchema = jdbcFamilyViewObject as unknown as z.ZodType<T.JdbcFamilyView>
export const jdbcCompatModeViewSchema = jdbcFamilyViewObject.omit({ builtIn: true, badge: true, driverClasses: true, presetId: true }).extend({
  hint: localizedTextSchema,
}) as unknown as z.ZodType<T.JdbcCompatModeView>
export const jdbcDriverStatusSchema = z.enum(['ready', 'needs-confirm', 'needs-repair', 'java-missing', 'disabled', 'unavailable'])
export const jdbcDriverViewSchema = jdbcDriverConfigObject.extend({ status: jdbcDriverStatusSchema }) as unknown as z.ZodType<T.JdbcDriverView>
export const jvmProcessViewSchema = z.object({
  key: z.string().min(1), driverIds: z.array(jdbcIdSchema).min(1), state: z.enum(['running', 'starting', 'idle']),
  pid: z.number().int().positive().optional(), rssMb: z.number().int().nonnegative().optional(),
}) as unknown as z.ZodType<T.JvmProcessView>
export const jdbcSettingsViewSchema = z.object({
  providerInstalled: z.boolean(),
  families: z.array(jdbcFamilyViewObject), compatModes: z.array(jdbcCompatModeViewSchema), drivers: z.array(jdbcDriverViewSchema),
  java: javaRuntimeViewSchema, javaSettings: javaSettingsSchema, jvms: z.array(jvmProcessViewSchema),
}) as unknown as z.ZodType<T.JdbcSettingsView>

export const inspectJdbcDriverRequestSchema = z.object({ jars: z.array(absolutePathSchema).min(1).max(16), presetId: jdbcIdSchema }) as unknown as z.ZodType<T.InspectJdbcDriverRequest>
const jdbcDriverInputObject = jdbcDriverConfigObject.omit({ id: true, createdAt: true, enabled: true }).extend({
  id: jdbcIdSchema.optional(), familyId: jdbcIdSchema.optional(),
})
export const jdbcDriverInputSchema = jdbcDriverInputObject as unknown as z.ZodType<T.JdbcDriverInput>
export const testJdbcDriverRequestSchema = z.object({ input: jdbcDriverInputObject, ticket: z.string().min(1).max(256), candidateId: z.string().min(1).max(256) }) as unknown as z.ZodType<T.TestJdbcDriverRequest>
export const jdbcLoadTestViewSchema = z.object({
  ok: z.boolean(), url: z.string().min(1).max(4_096).optional(), problem: z.string().min(1).max(4_096).optional(),
}) as unknown as z.ZodType<T.JdbcLoadTestView>
export const testJavaRuntimeRequestSchema = z.object({ settings: javaSettingsSchema }) as unknown as z.ZodType<T.TestJavaRuntimeRequest>
export const jdbcDriverCandidateViewSchema = z.object({
  ticket: z.string().min(1).max(256), jars: z.array(jdbcJarRefObject).min(1), digest: digestSchema,
  driverClass: z.string().min(1), driverVersion: z.string().min(1), driverTitle: z.string().min(1),
  classes: z.array(z.string().min(1)).min(1), candidateId: z.string().min(1).max(256),
  candidates: z.array(z.object({ id: z.string().min(1).max(256), driverClass: z.string().min(1) })).min(1),
  expiresAt: z.number().finite(),
}) as unknown as z.ZodType<T.JdbcDriverCandidateView>
export const saveJdbcDriverRequestSchema = z.object({ input: jdbcDriverInputObject, ticket: z.string().min(1).max(256), candidateId: z.string().min(1).max(256) }) as unknown as z.ZodType<T.SaveJdbcDriverRequest>
export const unloadJdbcDriverRequestSchema = z.object({ driverId: jdbcIdSchema }) as unknown as z.ZodType<T.UnloadJdbcDriverRequest>
export const setJavaSettingsRequestSchema = z.object({ settings: javaSettingsSchema }) as unknown as z.ZodType<T.SetJavaSettingsRequest>
