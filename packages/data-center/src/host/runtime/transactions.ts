/**
 * Host-owned managed transactions. Each transaction pins one session lease. Use of that lease is a
 * strict FIFO mutex: a waiter is handed ownership, never woken into a stampede. commit/rollback are
 * accepted only while no run holds the permit; otherwise callers get `database/tx-busy`.
 *
 * `held` is the permit mutex (a run owns the lease between checkout and finish); it is distinct from
 * the lease's own busy phase, which only SessionRuntime sets while a driver call runs.
 */
import type {
  OwnerRef, RunFailure, TargetScope, TransactionEvent, TransactionId, TransactionState, TransactionView,
} from '../../shared/types.ts'
import { DomainError, driverFailure, errorMessage } from '../errors.ts'
import { assertOwner, ownerKey, sameOwner } from '../ownership.ts'
import type { RuntimeConfig } from '../config.ts'
import type { RuntimeEnvironment } from './environment.ts'
import { EventJournal } from './event-journal.ts'
import type { TerminalSink } from '../terminal-processor.ts'
import type { FenceReason, Lease, ResolvedConnection } from './lease-table.ts'
import type { SessionRuntime } from './session-runtime.ts'
import type { TransactionRuntimePort } from './transaction-runtime-port.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import { currentTraceId, newTraceId } from '../observability/trace.ts'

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
  readonly traceId: string
  readonly lease: Lease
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

function rejectWaiters(entry: TransactionEntry, error: DomainError): void {
  for (const waiter of entry.waiters.splice(0)) {
    if (waiter.done) continue
    waiter.done = true
    if (waiter.onAbort !== undefined && waiter.signal !== undefined) waiter.signal.removeEventListener('abort', waiter.onAbort)
    waiter.reject(error)
  }
}

export class TransactionManager implements TransactionRuntimePort {
  readonly #entries = new Map<TransactionId, TransactionEntry>()
  readonly #byOwner = new Map<string, TransactionId>()
  /** begin() calls in flight per owner; a concurrent request for another target is a conflict. */
  readonly #opening = new Map<string, { readonly generationId: string; readonly promise: Promise<TransactionView> }>()
  /** Ordered journal of every state change (begin, settle, idle rollback, lost); replayed by watchers. */
  readonly #journal: EventJournal<TransactionEvent>
  readonly #journalOwners = new Map<TransactionId, OwnerRef>()
  readonly #journalOwnerCounts = new Map<TransactionId, number>()
  readonly #sessionRuntime: SessionRuntime
  readonly #config: () => RuntimeConfig
  readonly #now: () => number
  readonly #logger: { warn?(message: string): void }
  readonly #scheduler: RuntimeEnvironment['scheduler']
  readonly #ids: RuntimeEnvironment['ids']
  readonly #terminals: TerminalSink
  #closed = false
  #failureCount = 0

  constructor(sessionRuntime: SessionRuntime, config: () => RuntimeConfig, environment: RuntimeEnvironment, terminals: TerminalSink) {
    this.#sessionRuntime = sessionRuntime
    this.#config = config
    this.#logger = environment.logger
    this.#now = () => environment.clock.now()
    this.#scheduler = environment.scheduler
    this.#ids = environment.ids
    this.#terminals = terminals
    this.#journal = new EventJournal(() => this.#now())
  }

