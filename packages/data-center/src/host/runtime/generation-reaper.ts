/**
 * Owns target-generation lifecycle and drain barriers.
 *
 * A generation keeps a resolved ProductRuntime and its target identity alive until every physical
 * lease of that generation has closed. Invalidation first retires identities, fences and cancels
 * queued opens synchronously, then waits on the lease ledger. SessionRuntime owns the physical
 * sessions; this component owns when their target identities are allowed to exist and disappear.
 */
import { errorMessage } from '../errors.ts'
import type { RuntimeEnvironment, RuntimeLogger } from './environment.ts'
import type { FenceReason, Generation, LeaseState, ResolvedConnection } from './lease-table.ts'
import type { LeaseTable } from './lease-table.ts'
import { TargetIdentityRegistry } from './target-identity.ts'
import type { WorkScheduler } from './work-scheduler.ts'

export interface GenerationMetric {
  readonly id: string
  readonly connectionId: string
  readonly state: Generation['state']
  readonly leases: number
}

export interface GenerationReaperOptions {
  readonly environment: RuntimeEnvironment
  readonly table: LeaseTable
  readonly work: Pick<WorkScheduler, 'cancel'>
  /** Immediately marks one physical lease fenced and asks its driver to cancel in-flight work. */
  readonly fence: (state: LeaseState, reason: FenceReason) => void
}

export class GenerationReaper {
  readonly #environment: RuntimeEnvironment
  readonly #logger: RuntimeLogger
  readonly #table: LeaseTable
  readonly #work: Pick<WorkScheduler, 'cancel'>
  readonly #fence: (state: LeaseState, reason: FenceReason) => void
  readonly #identities: TargetIdentityRegistry
  readonly #generations = new Map<string, Generation>()
  /** Queued acquire ids by generation, so target invalidation does not wait for a later slot. */
  readonly #queuedByGeneration = new Map<string, Set<string>>()
  readonly #drainWaiters = new Set<() => void>()

  constructor(options: GenerationReaperOptions) {
    this.#environment = options.environment
    this.#logger = options.environment.logger
    this.#table = options.table
    this.#work = options.work
    this.#fence = options.fence
    this.#identities = new TargetIdentityRegistry(options.environment.random, options.environment.ids)
  }

  /** The sole public target-generation identifier; random and invalidated with the connection. */
  generationId(definition: ResolvedConnection): string {
    return this.#identities.generationId(definition)
  }

