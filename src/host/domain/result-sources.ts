/**
 * Result sources (M4 round 14, 续取): the cursors a run left open, each on the connection it lives on.
 *
 * A run's dedicated connection normally goes back when the run ends. A result whose source was cut
 * (the first batch proved "more") keeps that connection until its source closes: the runner hands the
 * release function over (`hold`) instead of calling it, and this registry calls it once the last source
 * of the run is gone — closed by the client (`release`), by the idle sweep, or because a fetch reached
 * the end or the store's budget. Nothing else runs on a held connection while a source is open.
 *
 * Every fetch goes through the bounded store (`append`), so a continuation can never grow memory past
 * the result's budget; a batch the store cuts ends the source where it stands.
 */
import {
  DomainError,
  type ResultAppend, type ResultContinuation, type ResultFetchEvent, type ResultId, type ResultRow, type RunId, type TruncationReason,
} from '../../shared/index.ts'
import type { ResultCursor } from '../ports/index.ts'
import type { ResultStore } from './result-store.ts'
import type { ConnectionCompletion, ReleaseOutcome } from './tx-leases.ts'

export type ReleaseConnection = (completion: ConnectionCompletion) => Promise<ReleaseOutcome>

export interface ResultSourceRegistration {
  readonly runId: RunId
  readonly resultId: ResultId
  readonly statementIndex: number
  readonly cursor: ResultCursor
}

interface Source {
  readonly runId: RunId
  readonly resultId: ResultId
  readonly statementIndex: number
  readonly cursor: ResultCursor
  /** The connection hand-off this source belongs to; set once the runner held the run, absent before and after. */
  holder: HeldRun | undefined
  /** False while a fetch can still bring rows; a spent or closed source answers `hasMore: false`. */
  open: boolean
  lastActivityAt: number
}

interface HeldRun {
  readonly runId: RunId
  readonly sources: Set<Source>
  release: ReleaseConnection | undefined
  releasing: Promise<void> | undefined
}

export interface ResultSourcesOptions {
  readonly results: ResultStore
  readonly now?: () => number
  /** How long a source may sit unused before the sweep closes it (default 5 minutes, like a tx lease). */
  readonly idleMs?: number
}

function sourceClosed(): DomainError {
  return new DomainError('database/result-source-closed', 'The result\'s source is closed; run the query again to fetch more rows.', {})
}

export class ResultSources {
  readonly #results: ResultStore
  readonly #runs = new Map<RunId, HeldRun>()
  readonly #sources = new Map<ResultId, Source>()
  readonly #now: () => number
  readonly #idleMs: number

  constructor(deps: ResultSourcesOptions) {
    this.#results = deps.results
    this.#now = deps.now ?? Date.now
    this.#idleMs = deps.idleMs ?? 5 * 60_000
  }

  /** A cut result's cursor, registered by the runner as the statement completes. */
  attach(registration: ResultSourceRegistration): void {
    let run = this.#runs.get(registration.runId)
    if (run === undefined) {
      run = { runId: registration.runId, sources: new Set(), release: undefined, releasing: undefined }
      this.#runs.set(registration.runId, run)
    }
    const source: Source = {
      runId: registration.runId, resultId: registration.resultId, statementIndex: registration.statementIndex,
      cursor: registration.cursor, holder: run, open: true, lastActivityAt: this.#now(),
    }
    run.sources.add(source)
    this.#sources.set(registration.resultId, source)
  }

  /** True while a run has at least one open source (the runner then holds the connection). */
  hasOpen(runId: RunId): boolean {
    const run = this.#runs.get(runId)
    return run !== undefined && [...run.sources].some((source) => source.open)
  }

  /**
   * The runner's hand-off: `release` is called once the run's last source is gone. A run without
   * sources (or whose sources were all closed meanwhile) answers false — the runner releases as usual.
   */
  hold(runId: RunId, release: ReleaseConnection): boolean {
    const run = this.#runs.get(runId)
    if (run === undefined || run.sources.size === 0) {
      this.#runs.delete(runId)
      return false
    }
    run.release = release
    return true
  }

  hasMore(resultId: ResultId): boolean {
    return this.#sources.get(resultId)?.open ?? false
  }

  continuation(resultId: ResultId): ResultContinuation | undefined {
    return this.#sources.get(resultId)?.cursor.kind
  }

