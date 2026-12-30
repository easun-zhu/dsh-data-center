/**
 * Repositories over the four v2 domains. Runtime ids/results/transactions never enter storage.
 */
import { createHash, randomBytes } from 'node:crypto'
import type {
  AiPolicy, AiPolicySettings, ConnectionRecord, ControlOutboxEvent, ControlOutboxRecord, ControlStateRecord, CredentialIntentRecord, PresetCapabilities,
  HistoryRecord, JdbcDriversState, PersistedTaskRecord, SessionBindingRecord, SessionBindingSetRecord, WorkspaceDocument,
  WorkspaceOutboxRecord, WorkspacePreferences, WorkspaceStateRecord,
} from '../../shared/types.ts'
import {
  aiPolicySchema, connectionRecordSchema, controlStateSchema, historyRecordSchema, sessionBindingRecordSchema,
  sessionBindingSetRecordSchema, workspaceDocumentSchema, workspacePreferencesSchema, workspaceStateSchema,
  JAVA_SETTINGS_DEFAULTS, jdbcDriversStateSchema,
} from '../../shared/schemas.ts'
import { PRESET_CAPABILITIES_DEFAULTS, PRESET_CAPABILITY_KEYS } from '../../shared/preset-capabilities.ts'
import {
  defaultWorkspaceDocument, defaultWorkspacePreferences, typedTable, type DataCenterStores,
} from './spec.ts'
import { DomainError } from '../errors.ts'
import { DurableOutbox, type OutboxStateAdapter } from './outbox.ts'
import { StateUnitOfWork } from './state-unit-of-work.ts'

export const HISTORY_LIMIT = 500
export const HISTORY_SQL_MAX_BYTES = 200_000

export const DEFAULT_AI_POLICY: AiPolicySettings = Object.freeze({
  allowInsert: true, allowUpdate: true, allowDelete: true, allowCreate: true, allowAlter: true, allowDrop: false,
  allowGrant: false, allowCall: true, allowMaintain: false, allowOther: false, confirmBeforeRun: true, confirmNoWhere: true,
  presetCapabilities: PRESET_CAPABILITIES_DEFAULTS,
})

/**
 * A policy every reader can treat as complete: a record persisted before the preset switches existed carries
 * no `presetCapabilities`, and a partially written one fills the missing switches with their defaults.
 */
export function normalizeAiPolicy(policy: AiPolicy): AiPolicy {
  const stored = (policy as { readonly presetCapabilities?: Partial<PresetCapabilities> }).presetCapabilities
  if (stored === undefined) return { ...policy, presetCapabilities: PRESET_CAPABILITIES_DEFAULTS }
  return PRESET_CAPABILITY_KEYS.every((key) => typeof stored[key] === 'boolean') ? policy : { ...policy, presetCapabilities: { ...PRESET_CAPABILITIES_DEFAULTS, ...stored } }
}

function initialControlState(): ControlStateRecord {
  return {
    schemaVersion: 2,
    connections: {},
    policy: { schemaVersion: 1, revision: 0, updatedAt: 0, ...DEFAULT_AI_POLICY },
    bindings: {},
    credentialIntents: [],
    drivers: { schemaVersion: 1, java: JAVA_SETTINGS_DEFAULTS, jdbc: [] },
    outbox: [],
    nextOutboxSeq: 1,
  }
}

function initialWorkspaceState(): WorkspaceStateRecord {
  return {
    schemaVersion: 2,
    document: { schemaVersion: 1, revision: 0, updatedAt: 0, value: defaultWorkspaceDocument },
    preferences: { schemaVersion: 1, revision: 0, updatedAt: 0, value: defaultWorkspacePreferences },
    outbox: [],
    nextOutboxSeq: 1,
  }
}

const RESULT_GRID_STYLES: ReadonlySet<unknown> = new Set(['grid', 'clean', 'compact'])
const RESULT_FIELD_ALIGNMENTS: ReadonlySet<unknown> = new Set(['left', 'center', 'right'])

