import type { AiPolicy, AiPolicySettings } from '../../shared/types.ts'
import type { PolicyRepository } from '../storage/repositories.ts'

export class PolicyService {
  readonly #repo: PolicyRepository
  constructor(repo: PolicyRepository) { this.#repo = repo }
  get(): Promise<AiPolicy> { return this.#repo.get() }
  update(patch: Partial<AiPolicySettings>): Promise<AiPolicy> {
    const clean = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as Partial<AiPolicySettings>
    return this.#repo.update(clean)
  }
}
