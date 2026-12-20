/**
 * Results mirror (design §12): fed by the run event stream, paged from the Host's bounded result store.
 * Empty after a refresh; an expired result surfaces as `database/result-expired` on the next page read.
 */
import type {
  ErrorInfo, ResultColumn, ResultRow, RunEvent, RunRequest, RunState, RunStatus, StatementReport, TruncationReason, WorkbenchExplainRequest, WorkbenchExplainResult,
} from '../../shared/index.ts'
import { unwrap, type DatabaseApi } from '../remote/index.ts'
import { EMPTY_VIEW, type GridView } from '../grid/index.ts'
import { toErrorInfo } from './connections.ts'
import { createStore, type Store } from './snapshot.ts'

export interface ResultTab {
  readonly key: string
  /** `data` tabs page a result set; a `plan` tab (M3 计划树) holds one EXPLAIN outcome. */
  readonly kind: 'data' | 'plan'
  readonly runId: string
  readonly resultId: string
  readonly statementIndex: number
  readonly title: string
  /** 1-based position among the data tabs (the UI words 「结果 n」 itself, review P1-17). */
  readonly ordinal: number
  readonly columns: readonly ResultColumn[]
  readonly rows: readonly ResultRow[]
  readonly nextCursor: string | null
  readonly bufferedRows: number
  readonly truncated: boolean
  readonly truncationReason?: TruncationReason
  readonly loadingMore: boolean
  readonly error: ErrorInfo | null
  /** The plan for a `plan` tab; absent for `data`. */
  readonly plan?: WorkbenchExplainResult
  /** Sort / filters / hidden columns / widths of the data grid (M4 round 3, D25): memory only, gone with the tab. */
  readonly view: GridView
}

export interface RunView {
  readonly runId: string
  readonly connectionId: string
  readonly state: RunState | 'starting'
  readonly statements: readonly StatementReport[]
  readonly status: RunStatus | null
  readonly error: ErrorInfo | null
}

export interface ResultsState {
  readonly runs: Readonly<Record<string, RunView>>
  readonly tabs: readonly ResultTab[]
  readonly activeKey: string | null
  readonly running: boolean
  readonly error: ErrorInfo | null
  /** An informational line over the results (M4 round 10: a stopped SQLite :memory: run lost its data); cleared by the next run or 清除. */
  readonly notice: string | null
}

export interface ResultsStore extends Store<ResultsState> {
  startRun(req: RunRequest): Promise<void>
  /** The toolbar's EXPLAIN (M3 计划树): a plan tab with the compact tree and the server's plan text. */
  startExplain(req: WorkbenchExplainRequest): Promise<void>
  /** Loads every page the Host still holds for a tab (an export wants the whole bounded result). */
  fetchAll(key: string): Promise<ResultTab>
  /** Changes a data tab's grid view (sort, filters, hidden columns, widths); a no-op for a missing tab. */
  setView(key: string, update: (view: GridView) => GridView): void
  /** Shows a failure that happened before a run could start (e.g. the connection could not be opened). */
  reportError(error: ErrorInfo): void
  reportNotice(text: string): void
  cancel(): Promise<void>
  closeTab(key: string): void
  setActive(key: string): void
  loadMore(key: string): Promise<void>
  clear(): void
  apply(event: RunEvent): void
}

const PAGE = 500

