/** Planner slice schemas: estimated and actual explain outcomes. */
import { z } from 'zod'
import { cellValueSchema, jsonValueSchema } from '@dsh-data-center/driver-sdk/wire'
import type * as T from '../types.ts'
import { targetRequestSchema, targetScopeSchema } from './base.ts'

export const explainRequestSchema = z.object({
  target: targetRequestSchema, sql: z.string().min(1), analyze: z.boolean().optional(), params: z.array(cellValueSchema).optional(),
  verbose: z.boolean().optional(), buffers: z.boolean().optional(), costs: z.boolean().optional(), timeoutMs: z.number().int().positive().optional(),
}) as unknown as z.ZodType<T.ExplainRequest>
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
