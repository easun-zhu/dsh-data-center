/**
 * Host-owned managed transactions. Each transaction pins one session lease. Use of that lease is a
 * strict FIFO mutex: a waiter is handed ownership, never woken into a stampede. commit/rollback are
 * accepted only while idle; otherwise callers get `database/tx-busy`.
 */
import { randomUUID } from 'node:crypto'
import type { TransactionFacet } from '@dsh-data-center/driver-sdk/runtime'
import type {
  OwnerRef, RunFailure, TargetScope, TransactionId, TransactionState, TransactionView,
} from '../../shared/types.ts'
import { DomainError, driverFailure, errorMessage } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { ConnectionManager, Lease, ResolvedConnection } from './connection-manager.ts'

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
  readonly lease: Lease
  readonly facet: TransactionFacet
  readonly createdAt: number
  lastUsedAt: number
  statementCount: number
  state: TransactionState
  busy: boolean
  idleExpiresAt: number
  readonly waiters: Waiter[]
  readonly drainWaiters: Set<() => void>
  error?: RunFailure
  cleanup?: Promise<void>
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

export class TransactionManager {
  readonly #entries = new Map<TransactionId, TransactionEntry>()
  readonly #byOwner = new Map<string, TransactionId>()
  readonly #connections: ConnectionManager
  readonly #config: () => RuntimeConfig
  readonly #now: () => number
  readonly #logger: { warn?(message: string): void }
  #closed = false
  #failureCount = 0