/** Reads use the same default as schema migration, even before the next workspace write. */
function normalizeWorkspacePreferences(preferences: WorkspacePreferences): WorkspacePreferences {
  const stored = preferences.results as { readonly gridStyle?: unknown; readonly zebraStripes?: unknown; readonly fieldAlignment?: unknown }
  const legacyStriped = stored.gridStyle === 'striped'
  const gridStyle = legacyStriped
    ? 'clean'
    : RESULT_GRID_STYLES.has(stored.gridStyle) ? stored.gridStyle as WorkspacePreferences['results']['gridStyle'] : defaultWorkspacePreferences.results.gridStyle
  const zebraStripes = typeof stored.zebraStripes === 'boolean' ? stored.zebraStripes : legacyStriped
  const fieldAlignment = RESULT_FIELD_ALIGNMENTS.has(stored.fieldAlignment)
    ? stored.fieldAlignment as WorkspacePreferences['results']['fieldAlignment']
    : defaultWorkspacePreferences.results.fieldAlignment
  if (stored.gridStyle === gridStyle && stored.zebraStripes === zebraStripes && stored.fieldAlignment === fieldAlignment) return preferences
  return { ...preferences, results: { ...preferences.results, gridStyle, zebraStripes, fieldAlignment } }
}

function appendControlEvents(state: ControlStateRecord, events: readonly ControlOutboxEvent[], at: number): ControlStateRecord {
  if (events.length === 0) return state
  let seq = state.nextOutboxSeq
  const records = events.map((event): ControlOutboxRecord => ({
    schemaVersion: 1, seq: seq++, at, attempts: 0, event,
  }))
  return { ...state, outbox: [...state.outbox, ...records], nextOutboxSeq: seq }
}

function appendWorkspaceEvents(state: WorkspaceStateRecord, events: readonly WorkspaceOutboxRecord['event'][], at: number): WorkspaceStateRecord {
  if (events.length === 0) return state
  let seq = state.nextOutboxSeq
  const records = events.map((event): WorkspaceOutboxRecord => ({
    schemaVersion: 1, seq: seq++, at, attempts: 0, event,
  }))
  return { ...state, outbox: [...state.outbox, ...records], nextOutboxSeq: seq }
}

function withoutCredentialIntent(state: ControlStateRecord, intentId: string | undefined): ControlStateRecord {
  if (intentId === undefined) return state
  const intents = state.credentialIntents ?? []
  if (!intents.some((intent) => intent.id === intentId)) return state
  return { ...state, credentialIntents: intents.filter((intent) => intent.id !== intentId) }
}

export function createControlUnitOfWork(stores: DataCenterStores): StateUnitOfWork<ControlStateRecord> {
  return new StateUnitOfWork(typedTable<ControlStateRecord>(stores.control, 'state'), 'state', initialControlState(), controlStateSchema)
}

export function createWorkspaceUnitOfWork(stores: DataCenterStores): StateUnitOfWork<WorkspaceStateRecord> {
  return new StateUnitOfWork(typedTable<WorkspaceStateRecord>(stores.workspace, 'state'), 'state', initialWorkspaceState(), workspaceStateSchema)
}

const controlOutboxAdapter: OutboxStateAdapter<ControlStateRecord, ControlOutboxRecord> = {
  records: (state) => state.outbox,
  nextSeq: (state) => state.nextOutboxSeq,
  replace: (state, records, nextSeq) => ({ ...state, outbox: records, nextOutboxSeq: nextSeq }),
}

const workspaceOutboxAdapter: OutboxStateAdapter<WorkspaceStateRecord, WorkspaceOutboxRecord> = {
  records: (state) => state.outbox,
  nextSeq: (state) => state.nextOutboxSeq,
  replace: (state, records, nextSeq) => ({ ...state, outbox: records, nextOutboxSeq: nextSeq }),
}

export function createControlOutbox(uow: StateUnitOfWork<ControlStateRecord>, now: () => number): DurableOutbox<ControlStateRecord, ControlOutboxRecord> {
  return new DurableOutbox(uow, controlOutboxAdapter, now)
}

export function createWorkspaceOutbox(uow: StateUnitOfWork<WorkspaceStateRecord>, now: () => number): DurableOutbox<WorkspaceStateRecord, WorkspaceOutboxRecord> {
  return new DurableOutbox(uow, workspaceOutboxAdapter, now)
}

