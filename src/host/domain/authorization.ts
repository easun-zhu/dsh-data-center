import { DomainError, type BindingRole, type SessionBinding } from '../../shared/index.ts'

export type ConnectionId = string
export type SessionId = string

export interface OwnerCaller {
  readonly kind: 'owner'
  readonly principalId: string
}

export interface AgentCaller {
  readonly kind: 'agent'
  readonly agentId: SessionId
  readonly sessionId: SessionId
}

export type Caller = OwnerCaller | AgentCaller

/**
 * The transport passes its already-authenticated peer here. Nothing in a
 * Remote payload, tool argument, or UI store may be used to construct a Caller.
 */
export interface AuthenticatedPeer {
  readonly principal: {
    readonly kind: string
    readonly id?: string
  }
}

/** The subset of DSH's ToolRunContext that identifies the caller. */
export interface ToolInvocationIdentity {
  readonly agent?: { readonly id: SessionId }
}

const issuedCallers = new WeakSet<object>()

function issue<T extends object>(value: T): Readonly<T> {
  const frozen = Object.freeze(value)
  issuedCallers.add(frozen)
  return frozen
}

export function callerFromAuthenticatedPeer(peer: AuthenticatedPeer): OwnerCaller {
  if (peer.principal.kind !== 'owner') {
    throw new DomainError('database/permission-denied', 'Only the local owner may use the SQL workbench.', {
      callerKind: peer.principal.kind,
    })
  }
  return issue({ kind: 'owner' as const, principalId: peer.principal.id ?? 'owner' })
}

/**
 * Reads identity only from the Host-owned ToolRunContext. Tool arguments are
 * deliberately not an input to this function.
 */
export function callerFromToolInvocation(invocation: ToolInvocationIdentity): AgentCaller {
  const id = invocation.agent?.id
  if (!id) {
    throw new DomainError('database/permission-denied', 'Database tools require a Host-owned agent identity.')
  }
  return issue({ kind: 'agent' as const, agentId: id, sessionId: id })
}

export function requireOwner(caller: Caller): OwnerCaller {
  if (!issuedCallers.has(caller) || caller.kind !== 'owner') {
    throw new DomainError('database/permission-denied', 'This operation is restricted to the owner workbench.')
  }
  return caller
}

export function requireAgent(caller: Caller): AgentCaller {
  if (!issuedCallers.has(caller) || caller.kind !== 'agent') {
    throw new DomainError('database/permission-denied', 'This operation is restricted to database tools.')
  }
  return caller
}

export function callerKey(caller: Caller): string {
  if (!issuedCallers.has(caller)) {
    throw new DomainError('database/permission-denied', 'Caller was not issued by the Host.')
  }
  return caller.kind === 'owner'
    ? `owner:${caller.principalId}`
    : `agent:${caller.sessionId}:${caller.agentId}`
}

const FORBIDDEN_AGENT_ARGS = ['origin', 'sessionId', 'agentId', 'connectionId', 'txId'] as const

/**
 * These are capabilities resolved by the Host or dedicated transaction API.
 * A model cannot choose them by adding fields to a tool call.
 */
export function rejectCallerAndTargetFields(args: Readonly<Record<string, unknown>>): void {
  for (const field of FORBIDDEN_AGENT_ARGS) {
    if (Object.prototype.hasOwnProperty.call(args, field)) {
      throw new DomainError('database/invalid-request', `Tool argument "${field}" is Host-owned and cannot be supplied.`, {
        field,
      })
    }
  }
}

/**
 * Writes `id` so it can be a record key: DSH's per-record layout turns a key into a file name and accepts
 * only `[a-zA-Z0-9_-]` (`@deepseek-ai/dsh-storage` backend contract). Session ids are DSH's to shape
 * (`session-<uuid>`, dash-less or bare uuids, ids from external agents) and connection ids are ours (uuids);
 * both pass through unchanged in practice. Every other character becomes `_` + four hex digits of its
 * UTF-16 code unit, a form that never contains `__` —which is what leaves `__` free as a separator.
 */
