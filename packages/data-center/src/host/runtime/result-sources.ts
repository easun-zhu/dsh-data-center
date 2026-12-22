/**
 * ResultSourceManager owns the session lease handed over by the supervisor for a final,
 * autocommit, continuable result. A result has at most one in-flight fetch; its idle TTL closes
 * only the source and releases the session, while already-buffered rows stay until the result TTL.
 */
import type { ContinuationFacet } from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue } from '@dsh-data-center/driver-sdk/wire'
import type { ResultId, ResultPage, ResultSetInfo, TruncatedReason } from '../../shared/types.ts'
import { DomainError, driverFailure, errorMessage } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { ConnectionManager, Lease } from './connection-manager.ts'
import type { ResultStore } from './result-store.ts'
import type { DeadlineScheduler } from './deadline.ts'

interface SourceEntry {
  readonly resultId: ResultId
  readonly lease: Lease
  readonly facet: ContinuationFacet
  lastActivityAt: number
  inFlight: boolean
  closed: boolean
  closePromise?: Promise<void>
}

export interface SourceMetrics { readonly active: number }

export class ResultSourceManager {
  readonly #sources = new Map<ResultId, SourceEntry>()
  readonly #connections: ConnectionManager
  readonly #store: ResultStore
  readonly #config: () => RuntimeConfig
  readonly #now: () => number
  readonly #logger: { warn?(message: string): void }
  readonly #scheduler: DeadlineScheduler
  #closed = false

  constructor(connections: ConnectionManager, store: ResultStore, config: () => RuntimeConfig, scheduler: DeadlineScheduler, logger: { warn?(message: string): void } = {}, now: () => number = Date.now) {
    this.#connections = connections
    this.#store = store
    this.#config = config
    this.#logger = logger
    this.#now = now
    this.#scheduler = scheduler
  }

