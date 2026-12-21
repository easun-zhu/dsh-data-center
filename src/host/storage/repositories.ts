/**
 * The Domain's repository ports, implemented over the storage domain and DSH's credential service.
 * Nothing above `host/` sees a KvTable or a CredentialRef: the service talks to ConnectionStore,
 * PolicyRepository and CredentialResolver only.
 */
import { HISTORY_KEEP, DomainError, type AiPolicy, type AiPreferences, type ConnectionId, type EditorLayout, type FormatPreferences, type HistoryEntry, type HistoryOptions, type HistoryRecord, type ResultsPreferences, type SessionBinding } from '../../shared/index.ts'
import { bindingKey, pageHistory, type ConnectionRecord, type ConnectionStore, type CredentialResolver, type HistoryStore, type PolicyRepository, type SessionBindingStore } from '../domain/index.ts'
import type { ZodType } from 'zod'
import { aiPreferencesRecord, editorLayoutRecord, formatPreferencesRecord, historyPreferencesRecord, resultsPreferencesRecord, type DataCenterDomain, type Preferences } from './spec.ts'

const POLICY_KEY = 'default'
const PREFERENCES_KEY = 'default'

export class DomainConnectionStore implements ConnectionStore {
  readonly #domain: DataCenterDomain

  constructor(domain: DataCenterDomain) {
    this.#domain = domain
  }

  async list(): Promise<readonly ConnectionRecord[]> {
    return [...this.#domain.table('connections').entries()].map(([, record]) => Object.freeze(record))
  }

  async get(id: ConnectionId): Promise<ConnectionRecord | undefined> {
    const record = this.#domain.table('connections').get(id)
    return record === undefined ? undefined : Object.freeze(record)
  }

  async put(record: ConnectionRecord): Promise<void> {
    await this.#domain.table('connections').put(record.id, record)
  }

  async delete(id: ConnectionId): Promise<boolean> {
    return this.#domain.table('connections').delete(id)
  }
}

export class DomainPolicyRepository implements PolicyRepository {
  readonly #domain: DataCenterDomain

  constructor(domain: DataCenterDomain) {
    this.#domain = domain
  }

  async save(next: AiPolicy): Promise<void> {
    await this.#domain.table('policy').update(POLICY_KEY, () => next)
  }
}

export class DomainPreferences {
  readonly #domain: DataCenterDomain

  constructor(domain: DataCenterDomain) {
    this.#domain = domain
  }

  async lastConnectionId(): Promise<ConnectionId | null> {
    return this.#domain.global.get().lastConnectionId
  }

  async setLastConnectionId(id: ConnectionId | null): Promise<void> {
    await this.#domain.global.set({ lastConnectionId: id })
  }

  async layout(): Promise<Readonly<Record<string, string>>> {
    const record: Preferences | undefined = this.#domain.table('preferences').get('default')
    return record === undefined ? {} : record.layout
  }

  /** The editor strip as it was last saved (design §12); null before the first save. */
  async editorLayout(): Promise<EditorLayout | null> {
    return this.#domain.table('preferences').get(PREFERENCES_KEY)?.editor ?? null
  }

  /**
   * Replaces the editor strip, keeping the splitter positions; the record is validated here first so
   * an oversized or malformed strip is refused with a reason instead of failing inside the storage
   * domain.
   */
  async saveEditorLayout(layout: EditorLayout): Promise<void> {
    await this.#saveSection('editor', layout, editorLayoutRecord, 'The editor layout could not be saved: it is malformed or too large.')
  }

  /**
   * Validates one section and writes it over the current record, keeping every other section (M4
   * finding 33: saving the strip keeps the formatter options, the history switch and the AI pane
   * options, and so on). `put` rather than `update`: the record may not exist yet.
   */
  async #saveSection(section: 'editor' | 'format' | 'history' | 'ai' | 'results', value: unknown, schema: ZodType, message: string): Promise<void> {
    const parsed = schema.safeParse(value)
    if (!parsed.success) throw new DomainError('database/invalid-request', message, { fields: parsed.error.issues.map((issue) => issue.path.join('.')) })
    const table = this.#domain.table('preferences')
    const current = table.get(PREFERENCES_KEY)
    await table.put(PREFERENCES_KEY, {
      layout: current?.layout ?? {}, editor: current?.editor ?? null,
      ...(current?.format === undefined ? {} : { format: current.format }),
      ...(current?.history === undefined ? {} : { history: current.history }),
      ...(current?.ai === undefined ? {} : { ai: current.ai }),
      ...(current?.results === undefined ? {} : { results: current.results }),
      ...({ [section]: parsed.data } as Partial<Preferences>),
    })
  }

  /** The formatter options (M4 round 4); null before the first save — the client uses its defaults then. */
  async formatOptions(): Promise<FormatPreferences | null> {
    return this.#domain.table('preferences').get(PREFERENCES_KEY)?.format ?? null
  }

  async saveFormatOptions(options: FormatPreferences): Promise<void> {
    await this.#saveSection('format', options, formatPreferencesRecord, 'The formatting options could not be saved.')
  }

  /** The history switch (M4 round 6, D29); null before the first save, which means enabled. */
  async historyOptions(): Promise<HistoryOptions | null> {
    return this.#domain.table('preferences').get(PREFERENCES_KEY)?.history ?? null
  }

  async saveHistoryOptions(options: HistoryOptions): Promise<void> {
    await this.#saveSection('history', options, historyPreferencesRecord, 'The history options could not be saved.')
  }

  /** The AI pane options (M4 round 13); null before the first save — which means follow the main view. */
  async aiOptions(): Promise<AiPreferences | null> {
    return this.#domain.table('preferences').get(PREFERENCES_KEY)?.ai ?? null
  }

