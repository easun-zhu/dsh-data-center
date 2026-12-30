/** History, workspace preferences, AI policy and session-binding schemas (workspace/control aggregates). */
import { z } from 'zod'
import type * as T from '../types.ts'
import { failureSchema, runtimeLimitsViewSchema, targetRequestSchema } from './base.ts'

export const historyRecordSchema = z.object({
  schemaVersion: z.literal(2), id: z.string(), at: z.number(), traceId: z.string().optional(), connectionId: z.string(), connectionName: z.string(),
  sql: z.string().max(200_000), durationMs: z.number().nonnegative(), outcome: z.enum(['completed', 'failed', 'cancelled']),
  error: failureSchema.optional(), truncated: z.boolean().optional(),
}) as unknown as z.ZodType<T.HistoryRecord>
export const historyListRequestSchema = z.object({ connectionId: z.string().optional(), before: z.string().optional(), limit: z.number().int().positive().max(500).optional() }) as unknown as z.ZodType<T.HistoryListRequest>
export const historyListSchema = z.object({ items: z.array(historyRecordSchema), nextBefore: z.string().optional() }) as unknown as z.ZodType<T.HistoryList>
const formatPreferencesObjectSchema = z.object({ keywordCase: z.enum(['upper', 'lower', 'preserve']), indent: z.union([z.literal(2), z.literal(4), z.literal('tab')]) })
const resultGridStyleSchema = z.enum(['grid', 'clean', 'compact'])
const resultFieldAlignmentSchema = z.enum(['left', 'center', 'right'])
const resultsPreferencesBaseSchema = z.object({
  fetchSize: z.number().int().min(50).max(5000), maxRows: z.number().int().min(1000).max(1_000_000),
  maxMb: z.number().int().min(8).max(4096), gridStyle: resultGridStyleSchema, zebraStripes: z.boolean(),
  fieldAlignment: resultFieldAlignmentSchema,
})
// Older workspace records predate the display options; the old exclusive `striped` choice becomes
// the clean layout plus the independent zebra-stripe switch.
const resultsPreferencesObjectSchema = z.object({
  fetchSize: z.number().int().min(50).max(5000), maxRows: z.number().int().min(1000).max(1_000_000),
  maxMb: z.number().int().min(8).max(4096),
  gridStyle: z.enum(['grid', 'striped', 'clean', 'compact']).optional(), zebraStripes: z.boolean().optional(),
  fieldAlignment: resultFieldAlignmentSchema.optional(),
}).transform((value) => {
  const legacyStriped = value.gridStyle === 'striped'
  return {
    fetchSize: value.fetchSize, maxRows: value.maxRows, maxMb: value.maxMb,
    gridStyle: legacyStriped ? 'clean' as const : value.gridStyle ?? 'grid' as const,
    zebraStripes: value.zebraStripes ?? legacyStriped,
    fieldAlignment: value.fieldAlignment ?? 'center' as const,
  }
})
export const formatPreferencesSchema = formatPreferencesObjectSchema as unknown as z.ZodType<T.FormatPreferences>
export const resultsPreferencesSchema = resultsPreferencesObjectSchema as unknown as z.ZodType<T.ResultsPreferences>
export const editorTabRecordSchema = z.object({
  id: z.string().min(1).max(64), title: z.string().max(200), text: z.string().max(1_000_000), targetRef: targetRequestSchema.optional(), createdAt: z.number(),
  scriptPath: z.string().min(1).max(1024).optional(), dirty: z.boolean().optional(),
}) as unknown as z.ZodType<T.EditorTabRecord>
export const workspaceDocumentSchema = z.object({
  schemaVersion: z.literal(1), tabs: z.array(editorTabRecordSchema).max(100), activeTabId: z.string().nullable(),
  detailTabs: z.array(z.object({ id: z.string().min(1).max(64), connectionId: z.string().min(1), title: z.string().max(200) })).max(100).optional(),
  activeDetailId: z.string().nullable().optional(),
}) as unknown as z.ZodType<T.WorkspaceDocument>
export const workspacePreferencesSchema = z.object({
  schemaVersion: z.literal(1), format: formatPreferencesSchema, results: resultsPreferencesSchema, historyEnabled: z.boolean(),
  language: z.enum(['zh', 'en']), layout: z.record(z.string(), z.string()),
  scriptsFolder: z.string().min(1).optional(),
}) as unknown as z.ZodType<T.WorkspacePreferences>
export const preferencesPatchSchema = z.object({
  workspace: workspaceDocumentSchema.optional(), format: formatPreferencesObjectSchema.partial().optional(),
  results: resultsPreferencesBaseSchema.partial().optional(), historyEnabled: z.boolean().optional(),
  language: z.enum(['zh', 'en']).optional(), layout: z.record(z.string(), z.string()).optional(),
  scriptsFolder: z.string().min(1).nullable().optional(),
}) as unknown as z.ZodType<T.PreferencesPatch>
/* scripts: the SQL files under the configured folder; every path is folder-rooted with `/` separators. */
export const scriptNodeSchema = z.object({
  name: z.string().min(1).max(255), path: z.string().min(1).max(1024), kind: z.enum(['file', 'folder']),
  children: z.array(z.lazy(() => scriptNodeSchema)).optional(),
}) as unknown as z.ZodType<T.ScriptNode>
export const scriptTreeSchema = z.object({ folder: z.string().min(1).optional(), entries: z.array(scriptNodeSchema) }) as unknown as z.ZodType<T.ScriptTree>
export const scriptFileSchema = z.object({ path: z.string().min(1).max(1024), name: z.string().min(1).max(255), content: z.string().max(2_000_000) }) as unknown as z.ZodType<T.ScriptFile>
export const runtimeLimitsViewSchemaTyped = runtimeLimitsViewSchema as unknown as z.ZodType<T.RuntimeLimitsView>
export const preferencesViewSchema = z.object({ workspace: workspaceDocumentSchema, preferences: workspacePreferencesSchema, runtime: runtimeLimitsViewSchema }) as unknown as z.ZodType<T.PreferencesView>