function revisionConflict(entity: string, id: string, expected: number, current: number): DomainError {
  return new DomainError('database/revision-conflict', `${entity} "${id}" changed; reload it before retrying.`, {
    entity, id, expectedRevision: expected, currentRevision: current,
  })
}

export class ConnectionRepository {
  readonly #uow: StateUnitOfWork<ControlStateRecord>
  readonly #now: () => number
  constructor(uow: StateUnitOfWork<ControlStateRecord>, now: () => number = Date.now) {
    this.#uow = uow
    this.#now = now
  }
  list(): ConnectionRecord[] {
    return Object.values(this.#uow.read().connections).sort((a, b) => a.createdAt - b.createdAt)
  }
  get(id: string): ConnectionRecord | undefined { return this.#uow.read().connections[id] }
  credentialIntents(): readonly CredentialIntentRecord[] { return this.#uow.read().credentialIntents ?? [] }
  async stageCredentialIntent(intent: CredentialIntentRecord): Promise<void> {
    await this.#uow.transact((state) => {
      const intents = state.credentialIntents ?? []
      if (intents.some((candidate) => candidate.id === intent.id)) {
        throw new DomainError('database/internal', `Credential intent "${intent.id}" already exists.`)
      }
      return { state: { ...state, credentialIntents: [...intents, intent] }, result: undefined }
    })
  }
  async clearCredentialIntent(intentId: string): Promise<void> {
    await this.#uow.transact((state) => ({ state: withoutCredentialIntent(state, intentId), result: undefined }))
  }
  async create(record: ConnectionRecord, obsoleteCredentialKeys: readonly string[] = [], credentialIntentId?: string): Promise<void> {
    connectionRecordSchema.parse(record)
    if (record.revision !== 1) throw new DomainError('database/internal', 'A new connection must start at revision 1.')
    await this.#uow.transact((state) => {
      if (state.connections[record.id] !== undefined) {
        throw new DomainError('database/already-exists', `Connection "${record.id}" already exists.`, { connectionId: record.id })
      }
      const connections = { ...state.connections, [record.id]: record }
      const base = withoutCredentialIntent({ ...state, connections }, credentialIntentId)
      const next = appendControlEvents(base, [{
        type: 'connection.saved', connectionId: record.id, revision: record.revision, obsoleteCredentialKeys,
      }], this.#now())
      return { state: next, result: undefined }
    })
  }
  async replace(
    expectedRevision: number, record: ConnectionRecord, obsoleteCredentialKeys: readonly string[] = [], credentialIntentId?: string,
  ): Promise<void> {
    connectionRecordSchema.parse(record)
    await this.#uow.transact((state) => {
      const current = state.connections[record.id]
      if (current === undefined) throw new DomainError('database/connection-not-found', `Connection "${record.id}" was not found.`, { connectionId: record.id })
      if (current.revision !== expectedRevision) throw revisionConflict('connection', record.id, expectedRevision, current.revision)
      if (record.revision !== current.revision + 1) throw new DomainError('database/internal', 'A replaced connection must advance its revision by one.')
      const connections = { ...state.connections, [record.id]: record }
      const base = withoutCredentialIntent({ ...state, connections }, credentialIntentId)
      const next = appendControlEvents(base, [{
        type: 'connection.saved', connectionId: record.id, revision: record.revision, obsoleteCredentialKeys,
      }], this.#now())
      return { state: next, result: undefined }
    })
  }
  async delete(
    id: string, expectedRevision: number, credentialKeys: readonly string[] = [],
  ): Promise<readonly { readonly sessionId: string; readonly revision: number }[]> {
    return this.#uow.transact((state) => {
      const current = state.connections[id]
      if (current === undefined) throw new DomainError('database/connection-not-found', `Connection "${id}" was not found.`, { connectionId: id })
      if (current.revision !== expectedRevision) throw revisionConflict('connection', id, expectedRevision, current.revision)
      const connections = { ...state.connections }
      delete connections[id]
      const bindings = { ...state.bindings }
      const changed: { readonly sessionId: string; readonly revision: number }[] = []
      const at = this.#now()
      for (const [sessionId, set] of Object.entries(bindings)) {
        if (!set.bindings.some((binding) => binding.connectionId === id)) continue
        const remaining = set.bindings.filter((binding) => binding.connectionId !== id)
        const nextSet: SessionBindingSetRecord = {
          ...set, revision: set.revision + 1, updatedAt: at, bindings: remaining,
        }
        bindings[sessionId] = nextSet
        changed.push({ sessionId, revision: nextSet.revision })
      }
      const next = appendControlEvents({ ...state, connections, bindings }, [
        { type: 'connection.deleted', connectionId: id, credentialKeys },
        ...changed.map((entry): ControlOutboxEvent => ({ type: 'binding.changed', sessionId: entry.sessionId, revision: entry.revision })),
      ], at)
      return { state: next, result: changed }
    })
  }
}

