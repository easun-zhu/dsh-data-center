/** Sessions slice schemas: live server-session listing, cancel and termination. */
import { z } from 'zod'
import type * as T from '../types.ts'
import { targetRequestSchema } from './base.ts'

export const serverSessionSchema = z.object({
  id: z.union([z.string(), z.number()]), user: z.string().optional(), host: z.string().optional(), namespace: z.string().nullable().optional(),
  command: z.string().optional(), state: z.string().nullable().optional(), elapsedSeconds: z.number().optional(), statement: z.string().nullable().optional(), self: z.boolean().optional(),
  waitEvent: z.string().nullable().optional(), blockedBy: z.array(z.union([z.string(), z.number()])).optional(),
}) as unknown as z.ZodType<T.ServerSession>
export const catalogSessionsSchema = z.object({ items: z.array(serverSessionSchema) }) as unknown as z.ZodType<T.CatalogSessions>
export const serverSessionKillRequestSchema = z.object({
  target: targetRequestSchema, sessionId: z.union([z.string(), z.number()]), mode: z.enum(['cancel', 'terminate']).optional(),
}) as unknown as z.ZodType<T.ServerSessionKillRequest>