  list(requester?: OwnerRef): readonly TransactionView[] {
    return [...this.#entries.values()]
      .filter((entry) => (entry.state === 'active' || entry.state === 'settling') && (requester === undefined || sameOwner(entry.owner, requester)))
      .map((entry) => this.#view(entry))
  }
  get(id: TransactionId, requester?: OwnerRef): TransactionView | undefined {
    const entry = this.#entries.get(id)
    if (entry === undefined) return undefined
    if (requester !== undefined) assertOwner(entry.owner, requester, 'transaction', id)
    return this.#view(entry)
  }
  noteStatement(id: TransactionId, count = 1): void {
    const entry = this.#entries.get(id)
    if (entry !== undefined && entry.state === 'active') {
      entry.statementCount += count
      entry.lastUsedAt = this.#now()
    }
  }

  #emit(entry: TransactionEntry, action: TransactionEvent['action'], error?: RunFailure): void {
    const input = {
      type: 'tx/state' as const, transactionId: entry.id, state: entry.state, action,
      ...(error === undefined ? {} : { error }),
    }
    this.#journalOwners.set(entry.id, entry.owner)
    this.#journalOwnerCounts.set(entry.id, (this.#journalOwnerCounts.get(entry.id) ?? 0) + 1)
    this.#journal.append(
      (seq, at) => ({ ...input, seq, at, traceId: entry.traceId }),
      {
        maxEntries: this.#config().query.eventLogEntries,
        onEvict: (event) => {
          const remaining = (this.#journalOwnerCounts.get(event.transactionId) ?? 1) - 1
          if (remaining > 0) this.#journalOwnerCounts.set(event.transactionId, remaining)
          else {
            this.#journalOwnerCounts.delete(event.transactionId)
            this.#journalOwners.delete(event.transactionId)
          }
        },
      },
    )
  }

  /** Events after `afterSeq`; `resyncRequired` when that position was already evicted (reconcile with list()). */
  status(afterSeq = 0): { readonly events: readonly TransactionEvent[]; readonly minSeq: number; readonly nextSeq: number; readonly resyncRequired: boolean } {
    return this.#journal.read(afterSeq)
  }

  /** Replays the journal from `afterSeq`, then follows live changes until `signal` aborts or the manager closes. */
  async *watch(afterSeq = 0, signal: AbortSignal, requester?: OwnerRef): AsyncIterable<TransactionEvent> {
    let cursor = afterSeq
    let cleanup: (() => void) | undefined
    try {
      while (!signal.aborted && !this.#closed) {
        // Subscribe before reading the journal. A wake that arrives while events are being
        // yielded (or between the status read and the await) is remembered by this promise,
        // and the next iteration always re-reads the journal instead of waiting on old state.
        const waiter = this.#journal.wait(signal)
        cleanup = waiter.cancel
        try {
          const status = this.status(cursor)
          if (status.resyncRequired) throw new DomainError('database/events-resync-required', 'Some transaction events were evicted; reconcile with listTransactions.', { minSeq: status.minSeq })
          if (status.events.length > 0) {
            for (const event of status.events) {
              cursor = event.seq
              const owner = this.#journalOwners.get(event.transactionId)
              if (requester === undefined || (owner !== undefined && sameOwner(owner, requester))) yield event
              if (signal.aborted) return
            }
            if (cursor < status.nextSeq - 1) continue
          }
          if (signal.aborted || this.#closed) return
          await waiter.promise
        } finally {
          waiter.cancel()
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
      id: entry.id, owner: entry.owner, target: entry.scope, generationId: entry.generationId, traceId: entry.traceId,
      state: entry.state, inTransaction: entry.state === 'active' || entry.state === 'settling', statementCount: entry.statementCount,
      busy: entry.held, createdAt: entry.createdAt, lastUsedAt: entry.lastUsedAt, idleExpiresAt: entry.idleExpiresAt,
      ...(entry.error === undefined ? {} : { error: entry.error }),
    }
  }

  async begin(definition: ResolvedConnection, owner: OwnerRef): Promise<TransactionView> {
    if (this.#closed) throw new DomainError('database/shutdown', 'The transaction manager is shutting down.')
    const key = ownerKey(owner)
    const inFlight = this.#opening.get(key)
    const generationId = this.#sessionRuntime.generationId(definition)
    if (inFlight !== undefined) {
      if (inFlight.generationId === generationId) return inFlight.promise
      throw new DomainError('database/tx-busy', 'This owner is already opening a transaction on another target.')
    }
    const opening = this.#begin(definition, owner, key, generationId)
    this.#opening.set(key, { generationId, promise: opening })
    try { return await opening } finally { if (this.#opening.get(key)?.promise === opening) this.#opening.delete(key) }
  }

  async #begin(definition: ResolvedConnection, owner: OwnerRef, key: string, generationId: string): Promise<TransactionView> {
    // An owner holds at most one transaction, and it must be on exactly this target (generation):
    // a different namespace, access mode or revision is another target, never silently reused.
    const existingId = this.#byOwner.get(key)
    if (existingId !== undefined) {
      const existing = this.#entries.get(existingId)
      if (existing === undefined) this.#byOwner.delete(key)
      else if (existing.state === 'active' && existing.generationId === generationId) return this.#view(existing)
      else if (existing.state === 'active') throw new DomainError('database/tx-busy', 'This owner already holds a transaction on another target.', { transactionId: existing.id })
    }
    const lease = await this.#sessionRuntime.acquire(definition, 'transaction', owner)
    try {
      if (!this.#sessionRuntime.hasTransaction(lease)) {
        await this.#sessionRuntime.release(lease, 'released')
        throw new DomainError('database/feature-unavailable', 'This product does not support managed transactions.', { featureId: FEATURE_SLICES.transaction.managed })
      }
      const timeout = this.#config().query.statementTimeoutMs
      const abort = new AbortController()
      const timer = this.#scheduler.setTimeout(() => abort.abort(), timeout)
      try {
        await this.#sessionRuntime.use(lease, async (session) => {
          const transaction = session.transaction
          if (transaction === undefined) throw new DomainError('database/feature-unavailable', 'This product does not support managed transactions.', { featureId: FEATURE_SLICES.transaction.managed })
          await transaction.begin(abort.signal)
          if (!(await transaction.status()).open) throw new DomainError('database/driver', 'The driver did not confirm BEGIN.', {})
        })
      } finally { timer.clear() }
      const now = this.#now()
      const entry: TransactionEntry = {
        id: this.#ids.next('tx') as TransactionId, owner, definition, scope: definition.scope, generationId,
        traceId: currentTraceId() ?? newTraceId(), lease,
        createdAt: now, lastUsedAt: now, statementCount: 0, state: 'active', held: false,
        idleExpiresAt: now + this.#config().transactions.idleMs, waiters: [],
      }
      this.#entries.set(entry.id, entry)
      this.#byOwner.set(key, entry.id)
      this.#emit(entry, 'begin')
      return this.#view(entry)
    } catch (error) {
      await this.#sessionRuntime.destroy(lease, 'shutdown')
      if (error instanceof DomainError) throw error
      throw driverFailure(this.#sessionRuntime.classifyError(lease, error), 'begin failed')
    }
  }

  /**
   * Take the fixed-slot FIFO mutex for a run. The returned permit must be finish()ed in a finally.
   * Queued operations can be cancelled via signal and never execute after cancellation.
   */
  checkout(id: TransactionId, signal?: AbortSignal, requester?: OwnerRef): Promise<TransactionPermit> {
    const entry = this.#require(id)
    if (requester !== undefined) assertOwner(entry.owner, requester, 'transaction', id)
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
    await this.#sessionRuntime.destroy(entry.lease, fence)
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

  async commit(id: TransactionId, requester?: OwnerRef): Promise<TransactionView> { return this.#settle(id, 'commit', 'user', requester) }
  async rollback(id: TransactionId, requester?: OwnerRef): Promise<TransactionView> { return this.#settle(id, 'rollback', 'user', requester) }

  async #settle(id: TransactionId, action: 'commit' | 'rollback', reason: 'user' | 'idle' = 'user', requester?: OwnerRef): Promise<TransactionView> {
    const entry = this.#require(id)
    if (requester !== undefined) assertOwner(entry.owner, requester, 'transaction', id)
    if (entry.state !== 'active') throw this.#notActive(entry)
    if (entry.held) throw new DomainError('database/tx-busy', 'The transaction is busy; wait for the current operation to finish.', { transactionId: id })
    entry.held = true
    entry.state = 'settling'
    const timeout = this.#config().query.statementTimeoutMs
    const abort = new AbortController()
    const timer = this.#scheduler.setTimeout(() => abort.abort(), timeout)
    try {
      await this.#sessionRuntime.use(entry.lease, async (session) => {
        const transaction = session.transaction
        if (transaction === undefined) throw new DomainError('database/feature-unavailable', 'This product does not support managed transactions.', { featureId: FEATURE_SLICES.transaction.managed })
        if (action === 'commit') await transaction.commit(abort.signal)
        else await transaction.rollback(abort.signal)
        if ((await transaction.status()).open) throw new Error(`The driver still reports a transaction after ${action === 'commit' ? 'COMMIT' : 'ROLLBACK'}.`)
      })
      entry.state = 'disposed'
      await this.#sessionRuntime.release(entry.lease, action === 'commit' ? 'released' : 'rolled-back')
      if (action === 'commit') {
        await this.#terminals.publishCatalogInvalidated(entry.scope.connectionId).catch((error) => {
          this.#logger.warn?.(`db.tx.catalog-invalidation-failed: ${errorMessage(error)}`)
        })
      }
      this.#emit(entry, reason === 'idle' ? 'idle-rollback' : action)
      const view = this.#view(entry)
      this.#cleanup(entry)
      return view
    } catch (error) {
      const failure: RunFailure = error instanceof DomainError
        ? { code: error.code, message: error.message }
        : (() => { const classified = this.#sessionRuntime.classifyError(entry.lease, error); return { code: 'database/tx-lost', message: classified.message, kind: classified.kind, retryable: classified.retryable } })()
      entry.state = 'lost'
      entry.error = failure
      this.#emit(entry, 'lost', failure)
      rejectWaiters(entry, new DomainError('database/tx-lost', failure.message, { transactionId: id }))
      // Never issue an untracked second facet call after settle failed. Destroying the physical
      // session is the only safe rollback when COMMIT/ROLLBACK timed out, was cancelled, or threw;
      // the server rolls back an uncommitted transaction when the connection closes.
      await this.#sessionRuntime.destroy(entry.lease, 'shutdown')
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
        await this.#sessionRuntime.destroy(entry.lease, 'target-invalidated')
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
      await this.#sessionRuntime.destroy(entry.lease, 'shutdown')
      this.#cleanup(entry)
    }))
    this.#journal.close()
  }

  counters(): Readonly<Record<string, number>> {
    return { transactionFailures: this.#failureCount, transactionJournalOwners: this.#journalOwners.size }
  }
}
