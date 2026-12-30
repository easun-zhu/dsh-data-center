/**
 * Result pages by Host result id. Every page write carries the `runId` that owned the result when
 * the request was made: once a tab starts a new run (or closes / clears), the previous run's results
 * are released and a late page for them is dropped instead of haunting the new run. Releasing a
 * result (single or whole run) also evicts its local grid view. Server messages raised while a
 * continuation page was fetched stay on that result view (`diagnostics`): the result tab shows them
 * inline, where they happened.
 */
import type { ResultPage } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import { resultIdOf, runIdOf } from '../ids.ts'
import type { DatabaseApi } from '../generated-api.ts'
import { mergeDiagnostics } from '../workbench/statement-facts.ts'
import { gridViewCache } from '../workbench/grid-views.ts'
import type { ResultView } from '../workbench/view-model.ts'
import { createStateStore, withKey, withoutKey, withoutKeys, type StateStore } from './store.ts'

export interface ResultStoreState {
  readonly results: Readonly<Record<string, ResultView>>
  readonly fetching: Readonly<Record<string, boolean>>
  /** Result ids per run in registration order; `resultsOfRun` orders them by statement index. */
  readonly byRun: Readonly<Record<string, readonly string[]>>
}

export interface ResultStoreDependencies {
  readonly api: Pick<DatabaseApi, 'resultPage' | 'fetchMore' | 'releaseResult' | 'releaseRunResults'>
  /** Configured page size (`preferences.results.fetchSize`); undefined falls back to the Host default. */
  readonly fetchSize: () => number | undefined
}

export interface LoadRunOutcome { readonly error?: UiError }

export interface ResultStore {
  readonly store: StateStore<ResultStoreState>
  /** Records that `resultId` belongs to `runId` (before its first page arrives). */
  register(runId: string, resultId: string): void
  /** First page of every result of a run, in order; the first failure is reported, the rest still load. */
  loadRun(runId: string, resultIds: readonly string[]): Promise<LoadRunOutcome>
  fetchMore(runId: string, resultId: string): Promise<void>
  fetchAll(runId: string, resultId: string): Promise<void>
  releaseResult(runId: string, resultId: string): Promise<void>
  /** Releases every result of the run on the Host, drops the pages and evicts their grid views. */
  releaseRun(runId: string): void
  resultOf(resultId: string): ResultView | undefined
  resultsOfRun(runId: string | undefined): readonly ResultView[]
  isFetching(resultId: string): boolean
}

const INITIAL: ResultStoreState = { results: {}, fetching: {}, byRun: {} }
const FETCH_ALL_MAX_PAGES = 10_000
const DEFAULT_PAGE = 200

