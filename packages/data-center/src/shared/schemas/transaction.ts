/** Transaction slice schemas: pinned managed transactions and their state journal. */
import { z } from 'zod'
import { isolationLevelSchema } from '@dsh-data-center/driver-sdk/wire'
import type * as T from '../types.ts'
import { actorSchema, failureSchema, targetRequestSchema, targetScopeSchema } from './base.ts'

const transactionOutcome = z.enum(['COMMIT', 'ROLLBACK'])
export const transactionViewSchema = z.object({
  id: z.string(), owner: actorSchema, target: targetScopeSchema, generationId: z.string(), traceId: z.string(),
  state: z.enum(['active', 'settling', 'disposed', 'lost']), inTransaction: z.boolean(), statementCount: z.number(),
  aborted: z.boolean(), isolation: isolationLevelSchema.optional(), readOnly: z.boolean().optional(), savepoints: z.array(z.string()),
  busy: z.boolean(), createdAt: z.number(), lastUsedAt: z.number(), idleExpiresAt: z.number(), error: failureSchema.optional(),
  outcome: transactionOutcome.optional(),
}) as unknown as z.ZodType<T.TransactionView>
export const transactionBeginRequestSchema = z.object({
  target: targetRequestSchema, label: z.string().optional(), isolation: isolationLevelSchema.optional(), readOnly: z.boolean().optional(),
}) as unknown as z.ZodType<T.TransactionBeginRequest>
export const transactionRefSchema = z.object({ transactionId: z.string() }) as unknown as z.ZodType<T.TransactionRef>
/** The savepoint name's character set is checked by the Host with an actionable message. */
const savepointRequest = { target: targetRequestSchema, transactionId: z.string().min(1), name: z.string().min(1).max(64) }
export const transactionSavepointRequestSchema = z.object(savepointRequest) as unknown as z.ZodType<T.TransactionSavepointRequest>
export const transactionRollbackToRequestSchema = z.object(savepointRequest) as unknown as z.ZodType<T.TransactionRollbackToRequest>
export const transactionEventSchema = z.object({
  seq: z.number().int().nonnegative(), at: z.number(), traceId: z.string(), type: z.literal('tx/state'), transactionId: z.string(),
  state: z.enum(['active', 'settling', 'disposed', 'lost']),
  action: z.enum(['begin', 'commit', 'rollback', 'idle-rollback', 'implicit-commit', 'savepoint', 'rollback-to', 'aborted', 'lost']),
  outcome: transactionOutcome.optional(), savepoint: z.string().optional(), aborted: z.boolean().optional(), error: failureSchema.optional(),
}) as unknown as z.ZodType<T.TransactionEvent>
