/**
 * Host-owned managed transactions. Each transaction pins one session lease. Use of that lease is a
 * strict FIFO mutex: a waiter is handed ownership, never woken into a stampede. commit/rollback and
 * the savepoint commands are accepted only while no run holds the permit; otherwise callers get
 * `database/tx-busy`.
 *
 * `held` is the permit mutex (a run owns the lease between checkout and finish); it is distinct from
 * the lease's own busy phase, which only SessionRuntime sets while a driver call runs.
 *
 * The driver's `status()` is the truth about the server after every statement: a statement that
 * ended the transaction on its own (DDL on a product that commits implicitly) disposes it here, and
 * an aborted transaction block (only ROLLBACK accepted) is flagged in the view; a commit is still
 * sent and the server's answer (`COMMIT` / `ROLLBACK`) is reported as the outcome.
 */
import type { IsolationLevel, TransactionStatus } from '@dsh-data-center/driver-sdk/wire'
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
import { SAVEPOINT_NAME, SAVEPOINT_NAME_MESSAGE, declaredTransactionLimits, type TransactionBeginOptions, type TransactionRuntimePort } from './transaction-runtime-port.ts'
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
  /** The server only accepts ROLLBACK from now on (a failed statement inside the block). */
  aborted: boolean
  isolation?: IsolationLevel
  readOnly?: boolean
  /** Established savepoints, oldest first; rolling back to one drops those after it. */
  savepoints: string[]
  /** The server's answer to COMMIT; set while the entry is disposed by a commit. */
  outcome?: 'COMMIT' | 'ROLLBACK'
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

