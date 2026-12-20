/**
 * Connections the Host holds open for browsing (design §4 连接管理区: 库 / 表 / 列 / 索引 / DDL / 会话): one per
 * saved connection for as long as the user keeps it "connected" (context menu 连接 / 断开连接, double-click).
 * A run never touches these — it still opens its own dedicated connection (service.runManual), so this is
 * not a pool and not a second road to a driver: only adapter-internal metadata queries run here.
 * Browsing a connection that is not open uses a transient connection (open → read → close), so the Agent's
 * `db_inspect` (M2) will not depend on UI state.
 */
import {
  DomainError,
  OBJECT_SEARCH_LIMIT, OBJECT_SEARCH_MAX_TEXT, OBJECT_SEARCH_MIN_TEXT,
  type BrowseState, type DatabaseObject, type DbSessionInfo, type EffectiveCapabilities, type ErrorInfo, type IndexObject, type ObjectHit, type ObjectSearchRequest, type RowIdentity, type ServerInfo,
  type RoutineObject, type RoutineRef, type RoutineSource, type TableDescription, type TableFacts, type TableObject, type TableRef,
} from '../../shared/index.ts'
import type { Connection } from '../ports/index.ts'
import { toErrorInfo } from './runner.ts'

export interface BrowseDeps {
  /** Opens a connection for a saved record (ConnectionRegistry.open); throws connection-not-found. */
  readonly open: (connectionId: string) => Promise<Connection>
}

interface Entry {
  readonly connection: Connection
  readonly info: ServerInfo
}

/** Driver codes after which a held connection cannot be trusted any more; the entry is dropped. */
const BROKEN_DRIVER_CODES = new Set([
  'PROTOCOL_CONNECTION_LOST', 'ECONNRESET', 'EPIPE', 'ER_SERVER_SHUTDOWN', 'ER_CLIENT_INTERACTION_TIMEOUT', 'ER_NO_CONNECTION_TO_SERVER', 'ER_QUERY_TIMEOUT',
])
const BROKEN_DOMAIN_CODES = new Set(['database/connection-refused', 'database/timeout', 'database/cancelled'])

function unsupported(capability: string): DomainError {
  return new DomainError('database/unsupported', `This connection does not support ${capability}.`, { capability })
}

function requireName(value: unknown, field: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new DomainError('database/invalid-request', `A ${field} name is required.`, { field })
  }
}

/** `{ database, table, schema? }` with non-blank names; also what the edit entry points check (M3). */
export function assertTableRef(ref: TableRef): void {
  if (ref === null || typeof ref !== 'object') {
    throw new DomainError('database/invalid-request', 'A table reference { database, table } is required.', { field: 'ref' })
  }
  requireName(ref.database, 'database')
  requireName(ref.table, 'table')
  if (ref.schema !== undefined) requireName(ref.schema, 'schema')
}

/** `{ database, name, kind }` with non-blank names and a known kind; also what the routine entry points check (M3). */
export function assertRoutineRef(ref: RoutineRef): void {
  if (ref === null || typeof ref !== 'object') {
    throw new DomainError('database/invalid-request', 'A routine reference { database, name, kind } is required.', { field: 'ref' })
  }
  requireName(ref.database, 'database')
  requireName(ref.name, 'name')
  if (ref.schema !== undefined) requireName(ref.schema, 'schema')
  if (ref.kind !== 'procedure' && ref.kind !== 'function') {
    throw new DomainError('database/invalid-request', 'kind must be procedure or function.', { field: 'kind' })
  }
}

/**
 * The object search's text and limit as the adapter sees them (M4 round 6, D28): the text trimmed and
 * between OBJECT_SEARCH_MIN_TEXT and OBJECT_SEARCH_MAX_TEXT characters, the limit a positive integer
 * clamped to OBJECT_SEARCH_LIMIT. Refusals name the field, as the other request checks do.
 */
