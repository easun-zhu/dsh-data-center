/** Durable control-plane state, outbox records, observability and bootstrap schemas. */
import { z } from 'zod'
import type * as T from '../types.ts'
import {
  connectionRecordSchema, connectionViewSchema, driverCatalogViewSchema, runtimeLimitsViewSchema,
} from './base.ts'
import { runSnapshotSchema } from './query.ts'
import { taskViewSchema } from './tasks.ts'
import {
  aiPolicySchema, preferencesViewSchema, sessionBindingRecordSchema, workspaceDocumentSchema, workspacePreferencesSchema,
} from './workspace.ts'
import { jdbcDriversStateSchema } from './jdbc.ts'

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
export const credentialIntentRecordSchema = z.object({
  schemaVersion: z.literal(1), id: z.string().min(1), connectionId: z.string().min(1),
  keys: z.array(z.string().min(1)), createdAt: z.number(),
}) as unknown as z.ZodType<T.CredentialIntentRecord>
export const controlStateSchema = z.object({
  schemaVersion: z.literal(2), connections: z.record(z.string(), connectionRecordSchema), policy: aiPolicySchema,
  bindings: z.record(z.string(), sessionBindingSetRecordSchema),
  credentialIntents: z.array(credentialIntentRecordSchema).default([]),
  drivers: jdbcDriversStateSchema,
  outbox: z.array(controlOutboxRecordSchema),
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

/* control invalidation watch */
export const controlInvalidationEventSchema = z.object({
  seq: z.number().int().positive(), at: z.number(),
  kind: z.enum(['connection', 'credential', 'binding', 'policy', 'catalog', 'workspace', 'run', 'task']),
  id: z.string().optional(), revision: z.number().optional(), traceId: z.string().optional(),
}) as unknown as z.ZodType<T.ControlInvalidationEvent>
