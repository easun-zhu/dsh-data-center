import { requireOwner, callerKey, type Caller } from './authorization.ts'
import { DomainError } from '../../shared/index.ts'
import type { SqlCategory } from './sql-risk.ts'

export interface PolicyStatement {
  readonly categories: readonly SqlCategory[]
  readonly noWhere: boolean
  /** Row-locking read (FOR UPDATE & co.): never a plain read, never a write switch. */
  readonly locks?: boolean
}

export interface ConnectionPolicyFacts {
  readonly readOnly: boolean
}

export interface AiPolicySettings {
  readonly allowInsert: boolean
  readonly allowUpdate: boolean
  readonly allowDelete: boolean
  readonly allowCreate: boolean
  readonly allowAlter: boolean
  readonly allowDrop: boolean
  readonly allowGrant: boolean
  readonly allowCall: boolean
  readonly allowMaintain: boolean
  readonly allowOther: boolean
  readonly confirmBeforeRun: boolean
  readonly confirmNoWhere: boolean
}

export interface AiPolicy extends AiPolicySettings {
  /** Bumped by every owner update. Approval tickets are bound to this value. */
  readonly revision: number
}

export const DEFAULT_AI_POLICY: Readonly<AiPolicy> = Object.freeze({
  allowInsert: false,
  allowUpdate: false,
  allowDelete: false,
  allowCreate: false,
  allowAlter: false,
  allowDrop: false,
  allowGrant: false,
  allowCall: false,
  allowMaintain: false,
  allowOther: false,
  confirmBeforeRun: true,
  confirmNoWhere: true,
  revision: 1,
})

export type SwitchName = Exclude<keyof AiPolicySettings, 'confirmBeforeRun' | 'confirmNoWhere'>

export const SWITCH_BY_CATEGORY: Readonly<Partial<Record<SqlCategory, SwitchName>>> = Object.freeze({
  insert: 'allowInsert',
  update: 'allowUpdate',
  delete: 'allowDelete',
  create: 'allowCreate',
  alter: 'allowAlter',
  drop: 'allowDrop',
  grant: 'allowGrant',
  call: 'allowCall',
  maintain: 'allowMaintain',
  other: 'allowOther',
})

export interface PolicyReason {
  readonly code:
    | 'connection-readonly'
    | 'switch-off'
    | 'confirmation-required'
    | 'confirmation-no-where'
    | 'locking-read'
    | 'raw-transaction-control'
  readonly category?: SqlCategory
  readonly switch?: SwitchName
}

export type PolicyDecision =
  | { readonly outcome: 'allow'; readonly requiresScriptLease?: true }
  | { readonly outcome: 'ask'; readonly reasons: readonly PolicyReason[] }
  | { readonly outcome: 'deny'; readonly reasons: readonly PolicyReason[] }

function freezeDecision(decision: PolicyDecision): PolicyDecision {
  if (decision.outcome === 'allow') return Object.freeze(decision)
  return Object.freeze({ ...decision, reasons: Object.freeze(decision.reasons.map((r) => Object.freeze(r))) })
}

/**
 * Agent-only policy. The result is advice for the Agent gate; it is never a
 * security boundary against a principal with database credentials.
 */
export function decideAgent(
  statements: readonly PolicyStatement[],
  connection: ConnectionPolicyFacts,
  policy: AiPolicy,
): PolicyDecision {
  if (statements.length === 0) {
    return freezeDecision({ outcome: 'deny', reasons: [{ code: 'switch-off', category: 'other' }] })
  }

  const denied: PolicyReason[] = []
  const asked: PolicyReason[] = []

  for (const statement of statements) {
    if (statement.categories.length === 0) {
      denied.push({ code: 'switch-off', category: 'other' })
      continue
    }
    if (statement.locks) {
      // Locks block other sessions; they are confirmed even when every write
      // switch is off, and refused outright on a read-only connection.
      if (connection.readOnly) denied.push({ code: 'connection-readonly', category: 'read' })
      else asked.push({ code: 'locking-read' })
    }
    for (const category of statement.categories) {
      if (category === 'read') continue

      if (category === 'transaction-control') {
        denied.push({ code: 'raw-transaction-control', category })
        continue
      }
      if (connection.readOnly) {
        denied.push({ code: 'connection-readonly', category })
        continue
      }

      const switchName = SWITCH_BY_CATEGORY[category]
      if (!switchName || !policy[switchName]) {
        denied.push({ code: 'switch-off', category, switch: switchName })
        continue
      }

      if ((category === 'update' || category === 'delete') && statement.noWhere && policy.confirmNoWhere) {
        asked.push({ code: 'confirmation-no-where', category })
      }
      if (policy.confirmBeforeRun) {
        asked.push({ code: 'confirmation-required', category })
      }
    }
  }

  if (denied.length > 0) return freezeDecision({ outcome: 'deny', reasons: denied })
  if (asked.length > 0) return freezeDecision({ outcome: 'ask', reasons: asked })
  return freezeDecision({ outcome: 'allow' })
}