export class PolicyRepository {
  readonly #uow: StateUnitOfWork<ControlStateRecord>
  readonly #now: () => number
  constructor(uow: StateUnitOfWork<ControlStateRecord>, now: () => number = Date.now) {
    this.#uow = uow
    this.#now = now
  }
  current(): AiPolicy { return normalizeAiPolicy(this.#uow.read().policy) }
  async get(): Promise<AiPolicy> { return this.current() }
  async update(patch: Partial<AiPolicySettings>, expectedRevision: number, now = this.#now()): Promise<AiPolicy> {
    return this.#uow.transact((state) => {
      const current = normalizeAiPolicy(state.policy)
      if (current.revision !== expectedRevision) throw revisionConflict('policy', 'default', expectedRevision, current.revision)
      const next = aiPolicySchema.parse({
        ...current, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)),
        revision: current.revision + 1, updatedAt: now,
      })
      return {
        state: appendControlEvents({ ...state, policy: next }, [{ type: 'policy.changed', revision: next.revision }], now),
        result: normalizeAiPolicy(next),
      }
    })
  }
}

/**
 * `controlState.drivers`: the JDBC driver configurations and the shared Java runtime settings.
 * A record written before the JDBC settings existed reads back with the defaults; the dialog
 * re-reads the whole state after every change, so no outbox event is appended.
 */
export class JdbcRepository {
  readonly #uow: StateUnitOfWork<ControlStateRecord>
  constructor(uow: StateUnitOfWork<ControlStateRecord>) { this.#uow = uow }

  current(): JdbcDriversState { return this.#readOf(this.#uow.read()) }

  async get(): Promise<JdbcDriversState> { return this.current() }

  /** Applies one change under the control unit of work; the schema validates the result before it is written. */
  async update(change: (drivers: JdbcDriversState) => JdbcDriversState): Promise<JdbcDriversState> {
    return this.#uow.transact((state) => {
      const next = jdbcDriversStateSchema.parse(change(this.#readOf(state)))
      return { state: { ...state, drivers: next }, result: next }
    })
  }

  #readOf(state: ControlStateRecord): JdbcDriversState {
    const stored = state.drivers as Partial<JdbcDriversState> | undefined
    if (stored === undefined || stored.schemaVersion !== 1) return { schemaVersion: 1, java: JAVA_SETTINGS_DEFAULTS, jdbc: [] }
    return { schemaVersion: 1, java: { ...JAVA_SETTINGS_DEFAULTS, ...stored.java }, jdbc: stored.jdbc ?? [] }
  }
}

export class BindingRepository {
  readonly #uow: StateUnitOfWork<ControlStateRecord>
  readonly #now: () => number
  constructor(uow: StateUnitOfWork<ControlStateRecord>, now: () => number = Date.now) {
    this.#uow = uow
    this.#now = now
  }
  list(): SessionBindingRecord[] { return Object.values(this.#uow.read().bindings).flatMap((set) => [...set.bindings]) }
  listSession(sessionId: string): SessionBindingRecord[] {
    return [...this.snapshot(sessionId).bindings].sort((a, b) => a.boundAt - b.boundAt)
  }
  snapshot(sessionId: string): SessionBindingSetRecord {
    return this.#uow.read().bindings[sessionId] ?? {
      schemaVersion: 1, sessionId, revision: 0, updatedAt: 0, bindings: [],
    }
  }
  get(sessionId: string, connectionId: string): SessionBindingRecord | undefined {
    return this.snapshot(sessionId).bindings.find((binding) => binding.connectionId === connectionId)
  }
  async replace(
    sessionId: string, expectedRevision: number, bindings: readonly SessionBindingRecord[], requireConnectionId?: string,
  ): Promise<SessionBindingSetRecord> {
    for (const binding of bindings) sessionBindingRecordSchema.parse(binding)
    return this.#uow.transact((state) => {
      const current = state.bindings[sessionId] ?? {
        schemaVersion: 1 as const, sessionId, revision: 0, updatedAt: 0, bindings: [],
      }
      if (current.revision !== expectedRevision) throw revisionConflict('binding-set', sessionId, expectedRevision, current.revision)
      if (requireConnectionId !== undefined && state.connections[requireConnectionId] === undefined) {
        throw new DomainError('database/connection-not-found', `Connection "${requireConnectionId}" was not found.`, { connectionId: requireConnectionId })
      }
      const at = this.#now()
      const next = sessionBindingSetRecordSchema.parse({
        schemaVersion: 1, sessionId, revision: current.revision + 1, updatedAt: at, bindings: [...bindings],
      }) as SessionBindingSetRecord
      const sets = { ...state.bindings, [sessionId]: next }
      return {
        state: appendControlEvents({ ...state, bindings: sets }, [
          { type: 'binding.changed', sessionId, revision: next.revision },
        ], at),
        result: next,
      }
    })
  }
}

