import type { AiPolicy, AiPolicySettings } from '../../shared/types.ts'
import type { PolicyRepository } from '../storage/repositories.ts'

export class PolicyService {
  readonly #repo: PolicyRepository
  readonly #listeners = new Set<(policy: AiPolicy) => void>()
  constructor(repo: PolicyRepository) { this.#repo = repo }
  get(): Promise<AiPolicy> { return this.#repo.get() }
  /**
   * Observe every persisted policy write. A listener must not throw: the write is already durable when it
   * runs, so a failure is dropped rather than reported to the user who saved.
   * @returns the unsubscribe.
   */
  subscribe(listener: (policy: AiPolicy) => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }
  async update(patch: Partial<AiPolicySettings>, expectedRevision: number): Promise<AiPolicy> {
    const clean = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as Partial<AiPolicySettings>
    const next = await this.#repo.update(clean, expectedRevision)
    for (const listener of [...this.#listeners]) {
      try { listener(next) } catch { /* the write stands; the listener's owner reports its own failure */ }
    }
    return next
  }
}
