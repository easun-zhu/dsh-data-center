/**
 * ConnectionManager — the only component that opens, holds and closes DriverSession objects.
 *
 * v2 has no general connection pool. Every lease is a dedicated session, closed when released;
 * dirty/unknown sessions are always destroyed. A generation is derived from the authoritative
 * TargetScope, revision, options, secret fingerprint and driver version. Invalidation fences all
 * existing leases immediately and waits for them to close. `LeaseTable` is the single ledger of
 * leases (reservations included); every count is a derived view of it.
 */
import { createHash, randomUUID } from 'node:crypto'
import type {
  ContinuationFacet, DriverError, DriverSession, EditFacet, PlannerFacet, CatalogFacet,
  SessionAdminFacet, StatementOutcome, TransactionFacet, ExecuteRequest, ProbeResult, ConnectRequest,
} from '@dsh-data-center/driver-sdk/runtime'
import type { LeaseDisposition, TargetScope, OwnerRef } from '../../shared/types.ts'
import { DomainError, driverFailure, errorMessage } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import { DeadlineScheduler, type DeadlineHandle } from './deadline.ts'
import { LeaseTable, type FenceReason, type Generation, type Lease, type LeaseKind, type LeaseState, type LeasePhase, type ResolvedConnection } from './lease-table.ts'

export type { FenceReason, Generation, Lease, LeaseKind, LeasePhase, LeaseState, ResolvedConnection } from './lease-table.ts'

interface CapacityWaiter {
  readonly connectionId: string
  readonly signal?: AbortSignal
  resolve(): void
  reject(error: Error): void
  settled: boolean
  timer?: DeadlineHandle
  onAbort?: () => void
}

export interface ConnectionMetrics {
  readonly openSessions: number
  readonly busySessions: number
  readonly idleSessions: number
  readonly openingSessions: number
  readonly zombieSessions: number
  readonly generations: readonly { readonly id: string; readonly connectionId: string; readonly state: string; readonly leases: number }[]
}

export interface RuntimeLogger {
  info?(message: string): void
  warn?(message: string): void
  error?(message: string): void
  debug?(message: string): void
}

function scopeSnapshot(scope: TargetScope): TargetScope {
  return Object.freeze({
    connectionId: scope.connectionId, connectionRevision: scope.connectionRevision, driverId: scope.driverId,
    productId: scope.productId, driverVersion: scope.driverVersion, namespace: Object.freeze([...scope.namespace]),
    access: scope.access, ...(scope.bindingRole === undefined ? {} : { bindingRole: scope.bindingRole }),
  })
}

export function generationIdFor(definition: ResolvedConnection): string {
  const scope = definition.scope
  const material = JSON.stringify({
    scope, options: definition.options, secretFingerprint: definition.secretFingerprint,
    driverVersion: definition.driverVersion, driverId: scope.driverId, productId: scope.productId,
  })
  return `g_${createHash('sha256').update(material).digest('hex').slice(0, 40)}`
}

function abortError(): Error { const error = new Error('The operation was aborted.'); error.name = 'AbortError'; return error }
/** Outside the method that assigned `busy`, so TypeScript does not narrow the phase away. */
function stillOpen(state: LeaseState): boolean { return state.phase !== 'closed' && state.phase !== 'releasing' }

export class ConnectionManager {
  readonly #config: () => RuntimeConfig
  readonly #logger: RuntimeLogger
  readonly #scheduler: DeadlineScheduler
  readonly #table = new LeaseTable()
  readonly #generations = new Map<string, Generation>()
  readonly #waiters: CapacityWaiter[] = []
  readonly #drainWaiters = new Set<() => void>()
  /** Sessions whose close did not finish in time; shutdown retries them once, then lets go. */
  readonly #zombies: LeaseState[] = []
  #closed = false
  #leaseSeq = 0
  #metrics = { opened: 0, released: 0, destroyed: 0, closeFailures: 0, queued: 0 }

  constructor(config: () => RuntimeConfig, scheduler: DeadlineScheduler, logger: RuntimeLogger = {}) {
    this.#config = config
    this.#scheduler = scheduler
    this.#logger = logger
  }

