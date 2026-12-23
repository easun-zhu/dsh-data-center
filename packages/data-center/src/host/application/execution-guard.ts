import type { OwnerRef } from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import type { ResolvedConnection } from '../runtime/lease-table.ts'
import type { SessionRuntimePort } from '../runtime/session-runtime-port.ts'
import type { BindingRepository, PolicyRepository } from '../storage/repositories.ts'

export interface AgentExecutionExpectation {
  readonly bindingRole?: 'primary' | 'comparison'
  readonly expectedGenerationId?: string
  readonly expectedPolicyRevision?: number
}

/**
 * Final Host-side authorization check immediately before an Agent operation enters the runtime.
 * The tool layer prepared and digest-checked a manifest earlier; this closes the remaining window
 * between that check and target resolution, where a binding, policy or credential can change.
 */
export class AgentExecutionGuard {
  readonly #bindings: BindingRepository
  readonly #policy: PolicyRepository
  readonly #runtime: SessionRuntimePort

  constructor(bindings: BindingRepository, policy: PolicyRepository, runtime: SessionRuntimePort) {
    this.#bindings = bindings
    this.#policy = policy
    this.#runtime = runtime
  }

  assert(definition: ResolvedConnection, actor: OwnerRef, expected: AgentExecutionExpectation): void {
    if (actor.kind !== 'agent') return
    if (
      expected.bindingRole === undefined
      || expected.expectedGenerationId === undefined
      || expected.expectedPolicyRevision === undefined
    ) {
      throw new DomainError('database/approval-required', 'Agent execution requires a Host-prepared target, policy and generation binding.')
    }
    const binding = this.#bindings.get(actor.sessionId, definition.connectionId)
    if (binding === undefined || binding.role !== expected.bindingRole) {
      throw new DomainError('database/approval-stale', 'The conversation binding changed after this operation was approved; prepare it again.', {
        connectionId: definition.connectionId,
      })
    }
    if (this.#policy.current().revision !== expected.expectedPolicyRevision) {
      throw new DomainError('database/approval-stale', 'The database policy changed after this operation was approved; prepare it again.', {
        expectedPolicyRevision: expected.expectedPolicyRevision,
        currentPolicyRevision: this.#policy.current().revision,
      })
    }
    const currentGeneration = this.#runtime.generationId(definition)
    if (currentGeneration !== expected.expectedGenerationId) {
      throw new DomainError('database/approval-stale', 'The target credential, options or namespace changed after this operation was approved; prepare it again.', {
        connectionId: definition.connectionId,
      })
    }
  }
}