  /**
   * One batch from the source, accounted into the store: up to `count` rows, never past the result's
   * budget. The source ends where a fetch says "no more" or the store cuts — then it is closed at once.
   */
  async fetchMore(resultId: ResultId, count: number, signal?: AbortSignal): Promise<ResultAppend> {
    if (!Number.isSafeInteger(count) || count < 1) {
      throw new DomainError('database/invalid-request', 'count must be a positive integer.', { field: 'count' })
    }
    const source = this.#sources.get(resultId)
    if (source === undefined || !source.open) {
      // The store still has what was fetched; only the source is gone.
      const description = this.#results.description(resultId)
      return Object.freeze({ appended: 0, bufferedRows: description.bufferedRows, hasMore: false, truncated: description.truncated, ...reasonOf(description) })
    }
    let batch: { readonly rows: readonly ResultRow[]; readonly hasMore: boolean }
    try {
      batch = await source.cursor.fetch(count, signal)
    } catch (error) {
      // A cancelled batch leaves the source usable (the client stopped asking); a broken one does not.
      if ((error as DomainError)?.code === 'database/cancelled') throw error
      await this.#close(source)
      throw error instanceof DomainError ? error : sourceClosed()
    }
    source.lastActivityAt = this.#now()
    const outcome = this.#results.append(resultId, batch.rows)
    if (!batch.hasMore || outcome.truncated) await this.#close(source)
    const description = this.#results.description(resultId)
    return Object.freeze({
      appended: outcome.accepted, bufferedRows: description.bufferedRows, hasMore: source.open, truncated: description.truncated, ...reasonOf(description),
    })
  }

  /** 「查看全部」: batch after batch until the source ends, the budget is hit, or `signal` aborts. */
  async *fetchAll(resultId: ResultId, batch: number, signal?: AbortSignal): AsyncGenerator<ResultFetchEvent> {
    while (true) {
      if (signal?.aborted) return
      const source = this.#sources.get(resultId)
      if (source === undefined || !source.open) return
      const progress = await this.fetchMore(resultId, batch, signal)
      yield Object.freeze({ type: 'result/appended', runId: source.runId, resultId, statementIndex: source.statementIndex, ...progressOf(progress) })
      if (!progress.hasMore || progress.appended === 0) return
    }
  }

  /** Ends the result's source and drops its rows; the run's connection goes back when its last source is gone. */
  async release(resultId: ResultId): Promise<void> {
    const source = this.#sources.get(resultId)
    if (source !== undefined) await this.#close(source)
    this.#results.release(resultId)
  }

  /** Ends every source of a run and drops its rows (the client dropped the run's tabs). */
  async releaseRun(runId: RunId): Promise<void> {
    const run = this.#runs.get(runId)
    if (run !== undefined) {
      for (const source of [...run.sources]) this.#results.release(source.resultId)
      await this.#closeRun(run)
    }
  }

  /** Closes sources unused for `idleMs`; returns how many. */
  async sweepIdle(): Promise<number> {
    const cutoff = this.#now() - this.#idleMs
    let closed = 0
    for (const source of [...this.#sources.values()]) {
      if (source.open && source.lastActivityAt <= cutoff) {
        await this.#close(source)
        closed += 1
      }
    }
    return closed
  }

  /** Plugin shutdown: every source closes; the connections go back rolled back or destroyed by their holders. */
  async closeAll(): Promise<void> {
    for (const source of [...this.#sources.values()]) await this.#close(source)
  }

  /** How many sources are open right now (diagnostics). */
  openCount(): number {
    let count = 0
    for (const source of this.#sources.values()) if (source.open) count += 1
    return count
  }

  async #close(source: Source): Promise<void> {
    if (!source.open) return
    source.open = false
    this.#sources.delete(source.resultId)
    await source.cursor.close().catch(() => undefined)
    const holder = source.holder
    if (holder !== undefined) await this.#settle(holder)
  }

  /** A held run whose open sources are all gone gives its connection back — once, whatever the callers. */
  async #settle(run: HeldRun): Promise<void> {
    if ([...run.sources].some((source) => source.open)) return
    if (run.releasing === undefined) {
      run.releasing = (async () => {
        const release = run.release
        run.release = undefined
        this.#runs.delete(run.runId)
        for (const source of run.sources) source.holder = undefined
        run.sources.clear()
        // The connection is clean: a source closes its cursor (and any block opened for it) before this runs.
        if (release !== undefined) await release('clean').catch(() => undefined)
      })()
    }
    await run.releasing
  }

  async #closeRun(run: HeldRun): Promise<void> {
    for (const source of [...run.sources]) await this.#close(source)
    await run.releasing
  }
}

function reasonOf(description: { readonly truncationReason?: TruncationReason }): { readonly truncationReason?: TruncationReason } {
  return description.truncationReason === undefined ? {} : { truncationReason: description.truncationReason }
}

function progressOf(progress: ResultAppend): Omit<ResultFetchEvent, 'type' | 'runId' | 'resultId' | 'statementIndex'> {
  const { appended: _appended, ...rest } = progress
  return rest
}