/* policy */
export const presetCapabilitiesSchema = z.object({
  shell: z.boolean(), files: z.boolean(), skills: z.boolean(), web: z.boolean(), subagents: z.boolean(), planMode: z.boolean(),
  compaction: z.boolean(), automation: z.boolean(), agentContext: z.boolean(), interaction: z.boolean(), extras: z.boolean(),
}) as unknown as z.ZodType<T.PresetCapabilities>
export const aiPolicySchema = z.object({
  schemaVersion: z.literal(1), revision: z.number().int().nonnegative(), updatedAt: z.number(),
  allowInsert: z.boolean(), allowUpdate: z.boolean(), allowDelete: z.boolean(), allowCreate: z.boolean(), allowAlter: z.boolean(),
  allowDrop: z.boolean(), allowGrant: z.boolean(), allowCall: z.boolean(), allowMaintain: z.boolean(), allowOther: z.boolean(),
  confirmBeforeRun: z.boolean(), confirmNoWhere: z.boolean(),
  // Records persisted before the preset switches existed carry none; the Host fills the defaults when it reads one.
  presetCapabilities: presetCapabilitiesSchema.optional(),
}) as unknown as z.ZodType<T.AiPolicy>
export const aiPolicyPatchSchema = z.object({
  allowInsert: z.boolean().optional(), allowUpdate: z.boolean().optional(), allowDelete: z.boolean().optional(),
  allowCreate: z.boolean().optional(), allowAlter: z.boolean().optional(), allowDrop: z.boolean().optional(),
  allowGrant: z.boolean().optional(), allowCall: z.boolean().optional(), allowMaintain: z.boolean().optional(),
  allowOther: z.boolean().optional(), confirmBeforeRun: z.boolean().optional(), confirmNoWhere: z.boolean().optional(),
  presetCapabilities: presetCapabilitiesSchema.optional(),
}) as unknown as z.ZodType<Partial<T.AiPolicySettings>>

/* bindings */
export const sessionBindingRecordSchema = z.object({
  schemaVersion: z.literal(1), sessionId: z.string().min(1), connectionId: z.string().min(1), namespace: z.array(z.string()),
  role: z.enum(['primary', 'comparison']), boundAt: z.number(),
}) as unknown as z.ZodType<T.SessionBindingRecord>
export const sessionBindingInputSchema = z.object({
  sessionId: z.string().min(1), connectionId: z.string().min(1), namespace: z.array(z.string()).optional(), role: z.enum(['primary', 'comparison']).optional(),
}) as unknown as z.ZodType<T.SessionBindingInput>
export const sessionBindingListSchema = z.object({
  sessionId: z.string().min(1),
}) as unknown as z.ZodType<{ readonly sessionId: string }>