export function createResultsStore(api: DatabaseApi): ResultsStore {
  const store = createStore<ResultsState>({ runs: {}, tabs: [], activeKey: null, running: false, error: null, notice: null })
  let active: { controller: AbortController; runId: string | null } | null = null
  let tabCounter = 0
  let planCounter = 0

  const withRun = (runId: string, fn: (run: RunView) => RunView): void => {
    store.update((s) => {
      const run = s.runs[runId]
      if (run === undefined) return s
      return { ...s, runs: { ...s.runs, [runId]: fn(run) } }
    })
  }
  const withTab = (key: string, fn: (tab: ResultTab) => ResultTab): void => {
    store.update((s) => ({ ...s, tabs: s.tabs.map((tab) => tab.key === key ? fn(tab) : tab) }))
  }

  return {
    ...store,
    reportError(error) { store.update((s) => ({ ...s, error })) },
    reportNotice(text) { store.update((s) => ({ ...s, notice: text })) },
    apply(event) {
      switch (event.type) {
        case 'run/started':
          store.update((s) => ({
            ...s, running: true,
            runs: { ...s.runs, [event.runId]: { runId: event.runId, connectionId: event.connectionId, state: 'running', statements: [], status: null, error: null } },
          }))
          return
        case 'statement/started':
          withRun(event.runId, (run) => ({ ...run, statements: upsert(run.statements, { index: event.index, rawSql: '', categories: [], status: 'running' }) }))
          return
        case 'result/created': {
          tabCounter += 1
          const tab: ResultTab = {
            key: `${event.runId}:${event.resultId}`, kind: 'data', runId: event.runId, resultId: event.resultId, statementIndex: event.statementIndex,
            title: `结果 ${tabCounter}`, ordinal: tabCounter, columns: event.columns, rows: [], nextCursor: null, bufferedRows: 0, truncated: false, loadingMore: false, error: null, view: EMPTY_VIEW,
          }
          store.update((s) => ({ ...s, tabs: [...s.tabs.filter((t) => t.key !== tab.key), tab], activeKey: tab.key }))
          return
        }
        case 'statement/completed':
          withRun(event.runId, (run) => ({ ...run, statements: upsert(run.statements, { index: event.index, rawSql: '', categories: [], status: 'done', affectedRows: event.affectedRows, durationMs: event.durationMs, resultId: event.resultId, rows: event.rows, truncated: event.truncated }) }))
          return
        case 'statement/failed':
          withRun(event.runId, (run) => ({ ...run, statements: upsert(run.statements, { index: event.index, rawSql: '', categories: [], status: 'error', error: event.error }), error: event.error }))
          return
        case 'run/completed':
        case 'run/cancelled':
        case 'run/failed': {
          const status = event.status
          store.update((s) => ({
            ...s, running: false,
            runs: { ...s.runs, [event.runId]: { runId: event.runId, connectionId: status.connectionId, state: status.state, statements: status.statements, status, error: status.error ?? null } },
          }))
          // Pull the first page of every result the run produced (bounded, already buffered on the Host).
          for (const tab of store.getSnapshot().tabs.filter((t) => t.runId === event.runId && t.rows.length === 0)) {
            void this.loadMore(tab.key)
          }
        }
      }
    },

    async startRun(req) {
      if (active !== null) return
      const controller = new AbortController()
      active = { controller, runId: null }
      store.update((s) => ({ ...s, running: true, error: null, notice: null }))
      try {
        for await (const event of api.run(req, controller.signal)) {
          if (event.type === 'run/started' && active !== null) active.runId = event.runId
          this.apply(event)
        }
      } catch (error) {
        store.update((s) => ({ ...s, running: false, error: toErrorInfo(error) }))
      } finally {
        active = null
        store.update((s) => ({ ...s, running: false }))
      }
    },

    async startExplain(req) {
      planCounter += 1
      const key = `plan:${planCounter}`
      const draft: ResultTab = {
        key, kind: 'plan', runId: '', resultId: '', statementIndex: 0, title: `EXPLAIN ${planCounter}`, ordinal: planCounter, columns: [], rows: [], nextCursor: null,
        bufferedRows: 0, truncated: false, loadingMore: true, error: null, view: EMPTY_VIEW,
      }
      store.update((s) => ({ ...s, tabs: [...s.tabs, draft], activeKey: key, error: null }))
      try {
        const plan = await unwrap(api.explain(req))
        withTab(key, (tab) => ({ ...tab, title: `EXPLAIN · ${plan.durationMs} ms`, plan, loadingMore: false }))
      } catch (error) {
        withTab(key, (tab) => ({ ...tab, loadingMore: false, error: toErrorInfo(error) }))
      }
    },

    async fetchAll(key) {
      let tab = store.getSnapshot().tabs.find((t) => t.key === key)
      while (tab !== undefined && tab.nextCursor !== null && !tab.loadingMore && tab.error === null) {
        await this.loadMore(key)
        tab = store.getSnapshot().tabs.find((t) => t.key === key)
      }
      return tab!
    },

    setView(key, update) {
      withTab(key, (tab) => ({ ...tab, view: update(tab.view) }))
    },

    async cancel() {
      if (active?.runId === undefined || active.runId === null) return
      await api.cancel(active.runId).catch(() => undefined)
    },

    closeTab(key) {
      store.update((s) => {
        const tabs = s.tabs.filter((tab) => tab.key !== key)
        const activeKey = s.activeKey === key ? tabs[tabs.length - 1]?.key ?? null : s.activeKey
        return { ...s, tabs, activeKey }
      })
    },

    setActive(key) {
      store.update((s) => ({ ...s, activeKey: key }))
    },

    async loadMore(key) {
      const tab = store.getSnapshot().tabs.find((t) => t.key === key)
      if (tab === undefined || tab.loadingMore) return
      withTab(key, (t) => ({ ...t, loadingMore: true, error: null }))
      try {
        const page = await unwrap(api.resultPage(tab.runId, tab.resultId, tab.nextCursor, PAGE))
        withTab(key, (t) => ({ ...t, rows: page.nextCursor === null && t.rows.length === 0 ? page.rows : [...t.rows, ...page.rows], nextCursor: page.nextCursor, bufferedRows: page.bufferedRows, truncated: page.truncated, loadingMore: false }))
      } catch (error) {
        withTab(key, (t) => ({ ...t, loadingMore: false, error: toErrorInfo(error) }))
      }
    },

    clear() {
      store.set({ runs: {}, tabs: [], activeKey: null, running: false, error: null, notice: null })
    },
  }
}

function upsert(reports: readonly StatementReport[], patch: Partial<StatementReport> & { index: number }): readonly StatementReport[] {
  const next = [...reports]
  const current = next.find((report) => report.index === patch.index)
  next[patch.index] = { rawSql: '', categories: [], status: 'pending', ...(current ?? {}), ...patch }
  return next
}
