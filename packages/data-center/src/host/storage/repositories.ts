/**
 * Repositories over the four v2 domains. Runtime ids/results/transactions never enter storage.
 */
import { createHash, randomBytes } from 'node:crypto'
import type {
  AiPolicy, AiPolicySettings, ConnectionRecord, HistoryRecord, PersistedTaskRecord, SessionBindingRecord,
  WorkspaceDocument, WorkspacePreferences,
} from '../../shared/types.ts'
import { aiPolicySchema, connectionRecordSchema, historyRecordSchema, sessionBindingRecordSchema, workspaceDocumentSchema, workspacePreferencesSchema } from '../../shared/schemas.ts'
import {
  defaultWorkspaceDocument, defaultWorkspacePreferences, typedTable, type DataCenterStores,
} from './spec.ts'
import { DomainError } from '../errors.ts'

export const HISTORY_LIMIT = 500
export const HISTORY_SQL_MAX_BYTES = 200_000

export const DEFAULT_AI_POLICY: AiPolicySettings = Object.freeze({
  allowInsert: true, allowUpdate: true, allowDelete: true, allowCreate: true, allowAlter: true, allowDrop: false,
  allowGrant: false, allowCall: true, allowMaintain: false, allowOther: false, confirmBeforeRun: true, confirmNoWhere: true,
})

export class ConnectionRepository {
  readonly #table
  constructor(stores: DataCenterStores) { this.#table = typedTable<ConnectionRecord>(stores.control, 'connections') }
  list(): ConnectionRecord[] {
    return [...this.#table.entries()].map(([, record]) => record).sort((a, b) => a.createdAt - b.createdAt)
  }
  get(id: string): ConnectionRecord | undefined { return this.#table.get(id) }
  async put(record: ConnectionRecord): Promise<void> {
    connectionRecordSchema.parse(record)
    await this.#table.put(record.id, record)
  }
  async delete(id: string): Promise<boolean> { return this.#table.delete(id) }
}

export class PolicyRepository {
  readonly #table
  constructor(stores: DataCenterStores) { this.#table = typedTable<AiPolicy>(stores.control, 'policy') }
  async get(): Promise<AiPolicy> {
    const current = this.#table.get('default')
    if (current !== undefined) return current
    const initial: AiPolicy = { schemaVersion: 1, revision: 0, updatedAt: Date.now(), ...DEFAULT_AI_POLICY }
    await this.#table.put('default', initial)
    return initial
  }
  async update(patch: Partial<AiPolicySettings>, now = Date.now()): Promise<AiPolicy> {
    const current = await this.get()
    const next: AiPolicy = aiPolicySchema.parse({
      ...current, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)),
      revision: current.revision + 1, updatedAt: now,
    })
    await this.#table.put('default', next)
    return next
  }
}

function bindingKey(sessionId: string, connectionId: string): string {
  return createHash('sha256').update(sessionId).update('\0').update(connectionId).digest('base64url')
}

export class BindingRepository {
  readonly #table
  constructor(stores: DataCenterStores) { this.#table = typedTable<SessionBindingRecord>(stores.control, 'bindings') }
  list(): SessionBindingRecord[] { return [...this.#table.entries()].map(([, value]) => value) }
  listSession(sessionId: string): SessionBindingRecord[] {
    return this.list().filter((row) => row.sessionId === sessionId).sort((a, b) => a.boundAt - b.boundAt)
  }
  get(sessionId: string, connectionId: string): SessionBindingRecord | undefined {
    return this.#table.get(bindingKey(sessionId, connectionId))
  }
  async put(record: SessionBindingRecord): Promise<void> {
    sessionBindingRecordSchema.parse(record)
    await this.#table.put(bindingKey(record.sessionId, record.connectionId), record)
  }
  async delete(sessionId: string, connectionId: string): Promise<void> {
    await this.#table.delete(bindingKey(sessionId, connectionId))
  }
}

export class WorkspaceRepository {
  readonly #editor
  readonly #preferences
  constructor(stores: DataCenterStores) {
    this.#editor = typedTable<WorkspaceDocument>(stores.workspace, 'editor')
    this.#preferences = typedTable<WorkspacePreferences>(stores.workspace, 'preferences')
  }
  document(): WorkspaceDocument { return this.#editor.get('document') ?? defaultWorkspaceDocument }
  preferences(): WorkspacePreferences { return this.#preferences.get('preferences') ?? defaultWorkspacePreferences }
  async saveDocument(document: WorkspaceDocument): Promise<void> {
    workspaceDocumentSchema.parse(document)
    await this.#editor.put('document', document)
  }
  async savePreferences(preferences: WorkspacePreferences): Promise<void> {
    workspacePreferencesSchema.parse(preferences)
    await this.#preferences.put('preferences', preferences)
  }
}

export class HistoryRepository {
  readonly #table
  constructor(stores: DataCenterStores) { this.#table = typedTable<HistoryRecord>(stores.history, 'entries') }
  list(request: { connectionId?: string; before?: string; limit?: number } = {}): { items: HistoryRecord[]; nextBefore?: string } {
    const limit = Math.max(1, Math.min(request.limit ?? 100, 500))
    const all = [...this.#table.entries()]
      .map(([key, value]) => ({ key, value }))
      .filter(({ value }) => request.connectionId === undefined || value.connectionId === request.connectionId)
      .sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0))
    const start = request.before === undefined ? 0 : all.findIndex((row) => row.key === request.before) + 1
    const page = all.slice(Math.max(0, start), Math.max(0, start) + limit)
    return { items: page.map((row) => row.value), ...(page.length === limit && start + limit < all.length ? { nextBefore: page.at(-1)!.key } : {}) }
  }
  async append(record: HistoryRecord): Promise<void> {
    historyRecordSchema.parse(record)
    await this.#table.put(record.id, record)
    const keys = [...this.#table.keys()].sort()
    for (const key of keys.slice(0, Math.max(0, keys.length - HISTORY_LIMIT))) await this.#table.delete(key)
  }
  async delete(id: string): Promise<boolean> { return this.#table.delete(id) }
  async clear(): Promise<void> { for (const key of [...this.#table.keys()]) await this.#table.delete(key) }
}

export class TaskRepository {
  readonly #table
  constructor(stores: DataCenterStores) { this.#table = typedTable<PersistedTaskRecord>(stores.tasks, 'tasks') }
  list(): PersistedTaskRecord[] {
    return [...this.#table.entries()].map(([, value]) => value).sort((a, b) => b.createdAt - a.createdAt)
  }
  get(id: string): PersistedTaskRecord | undefined { return this.#table.get(id) }
  async put(record: PersistedTaskRecord): Promise<void> { await this.#table.put(record.id, record) }
  async delete(id: string): Promise<void> { await this.#table.delete(id) }
}

export function historyId(now = Date.now()): string {
  return `${String(now).padStart(13, '0')}-${randomBytes(4).toString('hex')}`
}

export function assertNonEmpty(value: string, label: string): void {
  if (value.trim().length === 0) throw new DomainError('database/bad-request', `${label} must not be empty.`)
}
