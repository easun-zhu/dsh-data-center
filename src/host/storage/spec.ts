/**
 * Storage domain `dsh_data_center` v1 (design §11): connections (no secrets, with revision) · policy (AI
 * switches, confirmation rules) · preferences (layout) · ai_sessions (conversation → connection). Run ids,
 * results, transactions and live credentials are runtime objects and never land here. Adding a table
 * needs no version bump: under `per-record` a missing table is simply empty, and no record schema changed.
 *
 * The zod schemas are the runtime validation DSH's storage-domain enforces at its durable boundary.
 * `DataCenterDomain` below is the handle as this package uses it; it is spelled out by hand because the
 * facility's inferred types are too deep for tsc to instantiate through a spec of this size.
 */
import { defineDomain, domainTable, type DomainSpec } from '@deepseek-ai/dsh-storage-domain'
import z, { type ZodType } from 'zod'
import type { AiPolicy, AiPreferences, EditorLayout, FormatPreferences, ResultsPreferences, SessionBinding } from '../../shared/index.ts'
import type { ConnectionRecord } from '../domain/index.ts'

const engine = z.enum(['mysql', 'postgres', 'sqlite', 'oracle'])
const flavor = z.enum(['native', 'oceanbase'])
const tls = z.enum(['disabled', 'unverified', 'verified'])

export const connectionRecord = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  engine,
  flavor,
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  user: z.string().min(1),
  database: z.string(),
  auth: z.union([
    z.object({ kind: z.literal('none') }),
    z.object({ kind: z.literal('env'), passwordRef: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }),
  ]),
  tls,
  readOnly: z.boolean(),
  revision: z.number().int().nonnegative(),
  createdAt: z.number(),
  updatedAt: z.number(),
  // Added in M4 round 5 (D27); records written before it carry neither and read as "no environment / neutral".
  environment: z.string().max(30).optional(),
  color: z.enum(['business', 'success', 'warn', 'error', 'neutral']).optional(),
})

export const aiPolicyRecord = z.object({
  allowInsert: z.boolean(),
  allowUpdate: z.boolean(),
  allowDelete: z.boolean(),
  allowCreate: z.boolean(),
  allowAlter: z.boolean(),
  allowDrop: z.boolean(),
  allowGrant: z.boolean(),
  allowCall: z.boolean(),
  allowMaintain: z.boolean(),
  allowOther: z.boolean(),
  confirmBeforeRun: z.boolean(),
  confirmNoWhere: z.boolean(),
  revision: z.number().int().nonnegative(),
})

/** Bounds of the persisted editor strip (design §12): the record is one JSON document, so both stay finite. */
export const EDITOR_TABS_MAX = 100
export const EDITOR_TEXT_MAX = 1_000_000

/** The editor strip as persisted; validated at the durable boundary like every other record. */
export const editorLayoutRecord = z.object({
  tabs: z.array(z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('sql'),
      id: z.string().min(1).max(64),
      title: z.string().max(200),
      text: z.string().max(EDITOR_TEXT_MAX),
      database: z.object({ connectionId: z.string().min(1), name: z.string() }).nullable(),
    }),
    z.object({
      kind: z.literal('connection'),
      id: z.string().min(1).max(64),
      title: z.string().max(200),
      connectionId: z.string().min(1),
    }),
  ])).max(EDITOR_TABS_MAX),
  activeId: z.string().nullable(),
})

/**
 * Splitter positions (design §4) as CSS length strings, keyed by splitter name; `editor` is the editor
 * strip as the user left it (design §12 store `editor`: SQL text, each tab's database, detail tabs,
 * the active tab — never transactions or runs).
 */
export interface Preferences {
  readonly layout: Readonly<Record<string, string>>
  /** Added in M3 round 11; records written before it have no field and read as "nothing to restore". */
  readonly editor?: EditorLayout | null
  /** Added in M4 round 4 (formatter options); absent means the defaults. */
  readonly format?: FormatPreferences | null
  /** Added in M4 round 6 (execution history switch, D29); absent means enabled, the default. */
  readonly history?: { readonly enabled: boolean } | null
  /** Added in M4 round 13 (AI pane: the Workspace 「新对话」 creates conversations in); absent means follow the main view. */
  readonly ai?: AiPreferences | null
  /** Added in M4 round 14 (result sets: 每次取回 and the per-result budget, 续取); absent means the defaults. */
  readonly results?: ResultsPreferences | null
}

export const formatPreferencesRecord = z.object({
  keywordCase: z.enum(['upper', 'lower', 'preserve']),
  indent: z.union([z.literal(2), z.literal(4), z.literal('tab')]),
})

/** The AI pane options (`preferences.ai`, M4 round 13): a Workspace id, '' = follow the main view. */
export const aiPreferencesRecord = z.object({
  workspaceId: z.string(),
})

/** The result-set options (`preferences.results`, M4 round 14): rows per fetch, and the most rows / megabytes one result buffers. */
export const resultsPreferencesRecord = z.object({
  fetchSize: z.number().int().min(50).max(5_000),
  maxRows: z.number().int().min(1_000).max(1_000_000),
  maxMb: z.number().int().min(8).max(4_096),
})

/**
 * Workbench conversation → connection binding (design §5.2, D15 / D21): one row per conversation and
 * connection, keyed `bindingKey(sessionId, connectionId)` = `<sessionId>__<connectionId>` with each id
 * escaped to the per-record key alphabet (`[a-zA-Z0-9_-]`, which every key here must match because it
 * becomes a file name). Rows written before D21 were keyed by the session id alone and carry no `role`:
 * they read as the primary. A conversation whose connection was deleted keeps its row as history; the
 * tools then fail with connection-not-found.
 */