export function createResultStore(deps: ResultStoreDependencies): ResultStore {
  const state = createStateStore<ResultStoreState>(INITIAL)
  const owns = (runId: string, resultId: string): boolean => state.get().byRun[runId]?.includes(resultId) === true

  /** Pages from a run that no longer owns the result (re-run, clear, close) are dropped here. */
  const applyPage = (runId: string, resultId: string, page: ResultPage, append: boolean, allowNew = false): boolean => {
    let applied = false
    state.update((current) => {
      const known = current.byRun[runId] ?? []
      // A sibling page can carry a result dynamically revealed by continuation.next() after the
      // run snapshot was built. It is accepted only when the Host stamped it with this run id.
      if (!known.includes(resultId) && !(allowNew && page.result.runId === runId)) return current
      const existing = current.results[resultId]
      const rows = !append || existing === undefined ? page.rows
        : page.offset >= existing.rows.length ? [...existing.rows, ...page.rows]
          : [...existing.rows.slice(0, page.offset), ...page.rows]
      // The same Host event can arrive on several pages (a sibling page replays the statement's
      // messages); the view keeps it once and a re-applied page leaves the view as it is.
      const diagnostics = mergeDiagnostics(existing?.diagnostics, page.diagnostics)
      const next: ResultView = { info: page.result, rows, ...(diagnostics === undefined || diagnostics.length === 0 ? {} : { diagnostics }) }
      if (existing !== undefined && existing.info === next.info && existing.rows === next.rows && existing.diagnostics === next.diagnostics) return current
      applied = true
      return {
        ...current,
        byRun: known.includes(resultId) ? current.byRun : { ...current.byRun, [runId]: [...known, resultId] },
        results: { ...current.results, [resultId]: next },
      }
    })
    return applied
  }

  const setFetching = (resultId: string, fetching: boolean): void => {
    state.update((current) => {
      if ((current.fetching[resultId] === true) === fetching) return current
      return { ...current, fetching: fetching ? { ...current.fetching, [resultId]: true } : withoutKey(current.fetching, resultId) }
    })
  }

  const fetchPage = async (runId: string, resultId: string, offset: number, limit: number, append: boolean): Promise<void> => {
    if (!owns(runId, resultId)) return
    const page = await deps.api.resultPage({ resultId: resultIdOf(resultId), offset, limit })
    applyPage(runId, resultId, page, append)
  }

  /** Returns false when the source did not advance, so batched callers stop instead of retrying a terminal failure. */
  const fetchMoreOnce = async (runId: string, resultId: string): Promise<boolean> => {
    if (!owns(runId, resultId) || state.get().fetching[resultId] === true) return false
    setFetching(resultId, true)
    try {
      const count = deps.fetchSize()
      const { related, ...page } = await deps.api.fetchMore({ resultId: resultIdOf(resultId), ...(count === undefined ? {} : { count }) })
      applyPage(runId, resultId, page, true)
      for (const sibling of related ?? []) applyPage(runId, sibling.result.resultId, sibling, true, true)
      return true
    } catch (cause) {
      const error = toUiError(cause)
      state.update((current) => {
        const existing = current.results[resultId]
        return existing === undefined || !current.byRun[runId]?.includes(resultId)
          ? current
          : { ...current, results: { ...current.results, [resultId]: { ...existing, error: existing.error ?? error } } }
      })
      return false
    } finally {
      setFetching(resultId, false)
    }
  }

  const fetchMore = async (runId: string, resultId: string): Promise<void> => { await fetchMoreOnce(runId, resultId) }

  const fetchAll = async (runId: string, resultId: string): Promise<void> => {
    for (let pageNumber = 0; pageNumber < FETCH_ALL_MAX_PAGES; pageNumber += 1) {
      const info = state.get().results[resultId]?.info
      if (info === undefined || !info.hasMore || info.sourceClosed || !owns(runId, resultId)) return
      if (!(await fetchMoreOnce(runId, resultId))) return
    }
  }

  const forget = (resultIds: readonly string[]): void => {
    for (const resultId of resultIds) gridViewCache.delete(resultId)
    state.update((current) => ({ ...current, results: withoutKeys(current.results, (key) => resultIds.includes(key)), fetching: withoutKeys(current.fetching, (key) => resultIds.includes(key)) }))
  }

  return {
    store: state,
    register: (runId, resultId) => {
      state.update((current) => {
        const existing = current.byRun[runId] ?? []
        return existing.includes(resultId) ? current : { ...current, byRun: { ...current.byRun, [runId]: [...existing, resultId] } }
      })
    },
    loadRun: async (runId, resultIds) => {
      state.update((current) => ({ ...current, byRun: withKey(current.byRun, runId, resultIds) }))
      let error: UiError | undefined
      const size = deps.fetchSize()
      for (const resultId of resultIds) {
        try { await fetchPage(runId, resultId, 0, Math.max(100, size ?? DEFAULT_PAGE), false) }
        catch (cause) { error ??= toUiError(cause) }
      }
      return error === undefined ? {} : { error }
    },
    fetchMore,
    fetchAll,
    releaseResult: async (runId, resultId) => {
      await deps.api.releaseResult({ resultId: resultIdOf(resultId) })
      forget([resultId])
      state.update((current) => ({ ...current, byRun: withKey(current.byRun, runId, (current.byRun[runId] ?? []).filter((id) => id !== resultId)) }))
    },
    releaseRun: (runId) => {
      const ids = state.get().byRun[runId] ?? []
      forget(ids)
      state.update((current) => ({ ...current, byRun: withoutKey(current.byRun, runId) }))
      void deps.api.releaseRunResults(runIdOf(runId)).catch(() => undefined)
    },
    resultOf: (resultId) => state.get().results[resultId],
    resultsOfRun: (runId) => {
      const current = state.get()
      return runId === undefined ? [] : (current.byRun[runId] ?? []).map((id) => current.results[id]).filter((result): result is ResultView => result !== undefined)
        .sort((left, right) => left.info.statementIndex - right.info.statementIndex || left.info.resultIndex - right.info.resultIndex)
    },
    isFetching: (resultId) => state.get().fetching[resultId] === true,
  }
}