  /** Returns the live generation for a resolved target, draining incompatible siblings of it. */
  ensureGeneration(definition: ResolvedConnection): Generation {
    const id = this.#identities.generationId(definition)
    const existing = this.#generations.get(id)
    if (existing !== undefined) return existing
    const generation: Generation = {
      id, connectionId: definition.connectionId, driverId: definition.scope.driverId, scope: definition.scope,
      runtime: definition.runtime, manifest: definition.manifest, definition,
      createdAt: this.#environment.clock.now(), state: 'active',
    }
    this.#generations.set(id, generation)
    // Only a changed connection definition (edit, credential rotation, driver swap) fences the
    // connection's older generations. Namespace and access are per-target axes of one unchanged
    // definition: the default-namespace browse pin, a SQL tab pinned to one database and a
    // read-only comparison binding each own their own physical session and must coexist —
    // draining them in turn fenced the browse pin on every snapshot and made the next probe of it
    // fail as `target-stale` although the connection was perfectly alive.
    for (const candidate of this.#generations.values()) {
      if (candidate === generation || candidate.connectionId !== definition.connectionId || candidate.state !== 'active') continue
      const sameDefinition = candidate.scope.connectionRevision === definition.scope.connectionRevision
        && candidate.scope.driverId === definition.scope.driverId && candidate.scope.productId === definition.scope.productId
        && candidate.definition.secretFingerprint === definition.secretFingerprint && candidate.scope.driverVersion === definition.scope.driverVersion
      if (!sameDefinition) {
        void this.drainGeneration(candidate, 'target-invalidated')
          .catch((error) => { this.#logger.warn?.(`db.generation.drain-failed: ${errorMessage(error)}`) })
      }
    }
    return generation
  }

  trackQueued(generationId: string, leaseId: string): void {
    const queued = this.#queuedByGeneration.get(generationId) ?? new Set<string>()
    queued.add(leaseId)
    this.#queuedByGeneration.set(generationId, queued)
  }

  untrackQueued(generationId: string, leaseId: string): void {
    const queued = this.#queuedByGeneration.get(generationId)
    if (queued === undefined) return
    queued.delete(leaseId)
    if (queued.size === 0) this.#queuedByGeneration.delete(generationId)
  }

  /** An unsuccessful open leaves neither a lease row nor a reason to keep an idle generation. */
  retireIfIdle(generation: Generation): void {
    if (generation.state === 'active' && this.#table.forGeneration(generation.id).length === 0) {
      generation.state = 'closed'
      this.#generations.delete(generation.id)
    }
  }

  /** Wakes drain waiters after one ledger row has been removed. */
  notifyLeaseClosed(): void {
    for (const listener of [...this.#drainWaiters]) listener()
  }

  async drainGeneration(generation: Generation, reason: FenceReason): Promise<void> {
    if (generation.state === 'closed') return
    generation.state = 'draining'
    this.#cancelQueued(generation)
    for (const state of this.#table.forGeneration(generation.id)) this.#fence(state, reason)
    await this.whenConnectionDrained(generation.connectionId, new Set([generation.id]))
    generation.state = 'closed'
    this.#identities.retireGeneration(generation.id)
    if (this.#table.forGeneration(generation.id).length === 0) this.#generations.delete(generation.id)
  }

  async whenConnectionDrained(connectionId: string, only?: ReadonlySet<string>): Promise<void> {
    while (true) {
      const remaining = this.#table.forConnection(connectionId)
        .filter((state) => (only === undefined || only.has(state.generation.id)) && !state.closed)
      if (remaining.length === 0) return
      await new Promise<void>((resolve) => {
        const wake = (): void => { this.#drainWaiters.delete(wake); resolve() }
        this.#drainWaiters.add(wake)
      })
    }
  }

  async beginInvalidateConnection(connectionId: string, reason: FenceReason = 'target-invalidated'): Promise<void> {
    // Retire every target identifier before fencing. A second save may resolve a new target while
    // the old generations drain; approvals and cached capabilities for the old target stay stale.
    this.#identities.retireConnection(connectionId)
    const generations = [...this.#generations.values()]
      .filter((generation) => generation.connectionId === connectionId && generation.state !== 'closed')
    for (const generation of generations) generation.state = 'draining'
    for (const generation of generations) this.#cancelQueued(generation)
    for (const state of this.#table.forConnection(connectionId)) this.#fence(state, reason)
    await this.whenConnectionDrained(connectionId, new Set(generations.map((generation) => generation.id)))
    for (const generation of generations) {
      generation.state = 'closed'
      if (this.#table.forGeneration(generation.id).length === 0) this.#generations.delete(generation.id)
    }
  }

  /** Evicts all generations of a driver; called by DriverCatalog.unregister before it returns. */
  async evictDriver(driverId: string): Promise<void> {
    const connectionIds = new Set(
      [...this.#generations.values()]
        .filter((generation) => generation.driverId === driverId && generation.state !== 'closed')
        .map((generation) => generation.connectionId),
    )
    await Promise.all([...connectionIds].map((connectionId) => this.beginInvalidateConnection(connectionId, 'target-invalidated')))
  }

  /** Fences every live generation synchronously, then drains all affected connections. */
  async invalidateAll(reason: FenceReason): Promise<void> {
    const generations = [...this.#generations.values()].filter((generation) => generation.state !== 'closed')
    const byConnection = new Map<string, Set<string>>()
    for (const connectionId of new Set(generations.map((generation) => generation.connectionId))) {
      this.#identities.retireConnection(connectionId)
    }
    for (const generation of generations) {
      generation.state = 'draining'
      const ids = byConnection.get(generation.connectionId) ?? new Set<string>()
      ids.add(generation.id)
      byConnection.set(generation.connectionId, ids)
    }
    for (const generation of generations) this.#cancelQueued(generation)
    for (const state of this.#table.all()) this.#fence(state, reason)
    await Promise.all([...byConnection].map(([connectionId, ids]) => this.whenConnectionDrained(connectionId, ids)))
    for (const generation of generations) {
      generation.state = 'closed'
      if (this.#table.forGeneration(generation.id).length === 0) this.#generations.delete(generation.id)
    }
  }

  generationMetrics(): readonly GenerationMetric[] {
    return [...this.#generations.values()]
      .filter((generation) => generation.state !== 'closed')
      .map((generation) => ({
        id: generation.id, connectionId: generation.connectionId, state: generation.state,
        leases: this.#table.forGeneration(generation.id).length,
      }))
  }

  /** Final shutdown cleanup after SessionRuntime has forcibly closed every remaining lease. */
  clear(): void {
    for (const generation of this.#generations.values()) generation.state = 'closed'
    this.#generations.clear()
    this.#queuedByGeneration.clear()
    this.#identities.clear()
    this.notifyLeaseClosed()
  }

  #cancelQueued(generation: Generation): void {
    for (const leaseId of this.#queuedByGeneration.get(generation.id) ?? []) this.#work.cancel(leaseId)
  }
}