  async saveAiOptions(options: AiPreferences): Promise<void> {
    await this.#saveSection('ai', options, aiPreferencesRecord, 'The AI pane options could not be saved.')
  }

  /** The result-set options (M4 round 14); null before the first save — which means the defaults. */
  async resultsOptions(): Promise<ResultsPreferences | null> {
    return this.#domain.table('preferences').get(PREFERENCES_KEY)?.results ?? null
  }

  async saveResultsOptions(options: ResultsPreferences): Promise<void> {
    await this.#saveSection('results', options, resultsPreferencesRecord, 'The result-set options could not be saved.')
  }
}

/**
 * The execution history (M4 round 6, D29) over the `history` table: rows keyed `<startedAt>-<seq>`, so
 * the newest first is simply the keys in descending order. `list` is what the Remote pages with; `put`,
 * `delete` and `keys` are the Domain's writer port.
 */
export class DomainHistoryStore implements HistoryStore {
  readonly #domain: DataCenterDomain

  constructor(domain: DataCenterDomain) {
    this.#domain = domain
  }

  async put(key: string, record: HistoryRecord): Promise<void> {
    await this.#domain.table('history').put(key, record)
  }

  async delete(key: string): Promise<void> {
    assertHistoryKey(key)
    await this.#domain.table('history').delete(key)
  }

  async keys(): Promise<readonly string[]> {
    return [...this.#domain.table('history').keys()]
  }

  /**
   * One page, newest first (the rule itself is `pageHistory` in the Domain). `limit` defaults to 100
   * and is capped at HISTORY_KEEP; `before` must be a key of this table; `connectionId` null = all.
   */
  async list(options: { readonly connectionId?: string | null; readonly limit?: number; readonly before?: string | null }): Promise<readonly HistoryEntry[]> {
    const limit = options.limit ?? 100
    if (!Number.isInteger(limit) || limit < 1) {
      throw new DomainError('database/invalid-request', 'limit must be a positive integer.', { field: 'limit' })
    }
    if (options.before !== undefined && options.before !== null) assertHistoryKey(options.before)
    const connectionId = options.connectionId ?? null
    if (connectionId !== null && (typeof connectionId !== 'string' || connectionId === '')) {
      throw new DomainError('database/invalid-request', 'connectionId must be a connection id or null.', { field: 'connectionId' })
    }
    return pageHistory(this.#domain.table('history').entries(), { connectionId, limit: Math.min(limit, HISTORY_KEEP), before: options.before ?? null })
  }

  /** Removes every row; what 「清空历史」 calls. Turning the switch off keeps them, only this deletes them. */
  async clear(): Promise<void> {
    for (const key of await this.keys()) await this.#domain.table('history').delete(key)
  }
}

/** Keys are the per-record unit's file names: anything but `[a-zA-Z0-9_-]+` is refused here with a reason, before the unit refuses it. */
function assertHistoryKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(key)) {
    throw new DomainError('database/invalid-request', 'A history key is made of letters, digits, - and _ only.', { field: 'key' })
  }
}

/** Conversation → connection bindings, one row per conversation and connection (`ai_sessions`, design §5.2 / D21). */
export class DomainSessionBindingStore implements SessionBindingStore {
  readonly #domain: DataCenterDomain

  constructor(domain: DataCenterDomain) {
    this.#domain = domain
  }

  async list(): Promise<readonly SessionBinding[]> {
    // Rows written before M3 round 1 carry no `database` (the connection's default), before D21 no `role` (primary).
    return [...this.#domain.table('ai_sessions').entries()].map(([, record]) => Object.freeze({ ...record, database: record.database ?? null, role: record.role ?? 'primary' }))
  }

  async put(record: SessionBinding): Promise<void> {
    await this.#domain.table('ai_sessions').put(bindingKey(record.sessionId, record.connectionId), record)
  }

  async remove(sessionId: string, connectionId: ConnectionId): Promise<void> {
    await this.#domain.table('ai_sessions').delete(bindingKey(sessionId, connectionId))
  }
}

/** The slice of DSH's `ctx.credentials` the resolver needs; the branded ref type stays inside DSH. */
export interface CredentialServiceLike {
  resolve(ref: never): Promise<{ value: string } | undefined>
  describe(ref: never): Promise<{ configured: boolean }>
  set(ref: never, value: string): Promise<void>
  unset(ref: never): Promise<void>
}

/**
 * Values live in DSH's credential store; our records carry only the reference. Without a mounted
 * credential service the launch environment stands in for reads (DSH's own one-shot rule), and a
 * typed password cannot be stored.
 */
export class DshCredentialResolver implements CredentialResolver {
  readonly #credentials: CredentialServiceLike | undefined

  constructor(credentials: CredentialServiceLike | undefined) {
    this.#credentials = credentials
  }

  async resolve(ref: string): Promise<string | undefined> {
    if (this.#credentials === undefined) return ambient(ref)
    return (await this.#credentials.resolve(ref as never))?.value
  }

  async configured(ref: string): Promise<boolean> {
    if (this.#credentials === undefined) return ambient(ref) !== undefined
    return (await this.#credentials.describe(ref as never)).configured
  }

  async store(ref: string, value: string): Promise<void> {
    if (this.#credentials === undefined) {
      throw new DomainError('database/unsupported', 'No credential store is mounted; set the password through the environment instead.', { passwordRef: ref })
    }
    await this.#credentials.set(ref as never, value)
  }

  async remove(ref: string): Promise<void> {
    // Without a credential service the value, if any, is ambient (launch environment): not ours to remove.
    await this.#credentials?.unset(ref as never)
  }
}

function ambient(ref: string): string | undefined {
  const value = process.env[ref]
  return value === undefined || value === '' ? undefined : value
}