  get closed(): boolean { return this.#closed }

  /** Resolves once the cached ProductRuntime is held strongly by a generation until drained. */
  async acquire(definition: ResolvedConnection, kind: LeaseKind, owner: OwnerRef, signal?: AbortSignal): Promise<Lease> {
    if (this.#closed) throw new DomainError('database/shutdown', 'The database runtime is shutting down.')
    if (signal?.aborted) throw new DomainError('database/cancelled', 'The operation was cancelled before a session could be acquired.')
    const scope = scopeSnapshot(definition.scope)
    const normalized: ResolvedConnection = { ...definition, scope }
    const generation = this.#ensureGeneration(normalized)
    if (generation.state !== 'active') throw new DomainError('database/target-stale', 'The target generation is draining; resolve the target again.', { connectionId: definition.connectionId })

    const cfg = this.#config()
    const waitUntil = Date.now() + cfg.query.queueWaitTimeoutMs
    while (!this.#hasCapacity(generation.connectionId, cfg)) {
      const remaining = waitUntil - Date.now()
      if (remaining <= 0) throw new DomainError('database/busy', 'No database session slot is available.', { connectionId: generation.connectionId })
      this.#metrics.queued += 1
      try {
        await this.#waitForSlot(generation.connectionId, remaining, signal)
      } catch (error) {
        if (signal?.aborted) throw new DomainError('database/cancelled', 'The operation was cancelled while waiting for a session.')
        if (this.#closed) throw new DomainError('database/shutdown', 'The database runtime is shutting down.')
        throw error
      }
      if (this.#closed) throw new DomainError('database/shutdown', 'The database runtime is shutting down.')
      if (signal?.aborted) throw new DomainError('database/cancelled', 'The operation was cancelled while waiting for a session.')
      if (generation.state !== 'active') throw new DomainError('database/target-stale', 'The target generation is draining; resolve the target again.', { connectionId: definition.connectionId })
    }

    // Capacity is consumed from the reservation on: the ledger row exists before the first await,
    // so a generation that starts draining mid-connect still sees and fences this lease.
    const leaseId = `lease_${++this.#leaseSeq}_${randomUUID().slice(0, 8)}`
    const abort = new AbortController()
    const state: LeaseState = {
      id: leaseId, generation, kind, owner, createdAt: Date.now(), abort, phase: 'opening', fenced: false,
      lastUsedAt: Date.now(), broken: false, closed: false,
    }
    this.#table.add(state)
    const timeoutMs = cfg.connections.connectTimeoutMs
    let timedOut = false
    const onExternalAbort = (): void => { abort.abort() }
    signal?.addEventListener('abort', onExternalAbort, { once: true })
    const timer = this.#scheduler.setTimeout(() => { timedOut = true; abort.abort() }, timeoutMs)
    const request: ConnectRequest = {
      connectionId: definition.connectionId, revision: scope.connectionRevision, driverId: scope.driverId as never,
      productId: scope.productId as never, options: definition.options, secrets: definition.secrets,
      namespace: scope.namespace, access: scope.access, timeouts: { connectMs: timeoutMs, statementMs: cfg.query.statementTimeoutMs },
      signal: abort.signal,
    }
    try {
      const connectPromise = generation.runtime.connect(request)
      // If the connect call ignores its signal and resolves later, close that late session here.
      connectPromise.then((late) => {
        if (abort.signal.aborted || generation.state !== 'active' || this.#closed) void this.#closeLate(late)
      }, () => undefined)
      const session = await Promise.race([
        connectPromise,
        new Promise<never>((_, reject) => {
          if (abort.signal.aborted) reject(abortError())
          else abort.signal.addEventListener('abort', () => reject(abortError()), { once: true })
        }),
      ])
      if (abort.signal.aborted || generation.state !== 'active' || this.#closed) {
        void this.#closeLate(session)
        throw new DomainError(
          generation.state !== 'active' || this.#closed ? 'database/target-stale' : timedOut ? 'database/timeout' : 'database/cancelled',
          timedOut ? `Connecting timed out after ${timeoutMs} ms.` : 'The connection was fenced while opening.',
          timedOut ? { timeoutMs } : {},
        )
      }
      state.session = session
      state.phase = 'idle'
      state.lease = {
        id: leaseId, generationId: generation.id, scope, kind, owner, createdAt: state.createdAt,
        get lastUsedAt() { return state.lastUsedAt }, get phase() { return state.phase }, get fenced() { return state.fenced },
      }
      this.#metrics.opened += 1
      this.#logger.info?.(`db.connection.open: connection=${definition.connectionId} lease=${leaseId} kind=${kind} driver=${scope.driverId} namespace=${JSON.stringify(scope.namespace)} access=${scope.access} connectMs=${Date.now() - state.createdAt}`)
      return state.lease
    } catch (error) {
      this.#table.remove(leaseId)
      this.#retireIfIdle(generation)
      this.#wakeCapacity()
      if (error instanceof DomainError) throw error
      if (signal?.aborted) throw new DomainError('database/cancelled', 'Connecting was cancelled.')
      if (timedOut) throw new DomainError('database/timeout', `Connecting timed out after ${timeoutMs} ms.`, { timeoutMs })
      const classified = generation.runtime.classifyError(error)
      throw driverFailure(classified, 'connect failed')
    } finally {
      timer.clear()
      signal?.removeEventListener('abort', onExternalAbort)
    }
  }

  async #closeLate(session: DriverSession): Promise<void> {
    const outcome = await this.#scheduler.race(Promise.resolve().then(() => session.close()), this.#config().connections.closeTimeoutMs).catch(() => ({ ok: false as const, timedOut: true as const }))
    if (!outcome.ok) this.#logger.warn?.('db.lease.late-close-timeout: a session that connected after its lease was fenced did not close in time')
  }

  #ensureGeneration(definition: ResolvedConnection): Generation {
    const id = generationIdFor(definition)
    const existing = this.#generations.get(id)
    if (existing !== undefined) return existing
    const generation: Generation = {
      id, connectionId: definition.connectionId, driverId: definition.scope.driverId, scope: definition.scope,
      runtime: definition.runtime, manifest: definition.manifest, definition,
      createdAt: Date.now(), state: 'active',
    }
    this.#generations.set(id, generation)
    // A newer definition for the same connection (namespace/access included) fences older
    // generations only when their identity differs. Different namespaces can coexist.
    for (const candidate of this.#generations.values()) {
      if (candidate === generation || candidate.connectionId !== definition.connectionId || candidate.state !== 'active') continue
      const sameDefinition = candidate.scope.connectionRevision === definition.scope.connectionRevision
        && candidate.scope.driverId === definition.scope.driverId && candidate.scope.productId === definition.scope.productId
        && candidate.definition.secretFingerprint === definition.secretFingerprint && candidate.scope.driverVersion === definition.scope.driverVersion
        && JSON.stringify(candidate.scope.namespace) === JSON.stringify(definition.scope.namespace) && candidate.scope.access === definition.scope.access
      if (!sameDefinition) void this.drainGeneration(candidate, 'target-invalidated').catch((error) => { this.#logger.warn?.(`db.generation.drain-failed: ${errorMessage(error)}`) })
    }
    return generation
  }

  #hasCapacity(connectionId: string, cfg: RuntimeConfig): boolean {
    if (this.#table.size >= cfg.query.maxOpenSessions) return false
    return this.#table.countForConnection(connectionId) < cfg.query.maxSessionsPerConnection
  }

  #waitForSlot(connectionId: string, timeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: CapacityWaiter = {
        connectionId,
        ...(signal === undefined ? {} : { signal }),
        settled: false,
        resolve: () => {
          if (waiter.settled) return
          waiter.settled = true
          waiter.timer?.clear()
          this.#removeWaiter(waiter)
          resolve()
        },
        reject: (error) => {
          if (waiter.settled) return
          waiter.settled = true
          waiter.timer?.clear()
          this.#removeWaiter(waiter)
          reject(error)
        },
      }
      waiter.timer = this.#scheduler.setTimeout(() => waiter.reject(new DomainError('database/busy', 'Timed out waiting for a database session slot.', { connectionId })), timeoutMs)
      if (signal !== undefined) {
        waiter.onAbort = () => waiter.reject(new DomainError('database/cancelled', 'The operation was cancelled while waiting for a session.'))
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.#waiters.push(waiter)
    })
  }

  #removeWaiter(waiter: CapacityWaiter): void {
    if (waiter.onAbort !== undefined && waiter.signal !== undefined) waiter.signal.removeEventListener('abort', waiter.onAbort)
    const index = this.#waiters.indexOf(waiter)
    if (index >= 0) this.#waiters.splice(index, 1)
  }

  /** Hand the next still-interested waiter a slot; a waiter cancelled while queued is skipped, never served. */
  #wakeCapacity(): void {
    for (const waiter of [...this.#waiters]) {
      if (waiter.settled) continue
      if (this.#hasCapacity(waiter.connectionId, this.#config())) { waiter.resolve(); break }
    }
  }

  #state(lease: Lease): LeaseState & { readonly session: DriverSession } {
    const state = this.#table.get(lease.id)
    if (state === undefined || state.session === undefined) throw new DomainError('database/internal', 'Unknown or released lease.')
    return state as LeaseState & { readonly session: DriverSession }
  }

  /** A session the driver reported gone (disconnect/protocol) is never used again; fenced or drained ones likewise. */
  #assertUsable(state: LeaseState): void {
    if (state.fenced || state.generation.state !== 'active') throw new DomainError('database/cancelled', 'The target generation was invalidated.', { reason: 'target-invalidated' })
    if (state.broken || state.closed) throw new DomainError('database/driver', 'The session is no longer usable; the driver reported it gone.', { reason: 'session-broken' })
  }

