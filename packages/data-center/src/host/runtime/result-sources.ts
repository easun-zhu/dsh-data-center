/**
 * ResultSourceManager owns the session lease handed over by the supervisor for a final,
 * autocommit, continuable result. A result has at most one in-flight fetch; its idle TTL closes
 * only the source and releases the session, while already-buffered rows stay until the result TTL.
 *
 * One source may serve several result sets of one statement (`CALL`, anonymous blocks): the sets
 * after the first are queued here with their first page already buffered, and the continuation
 * facet's `next()` moves the cursor to the next queued set once the active one is exhausted.
 *
 * Closing is a two-phase state machine. In-flight work never awaits a close: when it finds the
 * source is done it only records `endRequest` and settles. The single close loop (`closePromise`)
 * waits for that work, then marks every result of the statement closed and touches the driver.
 * An external release therefore cannot deadlock against a fetch that is ending itself.
 *
 * `fetchMore` answers for the active result only. Sibling result sets that changed during the
 * same call (queued sets advanced through `next()`, dynamically spawned sets, sets closed with
 * the source) travel in the optional `related` array; the main result/rows/offset/diagnostics
 * remain the requested active result. The shared schema is expected to adopt this field.
 */
import type { ObservedDiagnostic, ResultId, ResultPage, ResultSetInfo } from '../../shared/types.ts'
import type { ResultSet } from '@dsh-data-center/driver-sdk/runtime'
import { DomainError, driverFailure, errorMessage } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { Lease } from './lease-table.ts'
import type { SessionRuntime } from './session-runtime.ts'
import { deriveMaxCellBytes, type ResultStore } from './result-store.ts'
import type { RuntimeEnvironment } from './environment.ts'
import type { DeadlineHandle } from './deadline.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import { checkedResultSet, protocolViolation } from './driver-output.ts'

/**
 * `ResultPage` plus the sibling result pages changed by the same `fetchMore` call. Each entry has
 * the same shape as a `ResultPage`: its own current `result` info and the rows appended to it by
 * this call (`offset` is the row count before those rows). The field is additive and optional;
 * the shared ResultPage schema/type does not declare it yet.
 */
export type ResultPageWithRelated = ResultPage & { readonly related?: readonly ResultPage[] }

type FinishState = 'closed' | 'detached' | 'expired'
type FinishDisposition = 'released' | 'destroyed' | 'rolled-back'

interface EndRequest {
  readonly state: FinishState
  readonly disposition: FinishDisposition
}

interface MemberSnapshot {
  readonly rowCount: number
  readonly hasMore: boolean
  readonly sourceClosed: boolean
  readonly sourceState: ResultSetInfo['sourceState']
  readonly truncated: string
  readonly activeFetch: boolean
}

interface SourceEntry {
  readonly lease: Lease
  /** The result set whose cursor the continuation facet currently serves. */
  activeResultId: ResultId
  /** Later result sets of the same statement, already created with their first page. */
  queue: ResultId[]
  /** Every result set this source created: the active one, queued ones and those spawned by `next()`. */
  readonly members: Set<ResultId>
  /** Creates a result set the driver reveals only through `next()`; absent when the facet has no `next()`. */
  readonly spawn?: (set: ResultSet) => ResultId
  lastActivityAt: number
  inFlight: boolean
  inFlightPromise?: Promise<unknown>
  inFlightAbort?: AbortController
  closed: boolean
  closePromise?: Promise<void>
  /** What the close loop should do once the in-flight work settles. Written (never awaited) by that work. */
  endRequest?: EndRequest
}

export interface SourceMetrics { readonly active: number }

/** A destroy request always wins over a release/expiry one; the first request otherwise decides. */
function mergeEndRequest(current: EndRequest | undefined, next: EndRequest): EndRequest {
  if (current === undefined) return next
  if (next.disposition === 'destroyed' && current.disposition !== 'destroyed') return next
  return current
}

