import { randomUUID } from 'node:crypto'
import { DomainError } from '../../shared/index.ts'

export interface EditorTabOwner {
  readonly kind: 'editor-tab'
  readonly tabId: string
}

/** A table-data edit (M3): one managed transaction per apply, owned by nothing the user can address. */
export interface TableEditOwner {
  readonly kind: 'table-edit'
  readonly editId: string
}

export type TxOwner = EditorTabOwner | TableEditOwner

export interface LeasedConnection {
  begin(): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>
  /** Driver-reported truth. A false positive is what leaks a transaction into the pool. */
  inTransaction(): boolean
}

export interface TxConnectionProvider {
  /** `database` opens the connection in that database instead of the record's default (SQL tab / conversation choice). */
  acquire(connectionId: string, database?: string): Promise<LeasedConnection>
  /** Only for a connection known to have no open transaction. */
  release(connection: LeasedConnection): void
  /** For uncertain / dirty connections that cannot be returned safely. */
  destroy(connection: LeasedConnection): void
}

export type ConnectionCompletion = 'clean' | 'dirty' | 'unknown'

/** What happened to the connection when a run or script finished. */
export type ReleaseOutcome = 'released' | 'rolled-back' | 'destroyed'

/** What the Host tells the outside about a `tx` lease (M3 managed transactions); no connection in it. */
export interface TxLeaseView {
  readonly id: string
  readonly owner: TxOwner
  readonly connectionId: string
  /** The database the pinned connection was opened in; null = the connection's configured default. */
  readonly database: string | null
  readonly startedAt: number
  /** Runs executed on the lease so far. */
  readonly statements: number
  readonly busy: boolean
}

/** Lifecycle of a `tx` lease, for the `tx/changed` mirror (design §12). */
export type TxLeaseEvent =
  | { readonly type: 'begun' | 'changed'; readonly lease: TxLeaseView }
  | { readonly type: 'committed' | 'rolled-back' | 'destroyed'; readonly lease: TxLeaseView }

interface Lease {
  readonly id: string
  /** `tx` leases are user transactions; `script` leases pin a connection for one script and clean themselves up. */
  readonly kind: 'tx' | 'script'
  readonly owner: TxOwner
  readonly ownerKey: string
  readonly connectionId: string
  readonly database: string | null
  readonly connection: LeasedConnection
  readonly startedAt: number
  state: 'active' | 'settling' | 'disposed'
  lastActivityAt: number
  busy: number
  /** Runs executed on a `tx` lease so far. */
  statements: number
  idleWaiters: (() => void)[]
}

function ownerKey(owner: TxOwner): string {
  return owner.kind === 'editor-tab' ? `${owner.kind}:${owner.tabId}` : `${owner.kind}:${owner.editId}`
}

function viewOf(lease: Lease): TxLeaseView {
  return Object.freeze({
    id: lease.id, owner: lease.owner, connectionId: lease.connectionId, database: lease.database,
    startedAt: lease.startedAt, statements: lease.statements, busy: lease.busy > 0,
  })
}

/**
 * The auto-commit runner and the script lease call this before giving a
 * connection back. If the statement left a transaction open (for example a
 * missed BEGIN), roll back; if rollback fails or driver state is unknown,
 * destroy instead of pooling. Never throws: the outcome says what happened.
 */
export async function releaseAfterRun(
  provider: TxConnectionProvider,
  connection: LeasedConnection,
  completion: ConnectionCompletion,
): Promise<ReleaseOutcome> {
  if (completion === 'unknown') {
    provider.destroy(connection)
    return 'destroyed'
  }
  try {
    if (connection.inTransaction()) {
      await connection.rollback()
      if (connection.inTransaction()) {
        provider.destroy(connection)
        return 'destroyed'
      }
      provider.release(connection)
      return 'rolled-back'
    }
    provider.release(connection)
    return 'released'
  } catch {
    provider.destroy(connection)
    return 'destroyed'
  }
}

/**
 * A transaction is a runtime lease owned by one editor tab. It pins one
 * connection and is never persisted or addressable by an Agent-chosen id.
 * Scripts that contain raw transaction control run on a `script` lease: one
 * pinned connection for the whole script, cleaned up by releaseAfterRun.
 */
