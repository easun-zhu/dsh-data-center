/**
 * ResultSourceManager owns the session lease handed over by the supervisor for a final,
 * autocommit, continuable result. A result has at most one in-flight fetch; its idle TTL closes
 * only the source and releases the session, while already-buffered rows stay until the result TTL.
 *
 * One source may serve several result sets of one statement (`CALL`, anonymous blocks): the sets
 * after the first are queued here with their first page already buffered, and the continuation
 * facet's `next()` moves the cursor to the next queued set once the active one is exhausted.
 */
import type { Diagnostic, ResultId, ResultPage, ResultSetInfo } from '../../shared/types.ts'
import type { ResultSet } from '@dsh-data-center/driver-sdk/runtime'
type RowsResultSet = Extract<ResultSet, { kind: 'rows' }>
import { DomainError, driverFailure, errorMessage } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { Lease } from './lease-table.ts'
import type { SessionRuntime } from './session-runtime.ts'
import { deriveMaxCellBytes, type ResultStore } from './result-store.ts'
import type { RuntimeEnvironment } from './environment.ts'
import type { DeadlineHandle } from './deadline.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import { checkedResultSet, protocolViolation } from './driver-output.ts'

interface SourceEntry {
  readonly lease: Lease
  /** The result set whose cursor the continuation facet currently serves. */
  activeResultId: ResultId
  /** Later result sets of the same statement, already created with their first page. */
  queue: ResultId[]
  /** Creates a result set the driver reveals only through `next()`; absent when the facet has no `next()`. */
  readonly spawn?: (set: RowsResultSet) => ResultId
  lastActivityAt: number
  inFlight: boolean
  inFlightPromise?: Promise<unknown>
  inFlightAbort?: AbortController
  closed: boolean
  closePromise?: Promise<void>
}

export interface SourceMetrics { readonly active: number }

export class ResultSourceManager {
  readonly #sources = new Map<ResultId, SourceEntry>()
  readonly #sessionRuntime: SessionRuntime
  readonly #store: ResultStore
  readonly #config: () => RuntimeConfig
  readonly #now: () => number
  readonly #logger: { warn?(message: string): void }
  readonly #scheduler: RuntimeEnvironment['scheduler']
  #closed = false

  constructor(sessionRuntime: SessionRuntime, store: ResultStore, config: () => RuntimeConfig, environment: RuntimeEnvironment) {
    this.#sessionRuntime = sessionRuntime
    this.#store = store
    this.#config = config
    this.#logger = environment.logger
    this.#now = () => environment.clock.now()
    this.#scheduler = environment.scheduler
  }

