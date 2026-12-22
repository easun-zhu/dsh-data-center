/**
 * Host-owned managed transactions. Each transaction pins one session lease. Use of that lease is a
 * strict FIFO mutex: a waiter is handed ownership, never woken into a stampede. commit/rollback are
 * accepted only while no run holds the permit; otherwise callers get `database/tx-busy`.
 *
 * `held` is the permit mutex (a run owns the lease between checkout and finish); it is distinct from
 * the lease's own busy phase, which only the ConnectionManager sets while a driver call runs.
 */
import { randomUUID } from 'node:crypto'
import type { TransactionFacet } from '@dsh-data-center/driver-sdk/runtime'
import type {
  OwnerRef, RunFailure, TargetScope, TransactionEvent, TransactionId, TransactionState, TransactionView,
} from '../../shared/types.ts'
import { DomainError, driverFailure, errorMessage } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { DeadlineScheduler } from './deadline.ts'
import { generationIdFor, type ConnectionManager, type FenceReason, type Lease, type ResolvedConnection } from './connection-manager.ts'

interface Waiter {
  readonly resolve: (permit: TransactionPermitImpl) => void
  readonly reject: (error: unknown) => void
  readonly signal?: AbortSignal
  onAbort?: () => void
  done: boolean
}

interface TransactionEntry {
  readonly id: TransactionId
  readonly owner: OwnerRef
  readonly definition: ResolvedConnection
  readonly scope: TargetScope
  readonly generationId: string
  readonly lease: Lease
  readonly facet: TransactionFacet
  readonly createdAt: number
  lastUsedAt: number
  statementCount: number
  state: TransactionState
  held: boolean
  idleExpiresAt: number
  error?: RunFailure
  readonly waiters: Waiter[]
}

export interface TransactionPermit {
  readonly lease: Lease
  /** Give the fixed-slot mutex to the next FIFO waiter or return it to idle. */
  finish(): void
}

