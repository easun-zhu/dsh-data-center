/**
 * Synchronous, atomic capacity accounting. Claims are never derived from pending async work:
 * every physical session or executing worker owns exactly one named claim until it is released.
 */
export interface CapacityDemand {
  readonly pool: string
  readonly limit: number
  readonly units?: number
}

export interface CapacityClaim {
  readonly id: string
  readonly demands: readonly CapacityDemand[]
}

export class CapacityLedger {
  readonly #claims = new Map<string, readonly CapacityDemand[]>()
  readonly #used = new Map<string, number>()

  /** Atomically reserve every demand or none of them. Duplicate claim ids are rejected. */
  reserve(id: string, demands: readonly CapacityDemand[]): boolean {
    if (this.#claims.has(id)) return false
    const normalized = this.#normalize(demands)
    if (!this.#fits(normalized)) return false
    const claim = Object.freeze([...normalized.values()].map((demand) => Object.freeze({ pool: demand.pool, limit: demand.limit, units: demand.units })))
    this.#claims.set(id, claim)
    for (const demand of claim) this.#used.set(demand.pool, (this.#used.get(demand.pool) ?? 0) + demand.units!)
    return true
  }

  release(id: string): boolean {
    const claim = this.#claims.get(id)
    if (claim === undefined) return false
    this.#claims.delete(id)
    for (const demand of claim) {
      const remaining = (this.#used.get(demand.pool) ?? 0) - demand.units!
      if (remaining > 0) this.#used.set(demand.pool, remaining)
      else this.#used.delete(demand.pool)
    }
    return true
  }

  fits(demands: readonly CapacityDemand[]): boolean { return this.#fits(this.#normalize(demands)) }

  used(pool: string): number { return this.#used.get(pool) ?? 0 }
  has(id: string): boolean { return this.#claims.has(id) }
  get size(): number { return this.#claims.size }
  snapshot(): Readonly<Record<string, number>> { return Object.fromEntries([...this.#used].sort(([left], [right]) => left.localeCompare(right))) }

  #normalize(demands: readonly CapacityDemand[]): CapacityDemand[] {
    const normalized = new Map<string, CapacityDemand>()
    for (const demand of demands) {
      if (!Number.isFinite(demand.limit) || demand.limit < 0) throw new RangeError(`Invalid capacity limit for ${demand.pool}.`)
      const units = demand.units ?? 1
      if (!Number.isInteger(units) || units <= 0) throw new RangeError(`Invalid capacity units for ${demand.pool}.`)
      const prior = normalized.get(demand.pool)
      normalized.set(demand.pool, {
        pool: demand.pool,
        limit: Math.min(prior?.limit ?? demand.limit, demand.limit),
        units: (prior?.units ?? 0) + units,
      })
    }
    return [...normalized.values()]
  }

  #fits(demands: readonly CapacityDemand[]): boolean {
    return demands.every((demand) => (this.#used.get(demand.pool) ?? 0) + demand.units! <= demand.limit)
  }
}