  /**
   * Called exactly once by the supervisor when it transfers its lease to this manager. `queue`
   * lists the statement's later result sets (in server order) that the facet's `next()` will reach;
   * `spawn` creates a set the driver reveals only through `next()` after the queue is drained.
   */
  attach(resultId: ResultId, lease: Lease, mode: 'cursor' | 'offset', queue: readonly ResultId[] = [], spawn?: (set: RowsResultSet) => ResultId): void {
    if (this.#closed) throw new DomainError('database/shutdown', 'The result source manager is shutting down.')
    const entry: SourceEntry = { lease, activeResultId: resultId, queue: [...queue], ...(spawn === undefined ? {} : { spawn }), lastActivityAt: this.#now(), inFlight: false, closed: false }
    this.#sources.set(resultId, entry)
    for (const queued of queue) {
      this.#sources.set(queued, entry)
      this.#store.setSource(queued, { hasMore: false, sourceClosed: false, sourceState: 'open', continuationMode: mode, activeFetch: false })
    }
    this.#store.setSource(resultId, { hasMore: true, sourceClosed: false, sourceState: 'open', continuationMode: mode, activeFetch: false })
  }

  has(resultId: ResultId): boolean { return this.#sources.has(resultId) }
  activeCount(): number {
    const seen = new Set<SourceEntry>()
    for (const entry of this.#sources.values()) if (!entry.closed) seen.add(entry)
    return seen.size
  }

  async fetchMore(resultId: ResultId, count: number | undefined): Promise<ResultPage> {
    const source = this.#sources.get(resultId)
    if (source === undefined || source.closed) {
      throw new DomainError('database/result-source-closed', 'The result source is closed; run the query again to fetch more rows.', { resultId })
    }
    if (source.inFlight) throw new DomainError('database/result-busy', 'Another fetch is already running for this result.', { resultId })
    if (resultId !== source.activeResultId) {
      // A later set of a multi-result statement: its turn comes after the active set is exhausted.
      const diagnostics = await this.#advanceIfExhausted(source)
      return { result: this.#store.info(resultId), rows: [], offset: this.#store.info(resultId).rowCount, ...(diagnostics === undefined ? {} : { diagnostics }) }
    }
    const info = this.#store.info(resultId)
    if (!info.hasMore) {
      if (source.queue.length > 0) {
        const diagnostics = await this.#advanceIfExhausted(source)
        return { result: this.#store.info(resultId), rows: [], offset: this.#store.info(resultId).rowCount, ...(diagnostics === undefined ? {} : { diagnostics }) }
      }
      await this.#finish(source, 'closed', 'released')
      return { result: this.#store.info(resultId), rows: [], offset: info.rowCount }
    }
    const cfg = this.#config()
    const remainingRows = Math.max(0, this.#remainingRows(resultId, info))
    const requested = count === undefined ? 200 : Math.trunc(count)
    const limit = Math.max(1, Math.min(Number.isFinite(requested) ? requested : 200, 5000, remainingRows, cfg.query.maxSessionsPerConnection * 5000))
    source.inFlight = true
    const abort = new AbortController()
    source.inFlightAbort = abort
    this.#store.setSource(resultId, { activeFetch: true })
    const timer = this.#scheduler.setTimeout(() => abort.abort(), Math.min(cfg.query.statementTimeoutMs, cfg.query.runTimeoutMs))
    const work = (async (): Promise<ResultPage> => {
      if (!this.#store.hasRowRoom(resultId)) {
        this.#store.addTruncated(resultId, this.#store.limitReason(resultId) ?? 'byte-limit')
        await this.#endFromWork(source, 'closed', 'released')
        return { result: this.#store.info(resultId), rows: [], offset: info.rowCount }
      }
      const startOffset = info.rowCount
      const maxCellBytes = deriveMaxCellBytes(this.#store.internal(resultId).maxBytes)
      const chunk = await this.#sessionRuntime.use(source.lease, (session) => {
        const continuation = session.continuation
        if (continuation === undefined) throw new DomainError('database/feature-unavailable', 'The driver did not provide a continuation source.', { featureId: FEATURE_SLICES.result.continue, reason: 'unsupported' })
        return continuation.fetch({ maxRows: limit, fetchSize: limit, ...(maxCellBytes === undefined ? {} : { maxCellBytes }), signal: abort.signal })
      })
      const width = info.columns.length
      const wrongWidth = chunk.rows.findIndex((row) => row.length !== width)
      if (wrongWidth >= 0) {
        protocolViolation('continuation chunk', `row ${wrongWidth} has ${chunk.rows[wrongWidth]!.length} cells; expected ${width}`)
      }
      const appended = this.#store.append(resultId, chunk.rows)
      // The store's verdict ends the source: a row that did not fit the row/byte budget is a cut,
      // whatever the driver says (one oversized row ends the result at once).
      let hasMore = chunk.hasMore && appended.truncated.length === 0
      if (hasMore && !this.#store.hasRowRoom(resultId)) {
        this.#store.addTruncated(resultId, this.#store.limitReason(resultId) ?? 'row-limit')
        hasMore = false
      }
      let advanced: Diagnostic[] | undefined
      if (!hasMore) {
        // This set is done; the cursor moves on to a queued or newly revealed set, or the source ends.
        source.lastActivityAt = this.#now()
        this.#store.setSource(resultId, { hasMore: false, sourceClosed: true, sourceState: 'closed', activeFetch: false })
        advanced = await this.#advanceIfExhausted(source)
        if (!source.closed && source.activeResultId === resultId) await this.#endFromWork(source, 'closed', 'released')
      } else {
        source.lastActivityAt = this.#now()
        this.#store.setSource(resultId, { hasMore: true, sourceClosed: false, sourceState: 'open', activeFetch: false })
      }
      const rows = this.#store.rowsSlice(resultId, startOffset, appended.added)
      const diagnostics = [...(chunk.warnings ?? []), ...(advanced ?? [])]
      return { result: this.#store.info(resultId), rows, offset: startOffset, ...(diagnostics.length === 0 ? {} : { diagnostics }) }
    })()
    source.inFlightPromise = work
    try {
      return await work
    } catch (error) {
      // A failed fetch is reported to the caller as is; it is not a truncation of the statement.
      const domain = error instanceof DomainError ? error : driverFailure(this.#sessionRuntime.classifyError(source.lease, error))
      source.inFlightPromise = undefined
      await this.#finish(source, 'closed', 'destroyed').catch(() => undefined)
      throw domain
    } finally {
      timer.clear()
      source.inFlight = false
      source.inFlightPromise = undefined
      source.inFlightAbort = undefined
      if (this.#sources.has(resultId)) this.#store.setSource(resultId, { activeFetch: false })
    }
  }

  #remainingRows(resultId: ResultId, info: ResultSetInfo): number {
    // Fetch at most the result's original row budget. The store also enforces it, but asking the
    // driver for less avoids materialising rows that cannot ever be appended.
    const internal = this.#store.internal(resultId)
    return internal.maxRows - info.rowCount
  }

  /**
   * Ends the source from inside its own in-flight work (the fetch or the advance that is running):
   * the in-flight marker is cleared first so the finish does not wait for itself.
   */
  async #endFromWork(source: SourceEntry, state: 'closed' | 'detached' | 'expired', disposition: 'released' | 'destroyed' | 'rolled-back'): Promise<void> {
    source.inFlightPromise = undefined
    await this.#finish(source, state, disposition)
  }

  /**
   * Moves the cursor to the next result set through `continuation.next()` once the active set is
   * exhausted: queued sets (known from `execute`) are activated in turn, and when the queue is empty
   * a set the driver reveals only now is created through `spawn`. A set that arrives already
   * exhausted is passed over. `undefined` ends the source (queued sets are then marked cut).
   * Returns the diagnostics collected on the way. Tracked as in-flight work, so an external release waits.
   */
  async #advanceIfExhausted(source: SourceEntry): Promise<Diagnostic[] | undefined> {
    if (source.closed) return undefined
    const canAdvance = source.spawn !== undefined && this.#sessionRuntime.hasNext(source.lease)
    if (source.queue.length === 0 && !canAdvance) return undefined
    const cfg = this.#config()
    const abort = new AbortController()
    const timer = this.#scheduler.setTimeout(() => abort.abort(), Math.min(cfg.query.statementTimeoutMs, cfg.query.runTimeoutMs))
    source.inFlight = true
    source.inFlightAbort = abort
    const work = (async (): Promise<Diagnostic[] | undefined> => {
      const diagnostics: Diagnostic[] = []
      for (;;) {
        const queued = source.queue[0]
        if (queued === undefined && !canAdvance) break
        if (queued !== undefined) this.#store.setSource(queued, { activeFetch: true })
        let next: ResultSet | undefined
        try {
          next = await this.#sessionRuntime.use(source.lease, async (session) => await session.continuation?.next?.())
        } catch (error) {
          // A failing next() leaves the cursor in an unknown state: the source ends here.
          await this.#endFromWork(source, 'closed', 'destroyed').catch(() => undefined)
          throw error
        }
        if (next === undefined) {
          for (const remaining of source.queue) {
            this.#store.addTruncated(remaining, 'statement-limit')
            this.#store.setSource(remaining, { hasMore: false, sourceClosed: true, sourceState: 'closed', activeFetch: false })
          }
          source.queue = []
          await this.#endFromWork(source, 'closed', 'released')
          break
        }
        const problems: string[] = []
        const checked = safeResultSet(next, problems)
        if (checked === undefined) {
          await this.#endFromWork(source, 'closed', 'destroyed').catch(() => undefined)
          protocolViolation('next result set', problems.join('; '))
        }
        if (checked.warnings.length > 0) diagnostics.push(...checked.warnings)
        if (checked.kind !== 'rows') {
          // A status result inside a multi-result stream (a DML the routine ran) carries no rows to page.
          if (queued !== undefined) source.queue.shift()
          continue
        }
        const target = queued ?? this.#spawnResult(source, checked)
        if (queued !== undefined && checked.columns.length !== this.#store.internal(target).columns.length) {
          await this.#endFromWork(source, 'closed', 'destroyed').catch(() => undefined)
          protocolViolation('next result set', `expected ${this.#store.internal(target).columns.length} columns, received ${checked.columns.length}`)
        }
        const appended = this.#store.append(target, checked.rows)
        const hasMore = checked.hasMore && appended.truncated.length === 0
        this.#store.setSource(target, { hasMore, sourceClosed: !hasMore, sourceState: hasMore ? 'open' : 'closed', activeFetch: false })
        source.activeResultId = target
        if (queued !== undefined) source.queue.shift()
        if (hasMore) break
      }
      return diagnostics.length === 0 ? undefined : diagnostics
    })()
    source.inFlightPromise = work
    try {
      return await work
    } finally {
      timer.clear()
      source.inFlight = false
      source.inFlightPromise = undefined
      source.inFlightAbort = undefined
      source.lastActivityAt = this.#now()
      if (!source.closed && this.#sources.has(source.activeResultId)) this.#store.setSource(source.activeResultId, { activeFetch: false })
    }
  }

  /** A result set the driver revealed through `next()`: created by the supervisor's template and joined to this source. */
  #spawnResult(source: SourceEntry, set: RowsResultSet): ResultId {
    const resultId = source.spawn!(set)
    this.#sources.set(resultId, source)
    const mode = this.#store.info(source.activeResultId).continuationMode
    this.#store.setSource(resultId, { hasMore: false, sourceClosed: false, sourceState: 'open', ...(mode === undefined ? {} : { continuationMode: mode }), activeFetch: false })
    return resultId
  }

  async #finish(source: SourceEntry, state: 'closed' | 'detached' | 'expired', disposition: 'released' | 'destroyed' | 'rolled-back'): Promise<void> {
    if (source.closePromise !== undefined) { await source.closePromise; return }
    source.closePromise = (async () => {
      // A release (TTL, invalidation, explicit) must not pull the lease from under a running fetch:
      // wait for it within the cancel grace, then abort it.
      const inflight = source.inFlightPromise
      if (inflight !== undefined) {
        const cfg = this.#config()
        let graceTimer: DeadlineHandle | undefined
        const waited = await Promise.race([
          inflight.then(() => true, () => true),
          new Promise<false>((resolve) => { graceTimer = this.#scheduler.setTimeout(() => resolve(false), Math.max(1, cfg.query.cancelGraceMs)) }),
        ])
        graceTimer?.clear()
        if (!waited) {
          source.inFlightAbort?.abort()
          await inflight.then(() => undefined, () => undefined)
        }
      }
      source.closed = true
      for (const [id, entry] of [...this.#sources]) if (entry === source) this.#sources.delete(id)
      // Mark every result closed before touching the driver so readers never see hasMore=true with
      // an already released session.
      for (const id of [source.activeResultId, ...source.queue]) {
        if (this.#store.get(id) !== undefined) this.#store.setSource(id, { hasMore: false, sourceClosed: true, sourceState: state, activeFetch: false })
      }
      try {
        if (disposition === 'destroyed') await this.#sessionRuntime.destroy(source.lease, 'shutdown')
        else {
          // Cursor close is a bounded driver call; timeout destroys the lease inside SessionRuntime.
          await this.#sessionRuntime.closeContinuation(source.lease)
          await this.#sessionRuntime.release(source.lease, disposition)
        }
      } catch (error) {
        this.#logger.warn?.(`db.result.release-failed: ${errorMessage(error)}`)
        await this.#sessionRuntime.destroy(source.lease, 'shutdown').catch(() => undefined)
      }
    })()
    await source.closePromise
  }

  async release(resultId: ResultId): Promise<void> {
    const source = this.#sources.get(resultId)
    if (source !== undefined) await this.#finish(source, 'closed', 'released')
  }

  /** Invalidation keeps buffered bytes readable but closes the source and destroys its lease. */
  async invalidate(match: (lease: Lease) => boolean, state: 'detached' | 'closed' = 'detached'): Promise<void> {
    const affected = [...new Set([...this.#sources.values()].filter((source) => match(source.lease)))]
    await Promise.allSettled(affected.map((source) => this.#finish(source, state, 'destroyed')))
  }

  async invalidateConnection(connectionId: string): Promise<void> {
    await this.invalidate((lease) => lease.scope.connectionId === connectionId, 'detached')
  }

  /** Result TTL expiry: close and release only the sources belonging to those result ids. */
  async invalidateResults(ids: readonly ResultId[], state: 'expired' | 'closed' = 'expired'): Promise<void> {
    const wanted = new Set(ids)
    const affected = [...new Set([...this.#sources.values()].filter((source) => wanted.has(source.activeResultId) || source.queue.some((id) => wanted.has(id))))]
    await Promise.allSettled(affected.map((source) => this.#finish(source, state, 'released')))
  }

  async sweep(now = this.#now()): Promise<void> {
    const idleMs = this.#config().results.sourceIdleMs
    for (const source of new Set(this.#sources.values())) {
      if (!source.inFlight && now - source.lastActivityAt >= idleMs) await this.#finish(source, 'closed', 'released')
    }
  }

  async shutdown(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    const all = [...new Set(this.#sources.values())]
    await Promise.allSettled(all.map((source) => this.#finish(source, 'closed', 'destroyed')))
  }
}

function safeResultSet(value: unknown, problems: string[]): ResultSet | undefined {
  try { return checkedResultSet(value) } catch (error) { problems.push(errorMessage(error)); return undefined }
}