export const sessionBindingRecord = z.object({
  sessionId: z.string().min(1),
  connectionId: z.string().min(1),
  boundAt: z.number(),
  // Added in M3 round 1; records written before it have no field and read as "the connection's default".
  database: z.string().nullable().optional(),
  // Added with D21; records written before it read as the primary connection.
  role: z.enum(['primary', 'comparison']).optional(),
})

/**
 * One diagnostics record (M2 finding 22): what the Host did around `/db` and the tools entry, in order.
 * A ring of the last 60 records; read from `storages/dsh_data_center/diagnostics/*.json` when a trial
 * on the user's machine needs explaining and the Host log is not at hand. Never a secret.
 */
export const diagnosticRecord = z.object({
  at: z.number(),
  kind: z.string().min(1),
  detail: z.string(),
})

// Imported here, next to its only use, so the record types above stay untouched while they are being edited.
import { HISTORY_SQL_MAX, type HistoryRecord } from '../../shared/index.ts'

/**
 * One execution-history row (M4 round 6, D29): the owner's manual runs as a ring of the last 500. The key
 * `<startedAt 13 digits>-<seq 4 digits>` (domain/history.ts `historyKey`) is not part of the record; key
 * order is time order. The SQL is clipped before it gets here (HISTORY_SQL_MAX bytes of UTF-8), and the
 * bound repeats that so an oversized row can never be written. Like every row here it may contain
 * literal data from the statements — the settings page says so.
 */
export const historyRecord = z.object({
  at: z.number(),
  connectionId: z.string().min(1),
  database: z.string(),
  sql: z.string().max(HISTORY_SQL_MAX),
  durationMs: z.number().nonnegative().optional(),
  state: z.enum(['running', 'completed', 'cancelled', 'failed']),
  error: z.object({ code: z.string().min(1) }).optional(),
  truncated: z.boolean(),
})

/** The history switch (`preferences.history`, D29). */
export const historyPreferencesRecord = z.object({
  enabled: z.boolean(),
})

/** Explicit value types: inferring them through zod v4 object types is what trips TS2589. */
function table<V>(schema: ZodType<V>): ReturnType<typeof domainTable<string, V>> {
  return domainTable<string, V>(schema)
}

const rawSpec = {
  name: 'dsh_data_center',
  version: 1,
  layout: 'per-record',
  tables: {
    connections: table<ConnectionRecord>(connectionRecord as unknown as ZodType<ConnectionRecord>),
    policy: table<AiPolicy>(aiPolicyRecord as unknown as ZodType<AiPolicy>),
    preferences: table<Preferences>(z.object({
      layout: z.record(z.string(), z.string()),
      editor: editorLayoutRecord.nullable().optional() as unknown as ZodType<EditorLayout | null | undefined>,
      format: formatPreferencesRecord.nullable().optional() as unknown as ZodType<FormatPreferences | null | undefined>,
      history: historyPreferencesRecord.nullable().optional() as unknown as ZodType<{ readonly enabled: boolean } | null | undefined>,
      ai: aiPreferencesRecord.nullable().optional() as unknown as ZodType<AiPreferences | null | undefined>,
      results: resultsPreferencesRecord.nullable().optional() as unknown as ZodType<ResultsPreferences | null | undefined>,
    }) as unknown as ZodType<Preferences>),
    // Table names must match /^[a-z][a-z0-9_]*$/ (storage-domain spec rule).
    ai_sessions: table<SessionBinding>(sessionBindingRecord as unknown as ZodType<SessionBinding>),
    diagnostics: table<DiagnosticRecord>(diagnosticRecord as unknown as ZodType<DiagnosticRecord>),
    history: table<HistoryRecord>(historyRecord as unknown as ZodType<HistoryRecord>),
  },
  global: {
    schema: z.object({ lastConnectionId: z.string().nullable() }) as unknown as ZodType<{ lastConnectionId: string | null }>,
    initial: { lastConnectionId: null as string | null },
  },
}

/**
 * Cast to the facility's base type: checking the literal against `S extends DomainSpec` makes tsc
 * instantiate zod's object types through the generic and give up (TS2589); the handle type below is
 * hand-written anyway, so no inference is needed from this value.
 */
export const dataCenterSpec = defineDomain(rawSpec as unknown as DomainSpec)

/** The slice of a KvTable this package relies on. */
export interface KvTableLike<V> {
  get(key: string): V | undefined
  entries(): IterableIterator<[string, V]>
  keys(): IterableIterator<string>
  readonly size: number
  put(key: string, value: V): Promise<void>
  delete(key: string): Promise<boolean>
  update(key: string, fn: (current: V) => V): Promise<V>
}

export interface DataCenterDomain {
  readonly name: string
  table(name: 'connections'): KvTableLike<ConnectionRecord>
  table(name: 'policy'): KvTableLike<AiPolicy>
  table(name: 'preferences'): KvTableLike<Preferences>
  table(name: 'ai_sessions'): KvTableLike<SessionBinding>
  table(name: 'diagnostics'): KvTableLike<DiagnosticRecord>
  table(name: 'history'): KvTableLike<HistoryRecord>
  readonly global: { get(): { lastConnectionId: string | null }; set(value: { lastConnectionId: string | null }): Promise<void> }
  close(): Promise<void>
}

/** One row of the `diagnostics` table. */
export interface DiagnosticRecord {
  readonly at: number
  readonly kind: string
  readonly detail: string
}

/** Opens the domain through `ctx.storageDomain`, presenting the hand-written handle type. */
export async function openDataCenterDomain(storageDomain: { open(spec: unknown): Promise<unknown> }): Promise<DataCenterDomain> {
  return (await storageDomain.open(dataCenterSpec)) as unknown as DataCenterDomain
}
