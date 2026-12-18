import { DomainError } from './errors.ts'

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
 * One interactive workbench conversation is bound to exactly one connection
 * for its lifetime. A connection may have many conversations.
 */
export class SessionBindings {
  readonly #bindings = new Map<SessionId, ConnectionId>()

  bind(sessionId: SessionId, connectionId: ConnectionId): void {
    if (!sessionId || !connectionId) {
      throw new DomainError('database/invalid-request', 'sessionId and connectionId are required to bind a conversation.')
    }
    if (this.#bindings.has(sessionId)) {
      throw new DomainError('database/invalid-request', 'A workbench conversation cannot be rebound to another connection.', {
        field: 'connectionId',
      })
    }
    this.#bindings.set(sessionId, connectionId)
  }

  /** Returns the Host-owned target; callers never receive a model-selected target. */
  targetFor(caller: Caller): ConnectionId {
    const agent = requireAgent(caller)
    const connectionId = this.#bindings.get(agent.sessionId)
    if (!connectionId) {
      throw new DomainError('database/connection-not-bound', 'This conversation has no bound database connection.', {
        field: 'connectionId',
      })
    }
    return connectionId
  }

  connectionOf(sessionId: SessionId): ConnectionId | undefined {
    return this.#bindings.get(sessionId)
  }
}