  /** Called exactly once by the supervisor when it transfers its lease to this manager. */
  attach(resultId: ResultId, lease: Lease, facet: ContinuationFacet, mode: 'cursor' | 'offset'): void {
    if (this.#closed) throw new DomainError('database/shutdown', 'The result source manager is shutting down.')
    this.#sources.set(resultId, {
      resultId, lease, facet, lastActivityAt: this.#now(), inFlight: false, closed: false,
    })
    this.#store.setSource(resultId, { hasMore: true, sourceClosed: false, sourceState: 'open', continuationMode: mode, activeFetch: false })
  }

  has(resultId: ResultId): boolean { return this.#sources.has(resultId) }
  activeCount(): number { return [...this.#sources.values()].filter((source) => !source.closed).length }

  async fetchMore(resultId: ResultId, count: number | undefined): Promise<ResultPage> {
    const source = this.#sources.get(resultId)
    if (source === undefined || source.closed) {
      throw new DomainError('database/result-source-closed', 'The result source is closed; run the query again to fetch more rows.', { resultId })
    }
    if (source.inFlight) throw new DomainError('database/result-busy', 'Another fetch is already running for this result.', { resultId })
    const info = this.#store.info(resultId)
    if (!info.hasMore) {
      await this.#finish(source, 'closed', 'released')
      return { result: this.#store.info(resultId), rows: [], offset: info.rowCount }
    }
    const cfg = this.#config()
    const remainingRows = Math.max(0, this.#remainingRows(resultId, info))
    const requested = count === undefined ? 200 : Math.trunc(count)
    const limit = Math.max(1, Math.min(Number.isFinite(requested) ? requested : 200, 5000, remainingRows, cfg.query.maxSessionsPerConnection * 5000))
    source.inFlight = true
    this.#store.setSource(resultId, { activeFetch: true })
    const abort = new AbortController()
    const timer = this.#scheduler.setTimeout(() => abort.abort(), Math.min(cfg.query.statementTimeoutMs, cfg.query.runTimeoutMs))
    try {
      if (!this.#store.hasRowRoom(resultId)) {
        this.#store.addTruncated(resultId, this.#store.limitReason(resultId) ?? 'byte-limit')
        await this.#finish(source, 'closed', 'released')
        return { result: this.#store.info(resultId), rows: [], offset: info.rowCount }
      }
      const startOffset = info.rowCount
      const chunk = await this.#connections.use(source.lease, () => source.facet.fetch({ maxRows: limit, fetchSize: limit, signal: abort.signal }))
      this.#store.append(resultId, chunk.rows)
      let hasMore = chunk.hasMore
      if (hasMore && !this.#store.hasRowRoom(resultId)) {
        const reason: TruncatedReason = this.#store.limitReason(resultId) ?? 'row-limit'
        this.#store.addTruncated(resultId, reason)
        hasMore = false
      }
      if (!hasMore) {
        await this.#finish(source, 'closed', 'released')
      } else {
        source.lastActivityAt = this.#now()
        this.#store.setSource(resultId, { hasMore: true, sourceClosed: false, sourceState: 'open', activeFetch: false })
      }
      return { result: this.#store.info(resultId), rows: this.#store.rowsSlice(resultId, startOffset, chunk.rows.length), offset: startOffset }
    } catch (error) {
      const domain = error instanceof DomainError ? error : driverFailure(this.#connections.classifyError(source.lease, error))
      this.#store.addTruncated(resultId, 'statement-limit')
      await this.#finish(source, 'closed', 'destroyed').catch(() => undefined)
      throw domain
    } finally {
      timer.clear()
      source.inFlight = false
      if (this.#sources.has(resultId)) this.#store.setSource(resultId, { activeFetch: false })
    }
  }

  #remainingRows(resultId: ResultId, info: ResultSetInfo): number {
    // Fetch at most the result's original row budget. The store also enforces it, but asking the
    // driver for less avoids materialising rows that cannot ever be appended.
    const internal = this.#store.internal(resultId)
    return internal.maxRows - info.rowCount
  }

  async #finish(source: SourceEntry, state: 'closed' | 'detached' | 'expired', disposition: 'released' | 'destroyed' | 'rolled-back'): Promise<void> {
    if (source.closePromise !== undefined) { await source.closePromise; return }
    source.closePromise = (async () => {
      source.closed = true
      this.#sources.delete(source.resultId)
      // Mark the result closed before touching the driver so readers never see hasMore=true with
      // an already released session.
      if (this.#store.get(source.resultId) !== undefined) {
        this.#store.setSource(source.resultId, { hasMore: false, sourceClosed: true, sourceState: state, activeFetch: false })
      }
      try {
        if (disposition === 'destroyed') await this.#connections.destroy(source.lease, 'shutdown')
        else {
          // Closing the cursor is bounded by the cancel grace; a driver that cannot close its cursor
          // in time loses the session rather than keeping it pinned.
          const closed = await this.#scheduler.race(source.facet.close(), this.#config().query.cancelGraceMs)
          if (!closed.ok) {
            this.#logger.warn?.('db.result.cursor-close-timeout: the driver did not close the cursor in time; the session was destroyed')
            await this.#connections.destroy(source.lease, 'shutdown')
            return
          }
          await this.#connections.release(source.lease, disposition)
        }
      } catch (error) {
        this.#logger.warn?.(`db.result.release-failed: ${errorMessage(error)}`)
        await this.#connections.destroy(source.lease, 'shutdown').catch(() => undefined)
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
    const affected = [...this.#sources.values()].filter((source) => match(source.lease))
    await Promise.allSettled(affected.map((source) => this.#finish(source, state, 'destroyed')))
  }

  async invalidateConnection(connectionId: string): Promise<void> {
    await this.invalidate((lease) => lease.scope.connectionId === connectionId, 'detached')
  }

  /** Result TTL expiry: close and release only the sources belonging to those result ids. */
  async invalidateResults(ids: readonly ResultId[], state: 'expired' | 'closed' = 'expired'): Promise<void> {
    const wanted = new Set(ids)
    const affected = [...this.#sources.values()].filter((source) => wanted.has(source.resultId))
    await Promise.allSettled(affected.map((source) => this.#finish(source, state, 'released')))
  }

  async sweep(now = this.#now()): Promise<void> {
    const idleMs = this.#config().results.sourceIdleMs
    for (const source of [...this.#sources.values()]) {
      if (!source.inFlight && now - source.lastActivityAt >= idleMs) await this.#finish(source, 'closed', 'released')
    }
  }

  async shutdown(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    const all = [...this.#sources.values()]
    await Promise.allSettled(all.map((source) => this.#finish(source, 'closed', 'destroyed')))
  }
}