export class WorkspaceRepository {
  readonly #uow: StateUnitOfWork<WorkspaceStateRecord>
  readonly #now: () => number
  constructor(uow: StateUnitOfWork<WorkspaceStateRecord>, now: () => number = Date.now) {
    this.#uow = uow
    this.#now = now
  }
  state(): WorkspaceStateRecord { return this.#uow.read() }
  document(): WorkspaceDocument { return this.state().document.value }
  preferences(): WorkspacePreferences { return normalizeWorkspacePreferences(this.state().preferences.value) }
  async update(input: {
    readonly document?: { readonly expectedRevision: number; readonly value: WorkspaceDocument }
    readonly preferences?: { readonly expectedRevision: number; readonly value: WorkspacePreferences }
  }): Promise<{ readonly document: WorkspaceDocument; readonly preferences: WorkspacePreferences }> {
    if (input.document !== undefined) workspaceDocumentSchema.parse(input.document.value)
    if (input.preferences !== undefined) workspacePreferencesSchema.parse(input.preferences.value)
    return this.#uow.transact((state) => {
      const at = this.#now()
      let document = state.document
      let preferences = state.preferences
      if (input.document !== undefined) {
        if (document.revision !== input.document.expectedRevision) {
          throw revisionConflict('workspace-document', 'document', input.document.expectedRevision, document.revision)
        }
        document = { schemaVersion: 1, revision: document.revision + 1, updatedAt: at, value: input.document.value }
      }
      if (input.preferences !== undefined) {
        if (preferences.revision !== input.preferences.expectedRevision) {
          throw revisionConflict('workspace-preferences', 'preferences', input.preferences.expectedRevision, preferences.revision)
        }
        preferences = { schemaVersion: 1, revision: preferences.revision + 1, updatedAt: at, value: input.preferences.value }
      }
      const next = appendWorkspaceEvents({ ...state, document, preferences }, [{
        type: 'workspace.changed',
        ...(input.document === undefined ? {} : { documentRevision: document.revision }),
        ...(input.preferences === undefined ? {} : { preferencesRevision: preferences.revision }),
      }], at)
      return { state: next, result: { document: document.value, preferences: preferences.value } }
    })
  }
  flush(): Promise<void> { return this.#uow.flush() }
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

/** Stable per run so outbox redelivery after a crash overwrites the same history row. */
export function historyIdForRun(runId: string, now = Date.now()): string {
  return `${String(now).padStart(13, '0')}-${createHash('sha256').update(runId).digest('hex').slice(0, 12)}`
}

export function assertNonEmpty(value: string, label: string): void {
  if (value.trim().length === 0) throw new DomainError('database/bad-request', `${label} must not be empty.`)
}
