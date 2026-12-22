/**
 * Process-local identity for a resolved target generation.
 *
 * The public identifier is random. Equality is kept in a keyed, private index so seeing a
 * generationId reveals neither an option hash nor a reusable digest of a credential. Entries are
 * retired whenever a connection is invalidated; resolving the same target again then receives a
 * new identifier and all approvals carrying the old identifier become stale.
 */
import { createHmac } from 'node:crypto'
import type { ResolvedConnection } from './lease-table.ts'
import type { RuntimeIdSource, RuntimeRandom } from './environment.ts'

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`
  const object = value as Record<string, unknown>
  return `{${Object.keys(object).sort().filter((key) => object[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`
}

interface IdentityEntry {
  readonly id: string
  readonly connectionId: string
}

export class TargetIdentityRegistry {
  readonly #key: Uint8Array
  readonly #ids: RuntimeIdSource
  readonly #byTarget = new Map<string, IdentityEntry>()
  readonly #byId = new Map<string, IdentityEntry>()

  constructor(random: RuntimeRandom, ids: RuntimeIdSource) {
    this.#key = random.bytes(32)
    this.#ids = ids
  }

  generationId(definition: ResolvedConnection): string {
    const target = createHmac('sha256', this.#key).update(canonical({
      scope: definition.scope,
      options: definition.options,
      secretFingerprint: definition.secretFingerprint,
      driverId: definition.scope.driverId,
      productId: definition.scope.productId,
      driverVersion: definition.driverVersion,
    })).digest('hex')
    const existing = this.#byTarget.get(target)
    if (existing !== undefined) return existing.id
    const entry: IdentityEntry = { id: this.#ids.next('g'), connectionId: definition.connectionId }
    this.#byTarget.set(target, entry)
    this.#byId.set(entry.id, entry)
    return entry.id
  }

  retireConnection(connectionId: string): void {
    for (const [target, entry] of this.#byTarget) {
      if (entry.connectionId !== connectionId) continue
      this.#byTarget.delete(target)
      this.#byId.delete(entry.id)
    }
  }

  retireGeneration(generationId: string): void {
    const entry = this.#byId.get(generationId)
    if (entry === undefined) return
    this.#byId.delete(generationId)
    for (const [target, candidate] of this.#byTarget) {
      if (candidate !== entry) continue
      this.#byTarget.delete(target)
      break
    }
  }

  clear(): void {
    this.#byTarget.clear()
    this.#byId.clear()
  }
}
