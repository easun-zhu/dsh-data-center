/** Query slice schemas: statement runs, run events, snapshots and cancellation. */
import { z } from 'zod'
import { cellValueSchema } from '@dsh-data-center/driver-sdk/wire'
import type * as T from '../types.ts'
import { actorSchema, failureSchema, observedDiagnosticsSchema, targetRequestSchema, targetScopeSchema, truncatedReason } from './base.ts'

export const queryRunRequestSchema = z.object({
  target: targetRequestSchema, sql: z.string().min(1).max(4_000_000), transactionId: z.string().min(1).optional(),
  maxRows: z.number().int().positive().optional(), fetchSize: z.number().int().positive().optional(), maxMb: z.number().positive().optional(),
  cancelOnDetach: z.boolean().optional(), stopOnError: z.boolean().optional(),
}) as unknown as z.ZodType<T.QueryRunRequest>
const statementSummarySchema = z.object({
  index: z.number().int(), sql: z.string(), category: z.string(), risk: z.string(),
  status: z.enum(['pending', 'running', 'completed', 'failed', 'skipped']), resultId: z.string().optional(), resultIds: z.array(z.string()).optional(),
  affectedRows: z.number().optional(), changedRows: z.number().optional(), commandTag: z.string().optional(),
  outParams: z.record(z.string(), cellValueSchema).optional(), diagnostics: observedDiagnosticsSchema.optional(),
  endsTransaction: z.boolean().optional(),
  rowCount: z.number().optional(), durationMs: z.number().optional(), error: failureSchema.optional(),
}) as unknown as z.ZodType<T.StatementSummary>
const eventBase = { seq: z.number().int().positive(), runId: z.string(), at: z.number(), traceId: z.string() }
export const runEventSchema = z.union([
  z.object({ ...eventBase, type: z.literal('run/queued') }),
  z.object({ ...eventBase, type: z.literal('run/started'), generationId: z.string() }),
  z.object({ ...eventBase, type: z.literal('statement/started'), index: z.number().int() }),
  z.object({ ...eventBase, type: z.literal('result/created'), index: z.number().int(), resultId: z.string(), resultIndex: z.number().int().nonnegative().optional() }),
  z.object({
    ...eventBase, type: z.literal('statement/completed'), index: z.number().int(), status: z.literal('completed'), affectedRows: z.number().optional(), changedRows: z.number().optional(),
    commandTag: z.string().optional(), resultIds: z.array(z.string()).optional(), outParams: z.record(z.string(), cellValueSchema).optional(), diagnostics: observedDiagnosticsSchema.optional(),
    rowCount: z.number(), hasMore: z.boolean(), truncated: z.array(truncatedReason),
  }),
  z.object({ ...eventBase, type: z.literal('statement/failed'), index: z.number().int(), error: failureSchema }),
  z.object({ ...eventBase, type: z.literal('run/stopping'), reason: z.enum(['user', 'timeout', 'target-invalidated', 'shutdown', 'client-disconnected']) }),
  z.object({ ...eventBase, type: z.literal('run/terminal'), state: z.enum(['completed', 'failed', 'cancelled']), leaseDisposition: z.enum(['released', 'rolled-back', 'destroyed', 'held-for-result-feed']), resultIds: z.array(z.string()), error: failureSchema.optional(), statements: z.array(statementSummarySchema) }),
]) as unknown as z.ZodType<T.RunEvent>
export const runStartSchema = z.object({ runId: z.string(), state: z.enum(['queued', 'running']) }) as unknown as z.ZodType<T.RunStart>
export const ownerRefSchema = actorSchema as unknown as z.ZodType<T.OwnerRef>
export const runSnapshotSchema = z.object({
  runId: z.string(), state: z.enum(['queued', 'running', 'stopping', 'completed', 'failed', 'cancelled']), target: targetScopeSchema,
  generationId: z.string(), traceId: z.string(), createdAt: z.number(), startedAt: z.number().optional(), finishedAt: z.number().optional(),
  resultIds: z.array(z.string()), statements: z.array(statementSummarySchema), terminal: runEventSchema.optional(),
  transactionId: z.string().optional(), owner: actorSchema, approvalDigest: z.string().optional(),
}) as unknown as z.ZodType<T.RunSnapshot>
export const runStatusViewSchema = z.object({
  run: runSnapshotSchema, events: z.array(runEventSchema), minSeq: z.number(), nextSeq: z.number(), resyncRequired: z.boolean().optional(),
}) as unknown as z.ZodType<T.RunStatusView>
export const runCancelResultSchema = z.object({ accepted: z.boolean(), state: z.string() }) as unknown as z.ZodType<T.RunCancelResult>
export const runWatchRequestSchema = z.object({ runId: z.string(), afterSeq: z.number().int().nonnegative() }) as unknown as z.ZodType<T.RunWatchRequest>