/**
 * Manual owner execution is not subject to AI switches. Raw transaction
 * control inside a script is allowed only through the script-level connection
 * lease (`requiresScriptLease`): the whole script runs on one pinned
 * connection and the lease is cleaned up by releaseAfterRun, so a transaction
 * can never leak back into the pool.
 */
export function decideManual(
  statements: readonly PolicyStatement[],
  connection: ConnectionPolicyFacts,
): PolicyDecision {
  if (statements.length === 0) return freezeDecision({ outcome: 'allow' })
  const denied: PolicyReason[] = []
  let requiresScriptLease = false
  for (const statement of statements) {
    if (statement.locks && connection.readOnly) denied.push({ code: 'connection-readonly', category: 'read' })
    for (const category of statement.categories) {
      if (category === 'transaction-control') {
        requiresScriptLease = true
      } else if (connection.readOnly && category !== 'read') {
        denied.push({ code: 'connection-readonly', category })
      }
    }
  }
  if (denied.length > 0) return freezeDecision({ outcome: 'deny', reasons: denied })
  return freezeDecision(requiresScriptLease ? { outcome: 'allow', requiresScriptLease: true } : { outcome: 'allow' })
}

export interface PolicyRepository {
  /** Persist the complete next policy. A successful return means durable. */
  save(next: AiPolicy): Promise<void>
}

/**
 * Live policy snapshot. This deliberately is not part of plugin Config or its
 * reload lifecycle. Updates only touch policy and bump its revision.
 */
export class PolicyService {
  #current: Readonly<AiPolicy>
  #tail: Promise<void> = Promise.resolve()
  readonly #repository: PolicyRepository

  constructor(initial: AiPolicy, repository: PolicyRepository) {
    this.#current = Object.freeze({ ...initial })
    this.#repository = repository
  }

  snapshot(): Readonly<AiPolicy> {
    return this.#current
  }

  async update(caller: Caller, patch: Partial<AiPolicySettings>): Promise<Readonly<AiPolicy>> {
    requireOwner(caller)
    const allowed = new Set<string>([...Object.keys(DEFAULT_AI_POLICY), 'revision'])
    for (const [key, value] of Object.entries(patch)) {
      if (!allowed.has(key) || key === 'revision') {
        throw new DomainError('database/invalid-request', `Unknown or Host-owned policy field "${key}".`, { field: key })
      }
      if (typeof value !== 'boolean') {
        throw new DomainError('database/invalid-request', `Policy field "${key}" must be a boolean.`, { field: key })
      }
    }

    const operation = this.#tail.then(async () => {
      const next: Readonly<AiPolicy> = Object.freeze({
        ...this.#current,
        ...patch,
        revision: this.#current.revision + 1,
      })
      await this.#repository.save(next)
      this.#current = next
      return next
    })
    this.#tail = operation.then(() => undefined, () => undefined)
    return operation
  }
}

export function decisionSummary(decision: PolicyDecision, actor: Caller): string {
  const actorKey = callerKey(actor)
  if (decision.outcome === 'allow') return `allow:${actorKey}`
  return `${decision.outcome}:${actorKey}:${decision.reasons.map((r) => `${r.code}/${r.category ?? '-'}`).join(',')}`
}
