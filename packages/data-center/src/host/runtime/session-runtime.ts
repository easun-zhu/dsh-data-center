/**
 * SessionRuntime — the only component that opens, holds, uses and closes DriverSession objects.
 *
 * v2 has no general connection pool. Every lease is a dedicated session, closed when released;
 * dirty/unknown sessions are always destroyed. A generation is derived from the authoritative
 * TargetScope, revision, options, secret fingerprint and driver version. Invalidation fences all
 * existing leases immediately and waits for them to close. `LeaseTable` is the single ledger of
 * leases (reservations included); every count is a derived view of it.
 */
import type {
  DriverError, DriverSession, DialectRuntime, StatementOutcome, ExecuteRequest, ProbeResult, ConnectRequest,
} from '@dsh-data-center/driver-sdk/runtime'
import type { LeaseDisposition, TargetScope, OwnerRef } from '../../shared/types.ts'
import { DomainError, driverFailure, errorMessage } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { DeadlineHandle, RuntimeScheduler } from './deadline.ts'
import type { RuntimeEnvironment, RuntimeLogger } from './environment.ts'
import { LeaseTable, type FenceReason, type Generation, type Lease, type LeaseKind, type LeaseState, type ResolvedConnection } from './lease-table.ts'
import { sessionOperations, type SessionOperations } from './session-operations.ts'
import type { SessionRuntimePort } from './session-runtime-port.ts'
import type { WorkHandle, WorkScheduler } from './work-scheduler.ts'
import { GenerationReaper } from './generation-reaper.ts'
import { checkedStatementOutcome, classifyDriverError } from './driver-output.ts'

export type { FenceReason, Generation, Lease, LeaseKind, LeasePhase, LeaseState, ResolvedConnection } from './lease-table.ts'
export type { RuntimeLogger } from './environment.ts'

export interface ConnectionMetrics {
  readonly openSessions: number
  readonly busySessions: number
  readonly idleSessions: number
  readonly openingSessions: number
  readonly zombieSessions: number
  readonly generations: readonly { readonly id: string; readonly connectionId: string; readonly state: string; readonly leases: number }[]
}

function scopeSnapshot(scope: TargetScope): TargetScope {
  return Object.freeze({
    connectionId: scope.connectionId, connectionRevision: scope.connectionRevision, driverId: scope.driverId,
    productId: scope.productId, driverVersion: scope.driverVersion, namespace: Object.freeze([...scope.namespace]),
    access: scope.access, ...(scope.bindingRole === undefined ? {} : { bindingRole: scope.bindingRole }),
  })
}

function abortError(): Error { const error = new Error('The operation was aborted.'); error.name = 'AbortError'; return error }
const OPERATION_TIMEOUT = Symbol('database-operation-timeout')
const MAX_RETAINED_ZOMBIES = 64
/** Outside the method that assigned `busy`, so TypeScript does not narrow the phase away. */
function stillOpen(state: LeaseState): boolean { return state.phase !== 'closed' && state.phase !== 'releasing' }

export class SessionRuntime implements SessionRuntimePort {
  readonly #config: () => RuntimeConfig
  readonly #environment: RuntimeEnvironment
  readonly #logger: RuntimeLogger
  readonly #scheduler: RuntimeScheduler
  readonly #work: WorkScheduler
  readonly #table = new LeaseTable()
  readonly #reaper: GenerationReaper
  /** Sessions whose close did not finish in time; shutdown retries them once, then lets go. */
  readonly #zombies: LeaseState[] = []
  #zombieCount = 0
  #closed = false
  #metrics = { opened: 0, released: 0, destroyed: 0, closeFailures: 0, queued: 0 }

