/**
 * ConnectionManager — the only component that opens, holds and closes DriverSession objects.
 *
 * v2 has no general connection pool. Every lease is a dedicated session, closed when released;
 * dirty/unknown sessions are always destroyed. A generation is derived from the authoritative
 * TargetScope, revision, options, secret fingerprint and driver version. Invalidation fences all
 * existing leases immediately and waits for them to close.
 */
import { createHash, randomUUID } from 'node:crypto'
import type {
  ContinuationFacet, DriverSession, EditFacet, PlannerFacet, ProductManifest, ProductRuntime, CatalogFacet,
  JsonObject, SessionAdminFacet, StatementOutcome, TransactionFacet,
  ExecuteRequest, ProbeResult, ConnectRequest,
} from '@dsh-data-center/driver-sdk/runtime'
import type { LeaseDisposition, TargetScope, OwnerRef } from '../../shared/types.ts'
import { DomainError, driverFailure, errorMessage } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import { withDeadline } from './deadline.ts'

export type LeaseKind = 'ephemeral-run' | 'transaction' | 'result-feed' | 'browse' | 'pinned-browse' | 'probe' | 'task-run'
export type LeasePhase = 'opening' | 'idle' | 'busy' | 'releasing' | 'closed'
type FenceReason = 'user' | 'timeout' | 'target-invalidated' | 'shutdown' | 'client-disconnected'

export interface Lease {
  readonly id: string
  readonly generationId: string
  readonly scope: TargetScope
  readonly kind: LeaseKind
  readonly owner: OwnerRef
  readonly createdAt: number
  readonly lastUsedAt: number
  readonly phase: LeasePhase
  readonly fenced: boolean
}

export interface ResolvedConnection {
  readonly connectionId: string
  readonly connectionName: string
  readonly environment?: string
  readonly scope: TargetScope
  readonly options: JsonObject
  readonly secrets: Readonly<Record<string, string>>
  readonly secretFingerprint: string
  readonly manifest: ProductManifest
  readonly driverVersion: string
  readonly runtime: ProductRuntime
}

interface LeaseState {
  lease: Lease
  readonly generation: Generation
  readonly session: DriverSession
  readonly abort: AbortController
  phase: LeasePhase
  fenced: boolean
  lastUsedAt: number
  broken: boolean
  closed: boolean
  closePromise?: Promise<void>
  cancelPromise?: Promise<void>
}

interface Generation {
  readonly id: string
  readonly connectionId: string
  readonly driverId: string
  readonly scope: TargetScope
  readonly runtime: ProductRuntime
  readonly manifest: ProductManifest
  readonly definition: ResolvedConnection
  readonly createdAt: number
  state: 'active' | 'draining' | 'closed'
  readonly leases: Set<string>
}

interface CapacityWaiter {
  readonly connectionId: string
  resolve(): void
  settled: boolean
  timer?: ReturnType<typeof setTimeout>
}

export interface ConnectionMetrics {
  readonly openSessions: number
  readonly busySessions: number
  readonly idleSessions: number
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
    manifestVersion: definition.manifest.id,
  })
  return `g_${createHash('sha256').update(material).digest('hex').slice(0, 40)}`
}

function abortError(): Error { const error = new Error('The operation was aborted.'); error.name = 'AbortError'; return error }

export class ConnectionManager {
  readonly #config: () => RuntimeConfig
  readonly #logger: RuntimeLogger
  readonly #meta = new WeakMap<Lease, LeaseState>()
  readonly #states = new Map<string, LeaseState>()
  readonly #generations = new Map<string, Generation>()
  readonly #activeByConnection = new Map<string, Set<string>>()
  readonly #waiters: CapacityWaiter[] = []
  readonly #drainWaiters = new Set<() => void>()
  #closed = false
  #leaseSeq = 0
  #metrics = { opened: 0, released: 0, destroyed: 0, closeFailures: 0, queued: 0 }