export class ResultSourceManager {
  readonly #sources = new Map<ResultId, SourceEntry>()
  readonly #sessionRuntime: SessionRuntime
  readonly #store: ResultStore
  readonly #config: () => RuntimeConfig
  readonly #now: () => number
  readonly #logger: { warn?(message: string): void }
  readonly #scheduler: RuntimeEnvironment['scheduler']
  readonly #diagnosticOrdinal = new Map<ResultId, number>()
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
  attach(resultId: ResultId, lease: Lease, mode: 'cursor' | 'offset', queue: readonly ResultId[] = [], spawn?: (set: ResultSet) => ResultId): void {
    if (this.#closed) throw new DomainError('database/shutdown', 'The result source manager is shutting down.')
    const entry: SourceEntry = {
      lease, activeResultId: resultId, queue: [...queue], members: new Set([resultId, ...queue]),
      ...(spawn === undefined ? {} : { spawn }), lastActivityAt: this.#now(), inFlight: false, closed: false,
    }
    this.#sources.set(resultId, entry)
    for (const queued of queue) {
      this.#sources.set(queued, entry)
      // A queued set is not fetchable until the cursor reaches it (see fetchMore): hasMore stays
      // false as the placeholder while another set is active, and `related` reveals its real state
      // when the active set is exhausted and the cursor advances to it.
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

  async fetchMore(resultId: ResultId, count: number | undefined): Promise<ResultPageWithRelated> {
    const source = this.#sources.get(resultId)
    if (source === undefined || source.closed) {
      throw new DomainError('database/result-source-closed', 'The result source is closed; run the query again to fetch more rows.', { resultId })
    }
    if (source.inFlight) throw new DomainError('database/result-busy', 'Another fetch is already running for this statement.', { resultId })
    const info = this.#store.info(resultId)
    if (resultId !== source.activeResultId) {
      // Fetching a sibling must never move the server cursor: only the active set may be advanced.
      // A sibling is not fetchable until the cursor reaches it (the response of the active set's
      // last page lists it in `related`).
      throw new DomainError('database/result-busy', 'Another result set of this statement is active; finish fetching it before this one.', { resultId })
    }

    const cfg = this.#config()
    const budget = Math.max(1, Math.min(cfg.query.statementTimeoutMs, cfg.query.runTimeoutMs))
    const before = this.#memberSnapshot(source)
    const warningsByResult = new Map<ResultId, ObservedDiagnostic[]>()
    source.inFlight = true
    const abort = new AbortController()
    source.inFlightAbort = abort
    this.#store.setSource(resultId, { activeFetch: true })

    const work = this.#fetchWork(source, resultId, info, count, abort, budget, warningsByResult)
    source.inFlightPromise = work
    let page: ResultPage | undefined
    let failure: unknown
    try {
      page = await work
    } catch (error) {
      // Classify while the lease still exists, then let the close loop destroy it below.
      failure = error instanceof DomainError ? error : driverFailure(this.#sessionRuntime.classifyError(source.lease, error))
      this.#markEnd(source, 'closed', 'destroyed')
    } finally {
      // The in-flight slot is cleared before any close is started or awaited. Work that discovers
      // the end only records `endRequest`, so a close requested by release/TTL/invalidation/shutdown
      // is waiting on a promise that has already settled here, not on this function's continuation.
      source.inFlight = false
      source.inFlightPromise = undefined
      source.inFlightAbort = undefined
      if (this.#store.get(resultId) !== undefined) this.#store.setSource(resultId, { activeFetch: false })
    }

    if (source.endRequest !== undefined) {
      if (source.closePromise === undefined) await this.#requestFinish(source, source.endRequest.state, source.endRequest.disposition)
      else await source.closePromise
    }
    if (failure !== undefined) throw failure

    const related = this.#changedPages(source, resultId, before, warningsByResult)
    // A close may have completed while we awaited it; report the requested result's current info.
    const current = this.#store.get(resultId)
    const result = page!
    const pageOut: ResultPageWithRelated = current === undefined ? result : { ...result, result: current }
    return related.length === 0 ? pageOut : { ...pageOut, related }
  }

  /** One active-result fetch and (when it exhausts its set) the `next()` steps that follow it. */
  async #fetchWork(
    source: SourceEntry,
    resultId: ResultId,
    info: ResultSetInfo,
    count: number | undefined,
    abort: AbortController,
    budget: number,
    warningsByResult: Map<ResultId, ObservedDiagnostic[]>,
  ): Promise<ResultPage> {
    if (!info.hasMore) {
      await this.#advanceIfExhausted(source, abort, budget, warningsByResult)
      return { result: this.#store.info(resultId), rows: [], offset: info.rowCount }
    }
    if (!this.#store.hasRowRoom(resultId)) {
      this.#store.addTruncated(resultId, this.#store.limitReason(resultId) ?? 'byte-limit')
      this.#markEnd(source, 'closed', 'released')
      return { result: this.#store.info(resultId), rows: [], offset: info.rowCount }
    }
    const startOffset = info.rowCount
    const maxCellBytes = deriveMaxCellBytes(this.#store.internal(resultId).maxBytes)
    const chunk = await this.#sessionRuntime.use(source.lease, (session) => {
      const continuation = session.continuation
      if (continuation === undefined) throw new DomainError('database/feature-unavailable', 'The driver did not provide a continuation source.', { featureId: FEATURE_SLICES.result.continue, reason: 'unsupported' })
      const remainingBytes = Math.max(1, this.#store.internal(resultId).maxBytes - this.#store.internal(resultId).byteCount)
      return continuation.fetch({
        maxRows: this.#fetchLimit(count, resultId, info), fetchSize: this.#fetchLimit(count, resultId, info),
        maxBytes: remainingBytes, timeoutMs: budget,
        ...(maxCellBytes === undefined ? {} : { maxCellBytes }), signal: abort.signal,
      })
    }, { timeoutMs: budget })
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
    if (!hasMore) {
      // This set is done; the cursor moves on to a queued or newly revealed set, or the source ends.
      source.lastActivityAt = this.#now()
      this.#store.setSource(resultId, { hasMore: false, sourceClosed: true, sourceState: 'closed', activeFetch: false })
      await this.#advanceIfExhausted(source, abort, budget, warningsByResult)
    } else {
      source.lastActivityAt = this.#now()
      this.#store.setSource(resultId, { hasMore: true, sourceClosed: false, sourceState: 'open', activeFetch: false })
    }
    const rows = this.#store.rowsSlice(resultId, startOffset, appended.added)
    const diagnostics = this.#observe(resultId, chunk.warnings)
    return { result: this.#store.info(resultId), rows, offset: startOffset, ...(diagnostics.length === 0 ? {} : { diagnostics }) }
  }

  #fetchLimit(count: number | undefined, resultId: ResultId, info: ResultSetInfo): number {
    const cfg = this.#config()
    const remainingRows = Math.max(0, this.#remainingRows(resultId, info))
    const requested = count === undefined ? 200 : Math.trunc(count)
    return Math.max(1, Math.min(Number.isFinite(requested) ? requested : 200, 5000, remainingRows, cfg.query.maxSessionsPerConnection * 5000))
  }

  #remainingRows(resultId: ResultId, info: ResultSetInfo): number {
    // Fetch at most the result's original row budget. The store also enforces it, but asking the
    // driver for less avoids materialising rows that cannot ever be appended.
    const internal = this.#store.internal(resultId)
    return internal.maxRows - info.rowCount
  }

  #markEnd(source: SourceEntry, state: FinishState, disposition: FinishDisposition): void {
    source.endRequest = mergeEndRequest(source.endRequest, { state, disposition })
  }

  /** Start (once) or join the close loop. Never called from inside the in-flight work. */
  async #requestFinish(source: SourceEntry, state: FinishState, disposition: FinishDisposition): Promise<void> {
    source.endRequest = mergeEndRequest(source.endRequest, { state, disposition })
    if (source.closePromise === undefined) source.closePromise = this.#closeLoop(source)
    await source.closePromise
  }

  /**
   * Moves the cursor to the next result set through `continuation.next()` once the active set is
   * exhausted: queued sets (known from `execute`) are activated in turn, and when the queue is empty
   * a set the driver reveals only now is created through `spawn`. A set that arrives already
   * exhausted is passed over. `undefined` ends the source (queued sets are then marked cut).
   * Runs inside the caller's in-flight work; it only records an end request, never awaits a close.
   */
  async #advanceIfExhausted(
    source: SourceEntry,
    abort: AbortController,
    budget: number,
    warningsByResult: Map<ResultId, ObservedDiagnostic[]>,
  ): Promise<void> {
    if (source.closed) return
    for (;;) {
      const queued = source.queue[0]
      const canAdvance = source.spawn !== undefined && this.#sessionRuntime.hasNext(source.lease)
      if (queued === undefined && !canAdvance) {
        // Nothing is left to page: the active set was the last one.
        this.#markEnd(source, 'closed', 'released')
        break
      }
      if (queued !== undefined) this.#store.setSource(queued, { activeFetch: true })
      let next: ResultSet | undefined
      try {
        next = await this.#nextSet(source, abort, budget)
      } catch (error) {
        // A failing next() leaves the cursor in an unknown state: the source ends here.
        this.#markEnd(source, 'closed', 'destroyed')
        throw error
      }
      if (next === undefined) {
        for (const remaining of source.queue) {
          this.#store.addTruncated(remaining, 'statement-limit')
          this.#store.setSource(remaining, { hasMore: false, sourceClosed: true, sourceState: 'closed', activeFetch: false })
        }
        source.queue = []
        this.#markEnd(source, 'closed', 'released')
        break
      }
      const problems: string[] = []
      const checked = safeResultSet(next, problems)
      if (checked === undefined) {
        this.#markEnd(source, 'closed', 'destroyed')
        protocolViolation('next result set', problems.join('; '))
      }
      if (checked.kind !== 'rows') {
        // A status result is a first-class result, not just diagnostics. Keep the queued rows set
        // untouched and create a closed zero-row result carrying its command tag, counters and
        // diagnostics. The Client receives it in `related` on this same fetch response.
        const statusTarget = this.#spawnResult(source, checked)
        const statusDiagnostics = this.#observe(statusTarget, checked.warnings)
        if (statusDiagnostics.length > 0) warningsByResult.set(statusTarget, statusDiagnostics)
        continue
      }
      const target = queued ?? this.#spawnResult(source, checked)
      if (queued !== undefined && checked.columns.length !== this.#store.internal(target).columns.length) {
        this.#markEnd(source, 'closed', 'destroyed')
        protocolViolation('next result set', `expected ${this.#store.internal(target).columns.length} columns, received ${checked.columns.length}`)
      }
      const appended = this.#store.append(target, checked.rows)
      const hasMore = checked.hasMore && appended.truncated.length === 0
      this.#store.setSource(target, { hasMore, sourceClosed: !hasMore, sourceState: hasMore ? 'open' : 'closed', activeFetch: false })
      source.activeResultId = target
      if (queued !== undefined) source.queue.shift()
      const targetDiagnostics = this.#observe(target, checked.warnings)
      if (targetDiagnostics.length > 0) warningsByResult.set(target, [...(warningsByResult.get(target) ?? []), ...targetDiagnostics])
      if (hasMore) break
    }
  }

  /** A result set the driver revealed through `next()`: created by the supervisor's template and joined to this source. */
  #spawnResult(source: SourceEntry, set: ResultSet): ResultId {
    const resultId = source.spawn!(set)
    this.#sources.set(resultId, source)
    source.members.add(resultId)
    if (set.kind === 'rows') {
      const mode = this.#store.info(source.activeResultId).continuationMode
      this.#store.setSource(resultId, { hasMore: false, sourceClosed: false, sourceState: 'open', ...(mode === undefined ? {} : { continuationMode: mode }), activeFetch: false })
    }
    return resultId
  }

  /** Stable per-result diagnostic identity; the same message replayed from a snapshot is ignored. */
  #observe(resultId: ResultId, diagnostics: readonly { readonly level: 'info' | 'notice' | 'warning'; readonly code?: string; readonly sqlState?: string; readonly message: string }[]): ObservedDiagnostic[] {
    let ordinal = this.#diagnosticOrdinal.get(resultId) ?? 0
    const observed: ObservedDiagnostic[] = []
    for (const diagnostic of diagnostics) {
      observed.push({ ...diagnostic, eventId: `${resultId}:d${ordinal}` })
      ordinal += 1
    }
    if (diagnostics.length > 0) this.#diagnosticOrdinal.set(resultId, ordinal)
    return observed
  }

  /**
   * One `next()` step bounded by the caller's budget, cancelled promptly when the in-flight abort
   * fires (only the close loop does that, after its grace). `next()` has no signal parameter in
   * the SDK contract, so the deadline is enforced by `use()`'s timeout, which destroys the lease.
   */
  async #nextSet(source: SourceEntry, abort: AbortController, budget: number): Promise<ResultSet | undefined> {
    if (abort.signal.aborted) throw new DomainError('database/cancelled', 'The result fetch was cancelled.')
    const run = this.#sessionRuntime.use(
      source.lease, async (session) => await session.continuation?.next?.(abort.signal), { timeoutMs: budget, signal: abort.signal },
    )
    let onAbort: (() => void) | undefined
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(new DomainError('database/cancelled', 'The result fetch was cancelled.'))
      abort.signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([run, cancelled])
    } finally {
      if (onAbort !== undefined) abort.signal.removeEventListener('abort', onAbort)
    }
  }

  #memberSnapshot(source: SourceEntry): Map<ResultId, MemberSnapshot> {
    const snapshot = new Map<ResultId, MemberSnapshot>()
    for (const id of source.members) {
      const info = this.#store.get(id)
      if (info === undefined) continue
      snapshot.set(id, {
        rowCount: info.rowCount, hasMore: info.hasMore, sourceClosed: info.sourceClosed,
        sourceState: info.sourceState, truncated: info.truncated.join(','), activeFetch: info.activeFetch,
      })
    }
    return snapshot
  }

  /** Result pages for the siblings whose rows/state changed during this call (not the requested result). */
  #changedPages(
    source: SourceEntry,
    requestedId: ResultId,
    before: Map<ResultId, MemberSnapshot>,
    warningsByResult: Map<ResultId, ObservedDiagnostic[]>,
  ): ResultPage[] {
    const pages: ResultPage[] = []
    for (const id of source.members) {
      if (id === requestedId) continue
      const info = this.#store.get(id)
      if (info === undefined) continue
      const previous = before.get(id)
      const changed = previous === undefined
        || previous.rowCount !== info.rowCount || previous.hasMore !== info.hasMore || previous.sourceClosed !== info.sourceClosed
        || previous.sourceState !== info.sourceState || previous.truncated !== info.truncated.join(',') || previous.activeFetch !== info.activeFetch
      if (!changed) continue
      const start = previous?.rowCount ?? 0
      const rows = info.rowCount > start ? this.#store.rowsSlice(id, start, info.rowCount - start) : []
      const diagnostics = warningsByResult.get(id)
      pages.push({
        result: info, rows, offset: start,
        ...(diagnostics === undefined || diagnostics.length === 0 ? {} : { diagnostics: [...diagnostics] }),
      })
    }
    return pages
  }

  /** The single close loop. One per source; waits for the in-flight work (grace + abort) first. */
  async #closeLoop(source: SourceEntry): Promise<void> {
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
    const end = source.endRequest ?? { state: 'closed' as const, disposition: 'released' as const }
    source.closed = true
    for (const [id, entry] of [...this.#sources]) if (entry === source) this.#sources.delete(id)
    // Mark every result of this statement closed before touching the driver, so readers never see
    // hasMore=true (or a spanning source) with an already released session.
    for (const id of source.members) {
      if (this.#store.get(id) !== undefined) this.#store.setSource(id, { hasMore: false, sourceClosed: true, sourceState: end.state, activeFetch: false })
      this.#diagnosticOrdinal.delete(id)
    }
    try {
      if (end.disposition === 'destroyed') await this.#sessionRuntime.destroy(source.lease, 'shutdown')
      else {
        // Cursor close is a bounded driver call; timeout destroys the lease inside SessionRuntime.
        await this.#sessionRuntime.closeContinuation(source.lease)
        await this.#sessionRuntime.release(source.lease, end.disposition)
      }
    } catch (error) {
      this.#logger.warn?.(`db.result.release-failed: ${errorMessage(error)}`)
      await this.#sessionRuntime.destroy(source.lease, 'shutdown').catch(() => undefined)
    }
  }

  async release(resultId: ResultId): Promise<void> {
    const source = this.#sources.get(resultId)
    if (source !== undefined) await this.#requestFinish(source, 'closed', 'released')
  }

  /** Invalidation keeps buffered bytes readable but closes the source and destroys its lease. */
  async invalidate(match: (lease: Lease) => boolean, state: 'detached' | 'closed' = 'detached'): Promise<void> {
    const affected = [...new Set([...this.#sources.values()].filter((source) => match(source.lease)))]
    await Promise.allSettled(affected.map((source) => this.#requestFinish(source, state, 'destroyed')))
  }

  async invalidateConnection(connectionId: string): Promise<void> {
    await this.invalidate((lease) => lease.scope.connectionId === connectionId, 'detached')
  }

  /** Result TTL expiry: close and release only the sources belonging to those result ids. */
  async invalidateResults(ids: readonly ResultId[], state: 'expired' | 'closed' = 'expired'): Promise<void> {
    const wanted = new Set(ids)
    const affected = [...new Set([...this.#sources.values()].filter((source) => wanted.has(source.activeResultId) || source.queue.some((id) => wanted.has(id))))]
    await Promise.allSettled(affected.map((source) => this.#requestFinish(source, state, 'released')))
  }

  async sweep(now = this.#now()): Promise<void> {
    const idleMs = this.#config().results.sourceIdleMs
    for (const source of new Set(this.#sources.values())) {
      if (!source.inFlight && now - source.lastActivityAt >= idleMs) await this.#requestFinish(source, 'closed', 'released')
    }
  }

  async shutdown(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    const all = [...new Set(this.#sources.values())]
    await Promise.allSettled(all.map((source) => this.#requestFinish(source, 'closed', 'destroyed')))
  }
}

function safeResultSet(value: unknown, problems: string[]): ResultSet | undefined {
  try { return checkedResultSet(value) } catch (error) { problems.push(errorMessage(error)); return undefined }
}