export class TxManager {
  readonly #leases = new Map<string, Lease>()
  readonly #inflightScripts = new Set<Promise<unknown>>()
  readonly #provider: TxConnectionProvider
  readonly #now: () => number
  readonly #idleMs: number
  readonly #newId: () => string
  readonly #listeners = new Set<(event: TxLeaseEvent) => void>()
  #shuttingDown = false

  constructor(
    provider: TxConnectionProvider,
    options: { now?: () => number; idleMs?: number; newId?: () => string } = {},
  ) {
    this.#provider = provider
    this.#now = options.now ?? Date.now
    this.#idleMs = options.idleMs ?? 5 * 60_000
    this.#newId = options.newId ?? randomUUID
  }

  /** `database` opens the pinned connection in that database (PostgreSQL cannot qualify a table by database). */
  async begin(owner: TxOwner, connectionId: string, database?: string): Promise<string> {
    if (this.#shuttingDown) {
      throw new DomainError('database/tx-busy', 'The workbench is shutting down; no new transactions can begin.')
    }
    const txId = this.#newId()
    const connection = await this.#provider.acquire(connectionId, database)
    try {
      await connection.begin()
      if (!connection.inTransaction()) {
        throw new DomainError('database/tx-uncertain', 'The driver did not enter a transaction.')
      }
    } catch (error) {
      // Acquired but not provably clean: never hand it to another caller.
      this.#provider.destroy(connection)
      throw error
    }
    const lease: Lease = {
      id: txId,
      kind: 'tx',
      owner: Object.freeze({ ...owner }),
      ownerKey: ownerKey(owner),
      connectionId,
      database: database ?? null,
      connection,
      state: 'active',
      startedAt: this.#now(),
      lastActivityAt: this.#now(),
      busy: 0,
      statements: 0,
      idleWaiters: [],
    }
    this.#leases.set(txId, lease)
    this.#emit({ type: 'begun', lease: viewOf(lease) })
    return txId
  }