function featureUnavailable(message: string): DomainError {
  return new DomainError('database/feature-unavailable', message, { featureId: FEATURE_SLICES.transaction.managed, reason: 'unsupported' })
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

  /**
   * Server truth after a statement of a run that holds the permit. Resolves `true` when the
   * statement ended the transaction on its own: the entry is disposed and the run keeps the lease
   * (it continues in autocommit and releases the lease itself when it finishes). No-op for a
   * transaction that is gone or no longer active.
   */
  async noteStatement(id: TransactionId, count: number, status: TransactionStatus): Promise<boolean> {
    const entry = this.#entries.get(id)
    if (entry === undefined || entry.state !== 'active') return false
    entry.lastUsedAt = this.#now()
    entry.statementCount += count
    if (status.state === 'open') {
      if (status.isolation !== undefined) entry.isolation = status.isolation
      if (status.readOnly !== undefined) entry.readOnly = status.readOnly
      if (status.aborted !== entry.aborted) {
        entry.aborted = status.aborted
        this.#emit(entry, 'aborted')
      }
      return false
    }
    if (status.state === 'ended' && (status.disposition === 'committed' || status.disposition === 'implicit-commit')) {
      await this.#implicitCommit(entry, status.disposition === 'committed' ? 'commit' : 'implicit-commit')
      return true
    }
    if (status.state === 'ended' && (status.disposition === 'rolled-back' || status.disposition === 'error-rollback')) {
      entry.aborted = status.disposition === 'error-rollback'
      await this.#implicitRollback(entry)
      return true
    }
    const reason = status.state === 'ended'
      ? status.reason ?? 'The driver could not determine the transaction outcome.'
      : 'The driver reported no transaction while a managed transaction was active.'
    await this.lose(id, { code: 'database/tx-lost', message: reason }, 'shutdown')
    throw new DomainError('database/tx-lost', reason, { transactionId: id })
  }

  /** A statement committed the transaction behind the manager's back (DDL on a product that commits implicitly). */
  async #implicitCommit(entry: TransactionEntry, action: 'commit' | 'implicit-commit' = 'implicit-commit'): Promise<void> {
    entry.state = 'disposed'
    entry.savepoints = []
    entry.outcome = 'COMMIT'
    // A run holds the permit: its lease stays open for the rest of the batch and the run releases
    // it. Without a holder nothing would ever close the session, so it is released here.
    if (!entry.held) await this.#sessionRuntime.release(entry.lease, 'released').catch((error) => { this.#logger.warn?.(`db.tx.implicit-commit-release-failed: ${errorMessage(error)}`) })
    await this.#publishCatalogInvalidated(entry)
    this.#emit(entry, action, undefined, { outcome: 'COMMIT' })
    this.#cleanup(entry)
  }

  /**
   * The server rolled the transaction back on its own (SQLite `OR ROLLBACK` / `RAISE(ROLLBACK)`): a
   * non-open status with `aborted: true`. This is NOT a commit: nothing changed in the catalog and
   * the journal must say ROLLBACK. Uses the existing `rollback` action + `outcome: 'ROLLBACK'` so
   * the shared event schema needs no new union member.
   */
  async #implicitRollback(entry: TransactionEntry): Promise<void> {
    entry.state = 'disposed'
    entry.savepoints = []
    entry.outcome = 'ROLLBACK'
    // A run holds the permit: the lease stays open for the rest of the batch (autocommit), exactly
    // like a statement that committed implicitly. Without a holder, release it here.
    if (!entry.held) await this.#sessionRuntime.release(entry.lease, 'rolled-back').catch((error) => { this.#logger.warn?.(`db.tx.implicit-rollback-release-failed: ${errorMessage(error)}`) })
    this.#emit(entry, 'rollback', undefined, { outcome: 'ROLLBACK' })
    this.#cleanup(entry)
  }

  async #publishCatalogInvalidated(entry: TransactionEntry): Promise<void> {
    await this.#terminals.publishCatalogInvalidated(entry.scope.connectionId).catch((error) => {
      this.#logger.warn?.(`db.tx.catalog-invalidation-failed: ${errorMessage(error)}`)
    })
  }

  /** Every event carries the aborted flag as of the change, so a watcher never has to infer it. */
  #emit(entry: TransactionEntry, action: TransactionEvent['action'], error?: RunFailure, extra: { readonly outcome?: TransactionEvent['outcome']; readonly savepoint?: string } = {}): void {
    const input = {
      type: 'tx/state' as const, transactionId: entry.id, state: entry.state, action, aborted: entry.aborted,
      ...(error === undefined ? {} : { error }),
      ...(extra.outcome === undefined ? {} : { outcome: extra.outcome }),
      ...(extra.savepoint === undefined ? {} : { savepoint: extra.savepoint }),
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
      aborted: entry.aborted, savepoints: [...entry.savepoints],
      ...(entry.isolation === undefined ? {} : { isolation: entry.isolation }),
      ...(entry.readOnly === undefined ? {} : { readOnly: entry.readOnly }),
      ...(entry.outcome === undefined ? {} : { outcome: entry.outcome }),
      busy: entry.held, createdAt: entry.createdAt, lastUsedAt: entry.lastUsedAt, idleExpiresAt: entry.idleExpiresAt,
      ...(entry.error === undefined ? {} : { error: entry.error }),
    }
  }

  async begin(definition: ResolvedConnection, owner: OwnerRef, options: TransactionBeginOptions = {}): Promise<TransactionView> {
    if (this.#closed) throw new DomainError('database/shutdown', 'The transaction manager is shutting down.')
    const key = ownerKey(owner)
    const inFlight = this.#opening.get(key)
    const generationId = this.#sessionRuntime.generationId(definition)
    if (inFlight !== undefined) {
      if (inFlight.generationId === generationId) return inFlight.promise
      throw new DomainError('database/tx-busy', 'This owner is already opening a transaction on another target.')
    }
    const opening = this.#begin(definition, owner, key, generationId, options)
    this.#opening.set(key, { generationId, promise: opening })
    try { return await opening } finally { if (this.#opening.get(key)?.promise === opening) this.#opening.delete(key) }
  }

  async #begin(definition: ResolvedConnection, owner: OwnerRef, key: string, generationId: string, options: TransactionBeginOptions): Promise<TransactionView> {
    // An owner holds at most one transaction, and it must be on exactly this target (generation):
    // a different namespace, access mode or revision is another target, never silently reused.
    const existingId = this.#byOwner.get(key)
    if (existingId !== undefined) {
      const existing = this.#entries.get(existingId)
      if (existing === undefined) this.#byOwner.delete(key)
      else if (existing.state === 'active' && existing.generationId === generationId) return this.#view(existing)
      else if (existing.state === 'active') throw new DomainError('database/tx-busy', 'This owner already holds a transaction on another target.', { transactionId: existing.id })
    }
    const limits = declaredTransactionLimits(definition.manifest)
    if (options.isolation !== undefined && !limits.isolations.includes(options.isolation)) {
      throw featureUnavailable(`This product does not support the isolation level "${options.isolation}"; it offers: ${limits.isolations.join(', ') || 'none'}.`)
    }
    if (options.readOnly === true && !limits.readOnlyBegin) throw featureUnavailable('This product cannot begin a read-only transaction.')
    const lease = await this.#sessionRuntime.acquire(definition, 'transaction', owner)
    try {
      if (!this.#sessionRuntime.hasTransaction(lease)) {
        await this.#sessionRuntime.release(lease, 'released')
        throw featureUnavailable('This product does not support managed transactions.')
      }
      const timeout = this.#config().query.statementTimeoutMs
      const abort = new AbortController()
      const timer = this.#scheduler.setTimeout(() => abort.abort(), timeout)
      let isolation: IsolationLevel | undefined
      let reportedReadOnly: boolean | undefined
      try {
        await this.#sessionRuntime.use(lease, async (session) => {
          const transaction = session.transaction
          if (transaction === undefined) throw featureUnavailable('This product does not support managed transactions.')
          await transaction.begin(abort.signal, options)
          const status = await transaction.status()
          if (status.state !== 'open') throw new DomainError('database/driver', 'The driver did not confirm an open transaction after BEGIN.', { state: status.state })
          isolation = status.isolation
          reportedReadOnly = status.readOnly
        })
      } finally { timer.clear() }
      const now = this.#now()
      const entry: TransactionEntry = {
        id: this.#ids.next('tx') as TransactionId, owner, definition, scope: definition.scope, generationId,
        traceId: currentTraceId() ?? newTraceId(), lease,
        createdAt: now, lastUsedAt: now, statementCount: 0, state: 'active', held: false,
        idleExpiresAt: now + this.#config().transactions.idleMs, waiters: [],
        aborted: false, savepoints: [],
        // What the driver reports after BEGIN wins over what was asked for.
        ...(isolation === undefined ? (options.isolation === undefined ? {} : { isolation: options.isolation }) : { isolation }),
        ...(reportedReadOnly === undefined ? (options.readOnly === undefined ? {} : { readOnly: options.readOnly }) : { readOnly: reportedReadOnly }),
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
        if (transaction === undefined) throw featureUnavailable('This product does not support managed transactions.')
        if (action === 'commit') {
          // An aborted transaction is still sent COMMIT: the server decides and the status facet must
          // report the actual disposition. A command tag alone is never enough to claim success.
          const tag = (await transaction.commit(abort.signal)).commandTag
          const status = await transaction.status()
          if (status.state !== 'ended') {
            throw new DomainError('database/tx-lost', `The driver reported "${status.state}" after COMMIT.`, { state: status.state })
          }
          if (status.disposition === 'committed') {
            if (tag !== 'COMMIT') throw new DomainError('database/tx-lost', `The driver returned ${tag} for COMMIT but status reported committed.`)
            entry.outcome = 'COMMIT'
          } else if (status.disposition === 'rolled-back' || status.disposition === 'error-rollback') {
            if (tag !== 'ROLLBACK') throw new DomainError('database/tx-lost', `The driver returned ${tag} for a rolled-back COMMIT.`)
            entry.outcome = 'ROLLBACK'
          } else {
            throw new DomainError('database/tx-lost', `COMMIT ended with an unsupported transaction disposition: ${status.disposition}.`)
          }
        } else {
          await transaction.rollback(abort.signal)
          const status = await transaction.status()
          if (status.state !== 'ended' || (status.disposition !== 'rolled-back' && status.disposition !== 'error-rollback')) {
            const actual = status.state === 'ended' ? status.disposition : status.state
            throw new DomainError('database/tx-lost', `The driver reported "${actual}" after ROLLBACK.`)
          }
        }
      })
      entry.state = 'disposed'
      // A commit the server turned into a rollback changed nothing: no catalog invalidation, and the
      // lease is recorded as rolled back like an explicit one.
      const committed = action === 'commit' && entry.outcome !== 'ROLLBACK'
      await this.#sessionRuntime.release(entry.lease, committed ? 'released' : 'rolled-back')
      if (committed) await this.#publishCatalogInvalidated(entry)
      entry.savepoints = []
      this.#emit(entry, reason === 'idle' ? 'idle-rollback' : action, undefined, action === 'commit' ? { outcome: entry.outcome ?? 'COMMIT' } : {})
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

  /**
   * SAVEPOINT / ROLLBACK TO inside the open transaction. Only a driver whose facet offers the method
   * and whose manifest says so (`transaction.managed` limits `savepoints: true`) can; the lease is
   * taken like a settle, so a running statement makes this `database/tx-busy`. The server's status is
   * read afterwards: a rollback to an earlier savepoint also clears an aborted transaction block.
   */
  async savepoint(id: TransactionId, name: string, requester?: OwnerRef, definition?: ResolvedConnection): Promise<TransactionView> { return this.#savepoint(id, name, 'savepoint', requester, definition) }
  async rollbackTo(id: TransactionId, name: string, requester?: OwnerRef, definition?: ResolvedConnection): Promise<TransactionView> { return this.#savepoint(id, name, 'rollback-to', requester, definition) }

  async #savepoint(id: TransactionId, name: string, action: 'savepoint' | 'rollback-to', requester?: OwnerRef, definition?: ResolvedConnection): Promise<TransactionView> {
    if (!SAVEPOINT_NAME.test(name)) throw new DomainError('database/bad-request', SAVEPOINT_NAME_MESSAGE, { name })
    const entry = this.#require(id)
    if (requester !== undefined) assertOwner(entry.owner, requester, 'transaction', id)
    // The application gated capabilities on the target it resolved. Refuse a command whose target
    // is not exactly the generation this transaction was opened on (another connection's limits
    // must never authorize this one).
    if (definition !== undefined
      && (definition.scope.connectionId !== entry.scope.connectionId || this.#sessionRuntime.generationId(definition) !== entry.generationId)) {
      throw new DomainError('database/target-stale', 'The transaction was opened on a different target generation.', { transactionId: id })
    }
    if (entry.state !== 'active') throw this.#notActive(entry)
    if (!declaredTransactionLimits(entry.definition.manifest).savepoints) throw featureUnavailable('This product does not support savepoints.')
    if (entry.held) throw new DomainError('database/tx-busy', 'The transaction is busy; wait for the current operation to finish.', { transactionId: id })
    entry.held = true
    const timeout = this.#config().query.statementTimeoutMs
    const abort = new AbortController()
    const timer = this.#scheduler.setTimeout(() => abort.abort(), timeout)
    try {
      await this.#sessionRuntime.use(entry.lease, async (session) => {
        const transaction = session.transaction
        if (transaction === undefined) throw featureUnavailable('This product does not support managed transactions.')
        if (action === 'savepoint') {
          if (transaction.savepoint === undefined) throw featureUnavailable('This product does not support savepoints.')
          await transaction.savepoint(name, abort.signal)
        } else {
          if (transaction.rollbackTo === undefined) throw featureUnavailable('This product does not support savepoints.')
          await transaction.rollbackTo(name, abort.signal)
        }
        const status = await transaction.status()
        if (status.state !== 'open') throw new Error(`The driver reports "${status.state}" after ${action === 'savepoint' ? 'SAVEPOINT' : 'ROLLBACK TO'}.`)
        if (status.isolation !== undefined) entry.isolation = status.isolation
        entry.aborted = status.aborted
      })
      if (action === 'savepoint') {
        // Re-using a name moves the savepoint to the current position, as servers that allow it do.
        entry.savepoints = [...entry.savepoints.filter((existing) => existing !== name), name]
      } else {
        const index = entry.savepoints.indexOf(name)
        entry.savepoints = index < 0 ? [name] : entry.savepoints.slice(0, index + 1)
      }
      this.#emit(entry, action, undefined, { savepoint: name })
      return this.#view(entry)
    } catch (error) {
      // A session the driver reported gone leaves the transaction's state unknown: lose it now
      // instead of leaving an entry whose every later command fails.
      if (this.#sessionRuntime.isBroken(entry.lease)) {
        await this.lose(id, error instanceof DomainError ? { code: error.code, message: error.message } : { code: 'database/tx-lost', message: errorMessage(error) }, 'shutdown')
      } else {
        // A failed SAVEPOINT / ROLLBACK TO can leave the server block aborted (for example PG).
        // Re-read the server's truth so the view and the journal do not keep the pre-failure flag.
        try {
          const status = await this.#sessionRuntime.use(entry.lease, async (session) => {
            const transaction = session.transaction
            if (transaction === undefined) throw featureUnavailable('This product does not support managed transactions.')
            return transaction.status()
          })
          if (status.state !== 'open') {
            // The server ended the transaction although the savepoint command failed. This hold is
            // the savepoint command's own, not a run's: let the implicit-end path release the lease
            // (a run's permit is different and is kept for the rest of its batch).
            entry.held = false
            if (status.state === 'ended' && (status.disposition === 'rolled-back' || status.disposition === 'error-rollback')) {
              entry.aborted = status.disposition === 'error-rollback'
              await this.#implicitRollback(entry)
            } else if (status.state === 'ended' && (status.disposition === 'committed' || status.disposition === 'implicit-commit')) {
              await this.#implicitCommit(entry)
            } else {
              const reason = status.state === 'ended' ? status.reason ?? `The transaction outcome is ${status.disposition}.` : 'The driver reported no transaction after a failed savepoint command.'
              await this.lose(id, { code: 'database/tx-lost', message: reason }, 'shutdown')
            }
          } else {
            if (status.isolation !== undefined) entry.isolation = status.isolation
            if (status.aborted !== entry.aborted) {
              entry.aborted = status.aborted
              this.#emit(entry, 'aborted')
            }
          }
        } catch (statusError) {
          // Failure to read status is itself unknown transaction state. Even a non-fatal driver error
          // closes the session: keeping an entry whose outcome cannot be proved would permit a later
          // untracked COMMIT.
          await this.lose(id, statusError instanceof DomainError
            ? { code: statusError.code, message: statusError.message }
            : { code: 'database/tx-lost', message: errorMessage(statusError) }, 'shutdown')
        }
      }
      throw error
    } finally {
      timer.clear()
      this.releasePermit(entry)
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
