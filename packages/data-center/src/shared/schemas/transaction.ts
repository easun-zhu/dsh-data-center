/** Transaction slice schemas: pinned managed transactions and their state journal. */
import { z } from 'zod'
import type * as T from '../types.ts'
import { actorSchema, failureSchema, targetRequestSchema, targetScopeSchema } from './base.ts'

export const transactionViewSchema = z.object({
  id: z.string(), owner: actorSchema, target: targetScopeSchema, generationId: z.string(), traceId: z.string(),
  state: z.enum(['active', 'settling', 'disposed', 'lost']), inTransaction: z.boolean(), statementCount: z.number(),
  busy: z.boolean(), createdAt: z.number(), lastUsedAt: z.number(), idleExpiresAt: z.number(), error: failureSchema.optional(),
}) as unknown as z.ZodType<T.TransactionView>
export const transactionBeginRequestSchema = z.object({ target: targetRequestSchema, label: z.string().optional() }) as unknown as z.ZodType<T.TransactionBeginRequest>
export const transactionRefSchema = z.object({ transactionId: z.string() }) as unknown as z.ZodType<T.TransactionRef>
export const transactionEventSchema = z.object({
  seq: z.number().int().nonnegative(), at: z.number(), traceId: z.string(), type: z.literal('tx/state'), transactionId: z.string(),
  state: z.enum(['active', 'settling', 'disposed', 'lost']), action: z.enum(['begin', 'commit', 'rollback', 'idle-rollback', 'lost']), error: failureSchema.optional(),
}) as unknown as z.ZodType<T.TransactionEvent>