  isBusy(lease: Lease): boolean { return this.#table.get(lease.id)?.phase === 'busy' }
  isBroken(lease: Lease): boolean { return this.#table.get(lease.id)?.broken === true }

  /** Issues the driver's true cancel; idempotent. */
  async cancel(lease: Lease, reason: FenceReason): Promise<void> {
    const state = this.#state(lease)
    state.fenced = true
    if (state.cancelPromise === undefined) {
      state.cancelPromise = Promise.resolve().then(() => state.session.cancel(reason)).then(() => undefined)
    }
    await state.cancelPromise
  }

  /** Fences immediately (non-blocking); the in-flight driver call sees the abort, the next use is refused. */
  #fenceState(state: LeaseState | undefined, reason: FenceReason): void {
    if (state === undefined || state.closed || state.fenced) return
    state.fenced = true
    state.abort.abort()
    if (state.session !== undefined) void state.session.cancel(reason).catch((error) => { this.#logger.warn?.(`db.lease.cancel-failed: ${errorMessage(error)}`) })
  }
  fenceLease(lease: Lease, reason: FenceReason): void { this.#fenceState(this.#table.get(lease.id), reason) }

  /**
   * Run one operation on the lease's session. The lease is busy for the duration; a raw driver
   * failure is classified with the product's table (and marks the lease broken when the driver says
   * the session is gone) and rethrown as a DomainError. Every caller that touches the session or a
   * facet goes through here, so no operation can run on an unusable lease or leak a raw error.
   */
  async use<T>(lease: Lease, operation: (session: DriverSession) => Promise<T>): Promise<T> {
    const state = this.#state(lease)
    this.#assertUsable(state)
    state.phase = 'busy'
    state.lastUsedAt = Date.now()
    try {
      const value = await operation(state.session)
      if (state.abort.signal.aborted && !state.closed) throw abortError()
      return value
    } catch (error) {
      if (state.abort.signal.aborted || state.fenced) {
        throw new DomainError('database/cancelled', 'The operation was cancelled.', { reason: 'target-invalidated' })
      }
      if (error instanceof DomainError) throw error
      throw driverFailure(this.classifyError(lease, error))
    } finally {
      if (stillOpen(state)) state.phase = 'idle'
      state.lastUsedAt = Date.now()
    }
  }

  async execute(lease: Lease, request: ExecuteRequest): Promise<StatementOutcome> {
    const state = this.#state(lease)
    this.#assertUsable(state)
    state.phase = 'busy'
    state.lastUsedAt = Date.now()
    const signal = AbortSignal.any([state.abort.signal, request.signal])
    try {
      const outcome = await state.session.execute({ ...request, signal })
      if (signal.aborted) throw abortError()
      return outcome
    } catch (error) {
      if (signal.aborted || state.fenced) {
        const timedOut = request.signal.aborted && !state.fenced
        throw new DomainError(timedOut ? 'database/timeout' : 'database/cancelled', timedOut ? 'The statement timed out.' : 'The statement was cancelled.', {})
      }
      if (error instanceof DomainError) throw error
      throw driverFailure(this.classifyError(lease, error))
    } finally {
      if (stillOpen(state)) state.phase = 'idle'
      state.lastUsedAt = Date.now()
    }
  }

  async probe(lease: Lease, signal: AbortSignal): Promise<ProbeResult> {
    return this.use(lease, (session) => session.probe(AbortSignal.any([signal, AbortSignal.timeout(this.#config().query.statementTimeoutMs)])))
  }

  #facet<K extends 'continuation' | 'transaction' | 'catalog' | 'planner' | 'sessions' | 'edit'>(lease: Lease, key: K): DriverSession[K] {
    return this.#state(lease).session[key]
  }
  continuationFacet(lease: Lease): ContinuationFacet | undefined { return this.#facet(lease, 'continuation') }
  transactionFacet(lease: Lease): TransactionFacet | undefined { return this.#facet(lease, 'transaction') }
  catalogFacet(lease: Lease): CatalogFacet | undefined { return this.#facet(lease, 'catalog') }
  plannerFacet(lease: Lease): PlannerFacet | undefined { return this.#facet(lease, 'planner') }
  sessionsFacet(lease: Lease): SessionAdminFacet | undefined { return this.#facet(lease, 'sessions') }
  editFacet(lease: Lease): EditFacet | undefined { return this.#facet(lease, 'edit') }
  dialectOf(lease: Lease) { return this.#state(lease).generation.runtime.dialect }
  valueCodecOf(lease: Lease) { return this.#state(lease).generation.runtime.valueCodec }
  /**
   * The single place a driver failure is read: it classifies with the product's table and, when the
   * driver says the session is gone (disconnect/protocol), marks the lease broken so nothing reuses it.
   */
  classifyError(lease: Lease, error: unknown): DriverError {
    const state = this.#state(lease)
    const classified = state.generation.runtime.classifyError(error)
    if (classified.kind === 'disconnect' || classified.kind === 'protocol') state.broken = true
    return classified
  }

  async drainGeneration(generation: Generation, reason: FenceReason): Promise<void> {
    if (generation.state === 'closed') return
    generation.state = 'draining'
    this.#wakeCapacity()
    for (const state of this.#table.forGeneration(generation.id)) this.#fenceState(state, reason)
    await this.whenConnectionDrained(generation.connectionId, new Set([generation.id]))
    generation.state = 'closed'
    if (this.#table.forGeneration(generation.id).length === 0) this.#generations.delete(generation.id)
  }

  async whenConnectionDrained(connectionId: string, only?: ReadonlySet<string>): Promise<void> {
    while (true) {
      const remaining = this.#table.forConnection(connectionId).filter((state) => (only === undefined || only.has(state.generation.id)) && !state.closed)
      if (remaining.length === 0) return
      await new Promise<void>((resolve) => {
        const wake = (): void => { this.#drainWaiters.delete(wake); resolve() }
        this.#drainWaiters.add(wake)
      })
    }
  }

  async beginInvalidateConnection(connectionId: string, reason: FenceReason = 'target-invalidated'): Promise<void> {
    const generations = [...this.#generations.values()].filter((generation) => generation.connectionId === connectionId && generation.state !== 'closed')
    for (const generation of generations) generation.state = 'draining'
    for (const state of this.#table.forConnection(connectionId)) this.#fenceState(state, reason)
    this.#wakeCapacity()
    await this.whenConnectionDrained(connectionId, new Set(generations.map((generation) => generation.id)))
    for (const generation of generations) {
      generation.state = 'closed'
      if (this.#table.forGeneration(generation.id).length === 0) this.#generations.delete(generation.id)
    }
  }

  #retireIfIdle(generation: Generation): void {
    if (generation.state === 'active' && this.#table.forGeneration(generation.id).length === 0) {
      generation.state = 'closed'
      this.#generations.delete(generation.id)
    }
  }

  /** Evicts all generations of a driver; called by DriverCatalog.unregister before it returns. */
  async evictDriver(driverId: string): Promise<void> {
    const connectionIds = new Set([...this.#generations.values()].filter((generation) => generation.driverId === driverId && generation.state !== 'closed').map((generation) => generation.connectionId))
    await Promise.all([...connectionIds].map((connectionId) => this.beginInvalidateConnection(connectionId, 'target-invalidated')))
  }

  /**
   * Normal release. The driver's close is bounded: a session that does not close in time is
   * abandoned to the zombie list (retried once at shutdown) and the lease is closed regardless, so
   * a hung driver can never pin a run, a slot or the shutdown.
   */
  async release(lease: Lease, disposition: LeaseDisposition = 'released'): Promise<void> {
    await this.#releaseState(this.#table.get(lease.id), disposition)
  }

  async #releaseState(state: LeaseState | undefined, disposition: LeaseDisposition): Promise<void> {
    if (state === undefined) return
    if (state.closePromise !== undefined) { await state.closePromise; return }
    state.phase = 'releasing'
    state.closePromise = this.#close(state, disposition)
    await state.closePromise
  }

  async #close(state: LeaseState, disposition: LeaseDisposition): Promise<void> {
    try {
      if (state.session !== undefined) {
        const outcome = await this.#scheduler.race(state.session.close(), this.#config().connections.closeTimeoutMs)
        if (!outcome.ok) {
          this.#metrics.closeFailures += 1
          state.broken = true
          this.#zombies.push(state)
          this.#logger.warn?.('db.lease.close-timeout: the driver did not close the session in time; it was abandoned')
        }
      }
      if (disposition === 'destroyed' || state.broken || state.fenced) this.#metrics.destroyed += 1
      else this.#metrics.released += 1
    } catch (error) {
      this.#metrics.closeFailures += 1
      state.broken = true
      this.#logger.warn?.(`db.lease.release-failed: ${errorMessage(error)}`)
    } finally {
      state.closed = true
      state.phase = 'closed'
      this.#table.remove(state.id)
      for (const listener of [...this.#drainWaiters]) listener()
      this.#wakeCapacity()
    }
  }

  /** Forcibly drop a session (after cancel grace or a broken driver): abort, then a bounded close. Idempotent. */
  async #destroyState(state: LeaseState | undefined, reason: FenceReason): Promise<void> {
    this.#fenceState(state, reason)
    await this.#releaseState(state, 'destroyed')
  }
  async destroy(lease: Lease, reason: FenceReason = 'shutdown'): Promise<void> {
    const state = this.#table.get(lease.id)
    await this.#destroyState(state, reason)
  }

  metrics(): ConnectionMetrics & { readonly counters: Readonly<Record<string, number>> } {
    const busy = this.#table.busyCount()
    const opening = this.#table.all().filter((state) => state.phase === 'opening').length
    return {
      openSessions: this.#table.size, busySessions: busy, idleSessions: this.#table.size - busy - opening, openingSessions: opening,
      zombieSessions: this.#zombies.length,
      generations: [...this.#generations.values()].filter((generation) => generation.state !== 'closed').map((generation) => ({
        id: generation.id, connectionId: generation.connectionId, state: generation.state, leases: this.#table.forGeneration(generation.id).length,
      })),
      counters: { ...this.#metrics },
    }
  }

  /** Used by the idle sweeper: a warm browse pin must not expire while another operation holds a lease on the connection. */
  leaseCountForConnection(connectionId: string): number { return this.#table.countForConnection(connectionId) }

  /** Bounded, never throws: closes what it can, abandons the rest, and reports every failure in the log. */
  async shutdown(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    for (const waiter of [...this.#waiters]) waiter.reject(new DomainError('database/shutdown', 'The database runtime is shutting down.'))
    const connectionIds = new Set([...this.#generations.values()].filter((generation) => generation.state !== 'closed').map((generation) => generation.connectionId))
    const drains = Promise.all([...connectionIds].map((id) => this.beginInvalidateConnection(id, 'shutdown').catch((error) => { this.#logger.warn?.(`db.shutdown.drain-failed: ${errorMessage(error)}`) })))
    // Owners were shut down first; this drain only waits for leases whose owner is still finishing.
    const closeTimeoutMs = this.#config().connections.closeTimeoutMs
    const drained = await this.#scheduler.race(drains, closeTimeoutMs)
    if (!drained.ok) this.#logger.warn?.(`db.shutdown.drain-timeout: ${this.#table.size} session(s) still open after the drain deadline`)
    for (const state of this.#table.all()) await this.#destroyState(state, 'shutdown')
    for (const generation of this.#generations.values()) generation.state = 'closed'
    this.#generations.clear()
    for (const zombie of this.#zombies.splice(0)) {
      if (zombie.session === undefined) continue
      const outcome = await this.#scheduler.race(zombie.session.close(), closeTimeoutMs).catch(() => ({ ok: false as const, timedOut: true as const }))
      if (!outcome.ok) this.#logger.error?.('db.shutdown.zombie-close-timeout: a session never closed; its handle was released to the driver')
    }
  }

}
