import type { SessionBindingInput, SessionBindingRecord } from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import type { BindingRepository, ConnectionRepository } from '../storage/repositories.ts'
import type { RuntimeEnvironment } from '../runtime/environment.ts'

export class BindingService {
  readonly #bindings: BindingRepository
  readonly #connections: ConnectionRepository
  readonly #environment: RuntimeEnvironment
  constructor(bindings: BindingRepository, connections: ConnectionRepository, environment: RuntimeEnvironment) {
    this.#bindings = bindings; this.#connections = connections; this.#environment = environment
  }
  list(sessionId: string): readonly SessionBindingRecord[] { return this.#bindings.listSession(sessionId) }
  async bind(input: SessionBindingInput): Promise<SessionBindingRecord> {
    if (this.#connections.get(input.connectionId) === undefined) throw new DomainError('database/connection-not-found', `Connection "${input.connectionId}" was not found.`, { connectionId: input.connectionId })
    const set = this.#bindings.snapshot(input.sessionId)
    const current = set.bindings
    const existing = current.find((binding) => binding.connectionId === input.connectionId)
    const hasPrimary = current.some((binding) => binding.role === 'primary' && binding.connectionId !== input.connectionId)
    const role = input.role ?? existing?.role ?? (hasPrimary ? 'comparison' : 'primary')
    if (role === 'primary' && existing?.role === 'comparison') {
      // A comparison binding is read-only by construction; promoting it requires explicit rebinding.
      throw new DomainError('database/bad-request', 'Remove the comparison binding before binding this connection as primary.')
    }
    const record: SessionBindingRecord = {
      schemaVersion: 1, sessionId: input.sessionId, connectionId: input.connectionId,
      namespace: input.namespace ?? existing?.namespace ?? [], role, boundAt: existing?.boundAt ?? this.#environment.clock.now(),
    }
    const next = current
      .map((binding) => role === 'primary' && binding.role === 'primary' && binding.connectionId !== input.connectionId
        ? { ...binding, role: 'comparison' as const }
        : binding)
      .filter((binding) => binding.connectionId !== input.connectionId)
    next.push(record)
    await this.#bindings.replace(input.sessionId, set.revision, next, input.connectionId)
    return record
  }
  async remove(sessionId: string, connectionId: string): Promise<void> {
    const set = this.#bindings.snapshot(sessionId)
    const remaining = set.bindings.filter((binding) => binding.connectionId !== connectionId)
    if (remaining.length === set.bindings.length) return
    await this.#bindings.replace(sessionId, set.revision, remaining)
  }
}
