/**
 * engine → Adapter. Flavors select a capability profile inside one adapter (design §3), never a copy.
 */
import { DomainError, type Engine, type Flavor } from '../../shared/index.ts'
import type { Adapter } from '../ports/index.ts'

export class AdapterRegistry {
  readonly #adapters = new Map<Engine, Adapter>()

  register(adapter: Adapter): void {
    this.#adapters.set(adapter.engine, adapter)
  }

  /** The only way the Domain obtains an adapter; fails closed on unknown engines and flavors. */
  resolve(engine: Engine, flavor: Flavor): Adapter {
    const adapter = this.#adapters.get(engine)
    if (adapter === undefined || !adapter.flavors.includes(flavor)) {
      throw new DomainError('database/unsupported', `No adapter serves ${engine}+${flavor}.`, { engine, flavor })
    }
    return adapter
  }

  entries(): readonly Adapter[] {
    return [...this.#adapters.values()]
  }
}