export function searchRequestOf(req: ObjectSearchRequest): { readonly text: string; readonly limit: number } {
  if (req === null || typeof req !== 'object') {
    throw new DomainError('database/invalid-request', 'A search request { text } is required.', { field: 'text' })
  }
  const text = typeof req.text === 'string' ? req.text.trim() : ''
  if (text.length < OBJECT_SEARCH_MIN_TEXT) {
    throw new DomainError('database/invalid-request', `A search text needs at least ${OBJECT_SEARCH_MIN_TEXT} characters.`, { field: 'text' })
  }
  if (text.length > OBJECT_SEARCH_MAX_TEXT) {
    throw new DomainError('database/invalid-request', `A search text is at most ${OBJECT_SEARCH_MAX_TEXT} characters.`, { field: 'text' })
  }
  let limit = OBJECT_SEARCH_LIMIT
  if (req.limit !== undefined) {
    if (!Number.isInteger(req.limit) || req.limit < 1) {
      throw new DomainError('database/invalid-request', 'limit must be a positive integer.', { field: 'limit' })
    }
    limit = Math.min(req.limit, OBJECT_SEARCH_LIMIT)
  }
  return Object.freeze({ text, limit })
}

/**
 * The cross-engine half of describeTable (design §14, M3 table-editing reserve): rows can be located
 * stably by a primary key, or by an enforced unique key whose columns are all NOT NULL — a nullable
 * unique key may repeat NULL in MySQL and is no identity, and a prefix / partial index is unique only
 * within its part. Views and key-less tables answer 'none'.
 */
export function deriveRowIdentity(facts: TableFacts): RowIdentity {
  if (facts.kind !== 'table') return 'none'
  const nullable = new Map(facts.columns.map((column) => [column.name, column.nullable]))
  const enforced = (index: IndexObject): boolean => index.partial !== true && index.columns.length > 0 && index.columns.every((name) => nullable.get(name) === false)
  if (facts.indexes.some((index) => index.kind === 'primary' && enforced(index))) return 'primary-key'
  return facts.indexes.some((index) => index.kind === 'unique' && enforced(index)) ? 'unique-key' : 'none'
}

export class BrowseConnections {
  readonly #open: (connectionId: string) => Promise<Connection>
  readonly #entries = new Map<string, Entry>()
  readonly #errors = new Map<string, ErrorInfo>()
  readonly #connecting = new Set<string>()
  readonly #capabilities = new Map<string, EffectiveCapabilities>()
  /** In-flight connects, so two gestures for the same row open one connection, not two. */
  readonly #pending = new Map<string, Promise<BrowseState>>()

  constructor(deps: BrowseDeps) {
    this.#open = deps.open
  }

