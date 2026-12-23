/** Data-edit slice schemas: parameterised table mutations, digest-bound previews and applies. */
import { z } from 'zod'
import { cellValueSchema as cellSchema } from '@dsh-data-center/driver-sdk/wire'
import type * as T from '../types.ts'
import { targetRequestSchema, targetScopeSchema } from './base.ts'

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