  constructor(config: () => RuntimeConfig, logger: RuntimeLogger = {}) {
    this.#config = config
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
      await this.#raceAbort(this.#waitForSlot(generation.connectionId, remaining), signal)
      if (this.#closed) throw new DomainError('database/shutdown', 'The database runtime is shutting down.')
      if (signal?.aborted) throw new DomainError('database/cancelled', 'The operation was cancelled while waiting for a session.')
      if (generation.state !== 'active') throw new DomainError('database/target-stale', 'The target generation is draining; resolve the target again.', { connectionId: definition.connectionId })
    }

    // A generation can begin draining while a session is opening. Take the reservation before the
    // first await, then re-check after connect resolves.
    const leaseId = `lease_${++this.#leaseSeq}_${randomUUID().slice(0, 8)}`
    const abort = new AbortController()
    generation.leases.add(leaseId)
    const placeholder = {
      id: leaseId, generationId: generation.id, scope, kind, owner,
      createdAt: Date.now(), lastUsedAt: Date.now(), phase: 'opening' as const, fenced: false,
    }
    const timeoutMs = cfg.connections.connectTimeoutMs
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; abort.abort() }, timeoutMs)
    const onExternalAbort = (): void => { abort.abort() }
    signal?.addEventListener('abort', onExternalAbort, { once: true })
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
        if (abort.signal.aborted || generation.state !== 'active' || this.#closed) void late.close().catch(() => undefined)
      }, () => undefined)
      const session = await Promise.race([
        connectPromise,
        new Promise<never>((_, reject) => {
          if (abort.signal.aborted) reject(abortError())
          else abort.signal.addEventListener('abort', () => reject(abortError()), { once: true })
        }),
      ])
      clearTimeout(timer)
      signal?.removeEventListener('abort', onExternalAbort)
      if (abort.signal.aborted || generation.state !== 'active' || this.#closed) {
        await session.close().catch(() => undefined)
        throw new DomainError(generation.state !== 'active' || this.#closed ? 'database/target-stale' : timedOut ? 'database/timeout' : 'database/cancelled', 'The connection was fenced while opening.')
      }
      const state: LeaseState = {
        lease: placeholder, generation, session, abort, phase: 'idle', fenced: false, lastUsedAt: Date.now(), broken: false, closed: false,
      }
      // A mutable facade: readonly TypeScript fields are backed by a stable state object.
      const lease: Lease = {
        id: leaseId, generationId: generation.id, scope, kind, owner, createdAt: placeholder.createdAt,
        get lastUsedAt() { return state.lastUsedAt }, get phase() { return state.phase }, get fenced() { return state.fenced },
      }
      state.lease = lease
      this.#meta.set(lease, state)
      this.#meta.set(placeholder, state)
      this.#states.set(leaseId, state)
      this.#metrics.opened += 1
      return lease
    } catch (error) {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onExternalAbort)
      generation.leases.delete(leaseId)
      this.#wakeCapacity()
      if (error instanceof DomainError) throw error
      if (signal?.aborted) throw new DomainError('database/cancelled', 'Connecting was cancelled.')
      if (timedOut) throw new DomainError('database/timeout', `Connecting timed out after ${timeoutMs} ms.`, { timeoutMs })
      const classified = generation.runtime.classifyError(error)
      throw driverFailure(classified, 'connect failed')
    }
  }

  #raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (signal === undefined) return promise
    if (signal.aborted) return Promise.reject(new DomainError('database/cancelled', 'The operation was cancelled.'))
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => { signal.removeEventListener('abort', onAbort); reject(new DomainError('database/cancelled', 'The operation was cancelled.')) }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then((value) => { signal.removeEventListener('abort', onAbort); resolve(value) }, (error) => { signal.removeEventListener('abort', onAbort); reject(error) })
    })
  }

  #ensureGeneration(definition: ResolvedConnection): Generation {
    const id = generationIdFor(definition)
    const existing = this.#generations.get(id)
    if (existing !== undefined) return existing
    const generation: Generation = {
      id, connectionId: definition.connectionId, driverId: definition.scope.driverId, scope: definition.scope,
      runtime: definition.runtime, manifest: definition.manifest, definition,
      createdAt: Date.now(), state: 'active', leases: new Set(),
    }
    this.#generations.set(id, generation)
    let set = this.#activeByConnection.get(definition.connectionId)
    if (set === undefined) { set = new Set(); this.#activeByConnection.set(definition.connectionId, set) }
    set.add(id)
    // A newer definition for the same connection (namespace/access included) fences older
    // generations only when their identity differs. Different namespaces can coexist.
    for (const other of [...(set ?? [])]) {
      if (other === id) continue
      const candidate = this.#generations.get(other)
      if (candidate === undefined) continue
      const sameDefinition = candidate.scope.connectionRevision === definition.scope.connectionRevision
        && candidate.scope.driverId === definition.scope.driverId && candidate.scope.productId === definition.scope.productId
        && candidate.definition.secretFingerprint === definition.secretFingerprint && candidate.scope.driverVersion === definition.scope.driverVersion
      if (!sameDefinition) { void this.#drainGeneration(candidate, 'target-invalidated') }
    }
    return generation
  }

  #hasCapacity(connectionId: string, cfg: RuntimeConfig): boolean {
    let open = 0
    for (const gen of this.#generations.values()) if (gen.state !== 'closed') open += gen.leases.size
    if (open >= cfg.query.maxOpenSessions) return false
    let perConnection = 0
    for (const gen of this.#generations.values()) if (gen.connectionId === connectionId) perConnection += gen.leases.size
    return perConnection < cfg.query.maxSessionsPerConnection
  }

  #waitForSlot(connectionId: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiter: CapacityWaiter = {
        connectionId,
        settled: false,
        resolve: () => {
          if (waiter.settled) return
          waiter.settled = true
          clearTimeout(timer)
          this.#waiters.splice(this.#waiters.indexOf(waiter) >>> 0, 1)
          resolve()
        },
      }
      const timer = setTimeout(() => {
        if (waiter.settled) return
        waiter.settled = true
        const index = this.#waiters.indexOf(waiter)
        if (index >= 0) this.#waiters.splice(index, 1)
        reject(new DomainError('database/busy', 'Timed out waiting for a database session slot.', { connectionId }))
      }, timeoutMs)
      waiter.timer = timer
      this.#waiters.push(waiter)
    })
  }

  #wakeCapacity(): void {
    for (const waiter of this.#waiters) {
      if (waiter.settled || waiter.connectionId === undefined) continue
      if (this.#hasCapacity(waiter.connectionId, this.#config())) { waiter.resolve(); break }
    }
  }

  #state(lease: Lease): LeaseState {
    const state = this.#meta.get(lease)
    if (state === undefined) throw new DomainError('database/internal', 'Unknown or released lease.')
    return state
  }

  phaseOf(lease: Lease): LeasePhase { return this.#state(lease).phase }
  setBusy(lease: Lease, busy: boolean): void {
    const state = this.#state(lease)
    if (state.phase === 'releasing' || state.phase === 'closed') return
    state.phase = busy ? 'busy' : 'idle'
    state.lastUsedAt = Date.now()
  }
  rejectOnFence(lease: Lease, reason: FenceReason): void {
    const state = this.#state(lease)
    state.fenced = true
    state.session.cancel(reason).catch(() => undefined)
  }

  /** Issues the driver's true cancel; idempotent. */
  async cancel(lease: Lease, reason: FenceReason): Promise<void> {
    const state = this.#state(lease)
    state.fenced = true
    if (state.cancelPromise === undefined) {
      state.cancelPromise = Promise.resolve().then(() => state.session.cancel(reason)).then(() => undefined)
    }
    await state.cancelPromise
  }

  /** Fences immediately (non-blocking). The returned promise settles when all leases are released. */
  fenceLease(lease: Lease, reason: FenceReason): void {
    const state = this.#meta.get(lease)
    if (state === undefined || state.closed) return
    state.fenced = true
    state.abort.abort()
    void state.session.cancel(reason).catch((error) => { this.#logger.warn?.(`db.lease.cancel-failed: ${errorMessage(error)}`) })
  }

  async drainGeneration(generation: Generation, reason: FenceReason): Promise<void> {
    generation.state = 'draining'
    const set = this.#activeByConnection.get(generation.connectionId)
    set?.delete(generation.id)
    this.#wakeCapacity()
    for (const lease of this.#states.values()) {
      if (lease.generation === generation) this.fenceLease(lease.lease, reason)
    }
    await this.whenConnectionDrained(generation.connectionId, new Set([generation.id]))
  }

  async #drainGeneration(generation: Generation, reason: FenceReason): Promise<void> {
    return this.drainGeneration(generation, reason)
  }

  async whenConnectionDrained(connectionId: string, only?: ReadonlySet<string>): Promise<void> {
    while (true) {
      const remaining = [...this.#states.values()].filter((state) => state.generation.connectionId === connectionId && (only === undefined || only.has(state.generation.id)) && !state.closed)
      if (remaining.length === 0) return
      await new Promise<void>((resolve) => {
        const wake = (): void => { this.#drainWaiters.delete(wake); resolve() }
        this.#drainWaiters.add(wake)
      })
    }
  }

  async beginInvalidateConnection(connectionId: string, reason: FenceReason = 'target-invalidated'): Promise<void> {
    const ids = [...(this.#activeByConnection.get(connectionId) ?? [])]
    const generations: Generation[] = []
    for (const id of ids) {
      const generation = this.#generations.get(id)
      if (generation === undefined) continue
      generation.state = 'draining'
      generations.push(generation)
    }
    this.#activeByConnection.delete(connectionId)
    for (const generation of generations) {
      for (const state of this.#states.values()) {
        if (state.generation === generation) {
          state.fenced = true
          state.abort.abort()
          void state.session.cancel(reason).catch(() => undefined)
        }
      }
    }
    await this.whenConnectionDrained(connectionId, new Set(generations.map((generation) => generation.id)))
    for (const generation of generations) generation.state = 'closed'
  }

  /** Evicts all generations of a driver; called by DriverCatalog.unregister before it returns. */
  async evictDriver(driverId: string): Promise<void> {
    const connectionIds = new Set([...this.#generations.values()].filter((generation) => generation.driverId === driverId && generation.state !== 'closed').map((generation) => generation.connectionId))
    await Promise.all([...connectionIds].map((connectionId) => this.beginInvalidateConnection(connectionId, 'target-invalidated')))
  }

  async execute(lease: Lease, request: ExecuteRequest): Promise<StatementOutcome> {
    const state = this.#state(lease)
    if (state.fenced || state.generation.state !== 'active') throw new DomainError('database/cancelled', 'The target generation was invalidated.', { reason: 'target-invalidated' })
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
      const classified = state.generation.runtime.classifyError(error)
      if (classified.kind === 'disconnect' || classified.kind === 'protocol' || classified.kind === 'unknown') state.broken = true
      throw driverFailure(classified)
    } finally {
      if ((state.phase as LeasePhase) !== 'closed' && (state.phase as LeasePhase) !== 'releasing') state.phase = 'idle'
      state.lastUsedAt = Date.now()
    }
  }

  async probe(lease: Lease, signal: AbortSignal): Promise<ProbeResult> {
    const state = this.#state(lease)
    state.phase = 'busy'
    try {
      return await state.session.probe(AbortSignal.any([state.abort.signal, signal]))
    } catch (error) {
      if (state.fenced || signal.aborted) throw new DomainError('database/cancelled', 'Probe was cancelled.')
      throw driverFailure(state.generation.runtime.classifyError(error))
    } finally {
      if ((state.phase as LeasePhase) !== 'closed' && (state.phase as LeasePhase) !== 'releasing') state.phase = 'idle'
    }
  }

  continuationFacet(lease: Lease): ContinuationFacet | undefined { return this.#state(lease).session.continuation }
  transactionFacet(lease: Lease): TransactionFacet | undefined { return this.#state(lease).session.transaction }
  catalogFacet(lease: Lease): CatalogFacet | undefined { return this.#state(lease).session.catalog }
  plannerFacet(lease: Lease): PlannerFacet | undefined { return this.#state(lease).session.planner }
  sessionsFacet(lease: Lease): SessionAdminFacet | undefined { return this.#state(lease).session.sessions }
  editFacet(lease: Lease): EditFacet | undefined { return this.#state(lease).session.edit }
  dialectOf(lease: Lease) { return this.#state(lease).generation.runtime.dialect }
  valueCodecOf(lease: Lease) { return this.#state(lease).generation.runtime.valueCodec }
  classifyError(lease: Lease, error: unknown) { return this.#state(lease).generation.runtime.classifyError(error) }

  /** Normal release; the session closes even if its driver reports a close failure. */
  async release(lease: Lease, disposition: LeaseDisposition = 'released'): Promise<void> {
    const state = this.#meta.get(lease)
    if (state === undefined) return
    if (state.closePromise !== undefined) { await state.closePromise; return }
    state.phase = 'releasing'
    state.closePromise = (async () => {
      try {
        await state.session.close()
        if (disposition === 'destroyed' || state.broken || state.fenced) this.#metrics.destroyed += 1
        else this.#metrics.released += 1
      } catch (error) {
        this.#metrics.closeFailures += 1
        state.broken = true
        this.#logger.warn?.(`db.lease.release-failed: ${errorMessage(error)}`)
      } finally {
        state.closed = true
        state.phase = 'closed'
        state.generation.leases.delete(lease.id)
        this.#states.delete(lease.id)
        for (const listener of [...this.#drainWaiters]) listener()
        this.#wakeCapacity()
      }
    })()
    await state.closePromise
  }

  /** Forcibly drop a session (after cancel grace or a broken driver). Idempotent. */
  async destroy(lease: Lease, reason: FenceReason = 'shutdown'): Promise<void> {
    const state = this.#meta.get(lease)
    if (state === undefined) return
    state.fenced = true
    state.abort.abort()
    const closing = this.release(lease, 'destroyed').catch((error) => { this.#logger.warn?.(`db.lease.destroy-failed: ${errorMessage(error)}`) })
    await withDeadline(closing, 2_000)
  }

  metrics(): ConnectionMetrics & { readonly counters: Readonly<Record<string, number>> } {
    let busy = 0
    let idle = 0
    for (const state of this.#states.values()) {
      if (state.phase === 'busy') busy += 1
      else idle += 1
    }
    return {
      openSessions: busy + idle, busySessions: busy, idleSessions: idle,
      generations: [...this.#generations.values()].filter((generation) => generation.state !== 'closed').map((generation) => ({
        id: generation.id, connectionId: generation.connectionId, state: generation.state, leases: generation.leases.size,
      })),
      counters: { ...this.#metrics },
    }
  }

  /** Used by the idle sweeper: a warm browse pin must not expire while another operation holds a lease on the connection. */
  leaseCountForConnection(connectionId: string): number {
    let count = 0
    for (const generation of this.#generations.values()) if (generation.connectionId === connectionId && generation.state !== 'closed') count += generation.leases.size
    return count
  }

  async shutdown(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    for (const waiter of [...this.#waiters]) {
      if (!waiter.settled) { waiter.settled = true; if (waiter.timer !== undefined) clearTimeout(waiter.timer); waiter.resolve() }
    }
    this.#waiters.length = 0
    const connectionIds = new Set([...this.#generations.values()].filter((generation) => generation.state !== 'closed').map((generation) => generation.connectionId))
    const drains = [...connectionIds].map((id) => this.beginInvalidateConnection(id, 'shutdown').catch((error) => { this.#logger.warn?.(`db.shutdown.drain-failed: ${errorMessage(error)}`) }))
    await withDeadline(Promise.all(drains), 3_000)
    // Anything still open after the deadline is forcibly closed.
    const remaining = [...this.#states.values()]
    await Promise.allSettled(remaining.map((state) => this.destroy(state.lease, 'shutdown')))
    for (const generation of this.#generations.values()) generation.state = 'closed'
    this.#generations.clear()
    this.#activeByConnection.clear()
  }
}
