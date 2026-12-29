/** Catalog slice schemas: metadata browsing, DDL, routines and name search. */
import { z } from 'zod'
import { OBJECT_KINDS, objectDescriptionSchema, objectInfoSchema, routineKindSchema, type RoutineSource } from '@dsh-data-center/driver-sdk/wire'
import type * as T from '../types.ts'
import { targetRequestSchema } from './base.ts'

export const catalogListRequestSchema = z.object({ target: targetRequestSchema }) as unknown as z.ZodType<T.CatalogListRequest>
/** Object-kind filter: every entry must be a manifest `ObjectKind` the installed SDK knows. */
export const objectKindsSchema = z.array(z.enum(OBJECT_KINDS)).min(1).max(OBJECT_KINDS.length)
export const catalogObjectsRequestSchema = z.object({
  target: targetRequestSchema, namespace: z.array(z.string()).optional(), limit: z.number().int().positive().max(10000).optional(), kinds: objectKindsSchema.optional(),
}) as unknown as z.ZodType<T.CatalogObjectsRequest>
export const catalogDescribeRequestSchema = z.object({ target: targetRequestSchema, object: z.object({ namespace: z.array(z.string()), name: z.string(), kind: z.string().optional() }) }) as unknown as z.ZodType<T.CatalogDescribeRequest>
export const catalogRoutineSourceRequestSchema = catalogDescribeRequestSchema as unknown as z.ZodType<T.CatalogRoutineSourceRequest>
export const catalogSearchRequestSchema = z.object({
  target: targetRequestSchema, text: z.string().trim().min(1).max(200), namespace: z.array(z.string()).optional(),
  limit: z.number().int().positive().max(200).optional(), kinds: objectKindsSchema.optional(),
}) as unknown as z.ZodType<T.CatalogSearchRequest>
export const catalogListSchema = z.object({
  items: z.array(z.string()),
  defaultNamespace: z.string().optional(),
}) as unknown as z.ZodType<T.CatalogList>
export const catalogObjectsSchema = z.object({ items: z.array(objectInfoSchema), truncated: z.boolean().optional() }) as unknown as z.ZodType<T.CatalogObjects>
export const catalogDescriptionSchema = z.object({ object: objectDescriptionSchema, ddlAvailable: z.boolean() }) as unknown as z.ZodType<T.CatalogDescription>
export const catalogDdlSchema = z.object({ ddl: z.string() }) as unknown as z.ZodType<T.CatalogDdl>
/** Routine kinds come from the SDK (`procedure`, `function`, `package`, `package-body`); `hasBody` tells a package with a body apart. */
export const catalogRoutinesSchema = z.object({ items: z.array(z.object({
  namespace: z.array(z.string()), name: z.string(), kind: routineKindSchema, signature: z.string().optional(), hasBody: z.boolean().optional(),
})) }) as unknown as z.ZodType<T.CatalogRoutines>
export const routineSourceSchema = z.object({
  ref: z.object({ namespace: z.array(z.string()), name: z.string(), kind: z.string().optional() }), source: z.string(),
}) as unknown as z.ZodType<RoutineSource>
export const catalogSearchHitsSchema = z.object({ items: z.array(objectInfoSchema), maybeMore: z.boolean() }) as unknown as z.ZodType<T.CatalogSearchHits>