class TransactionPermitImpl implements TransactionPermit {
  readonly lease: Lease
  readonly #owner: TransactionManager
  readonly #entry: TransactionEntry
  #released = false
  constructor(lease: Lease, owner: TransactionManager, entry: TransactionEntry) { this.lease = lease; this.#owner = owner; this.#entry = entry }
  finish(): void {
    if (this.#released) return
    this.#released = true
    this.#owner.releasePermit(this.#entry)
  }
}

function ownerKey(owner: OwnerRef): string { return `${owner.kind}:${owner.id}` }
function rejectWaiters(entry: TransactionEntry, error: DomainError): void {
  for (const waiter of entry.waiters.splice(0)) {
    if (waiter.done) continue
    waiter.done = true
    if (waiter.onAbort !== undefined && waiter.signal !== undefined) waiter.signal.removeEventListener('abort', waiter.onAbort)
    waiter.reject(error)
  }
}

export class TransactionManager {
  readonly #entries = new Map<TransactionId, TransactionEntry>()
  readonly #byOwner = new Map<string, TransactionId>()
  /** begin() calls in flight per owner, so two concurrent begins never open two transactions. */
  readonly #opening = new Map<string, Promise<TransactionView>>()
  /** Ordered journal of every state change (begin, settle, idle rollback, lost); replayed by watchers. */
  readonly #journal: TransactionEvent[] = []
  readonly #watchers = new Set<() => void>()
  #nextSeq = 1
  readonly #connections: ConnectionManager
  readonly #config: () => RuntimeConfig
  readonly #now: () => number
  readonly #logger: { warn?(message: string): void }
  readonly #scheduler: DeadlineScheduler
  #closed = false
  #failureCount = 0

  constructor(connections: ConnectionManager, config: () => RuntimeConfig, scheduler: DeadlineScheduler, logger: { warn?(message: string): void } = {}, now: () => number = Date.now) {
    this.#connections = connections
    this.#config = config
    this.#logger = logger
    this.#now = now
    this.#scheduler = scheduler
  }

  list(): readonly TransactionView[] {
    return [...this.#entries.values()].filter((entry) => entry.state === 'active' || entry.state === 'settling').map((entry) => this.#view(entry))
  }
  get(id: TransactionId): TransactionView | undefined {
    const entry = this.#entries.get(id)
    return entry === undefined ? undefined : this.#view(entry)
  }
  noteStatement(id: TransactionId, count = 1): void {
    const entry = this.#entries.get(id)
    if (entry !== undefined && entry.state === 'active') {
      entry.statementCount += count
      entry.lastUsedAt = this.#now()
    }
  }

  #emit(entry: TransactionEntry, action: TransactionEvent['action'], error?: RunFailure): void {
    const event: TransactionEvent = {
      seq: this.#nextSeq++, at: this.#now(), type: 'tx/state', transactionId: entry.id, state: entry.state, action,
      ...(error === undefined ? {} : { error }),
    }
    this.#journal.push(event)
    while (this.#journal.length > this.#config().query.eventLogEntries) this.#journal.shift()
    for (const wake of this.#watchers) wake()
  }

  /** Events after `afterSeq`; `resyncRequired` when that position was already evicted (reconcile with list()). */
  status(afterSeq = 0): { readonly events: readonly TransactionEvent[]; readonly minSeq: number; readonly nextSeq: number; readonly resyncRequired: boolean } {
    const minSeq = this.#journal[0]?.seq ?? this.#nextSeq
    return { events: this.#journal.filter((event) => event.seq > afterSeq), minSeq, nextSeq: this.#nextSeq, resyncRequired: afterSeq < minSeq - 1 }
  }

  /** Replays the journal from `afterSeq`, then follows live changes until `signal` aborts or the manager closes. */
  async *watch(afterSeq = 0, signal: AbortSignal): AsyncIterable<TransactionEvent> {
    let cursor = afterSeq
    let cleanup: (() => void) | undefined
    try {
      while (!signal.aborted && !this.#closed) {
        // Subscribe before reading the journal. A wake that arrives while events are being
        // yielded (or between the status read and the await) is remembered by this promise,
        // and the next iteration always re-reads the journal instead of waiting on old state.
        let wake!: () => void
        const notified = new Promise<void>((resolve) => {
          wake = (): void => { this.#watchers.delete(wake); signal.removeEventListener('abort', wake); resolve() }
          this.#watchers.add(wake)
          signal.addEventListener('abort', wake, { once: true })
        })
        const stop = (): void => { this.#watchers.delete(wake); signal.removeEventListener('abort', wake) }
        cleanup = stop
        try {
          const status = this.status(cursor)
          if (status.resyncRequired) throw new DomainError('database/events-resync-required', 'Some transaction events were evicted; reconcile with listTransactions.', { minSeq: status.minSeq })
          if (status.events.length > 0) {
            for (const event of status.events) {
              cursor = event.seq
              yield event
              if (signal.aborted) return
            }
            continue
          }
          if (signal.aborted || this.#closed) return
          await notified
        } finally {
          stop()
          cleanup = undefined
        }
      }
    } finally {
      cleanup?.()
    }
  }
  activeCount(): number { return [...this.#entries.values()].filter((entry) => entry.state === 'active' && !entry.held).length }
  busyCount(): number { return [...this.#entries.values()].filter((entry) => entry.state === 'active' && entry.held).length }

  #view(entry: TransactionEntry): TransactionView {
    return {
      id: entry.id, owner: entry.owner, target: entry.scope, generationId: entry.generationId,
      state: entry.state, inTransaction: entry.state === 'active' || entry.state === 'settling', statementCount: entry.statementCount,
      busy: entry.held, createdAt: entry.createdAt, lastUsedAt: entry.lastUsedAt, idleExpiresAt: entry.idleExpiresAt,
      ...(entry.error === undefined ? {} : { error: entry.error }),
    }
  }

  async begin(definition: ResolvedConnection, owner: OwnerRef): Promise<TransactionView> {
    if (this.#closed) throw new DomainError('database/shutdown', 'The transaction manager is shutting down.')
    const key = ownerKey(owner)
    const inFlight = this.#opening.get(key)
    if (inFlight !== undefined) return inFlight
    const opening = this.#begin(definition, owner, key)
    this.#opening.set(key, opening)
    try { return await opening } finally { if (this.#opening.get(key) === opening) this.#opening.delete(key) }
  }

  async #begin(definition: ResolvedConnection, owner: OwnerRef, key: string): Promise<TransactionView> {
    // An owner holds at most one transaction, and it must be on exactly this target (generation):
    // a different namespace, access mode or revision is another target, never silently reused.
    const generationId = generationIdFor(definition)
    const existingId = this.#byOwner.get(key)
    if (existingId !== undefined) {
      const existing = this.#entries.get(existingId)
      if (existing === undefined) this.#byOwner.delete(key)
      else if (existing.state === 'active' && existing.generationId === generationId) return this.#view(existing)
      else if (existing.state === 'active') throw new DomainError('database/tx-busy', 'This owner already holds a transaction on another target.', { transactionId: existing.id })
    }
    const lease = await this.#connections.acquire(definition, 'transaction', owner)
    try {
      const facet = this.#connections.transactionFacet(lease)
      if (facet === undefined) {
        await this.#connections.release(lease, 'released')
        throw new DomainError('database/feature-unavailable', 'This product does not support managed transactions.', { featureId: 'transaction.managed' })
      }
      const timeout = this.#config().query.statementTimeoutMs
      const abort = new AbortController()
      const timer = this.#scheduler.setTimeout(() => abort.abort(), timeout)
      try {
        await this.#connections.use(lease, async (session) => {
          await facet.begin(abort.signal)
          if (!await session.transaction!.inTransaction()) throw new DomainError('database/driver', 'The driver did not confirm BEGIN.', {})
        })
      } finally { timer.clear() }
      const now = this.#now()
      const entry: TransactionEntry = {
        id: `tx_${randomUUID()}` as TransactionId, owner, definition, scope: definition.scope, generationId, lease, facet,
        createdAt: now, lastUsedAt: now, statementCount: 0, state: 'active', held: false,
        idleExpiresAt: now + this.#config().transactions.idleMs, waiters: [],
      }
      this.#entries.set(entry.id, entry)
      this.#byOwner.set(key, entry.id)
      this.#emit(entry, 'begin')
      return this.#view(entry)
    } catch (error) {
      await this.#connections.destroy(lease, 'shutdown')
      if (error instanceof DomainError) throw error
      throw driverFailure(this.#connections.classifyError(lease, error), 'begin failed')
    }
  }

  /**
   * Take the fixed-slot FIFO mutex for a run. The returned permit must be finish()ed in a finally.
   * Queued operations can be cancelled via signal and never execute after cancellation.
   */
  checkout(id: TransactionId, signal?: AbortSignal): Promise<TransactionPermit> {
    const entry = this.#require(id)
    if (entry.state !== 'active') return Promise.reject(this.#notActive(entry))
    if (signal?.aborted) return Promise.reject(new DomainError('database/cancelled', 'Waiting for the transaction was cancelled.'))
    if (!entry.held) {
      entry.held = true
      entry.lastUsedAt = this.#now()
      return Promise.resolve(new TransactionPermitImpl(entry.lease, this, entry))
    }
    return new Promise<TransactionPermit>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, ...(signal === undefined ? {} : { signal }), done: false }
      if (signal !== undefined) {
        waiter.onAbort = (): void => {
          if (waiter.done) return
          waiter.done = true
          const index = entry.waiters.indexOf(waiter)
          if (index >= 0) entry.waiters.splice(index, 1)
          reject(new DomainError('database/cancelled', 'Waiting for the transaction was cancelled.'))
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      entry.waiters.push(waiter)
    })
  }

  /** Called only by TransactionPermitImpl when the current holder finishes a run. */
  releasePermit(entry: TransactionEntry): void {
    if (!this.#entries.has(entry.id)) return
    const now = this.#now()
    entry.lastUsedAt = now
    entry.idleExpiresAt = now + this.#config().transactions.idleMs
    while (entry.waiters.length > 0) {
      const waiter = entry.waiters.shift()!
      if (waiter.onAbort !== undefined && waiter.signal !== undefined) waiter.signal.removeEventListener('abort', waiter.onAbort)
      if (waiter.done) continue
      waiter.done = true
      if (entry.state !== 'active') { waiter.reject(this.#notActive(entry)); continue }
      entry.held = true
      waiter.resolve(new TransactionPermitImpl(entry.lease, this, entry))
      return
    }
    entry.held = false
  }

  /** A run in this transaction ended in a lost state (cancel/timeout/disconnect); `fence` is the reason the driver is told. */
  async lose(id: TransactionId, reason: RunFailure = { code: 'database/tx-lost', message: 'The transaction state became unknown.' }, fence: FenceReason = 'target-invalidated'): Promise<void> {
    const entry = this.#entries.get(id)
    if (entry === undefined || entry.state === 'disposed' || entry.state === 'lost') return
    entry.state = 'lost'
    entry.error = reason
    this.#emit(entry, 'lost', reason)
    rejectWaiters(entry, new DomainError('database/tx-lost', reason.message, { transactionId: id }))
    await this.#connections.destroy(entry.lease, fence)
    this.#cleanup(entry)
    this.#failureCount += 1
  }

  #notActive(entry: TransactionEntry): DomainError {
    if (entry.state === 'lost') return new DomainError('database/tx-lost', 'The transaction was lost; start a new one.', { transactionId: entry.id })
    return new DomainError('database/tx-busy', 'The transaction is settling or has been disposed.', { transactionId: entry.id, state: entry.state })
  }

  #require(id: TransactionId): TransactionEntry {
    const entry = this.#entries.get(id)
    if (entry === undefined) throw new DomainError('database/not-found', `Transaction "${id}" was not found or has ended.`, { transactionId: id })
    return entry
  }

  async commit(id: TransactionId): Promise<TransactionView> { return this.#settle(id, 'commit') }
  async rollback(id: TransactionId): Promise<TransactionView> { return this.#settle(id, 'rollback') }

  async #settle(id: TransactionId, action: 'commit' | 'rollback', reason: 'user' | 'idle' = 'user'): Promise<TransactionView> {
    const entry = this.#require(id)
    if (entry.state !== 'active') throw this.#notActive(entry)
    if (entry.held) throw new DomainError('database/tx-busy', 'The transaction is busy; wait for the current operation to finish.', { transactionId: id })
    entry.held = true
    entry.state = 'settling'
    const timeout = this.#config().query.statementTimeoutMs
    const abort = new AbortController()
    const timer = this.#scheduler.setTimeout(() => abort.abort(), timeout)
    try {
      await this.#connections.use(entry.lease, async (session) => {
        const facet = session.transaction!
        if (action === 'commit') await facet.commit(abort.signal)
        else await facet.rollback(abort.signal)
        if (await facet.inTransaction()) throw new Error(`The driver still reports a transaction after ${action === 'commit' ? 'COMMIT' : 'ROLLBACK'}.`)
      })
      entry.state = 'disposed'
      await this.#connections.release(entry.lease, action === 'commit' ? 'released' : 'rolled-back')
      this.#emit(entry, reason === 'idle' ? 'idle-rollback' : action)
      const view = this.#view(entry)
      this.#cleanup(entry)
      return view
    } catch (error) {
      const failure: RunFailure = error instanceof DomainError
        ? { code: error.code, message: error.message }
        : (() => { const classified = this.#connections.classifyError(entry.lease, error); return { code: 'database/tx-lost', message: classified.message, kind: classified.kind, retryable: classified.retryable } })()
      entry.state = 'lost'
      entry.error = failure
      this.#emit(entry, 'lost', failure)
      rejectWaiters(entry, new DomainError('database/tx-lost', failure.message, { transactionId: id }))
      // Best-effort rollback on a session that is destroyed right after; never trusted, never awaited unbounded.
      const rollbackAbort = new AbortController()
      const rollbackTimer = this.#scheduler.setTimeout(() => rollbackAbort.abort(), Math.min(timeout, 2_000))
      try { await entry.facet.rollback(rollbackAbort.signal) } catch (rollbackError) { this.#logger.warn?.(`db.tx.rollback-failed: ${errorMessage(rollbackError)}`) } finally { rollbackTimer.clear() }
      await this.#connections.destroy(entry.lease, 'shutdown')
      this.#failureCount += 1
      const view = this.#view(entry)
      this.#cleanup(entry)
      return view
    } finally {
      timer.clear()
      entry.held = false
    }
  }

  #cleanup(entry: TransactionEntry): void {
    this.#entries.delete(entry.id)
    const key = ownerKey(entry.owner)
    if (this.#byOwner.get(key) === entry.id) this.#byOwner.delete(key)
    rejectWaiters(entry, new DomainError('database/tx-busy', 'The transaction has ended.', { transactionId: entry.id }))
  }

  async invalidateConnection(connectionId: string): Promise<void> {
    const entries = [...this.#entries.values()].filter((entry) => entry.scope.connectionId === connectionId)
    await Promise.all(entries.map(async (entry) => {
      if (entry.state === 'active' || entry.state === 'settling') {
        entry.state = 'lost'
        entry.error = { code: 'database/tx-lost', message: 'The connection changed while the transaction was open.' }
        this.#emit(entry, 'lost', entry.error)
        rejectWaiters(entry, new DomainError('database/tx-lost', entry.error.message))
        await this.#connections.destroy(entry.lease, 'target-invalidated')
        this.#failureCount += 1
      }
      this.#cleanup(entry)
    }))
  }

  async sweep(now = this.#now()): Promise<void> {
    const idleMs = this.#config().transactions.idleMs
    for (const entry of [...this.#entries.values()]) {
      if (entry.state === 'active' && !entry.held && now - entry.lastUsedAt >= idleMs) {
        // Reuse the same strict idle check and settling path; callers of commit/rollback race
        // through the single held flag at the top of #settle.
        await this.#settle(entry.id, 'rollback', 'idle').catch((error) => this.#logger.warn?.(`db.tx.idle-rollback-failed: ${errorMessage(error)}`))
      }
    }
  }

  async shutdown(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    const entries = [...this.#entries.values()]
    await Promise.allSettled(entries.map(async (entry) => {
      entry.state = entry.state === 'active' || entry.state === 'settling' ? 'lost' : entry.state
      entry.error ??= { code: 'database/shutdown', message: 'The database runtime shut down.' }
      this.#emit(entry, 'lost', entry.error)
      rejectWaiters(entry, new DomainError('database/shutdown', 'The database runtime is shutting down.'))
      await this.#connections.destroy(entry.lease, 'shutdown')
      this.#cleanup(entry)
    }))
    for (const wake of this.#watchers) wake()
  }

  counters(): Readonly<Record<string, number>> { return { transactionFailures: this.#failureCount } }
}