export function keySegment(id: string): string {
  return id.replace(/[^a-zA-Z0-9-]/g, (char) => `_${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/**
 * `<sessionId>__<connectionId>` —also the storage key, so one conversation may hold several rows.
 * Rows written before D21 were keyed by the session id alone, which never contains `__`, so the two
 * forms cannot collide. (The first D21 build keyed `<sessionId>::<connectionId>`; the per-record unit
 * refused the colons and no workbench session could be opened —M3 finding 51.)
 */
export function bindingKey(sessionId: SessionId, connectionId: ConnectionId): string {
  return `${keySegment(sessionId)}__${keySegment(connectionId)}`
}

const NOT_BOUND = (field: string): DomainError => new DomainError('database/connection-not-bound', 'This conversation has no bound database connection. Mention a connection with @ in the composer and retry.', { field })

/**
 * One conversation has exactly one **primary** connection for its whole lifetime (D15) and, since D21,
 * any number of **comparison** connections the user mentioned with `@` —read-only targets for
 * cross-environment analysis. A connection may serve many conversations. The bindings live in memory
 * and are restored from the storage domain at open; the Domain persists a change before it lands here.
 */
export class SessionBindings {
  readonly #bindings = new Map<string, SessionBinding>()

  /** Binds the primary once; the same connection again only narrows the database, another connection is refused (D15). */
  bind(sessionId: SessionId, connectionId: ConnectionId, boundAt = 0, database: string | null = null): SessionBinding {
    if (!sessionId || !connectionId) {
      throw new DomainError('database/invalid-request', 'sessionId and connectionId are required to bind a conversation.')
    }
    const primary = this.bindingOf(sessionId)
    if (primary !== undefined) {
      if (primary.connectionId === connectionId) return database === null ? primary : this.setDatabase(sessionId, database, connectionId)
      throw new DomainError('database/invalid-request', 'A workbench conversation cannot be rebound to another connection.', {
        field: 'connectionId',
        connectionId: primary.connectionId,
      })
    }
    const record = Object.freeze({ sessionId, connectionId, boundAt, database, role: 'primary' as const })
    this.#bindings.set(bindingKey(sessionId, connectionId), record)
    return record
  }

  /**
   * Puts a connection into the conversation's target set: the primary when it has none yet, otherwise a
     * comparison connection (D21). The same connection again only changes its database scope.
     */
  add(sessionId: SessionId, connectionId: ConnectionId, boundAt = 0, database: string | null = null): SessionBinding {
    if (!sessionId || !connectionId) {
      throw new DomainError('database/invalid-request', 'sessionId and connectionId are required to bind a conversation.')
    }
    const key = bindingKey(sessionId, connectionId)
    const existing = this.#bindings.get(key)
    if (existing !== undefined) {
      const record = Object.freeze({ ...existing, database })
      this.#bindings.set(key, record)
      return record
    }
    const role = this.bindingOf(sessionId) === undefined ? 'primary' : 'comparison'
    const record = Object.freeze({ sessionId, connectionId, boundAt, database, role })
    this.#bindings.set(key, record)
    return record
  }

  /** Drops a comparison connection; the primary stays (D15). Returns whether something was dropped. */
  remove(sessionId: SessionId, connectionId: ConnectionId): boolean {
    const key = bindingKey(sessionId, connectionId)
    if (this.#bindings.get(key)?.role !== 'comparison') return false
    return this.#bindings.delete(key)
  }

  /**
   * Narrows (or widens) a bound connection to one database (M3 round 1). Unlike the primary connection,
   * the database may change at any time; the Domain persists the change before it lands here.
   */
  setDatabase(sessionId: SessionId, database: string | null, connectionId?: ConnectionId): SessionBinding {
    const key = bindingKey(sessionId, connectionId ?? this.connectionOf(sessionId) ?? '')
    const existing = this.#bindings.get(key)
    if (existing === undefined) throw NOT_BOUND('sessionId')
    const record = Object.freeze({ ...existing, database })
    this.#bindings.set(key, record)
    return record
  }

  /**
   * Replays stored bindings (open time). Rows written before D21 carry no `role` and were keyed by
   * session alone: they read as the primary. A duplicate (legacy row plus its D21 rewrite) keeps the
   * newest `boundAt`.
   */
  restore(records: Iterable<SessionBinding | { readonly sessionId: string; readonly connectionId: ConnectionId; readonly boundAt: number; readonly database?: string | null; readonly role?: BindingRole }>): void {
    for (const raw of records) {
      const record = Object.freeze({ sessionId: raw.sessionId, connectionId: raw.connectionId, boundAt: raw.boundAt, database: raw.database ?? null, role: raw.role ?? 'primary' }) as SessionBinding
      const key = bindingKey(record.sessionId, record.connectionId)
      const existing = this.#bindings.get(key)
      if (existing !== undefined && existing.boundAt > record.boundAt) continue
      this.#bindings.set(key, record)
    }
    // Two primaries for one session can only come from a legacy row and a D21 row of different connections
    // (never written that way); the newest wins, the other demotes to comparison.
    const bySession = new Map<SessionId, SessionBinding[]>()
    for (const record of this.#bindings.values()) bySession.set(record.sessionId, [...(bySession.get(record.sessionId) ?? []), record])
    for (const [sessionId, records] of bySession) {
      const primaries = records.filter((record) => record.role === 'primary')
      if (primaries.length <= 1) continue
      primaries.sort((left, right) => right.boundAt - left.boundAt)
      for (const record of primaries.slice(1)) this.#bindings.set(bindingKey(sessionId, record.connectionId), Object.freeze({ ...record, role: 'comparison' }))
    }
  }

  entries(): readonly SessionBinding[] {
    return [...this.#bindings.values()]
  }

  /** Returns the Host-owned primary target; callers never receive a model-selected target. */
  targetFor(caller: Caller): ConnectionId {
    const agent = requireAgent(caller)
    const connectionId = this.connectionOf(agent.sessionId)
    if (!connectionId) throw NOT_BOUND('connectionId')
    return connectionId
  }

  /** The primary connection of a conversation, if bound. */
  connectionOf(sessionId: SessionId): ConnectionId | undefined {
    return this.bindingOf(sessionId)?.connectionId
  }

  /** The database the primary (or one given connection) is narrowed to, or null for its default. */
  databaseOf(sessionId: SessionId, connectionId?: ConnectionId): string | null {
    return (connectionId === undefined ? this.bindingOf(sessionId) : this.#bindings.get(bindingKey(sessionId, connectionId)))?.database ?? null
  }

  /** The primary binding record of a conversation, if bound. */
  bindingOf(sessionId: SessionId): SessionBinding | undefined {
    for (const record of this.#bindings.values()) if (record.sessionId === sessionId && record.role === 'primary') return record
    return undefined
  }

  /** Every binding of a conversation, the primary first (D21). */
  bindingsOf(sessionId: SessionId): readonly SessionBinding[] {
    const records = [...this.#bindings.values()].filter((record) => record.sessionId === sessionId)
    return [...records.filter((record) => record.role === 'primary'), ...records.filter((record) => record.role === 'comparison')]
  }

  /** The binding a tool call's `target` names: absent = the primary; a name = a bound connection's saved name. */
  resolveTarget(sessionId: SessionId, target: string | undefined, nameOf: (connectionId: ConnectionId) => string | undefined): SessionBinding | undefined {
    if (target === undefined || target.trim() === '') return this.bindingOf(sessionId)
    const wanted = target.trim().toLowerCase()
    return this.bindingsOf(sessionId).find((record) => (nameOf(record.connectionId) ?? '').toLowerCase() === wanted)
  }
}

/** Persistence of conversation bindings; implemented over the storage domain (host/storage). */
export interface SessionBindingStore {
  list(): Promise<readonly SessionBinding[]>
  put(record: SessionBinding): Promise<void>
  remove(sessionId: string, connectionId: ConnectionId): Promise<void>
}
