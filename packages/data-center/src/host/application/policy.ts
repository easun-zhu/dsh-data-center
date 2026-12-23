import type { AiPolicy, AiPolicySettings } from '../../shared/types.ts'
import type { PolicyRepository } from '../storage/repositories.ts'

export class PolicyService {
  readonly #repo: PolicyRepository
  constructor(repo: PolicyRepository) { this.#repo = repo }
  get(): Promise<AiPolicy> { return this.#repo.get() }
  async update(patch: Partial<AiPolicySettings>, expectedRevision: number): Promise<AiPolicy> {
    const clean = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as Partial<AiPolicySettings>
    return this.#repo.update(clean, expectedRevision)
  }
}