  /** Observers of `tx` lease lifecycle (the Remote `watch` stream, M3); they never influence execution. */
  onEvent(listener: (event: TxLeaseEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  /** The `tx` lease an owner holds, if any. */
  txOf(owner: TxOwner): TxLeaseView | undefined {
    const lease = [...this.#leases.values()].find((candidate) => candidate.kind === 'tx' && candidate.ownerKey === ownerKey(owner))
    return lease === undefined ? undefined : viewOf(lease)
  }

  /** Every active `tx` lease. */
  list(): readonly TxLeaseView[] {
    return [...this.#leases.values()].filter((lease) => lease.kind === 'tx' && lease.state === 'active').map(viewOf)
  }

  /** The pinned connection of an active lease, for reads that execute nothing (capabilities, server info). */
  peek(txId: string, owner: TxOwner): LeasedConnection {
    return this.#active(txId, owner).connection
  }

  /**
   * Execute work on the pinned connection. The caller must not await an
   * unrelated operation that could commit/rollback the same lease. A second
   * statement on the same lease waits for the first instead of interleaving.
   */
  async withLease<T>(txId: string, owner: TxOwner, work: (connection: LeasedConnection) => Promise<T>): Promise<T> {
    const lease = this.#active(txId, owner)
    if (lease.busy > 0) await this.#whenIdle(lease)
    const active = this.#active(txId, owner)
    this.#enter(active)
    try {
      return await work(active.connection)
    } finally {
      this.#leave(active)
    }
  }

  /**
   * The streaming form of `withLease` (M3 manual runs on a managed transaction): the work yields run
   * events while the lease is held busy, so a second run on the same tab waits for this one instead of
   * interleaving statements on the pinned connection.
   */
  async *withLeaseIterable<E>(txId: string, owner: TxOwner, work: (connection: LeasedConnection) => AsyncIterable<E>): AsyncIterable<E> {
    const lease = this.#active(txId, owner)
    if (lease.busy > 0) await this.#whenIdle(lease)
    const active = this.#active(txId, owner)
    this.#enter(active)
    try {
      yield* work(active.connection)
    } finally {
      this.#leave(active)
    }
  }

  async commit(txId: string, owner: TxOwner): Promise<void> {
    await this.#finish(txId, owner, 'commit')
  }

  async rollback(txId: string, owner: TxOwner): Promise<void> {
    await this.#finish(txId, owner, 'rollback')
  }

  /**
   * For a lease whose connection state is unknown (a cancelled or timed-out run): roll back if the
   * driver still can, then destroy the connection either way — it must never go back to the pool.
   */
  async discard(txId: string, owner: TxOwner): Promise<void> {
    const lease = this.#leases.get(txId)
    if (!lease) throw new DomainError('database/tx-not-found', 'The transaction lease does not exist.', { txId })
    if (lease.ownerKey !== ownerKey(owner)) {
      throw new DomainError('database/tx-not-owner', 'This transaction belongs to another editor tab.', { txId })
    }
    if (lease.state !== 'active' || lease.busy > 0) {
      throw new DomainError('database/tx-busy', 'The transaction is already settling or has a statement running.', { txId })
    }
    lease.state = 'settling'
    try {
      await lease.connection.rollback()
    } catch {
      /* the connection is destroyed below regardless */
    } finally {
      this.#provider.destroy(lease.connection)
      lease.state = 'disposed'
      this.#leases.delete(txId)
      this.#notifyIdle(lease)
      this.#emit({ type: 'destroyed', lease: viewOf(lease) })
    }
  }

  /**
   * Run one manual script that contains raw transaction control on a single
   * pinned connection. The driver handles BEGIN/COMMIT natively; afterwards
   * releaseAfterRun guarantees no transaction leaks back into the pool. If the
   * work throws, the connection state is unknown and the connection is
   * destroyed. Scripts never block tab close or shutdown on purpose: those
   * wait for in-flight scripts through #inflightScripts.
   */
  async runScript<T>(
    owner: TxOwner,
    connectionId: string,
    work: (connection: LeasedConnection) => Promise<{ result: T; completion: ConnectionCompletion }>,
  ): Promise<{ result: T; release: ReleaseOutcome }> {
    if (this.#shuttingDown) {
      throw new DomainError('database/tx-busy', 'The workbench is shutting down; no new scripts can start.')
    }
    const connection = await this.#provider.acquire(connectionId)
    const id = this.#newId()
    const lease: Lease = {
      id,
      kind: 'script',
      owner: Object.freeze({ ...owner }),
      ownerKey: ownerKey(owner),
      connectionId,
      database: null,
      connection,
      state: 'active',
      startedAt: this.#now(),
      lastActivityAt: this.#now(),
      busy: 1,
      statements: 0,
      idleWaiters: [],
    }
    this.#leases.set(id, lease)
    const run = (async (): Promise<{ result: T; release: ReleaseOutcome }> => {
      try {
        const { result, completion } = await work(connection)
        return { result, release: await releaseAfterRun(this.#provider, connection, completion) }
      } catch (error) {
        this.#provider.destroy(connection)
        throw error
      } finally {
        lease.state = 'disposed'
        this.#leases.delete(id)
      }
    })()
    this.#inflightScripts.add(run)
    void run.then(() => this.#inflightScripts.delete(run), () => this.#inflightScripts.delete(run))
    return run
  }

  /** Active script leases (for status display); their connections are never touched by tx cleanup. */
  scriptsOf(owner: TxOwner): readonly { readonly id: string; readonly connectionId: string }[] {
    const key = ownerKey(owner)
    return [...this.#leases.values()]
      .filter((lease) => lease.kind === 'script' && lease.ownerKey === key)
      .map((lease) => Object.freeze({ id: lease.id, connectionId: lease.connectionId }))
  }

  /**
   * Called when a tab closes: every transaction it still owns is rolled back,
   * after any running statement on that lease completes. One failing rollback
   * does not stop the others; the first failure is rethrown at the end.
   */
  async closeOwner(owner: TxOwner): Promise<void> {
    const key = ownerKey(owner)
    const owned = [...this.#leases.values()].filter((lease) => lease.kind === 'tx' && lease.ownerKey === key)
    await this.#finishAll(owned, owner)
  }

  /** Idle expiry is evaluated against the injected clock, making it testable. */
  async sweepIdle(): Promise<number> {
    const now = this.#now()
    let rolledBack = 0
    for (const lease of [...this.#leases.values()]) {
      if (lease.kind !== 'tx' || lease.state !== 'active' || now - lease.lastActivityAt < this.#idleMs) continue
      if (lease.busy > 0) continue
      try {
        await this.#finish(lease.id, lease.owner, 'rollback')
        rolledBack += 1
      } catch {
        // A lease that cannot be rolled back keeps its connection out of the
        // pool (destroy happens in #finish); leave it for shutdown to retry.
      }
    }
    return rolledBack
  }

  async shutdown(): Promise<void> {
    this.#shuttingDown = true
    const leases = [...this.#leases.values()].filter((lease) => lease.kind === 'tx')
    await this.#finishAll(leases, undefined)
    await Promise.allSettled([...this.#inflightScripts])
  }

  async #finishAll(leases: readonly Lease[], owner: TxOwner | undefined): Promise<void> {
    // Every lease is finalized concurrently: an idle one never waits behind a
    // busy one, and one failing rollback does not stop the others.
    const outcomes = await Promise.allSettled(leases
      .filter((lease) => lease.state === 'active')
      .map(async (lease) => {
        if (lease.busy > 0) await this.#whenIdle(lease)
        if (lease.state !== 'active') return
        await this.#finish(lease.id, owner ?? lease.owner, 'rollback')
      }))
    const failure = outcomes.find((outcome) => outcome.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }

  async #finish(txId: string, owner: TxOwner, action: 'commit' | 'rollback'): Promise<void> {
    const lease = this.#leases.get(txId)
    if (!lease) throw new DomainError('database/tx-not-found', 'The transaction lease does not exist.', { txId })
    if (lease.ownerKey !== ownerKey(owner)) {
      throw new DomainError('database/tx-not-owner', 'This transaction belongs to another editor tab.', { txId })
    }
    if (lease.state !== 'active') {
      throw new DomainError('database/tx-busy', 'The transaction is already settling or has finished.', { txId })
    }
    if (lease.busy > 0) {
      throw new DomainError('database/tx-busy', 'A statement is still using this transaction.', { txId })
    }

    // Transition before awaiting: a second commit/rollback/close cannot race us.
    lease.state = 'settling'
    let failed = false
    let failure: unknown
    try {
      await lease.connection[action]()
      if (lease.connection.inTransaction()) {
        throw new DomainError('database/tx-uncertain', `The connection still reports a transaction after ${action}.`, { txId })
      }
      this.#provider.release(lease.connection)
      this.#emit({ type: action === 'commit' ? 'committed' : 'rolled-back', lease: viewOf(lease) })
    } catch (error) {
      failed = true
      failure = error
      // commit/rollback outcome is uncertain; this connection must never be pooled.
      this.#provider.destroy(lease.connection)
      this.#emit({ type: 'destroyed', lease: viewOf(lease) })
    } finally {
      lease.state = 'disposed'
      this.#leases.delete(txId)
      this.#notifyIdle(lease)
    }
    if (failed) throw failure
  }

  #enter(lease: Lease): void {
    lease.busy += 1
    lease.statements += 1
    lease.lastActivityAt = this.#now()
    this.#emit({ type: 'changed', lease: viewOf(lease) })
  }

  #leave(lease: Lease): void {
    lease.busy -= 1
    if (lease.state === 'active') lease.lastActivityAt = this.#now()
    this.#notifyIdle(lease)
    if (lease.state === 'active') this.#emit({ type: 'changed', lease: viewOf(lease) })
  }

  #emit(event: TxLeaseEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event)
      } catch {
        /* observers never break a transaction */
      }
    }
  }

  #active(txId: string, owner: TxOwner): Lease {
    const lease = this.#leases.get(txId)
    if (!lease) throw new DomainError('database/tx-not-found', 'The transaction lease does not exist.', { txId })
    if (lease.ownerKey !== ownerKey(owner)) {
      throw new DomainError('database/tx-not-owner', 'This transaction belongs to another editor tab.', { txId })
    }
    if (lease.kind !== 'tx' || lease.state !== 'active') {
      throw new DomainError('database/tx-busy', 'The transaction is already settling or has finished.', { txId })
    }
    return lease
  }

  #whenIdle(lease: Lease): Promise<void> {
    if (lease.busy === 0 || lease.state !== 'active') return Promise.resolve()
    return new Promise<void>((resolve) => { lease.idleWaiters.push(resolve) })
  }

  #notifyIdle(lease: Lease): void {
    const waiters = lease.idleWaiters.splice(0)
    if (lease.busy === 0 || lease.state !== 'active') for (const resolve of waiters) resolve()
  }
}
