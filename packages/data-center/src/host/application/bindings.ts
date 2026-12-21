import type { SessionBindingInput, SessionBindingRecord } from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import type { BindingRepository, ConnectionRepository } from '../storage/repositories.ts'

export class BindingService {
  readonly #bindings: BindingRepository
  readonly #connections: ConnectionRepository
  constructor(bindings: BindingRepository, connections: ConnectionRepository) { this.#bindings = bindings; this.#connections = connections }
  list(sessionId: string): readonly SessionBindingRecord[] { return this.#bindings.listSession(sessionId) }
  async bind(input: SessionBindingInput): Promise<SessionBindingRecord> {
    if (this.#connections.get(input.connectionId) === undefined) throw new DomainError('database/connection-not-found', `Connection "${input.connectionId}" was not found.`, { connectionId: input.connectionId })
    const current = this.#bindings.listSession(input.sessionId)
    const existing = current.find((binding) => binding.connectionId === input.connectionId)
    const hasPrimary = current.some((binding) => binding.role === 'primary' && binding.connectionId !== input.connectionId)
    let role = input.role ?? existing?.role ?? (hasPrimary ? 'comparison' : 'primary')
    if (role === 'primary' && existing?.role === 'comparison') {
      // A comparison binding is read-only by construction; promoting it requires explicit rebinding.
      throw new DomainError('database/bad-request', 'Remove the comparison binding before binding this connection as primary.')
    }
    if (role === 'primary' && hasPrimary) {
      for (const binding of current) if (binding.role === 'primary' && binding.connectionId !== input.connectionId) {
        await this.#bindings.put({ ...binding, role: 'comparison' })
      }
    }
    const record: SessionBindingRecord = {
      schemaVersion: 1, sessionId: input.sessionId, connectionId: input.connectionId,
      namespace: input.namespace ?? existing?.namespace ?? [], role, boundAt: existing?.boundAt ?? Date.now(),
    }
    await this.#bindings.put(record)
    return record
  }
  async remove(sessionId: string, connectionId: string): Promise<void> { await this.#bindings.delete(sessionId, connectionId) }
}
