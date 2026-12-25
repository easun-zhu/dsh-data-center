/** Result slice schemas: buffered result sets and continuation pages. */
import { z } from 'zod'
import { cellValueSchema, columnMetadataSchema } from '@dsh-data-center/driver-sdk/wire'
import type * as T from '../types.ts'
import { observedDiagnosticsSchema, targetScopeSchema, truncatedReason } from './base.ts'

export const resultSetInfoSchema = z.object({
  resultId: z.string(), runId: z.string(), statementIndex: z.number(), resultIndex: z.number().int().nonnegative(), columns: z.array(columnMetadataSchema), scope: targetScopeSchema,
  generationId: z.string(), affectedRows: z.number().optional(), commandTag: z.string().optional(), rowCount: z.number(), byteCount: z.number(),
  hasMore: z.boolean(), sourceClosed: z.boolean(), sourceState: z.enum(['open', 'closed', 'expired', 'detached']),
  truncated: z.array(truncatedReason), createdAt: z.number(), expiresAt: z.number(), continuationMode: z.enum(['cursor', 'offset']).optional(), activeFetch: z.boolean(),
}) as unknown as z.ZodType<T.ResultSetInfo>
const resultPageBaseSchema = z.object({ result: resultSetInfoSchema, rows: z.array(z.array(cellValueSchema)), offset: z.number(), diagnostics: observedDiagnosticsSchema.optional() })
export const resultPageSchema: z.ZodType<T.ResultPage> = resultPageBaseSchema.extend({
  related: z.array(z.lazy(() => resultPageSchema)).optional(),
}) as unknown as z.ZodType<T.ResultPage>
export const resultPageRequestSchema = z.object({ resultId: z.string(), offset: z.number().int().nonnegative(), limit: z.number().int().positive().max(5000) }) as unknown as z.ZodType<T.ResultPageRequest>
export const resultFetchRequestSchema = z.object({ resultId: z.string(), count: z.number().int().positive().max(5000).optional() }) as unknown as z.ZodType<T.ResultFetchRequest>
export const resultReleaseRequestSchema = z.object({ resultId: z.string() }) as unknown as z.ZodType<T.ResultReleaseRequest>
