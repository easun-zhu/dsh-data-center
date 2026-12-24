/** Export task and artifact schemas (task subsystem; gated by query.execute + result.continue). */
import { z } from 'zod'
import type * as T from '../types.ts'
import { actorSchema, failureSchema, targetRequestSchema, targetScopeSchema } from './base.ts'

const taskArtifactRawSchema = z.object({
  id: z.string(), taskId: z.string(), kind: z.literal('export'), filename: z.string(), mime: z.string(), bytes: z.number(),
  createdAt: z.number(), expiresAt: z.number(), state: z.literal('ready'),
})
const taskViewRawSchema = z.object({
  id: z.string(), kind: z.literal('export'), title: z.string(), owner: actorSchema, scope: targetScopeSchema,
  generationId: z.string(), traceId: z.string(), createdAt: z.number(), startedAt: z.number().optional(), finishedAt: z.number().optional(),
  state: z.enum(['queued', 'running', 'stopping', 'succeeded', 'failed', 'cancelled', 'interrupted']), progress: z.number(),
  message: z.string(), error: failureSchema.optional(), counters: z.object({ rows: z.number().optional(), bytes: z.number().optional() }),
  artifacts: z.array(taskArtifactRawSchema),
})
export const taskViewSchema = taskViewRawSchema as unknown as z.ZodType<T.TaskView>
export const persistedTaskRecordSchema = taskViewSchema.and(z.object({ schemaVersion: z.literal(1) })) as unknown as z.ZodType<T.PersistedTaskRecord>
const taskEventBase = { seq: z.number().int().positive(), taskId: z.string(), at: z.number(), traceId: z.string() }
export const taskEventSchema = z.union([
  z.object({ ...taskEventBase, type: z.literal('task/state'), state: z.string(), message: z.string(), progress: z.number() }),
  z.object({ ...taskEventBase, type: z.literal('task/log'), level: z.enum(['info', 'warn', 'error']), text: z.string(), lossy: z.boolean().optional() }),
  z.object({ ...taskEventBase, type: z.literal('task/artifact'), artifact: z.object({}).passthrough() }),
  z.object({ ...taskEventBase, type: z.literal('task/terminal'), state: z.enum(['succeeded', 'failed', 'cancelled', 'interrupted']), error: failureSchema.optional(), artifacts: z.array(z.object({}).passthrough()) }),
]) as unknown as z.ZodType<T.TaskEvent>
export const taskStatusViewSchema = z.object({ task: taskViewSchema, events: z.array(taskEventSchema), nextSeq: z.number(), minSeq: z.number(), resyncRequired: z.boolean().optional() }) as unknown as z.ZodType<T.TaskStatusView>
export const exportTaskRequestSchema = z.object({
  target: targetRequestSchema, sql: z.string().min(1), format: z.enum(['csv', 'jsonl', 'json', 'markdown', 'html', 'xml', 'insert']), filename: z.string().max(120).optional(),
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