  constructor(config: () => RuntimeConfig, environment: RuntimeEnvironment, work: WorkScheduler) {
    this.#config = config
    this.#environment = environment
    this.#scheduler = environment.scheduler
    this.#logger = environment.logger
    this.#work = work
    this.#reaper = new GenerationReaper({
      environment, table: this.#table, work,
      fence: (state, reason) => this.#fenceState(state, reason),
    })
  }

  get closed(): boolean { return this.#closed }

  /** The sole public target-generation identifier; random and invalidated with the connection. */
  generationId(definition: ResolvedConnection): string { return this.#reaper.generationId(definition) }

  /** Application use cases use this port; physical lease ownership never crosses into application code. */
  async withSession<T>(
    definition: ResolvedConnection,
    kind: LeaseKind,
    owner: OwnerRef,
    operation: (session: SessionOperations, signal: AbortSignal) => Promise<T>,
    options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<T> {
    const lease = await this.acquire(definition, kind, owner)
    try {
      return await this.use(lease, operation, options)
    } finally {
      await this.release(lease, this.isBroken(lease) ? 'destroyed' : 'released').catch((error) => {
        this.#logger.warn?.(`db.session.release-failed: ${errorMessage(error)}`)
      })
    }
  }

  async probeDefinition(definition: ResolvedConnection, owner: OwnerRef, signal: AbortSignal, timeoutMs: number): Promise<ProbeResult> {
    // The driver-facing abort signal is armed by the injected scheduler, like every other deadline
    // in the runtime; `AbortSignal.timeout` would create a timer outside RuntimeEnvironment.
    const timeout = new AbortController()
    const timer = this.#scheduler.setTimeout(() => { timeout.abort() }, Math.max(1, timeoutMs))
    try {
      return await this.withSession(
        definition,
        'probe',
        owner,
        (session) => session.probe(AbortSignal.any([signal, timeout.signal])),
        { timeoutMs },
      )
    } finally {
      timer.clear()
    }
  }

  /** Resolves once the cached ProductRuntime is held strongly by a generation until drained. */
  async acquire(definition: ResolvedConnection, kind: LeaseKind, owner: OwnerRef, signal?: AbortSignal): Promise<Lease> {
    if (this.#closed) throw new DomainError('database/shutdown', 'The database runtime is shutting down.')
    if (signal?.aborted) throw new DomainError('database/cancelled', 'The operation was cancelled before a session could be acquired.')
    const scope = scopeSnapshot(definition.scope)
    const normalized: ResolvedConnection = { ...definition, scope }
    const generation = this.#reaper.ensureGeneration(normalized)
    if (generation.state !== 'active') throw new DomainError('database/target-stale', 'The target generation is draining; resolve the target again.', { connectionId: definition.connectionId })

    const cfg = this.#config()
    const leaseId = this.#environment.ids.next('lease')
    const abort = new AbortController()
    let resolveOpened!: (lease: Lease) => void
    let rejectOpened!: (error: Error) => void
    let openedSettled = false
    let started = false
    const opened = new Promise<Lease>((resolve, reject) => {
      resolveOpened = (lease) => { if (!openedSettled) { openedSettled = true; resolve(lease) } }
      rejectOpened = (error) => { if (!openedSettled) { openedSettled = true; reject(error) } }
    })
    let handle: WorkHandle | undefined
    const onExternalAbort = (): void => {
      abort.abort()
      if (handle?.state === 'queued') handle.cancel()
    }
    try {
      handle = this.#work.submit({
        id: leaseId, queueGroup: `connection:${generation.connectionId}`, queueMax: Number.MAX_SAFE_INTEGER,
        waitTimeoutMs: cfg.query.queueWaitTimeoutMs, demands: this.#capacityDemands(generation.connectionId, cfg),
        manualCompletion: true,
        start: async () => {
          started = true
          this.#reaper.untrackQueued(generation.id, leaseId)
          if (this.#closed || generation.state !== 'active') {
            const error = this.#closed
              ? new DomainError('database/shutdown', 'The database runtime is shutting down.')
              : new DomainError('database/target-stale', 'The target generation changed while waiting for a database session.', { connectionId: generation.connectionId })
            rejectOpened(error)
            throw error
          }
          try {
            resolveOpened(await this.#openLease(leaseId, normalized, generation, kind, owner, abort, signal))
          } catch (error) {
            rejectOpened(error instanceof Error ? error : new Error(errorMessage(error)))
            throw error
          }
        },
        discard: (reason) => rejectOpened(this.#discardError(generation.connectionId, reason)),
      })
    } catch (error) {
      if (signal?.aborted) throw new DomainError('database/cancelled', 'The operation was cancelled before a session could be acquired.')
      throw error
    }
    if (handle.state === 'queued') {
      this.#metrics.queued += 1
      this.#reaper.trackQueued(generation.id, leaseId)
    }
    if (signal !== undefined) {
      signal.addEventListener('abort', onExternalAbort, { once: true })
      if (signal.aborted) onExternalAbort()
    }
    try {
      return await opened
    } catch (error) {
      if (!started) {
        if (generation.state !== 'active') {
          throw new DomainError('database/target-stale', 'The target generation changed while waiting for a database session.', { connectionId: generation.connectionId })
        }
        if (signal?.aborted) throw new DomainError('database/cancelled', 'The operation was cancelled while waiting for a session.')
      }
      throw error
    } finally {
      signal?.removeEventListener('abort', onExternalAbort)
      this.#reaper.untrackQueued(generation.id, leaseId)
    }
  }

  async #openLease(
    leaseId: string,
    definition: ResolvedConnection,
    generation: Generation,
    kind: LeaseKind,
    owner: OwnerRef,
    abort: AbortController,
    externalSignal?: AbortSignal,
  ): Promise<Lease> {
    const cfg = this.#config()
    const scope = definition.scope
    const state: LeaseState = {
      id: leaseId, generation, kind, owner, createdAt: this.#now(), abort, phase: 'opening', fenced: false,
      lastUsedAt: this.#now(), broken: false, closed: false,
    }
    this.#table.add(state)
    const timeoutMs = cfg.connections.connectTimeoutMs
    let timedOut = false
    const timer = this.#scheduler.setTimeout(() => { timedOut = true; abort.abort() }, timeoutMs)
    const request: ConnectRequest = {
      connectionId: definition.connectionId, revision: scope.connectionRevision, driverId: scope.driverId as never,
      productId: scope.productId as never, options: definition.options, secrets: definition.secrets,
      namespace: scope.namespace, access: scope.access, timeouts: { connectMs: timeoutMs, statementMs: cfg.query.statementTimeoutMs },
      signal: abort.signal,
    }
    try {
      const connectPromise = generation.runtime.connect(request)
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
      this.#logger.info?.(`db.connection.open: connection=${definition.connectionId} lease=${leaseId} kind=${kind} driver=${scope.driverId} namespace=${JSON.stringify(scope.namespace)} access=${scope.access} connectMs=${this.#now() - state.createdAt}`)
      return state.lease
    } catch (error) {
      // Retiring an idle generation flips its state to closed; remember whether the target was
      // actually invalidated first, otherwise every plain connect failure would be misreported as
      // target-stale instead of the classified driver error.
      const invalidated = this.#closed || generation.state !== 'active'
      this.#table.remove(leaseId)
      this.#reaper.retireIfIdle(generation)
      this.#reaper.notifyLeaseClosed()
      if (error instanceof DomainError) throw error
      if (externalSignal?.aborted) throw new DomainError('database/cancelled', 'Connecting was cancelled.')
      if (timedOut) throw new DomainError('database/timeout', `Connecting timed out after ${timeoutMs} ms.`, { timeoutMs })
      if (invalidated) throw new DomainError('database/target-stale', 'The target generation was invalidated while connecting.', { connectionId: definition.connectionId })
      if (abort.signal.aborted) throw new DomainError('database/cancelled', 'Connecting was cancelled.')
      const classified = classifyDriverError(generation.runtime, error, this.#logger)
      throw driverFailure(classified, 'connect failed')
    } finally {
      timer.clear()
    }
  }

  #discardError(connectionId: string, reason: 'cancelled' | 'timeout' | 'shutdown'): DomainError {
    if (reason === 'timeout') return new DomainError('database/busy', 'Timed out waiting for a database session slot.', { connectionId })
    if (reason === 'shutdown') return new DomainError('database/shutdown', 'The database runtime is shutting down.')
    return new DomainError('database/cancelled', 'The operation was cancelled while waiting for a session.')
  }

  async #closeLate(session: DriverSession): Promise<void> {
    const outcome = await this.#scheduler.race(Promise.resolve().then(() => session.close()), this.#config().connections.closeTimeoutMs).catch(() => ({ ok: false as const, timedOut: true as const }))
    if (!outcome.ok) this.#logger.warn?.('db.lease.late-close-timeout: a session that connected after its lease was fenced did not close in time')
  }

  #capacityDemands(connectionId: string, cfg: RuntimeConfig) {
    return [
      { pool: 'sessions', limit: cfg.query.maxOpenSessions },
      { pool: `connection:${connectionId}`, limit: cfg.query.maxSessionsPerConnection },
    ] as const
  }

  #state(lease: Lease): LeaseState & { readonly session: DriverSession } {
    const state = this.#table.get(lease.id)
    if (state === undefined || state.session === undefined) throw new DomainError('database/internal', 'Unknown or released lease.')
    return state as LeaseState & { readonly session: DriverSession }
  }

  /** A session the driver reported gone (disconnect/protocol) is never used again; fenced or drained ones likewise. */
  #assertUsable(state: LeaseState): void {
    if (state.fenced || state.generation.state !== 'active') throw new DomainError('database/cancelled', 'The target generation was invalidated.', { reason: 'target-invalidated' })
    if (this.#checkBroken(state) || state.closed) throw new DomainError('database/driver', 'The session is no longer usable; the driver reported it gone.', { reason: 'session-broken' })
  }

  isBusy(lease: Lease): boolean { return this.#table.get(lease.id)?.phase === 'busy' }
  /** A lease that disappeared after a failed operation was destroyed (for example after timeout). */
  isBroken(lease: Lease): boolean {
    const state = this.#table.get(lease.id)
    return state === undefined || this.#checkBroken(state)
  }

  /** Drivers may invalidate a transport/session on their own (for example a JDBC JVM exit) before an operation runs. */
  #checkBroken(state: LeaseState): boolean {
    if (!state.broken && state.session?.closed === true) state.broken = true
    return state.broken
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
   *
   * The signal handed to the operation — and merged into every facet signal it passes on — is the
   * lease's own abort signal, combined with `options.signal` when given: fencing or destroying the
   * lease aborts the in-flight driver call at once.
   */
  async use<T>(
    lease: Lease,
    operation: (session: SessionOperations, signal: AbortSignal) => Promise<T>,
    options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<T> {
    const state = this.#state(lease)
    this.#assertUsable(state)
    state.phase = 'busy'
    state.lastUsedAt = this.#now()
    const signal = options.signal === undefined ? state.abort.signal : AbortSignal.any([state.abort.signal, options.signal])
    const timeoutMs = Math.max(1, options.timeoutMs ?? this.#config().query.statementTimeoutMs)
    let timedOut = false
    let timer: DeadlineHandle | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = this.#scheduler.setTimeout(() => { timedOut = true; reject(OPERATION_TIMEOUT) }, timeoutMs)
    })
    try {
      const value = await Promise.race([
        Promise.resolve().then(() => operation(sessionOperations(state.session, signal), signal)),
        timeout,
      ])
      if (state.abort.signal.aborted && !state.closed) throw abortError()
      return value
    } catch (error) {
      if (timedOut || error === OPERATION_TIMEOUT) {
        // A driver that ignores its signal must not keep the lease busy or its capacity reserved.
        // Close is bounded; the racing driver promise remains observed but can no longer decide
        // the operation result or resurrect the session.
        state.broken = true
        await this.#destroyState(state, 'timeout')
        throw new DomainError('database/timeout', `The driver operation exceeded ${timeoutMs} ms and its session was destroyed.`, { timeoutMs })
      }
      if (state.abort.signal.aborted || state.fenced) {
        throw new DomainError('database/cancelled', 'The operation was cancelled.', { reason: 'target-invalidated' })
      }
      if (error instanceof DomainError) {
        if (error.details.kind === 'protocol') state.broken = true
        throw error
      }
      throw driverFailure(this.classifyError(lease, error))
    } finally {
      timer?.clear()
      if (stillOpen(state)) state.phase = 'idle'
      state.lastUsedAt = this.#now()
    }
  }

  async execute(lease: Lease, request: ExecuteRequest): Promise<StatementOutcome> {
    const state = this.#state(lease)
    this.#assertUsable(state)
    state.phase = 'busy'
    state.lastUsedAt = this.#now()
    const signal = AbortSignal.any([state.abort.signal, request.signal])
    const cfg = this.#config()
    const timeoutMs = Math.max(1, cfg.query.statementTimeoutMs + cfg.query.cancelGraceMs + cfg.connections.closeTimeoutMs * 2)
    let timedOut = false
    let timer: DeadlineHandle | undefined
    const guard = new Promise<never>((_, reject) => {
      timer = this.#scheduler.setTimeout(() => { timedOut = true; reject(OPERATION_TIMEOUT) }, timeoutMs)
    })
    try {
      const outcome = checkedStatementOutcome(await Promise.race([state.session.execute({ ...request, signal }), guard]))
      if (signal.aborted) throw abortError()
      return outcome
    } catch (error) {
      if (timedOut || error === OPERATION_TIMEOUT) {
        state.broken = true
        await this.#destroyState(state, 'timeout')
        throw new DomainError('database/timeout', `The driver did not settle within the ${timeoutMs} ms statement/cleanup budget; its session was destroyed.`, { timeoutMs })
      }
      if (signal.aborted || state.fenced) {
        const timedOut = request.signal.aborted && !state.fenced
        throw new DomainError(timedOut ? 'database/timeout' : 'database/cancelled', timedOut ? 'The statement timed out.' : 'The statement was cancelled.', {})
      }
      if (error instanceof DomainError) {
        // A schema violation means this driver session can no longer be trusted, even though the
        // connection itself still works: the lease is destroyed instead of returned to service.
        if (error.details.kind === 'protocol') state.broken = true
        throw error
      }
      throw driverFailure(this.classifyError(lease, error))
    } finally {
      timer?.clear()
      if (stillOpen(state)) state.phase = 'idle'
      state.lastUsedAt = this.#now()
    }
  }

  /** Cursor cleanup is a driver call too: a close that ignores its signal loses the session. */
  async closeContinuation(lease: Lease): Promise<void> {
    const timeoutMs = Math.max(1, this.#config().query.cancelGraceMs)
    await this.use(lease, async (session) => { await session.continuation?.close() }, { timeoutMs })
  }
  hasContinuation(lease: Lease): boolean { return this.#state(lease).session.facets.continuation !== undefined }
  /** True when the continuation facet can step to a further result set of the current statement. */
  hasNext(lease: Lease): boolean { return this.#state(lease).session.facets.continuation?.next !== undefined }
  hasTransaction(lease: Lease): boolean { return this.#state(lease).session.facets.transaction !== undefined }
  dialectOf(lease: Lease): DialectRuntime { return this.#state(lease).session.dialect }
  /** Live lexical facts for safety gates (session-dependent escapes/comments), when the driver exposes them. */
  authoringOf(lease: Lease): import('@dsh-data-center/driver-sdk/runtime').SqlAuthoringProfile { return this.#state(lease).session.authoring }
  valueCodecOf(lease: Lease) { return this.#state(lease).generation.runtime.valueCodec }
  /**
   * The single place a driver failure is read: it classifies with the product's table and, when the
   * driver says the session is gone (disconnect/protocol), marks the lease broken so nothing reuses it.
   */
  classifyError(lease: Lease, error: unknown): DriverError {
    const state = this.#state(lease)
    const classified = classifyDriverError(state.generation.runtime, error, this.#logger)
    if (classified.kind === 'disconnect' || classified.kind === 'protocol') state.broken = true
    return classified
  }

  async beginInvalidateConnection(connectionId: string, reason: FenceReason = 'target-invalidated'): Promise<void> {
    await this.#reaper.beginInvalidateConnection(connectionId, reason)
  }

  /** Evicts all generations of a driver; called by DriverCatalog.unregister before it returns. */
  async evictDriver(driverId: string): Promise<void> {
    await this.#reaper.evictDriver(driverId)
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
          this.#zombieCount += 1
          if (this.#zombies.length > MAX_RETAINED_ZOMBIES) {
            this.#zombies.shift()
            this.#logger.error?.(`db.lease.zombie-retention-full: keeping at most ${MAX_RETAINED_ZOMBIES} driver handles for shutdown retry`)
          }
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
      this.#work.finish(state.id)
      this.#reaper.notifyLeaseClosed()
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
      zombieSessions: this.#zombieCount,
      generations: this.#reaper.generationMetrics(),
      counters: { ...this.#metrics },
    }
  }

  /** Used by the idle sweeper: a warm browse pin must not expire while another operation holds a lease on the connection. */
  leaseCountForConnection(connectionId: string): number { return this.#table.countForConnection(connectionId) }

  /** Bounded, never throws: closes what it can, abandons the rest, and reports every failure in the log. */
  async shutdown(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    const drains = this.#reaper.invalidateAll('shutdown').catch((error) => {
      this.#logger.warn?.(`db.shutdown.drain-failed: ${errorMessage(error)}`)
    })
    // Owners were shut down first; this drain only waits for leases whose owner is still finishing.
    const closeTimeoutMs = this.#config().connections.closeTimeoutMs
    const drained = await this.#scheduler.race(drains, closeTimeoutMs)
    if (!drained.ok) this.#logger.warn?.(`db.shutdown.drain-timeout: ${this.#table.size} session(s) still open after the drain deadline`)
    for (const state of this.#table.all()) await this.#destroyState(state, 'shutdown')
    this.#reaper.clear()
    for (const zombie of this.#zombies.splice(0)) {
      if (zombie.session === undefined) continue
      const outcome = await this.#scheduler.race(zombie.session.close(), closeTimeoutMs).catch(() => ({ ok: false as const, timedOut: true as const }))
      if (!outcome.ok) this.#logger.error?.('db.shutdown.zombie-close-timeout: a session never closed; its handle was released to the driver')
    }
  }

  #now(): number { return this.#environment.clock.now() }

}