  constructor(connections: ConnectionManager, config: () => RuntimeConfig, logger: { warn?(message: string): void } = {}, now: () => number = Date.now) {
    this.#connections = connections
    this.#config = config
    this.#logger = logger
    this.#now = now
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
  activeCount(): number { return [...this.#entries.values()].filter((entry) => entry.state === 'active' && !entry.busy).length }
  busyCount(): number { return [...this.#entries.values()].filter((entry) => entry.state === 'active' && entry.busy).length }

  #view(entry: TransactionEntry): TransactionView {
    return {
      id: entry.id, owner: entry.owner, target: entry.scope, generationId: entry.lease.generationId,
      state: entry.state, inTransaction: entry.state === 'active' || entry.state === 'settling', statementCount: entry.statementCount,
      busy: entry.busy, createdAt: entry.createdAt, lastUsedAt: entry.lastUsedAt, idleExpiresAt: entry.idleExpiresAt,
      ...(entry.error === undefined ? {} : { error: entry.error }),
    }
  }

  async begin(definition: ResolvedConnection, owner: OwnerRef, label?: string): Promise<TransactionView> {
    if (this.#closed) throw new DomainError('database/shutdown', 'The transaction manager is shutting down.')
    const existingId = this.#byOwner.get(ownerKey(owner))
    if (existingId !== undefined) {
      const existing = this.#entries.get(existingId)
      if (existing !== undefined && existing.state === 'active' && existing.definition.connectionId === definition.connectionId) return this.#view(existing)
      if (existing !== undefined && existing.state === 'active') throw new DomainError('database/tx-busy', 'This owner already holds a transaction on another target.', { transactionId: existing.id })
    }
    const lease = await this.#connections.acquire(definition, 'transaction', owner)
    const facet = this.#connections.transactionFacet(lease)
    if (facet === undefined) {
      await this.#connections.release(lease, 'released')
      throw new DomainError('database/feature-unavailable', 'This product does not support managed transactions.', { featureId: 'transaction.managed' })
    }
    this.#connections.setBusy(lease, true)
    try {
      const timeout = this.#config().query.statementTimeoutMs
      await facet.begin(AbortSignal.timeout(timeout))
      const inTx = await facet.inTransaction()
      if (!inTx) throw new DomainError('database/driver', 'The driver did not confirm BEGIN.', {})
    } catch (error) {
      await this.#connections.destroy(lease, 'shutdown').catch(() => undefined)
      if (error instanceof DomainError) throw error
      throw driverFailure(this.#connections.classifyError(lease, error), 'begin failed')
    } finally {
      this.#connections.setBusy(lease, false)
    }
    const now = this.#now()
    const entry: TransactionEntry = {
      id: `tx_${randomUUID()}` as TransactionId, owner, definition, scope: definition.scope, lease, facet,
      createdAt: now, lastUsedAt: now, statementCount: 0, state: 'active', busy: false,
      idleExpiresAt: now + this.#config().transactions.idleMs, waiters: [], drainWaiters: new Set(),
    }
    this.#entries.set(entry.id, entry)
    this.#byOwner.set(ownerKey(owner), entry.id)
    void label
    return this.#view(entry)
  }

  /**
   * Take the fixed-slot FIFO mutex for a run. The returned permit must be finish()ed in a finally.
   * Queued operations can be cancelled via signal and never execute after cancellation.
   */
  checkout(id: TransactionId, signal?: AbortSignal): Promise<TransactionPermit> {
    const entry = this.#require(id)
    if (entry.state !== 'active') return Promise.reject(this.#notActive(entry))
    if (signal?.aborted) return Promise.reject(new DomainError('database/cancelled', 'Waiting for the transaction was cancelled.'))
    if (!entry.busy) {
      entry.busy = true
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
      entry.busy = true
      waiter.resolve(new TransactionPermitImpl(entry.lease, this, entry))
      return
    }
    entry.busy = false
    for (const wake of [...entry.drainWaiters]) wake()
  }

  /** A run in this transaction ended in a lost state (cancel/timeout/disconnect). */
  async lose(id: TransactionId, reason: RunFailure = { code: 'database/tx-lost', message: 'The transaction state became unknown.' }): Promise<void> {
    const entry = this.#entries.get(id)
    if (entry === undefined || entry.state === 'disposed' || entry.state === 'lost') return
    entry.state = 'lost'
    entry.error = reason
    rejectWaiters(entry, new DomainError('database/tx-lost', reason.message, { transactionId: id }))
    this.#connections.fenceLease(entry.lease, 'target-invalidated')
    await this.#connections.destroy(entry.lease, 'shutdown').catch(() => undefined)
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

  async #settle(id: TransactionId, action: 'commit' | 'rollback'): Promise<TransactionView> {
    const entry = this.#require(id)
    if (entry.state !== 'active') throw this.#notActive(entry)
    if (entry.busy) throw new DomainError('database/tx-busy', 'The transaction is busy; wait for the current operation to finish.', { transactionId: id })
    entry.busy = true
    entry.state = 'settling'
    const timeout = this.#config().query.statementTimeoutMs
    try {
      const signal = AbortSignal.timeout(timeout)
      if (action === 'commit') {
        await entry.facet.commit(signal)
        if (await entry.facet.inTransaction()) throw new Error('The driver still reports a transaction after COMMIT.')
        entry.state = 'disposed'
        await this.#connections.release(entry.lease, 'released')
      } else {
        await entry.facet.rollback(signal)
        if (await entry.facet.inTransaction()) throw new Error('The driver still reports a transaction after ROLLBACK.')
        entry.state = 'disposed'
        await this.#connections.release(entry.lease, 'rolled-back')
      }
      const view = this.#view(entry)
      this.#cleanup(entry)
      return view
    } catch (error) {
      const failure: RunFailure = error instanceof DomainError
        ? { code: error.code, message: error.message }
        : (() => { const classified = this.#connections.classifyError(entry.lease, error); return { code: 'database/tx-lost', message: classified.message, kind: classified.kind, retryable: classified.retryable } })()
      entry.state = 'lost'
      entry.error = failure
      rejectWaiters(entry, new DomainError('database/tx-lost', failure.message, { transactionId: id }))
      try { await entry.facet.rollback(AbortSignal.timeout(Math.min(timeout, 2_000))) } catch (rollbackError) { this.#logger.warn?.(`db.tx.rollback-failed: ${errorMessage(rollbackError)}`) }
      await this.#connections.destroy(entry.lease, 'shutdown').catch(() => undefined)
      this.#failureCount += 1
      const view = this.#view(entry)
      this.#cleanup(entry)
      return view
    } finally {
      entry.busy = false
    }
  }

  #cleanup(entry: TransactionEntry): void {
    entry.cleanup = Promise.resolve()
    this.#entries.delete(entry.id)
    const key = ownerKey(entry.owner)
    if (this.#byOwner.get(key) === entry.id) this.#byOwner.delete(key)
    for (const wake of [...entry.drainWaiters]) wake()
  }

  /** Wait until no busy operation is using this transaction (used by shutdown/invalidation). */
  async whenIdle(id: TransactionId): Promise<void> {
    const entry = this.#entries.get(id)
    if (entry === undefined || !entry.busy) return
    await new Promise<void>((resolve) => entry.drainWaiters.add(resolve))
  }

  async invalidateConnection(connectionId: string): Promise<void> {
    const entries = [...this.#entries.values()].filter((entry) => entry.scope.connectionId === connectionId)
    await Promise.all(entries.map(async (entry) => {
      if (entry.state === 'active' || entry.state === 'settling') {
        entry.state = 'lost'
        entry.error = { code: 'database/tx-lost', message: 'The connection changed while the transaction was open.' }
        rejectWaiters(entry, new DomainError('database/tx-lost', entry.error.message))
        this.#connections.fenceLease(entry.lease, 'target-invalidated')
        await this.#connections.destroy(entry.lease, 'shutdown').catch(() => undefined)
        this.#failureCount += 1
      }
      this.#cleanup(entry)
    }))
  }

  async sweep(now = this.#now()): Promise<void> {
    const idleMs = this.#config().transactions.idleMs
    for (const entry of [...this.#entries.values()]) {
      if (entry.state === 'active' && !entry.busy && now - entry.lastUsedAt >= idleMs) {
        // Reuse the same strict idle check and settling path; callers of commit/rollback race
        // through the single busy flag at the top of #settle.
        await this.#settle(entry.id, 'rollback').catch((error) => this.#logger.warn?.(`db.tx.idle-rollback-failed: ${errorMessage(error)}`))
      }
    }
  }

  async shutdown(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    const entries = [...this.#entries.values()]
    await Promise.allSettled(entries.map(async (entry) => {
      rejectWaiters(entry, new DomainError('database/shutdown', 'The database runtime is shutting down.'))
      await this.#connections.destroy(entry.lease, 'shutdown').catch(() => undefined)
      this.#cleanup(entry)
    }))
  }

  counters(): Readonly<Record<string, number>> { return { transactionFailures: this.#failureCount } }
}

function rejectWaiters(entry: TransactionEntry, error: DomainError): void {
  for (const waiter of entry.waiters.splice(0)) {
    if (waiter.done) continue
    waiter.done = true
    if (waiter.onAbort !== undefined && waiter.signal !== undefined) waiter.signal.removeEventListener('abort', waiter.onAbort)
    waiter.reject(error)
  }
}