  /** Opens (or reuses) the browse connection; resolves with the resulting state, also when opening failed. */
  async connect(id: string, signal?: AbortSignal): Promise<BrowseState> {
    const existing = this.#entries.get(id)
    if (existing !== undefined) return { state: 'connected', info: existing.info }
    const pending = this.#pending.get(id)
    if (pending !== undefined) return pending
    this.#connecting.add(id)
    this.#errors.delete(id)
    const opening = this.#openEntry(id, signal).finally(() => {
      this.#pending.delete(id)
      this.#connecting.delete(id)
    })
    this.#pending.set(id, opening)
    return opening
  }

  async #openEntry(id: string, signal?: AbortSignal): Promise<BrowseState> {
    let connection: Connection | undefined
    try {
      signal?.throwIfAborted()
      connection = await this.#open(id)
      signal?.throwIfAborted()
      const info = await connection.serverInfo()
      this.#entries.set(id, { connection, info })
      return { state: 'connected', info }
    } catch (error) {
      await connection?.close().catch(() => undefined)
      const info = toErrorInfo(error)
      this.#errors.set(id, info)
      return { state: 'error', error: info }
    }
  }

  /** Closes the browse connection; also clears a failed connect so the list shows "disconnected". */
  async disconnect(id: string): Promise<void> {
    this.#errors.delete(id)
    await this.forget(id)
  }

  state(id: string): BrowseState {
    if (this.#connecting.has(id)) return { state: 'connecting' }
    const entry = this.#entries.get(id)
    if (entry !== undefined) return { state: 'connected', info: entry.info }
    const error = this.#errors.get(id)
    return error === undefined ? { state: 'disconnected' } : { state: 'error', error }
  }

  /** Every connection that is not plain "disconnected"; the client merges this into its list on load. */
  states(): Readonly<Record<string, BrowseState>> {
    const out: Record<string, BrowseState> = {}
    for (const id of new Set([...this.#entries.keys(), ...this.#errors.keys(), ...this.#connecting])) out[id] = this.state(id)
    return out
  }

  async listDatabases(id: string): Promise<readonly DatabaseObject[]> {
    return this.#read(id, 'object metadata', (connection) => connection.metadata?.listDatabases())
  }

  async listTables(id: string, database: string): Promise<readonly TableObject[]> {
    requireName(database, 'database')
    return this.#read(id, 'object metadata', (connection) => connection.metadata?.listTables(database))
  }

  /** Columns, indexes and foreign keys of one table or view, plus the Domain's row-identity rule. */
  async describeTable(id: string, ref: TableRef): Promise<TableDescription> {
    assertTableRef(ref)
    const facts = await this.#read(id, 'table metadata', (connection) => connection.metadata?.describeTable?.(ref))
    return Object.freeze({ ...facts, rowIdentity: deriveRowIdentity(facts) })
  }

  /** The server's own DDL text for one table or view. */
  async getDdl(id: string, ref: TableRef): Promise<string> {
    assertTableRef(ref)
    return this.#read(id, 'DDL', (connection) => connection.metadata?.getDdl?.(ref))
  }

  /** Stored procedures and functions of one database (M3); `database/unsupported` where the product has none. */
  async listProcedures(id: string, database: string): Promise<readonly RoutineObject[]> {
    requireName(database, 'database')
    return this.#read(id, 'routine metadata', (connection) => connection.metadata?.listProcedures?.(database))
  }

  /** The server's own source text of one routine (M3). */
  async getRoutineSource(id: string, ref: RoutineRef): Promise<RoutineSource> {
    assertRoutineRef(ref)
    return this.#read(id, 'routine source', (connection) => connection.metadata?.getRoutineSource?.(ref))
  }

  /** Objects by name across the connection's databases (M4 round 6, D28); `database/unsupported` where the adapter has no search. */
  async searchObjects(id: string, text: string, options: { readonly limit: number }): Promise<readonly ObjectHit[]> {
    requireName(text, 'text')
    return this.#read(id, 'object search', (connection) => connection.metadata?.searchObjects?.(text, options))
  }

  async listSessions(id: string): Promise<readonly DbSessionInfo[]> {
    return this.#read(id, 'session listing', (connection) => connection.sessions?.list())
  }

  /** Ends another server session over the held (or a transient) connection (M3 会话管理). */
  async killSession(id: string, sessionId: number): Promise<void> {
    await this.#read(id, 'session kill', (connection) => connection.sessions?.kill(sessionId))
  }

  /**
   * Effective capabilities of the saved connection (over the held browse connection, else a transient
   * one). Cached per connection until it is forgotten: the Agent gate asks before every tool call, and
   * the facts only move when the record is edited or the server changes under a held connection.
   */
  async capabilities(id: string): Promise<EffectiveCapabilities> {
    const cached = this.#capabilities.get(id)
    if (cached !== undefined) return cached
    const caps = await this.#read(id, 'capabilities', (connection) => connection.effectiveCapabilities())
    this.#capabilities.set(id, caps)
    return caps
  }

  async serverInfo(id: string): Promise<ServerInfo> {
    return this.#read(id, 'server information', (connection) => connection.serverInfo())
  }

  /** Drops and closes whatever is held for `id` (the record was deleted or edited). */
  async forget(id: string): Promise<void> {
    const entry = this.#entries.get(id)
    this.#entries.delete(id)
    this.#capabilities.delete(id)
    await entry?.connection.close().catch(() => undefined)
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.#entries.keys()].map((id) => this.forget(id)))
    this.#errors.clear()
    this.#capabilities.clear()
  }

  /** Runs one adapter-internal read over the held connection, or a transient one when nothing is held. */
  async #read<T>(id: string, capability: string, read: (connection: Connection) => Promise<T> | undefined): Promise<T> {
    const held = this.#entries.get(id)?.connection
    const connection = held ?? await this.#open(id)
    try {
      const work = read(connection)
      if (work === undefined) throw unsupported(capability)
      return await work
    } catch (error) {
      if (held !== undefined && this.#isBroken(error)) await this.forget(id)
      throw error
    } finally {
      if (held === undefined) await connection.close().catch(() => undefined)
    }
  }

  #isBroken(error: unknown): boolean {
    if (!(error instanceof DomainError)) return false
    if (BROKEN_DOMAIN_CODES.has(error.code)) return true
    return error.code === 'database/driver' && typeof error.details.code === 'string' && BROKEN_DRIVER_CODES.has(error.details.code)
  }
}
