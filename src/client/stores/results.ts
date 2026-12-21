/**
 * Results mirror (design §12): fed by the run event stream, paged from the Host's bounded result store,
 * and since M4 round 14 (续取) continued from the result's source — 「下一页」 appends one batch,
 * 「查看全部」 drains the source in batches, both bounded by the Host's budget. Empty after a refresh; an
 * expired result surfaces as `database/result-expired` on the next page read, a closed source as
 * `database/result-source-closed` on the next fetch.
 */
import type {
  ErrorInfo, ResultColumn, ResultContinuation, ResultRow, RunEvent, RunRequest, RunState, RunStatus, StatementReport, TruncationReason, WorkbenchExplainRequest, WorkbenchExplainResult,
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
  /** The result's source still has rows (M4 round 14): 「下一页」 and 「查看全部」 are offered. */
  readonly hasMore: boolean
  /** How the source continues: a server cursor, or an offset re-query whose order is only as stable as the SQL's ORDER BY. */
  readonly continuation?: ResultContinuation
  /** 「查看全部」 is running: rows keep arriving, the status line counts them. */
  readonly fetchingAll: boolean
  /** Why the source could not be continued (closed after idling, expired); shown until the next run. */
  readonly sourceNotice: ErrorInfo | null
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
  /**
   * 「下一页」 (M4 round 14): one batch from the result's source, appended to the tab; a tab whose
   * source is gone only reads what the Host still holds.
   */
  fetchNext(key: string): Promise<void>
  /**
   * 「查看全部」: batches until the source ends or the budget is hit, then everything the Host holds.
   * `signal` stops the asking; the source stays usable for the next fetch.
   */
  fetchAll(key: string, signal?: AbortSignal): Promise<ResultTab>
  /** Reads everything the Host holds for a tab without asking its source (a sort or filter wants the buffered rows). */
  drain(key: string): Promise<ResultTab>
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
/** The codes that mean "this result cannot be continued any more" rather than a failure to show in red. */
const SOURCE_GONE: ReadonlySet<string> = new Set(['database/result-source-closed', 'database/result-expired'])

function dataTab(tab: Pick<ResultTab, 'key' | 'runId' | 'resultId' | 'statementIndex' | 'title' | 'ordinal' | 'columns'>): ResultTab {
  return {
    kind: 'data', ...tab, rows: [], nextCursor: null, bufferedRows: 0, truncated: false, loadingMore: false, error: null,
    hasMore: false, fetchingAll: false, sourceNotice: null, view: EMPTY_VIEW,
  }
}

export function createResultsStore(api: DatabaseApi): ResultsStore {
  const store = createStore<ResultsState>({ runs: {}, tabs: [], activeKey: null, running: false, error: null, notice: null })
  let active: { controller: AbortController; runId: string | null } | null = null
  /** Counts EXPLAIN tabs only, so a response that lands after a newer EXPLAIN replaced its tab updates nothing. */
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
  /** Tells the Host the tabs are gone, so their sources and rows go and a held connection is returned. */
  const release = (tabs: readonly ResultTab[]): void => {
    const runIds = new Set(tabs.filter((tab) => tab.runId !== '').map((tab) => tab.runId))
    for (const runId of runIds) void api.releaseResults(runId).catch(() => undefined)
  }
  /** A failed continuation: a gone source is a notice (the rows stay), anything else an error on the tab. */
  const sourceFailed = (key: string, error: unknown): void => {
    const info = toErrorInfo(error)
    withTab(key, (t) => ({ ...t, loadingMore: false, ...(SOURCE_GONE.has(info.code) ? { hasMore: false, sourceNotice: info } : { error: info }) }))
  }
  /**
   * Reads pages until the tab holds everything the Host holds — the rows past `nextCursor` and the ones
   * a fetch added behind the cursor's back —; stops on an error (shown on the tab) or when a page
   * brought nothing.
   */
  const drainPages = async (key: string): Promise<void> => {
    for (;;) {
      const tab = store.getSnapshot().tabs.find((t) => t.key === key)
      if (tab === undefined || tab.loadingMore || tab.error !== null) return
      if (tab.nextCursor === null && tab.rows.length >= tab.bufferedRows) return
      const before = tab.rows.length
      await self.loadMore(key)
      const after = store.getSnapshot().tabs.find((t) => t.key === key)
      if (after === undefined || after.rows.length === before) return
    }
  }
  const progress = (t: ResultTab, event: { readonly bufferedRows: number; readonly hasMore: boolean; readonly truncated: boolean; readonly truncationReason?: TruncationReason }): ResultTab => ({
    ...t, bufferedRows: event.bufferedRows, hasMore: event.hasMore, truncated: event.truncated,
    ...(event.truncationReason === undefined ? {} : { truncationReason: event.truncationReason }),
  })

  const self: ResultsStore = {
    ...store,
    reportError(error) { store.update((s) => ({ ...s, error })) },
    reportNotice(text) { store.update((s) => ({ ...s, notice: text })) },
    apply(event) {
      switch (event.type) {
        case 'run/started': {
          // One run owns the result area (user decision 2026-12-21, the DBeaver / DataGrip convention): a run
          // that has started replaces the previous run's tabs and run record, so one statement keeps one tab
          // across executions and only a script with several result sets shows several. Plan tabs are the
          // EXPLAIN's own channel and stay. A refusal before `run/started` (no connection, a split error) never
          // reaches this case, so the previous results survive it.
          const kept = store.getSnapshot().tabs.filter((tab) => tab.runId === '')
          release(store.getSnapshot().tabs.filter((tab) => tab.runId !== ''))
          const run: RunView = { runId: event.runId, connectionId: event.connectionId, state: 'running', statements: [], status: null, error: null }
          store.update((s) => ({
            ...s, running: true, tabs: kept, activeKey: kept.some((tab) => tab.key === s.activeKey) ? s.activeKey : null,
            runs: { [event.runId]: run },
          }))
          return
        }
        case 'statement/started':
          withRun(event.runId, (run) => ({ ...run, statements: upsert(run.statements, { index: event.index, rawSql: '', categories: [], status: 'running' }) }))
          return
        case 'result/created': {
          // Numbered from 1 within the run: the nth result set of this script, whatever earlier runs showed.
          const ordinal = store.getSnapshot().tabs.filter((tab) => tab.runId === event.runId).length + 1
          const tab = dataTab({
            key: `${event.runId}:${event.resultId}`, runId: event.runId, resultId: event.resultId, statementIndex: event.statementIndex,
            title: `结果 ${ordinal}`, ordinal, columns: event.columns,
          })
          store.update((s) => ({ ...s, tabs: [...s.tabs.filter((t) => t.key !== tab.key), tab], activeKey: tab.key }))
          return
        }
        case 'statement/completed': {
          withRun(event.runId, (run) => ({ ...run, statements: upsert(run.statements, { index: event.index, rawSql: '', categories: [], status: 'done', affectedRows: event.affectedRows, durationMs: event.durationMs, resultId: event.resultId, rows: event.rows, truncated: event.truncated, hasMore: event.hasMore, continuation: event.continuation }) }))
          // The source stayed open for this result (续取): the tab offers the next batch from here on.
          if (event.resultId !== undefined) {
            withTab(`${event.runId}:${event.resultId}`, (tab) => ({ ...tab, hasMore: event.hasMore === true, ...(event.continuation === undefined ? {} : { continuation: event.continuation }) }))
          }
          return
        }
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
          // A run whose statements return no result set (DML, DDL, CALL, SET…) or whose first statement fails
          // never raised `result/created`; the panel, the status bar and the history all anchor on tabs, so
          // without one the outcome was invisible and the bar only flashed `running`. Give it a messages-only
          // tab: no columns, so the view registry offers nothing but 「消息」 for it.
          if (status.statements.length > 0 && !store.getSnapshot().tabs.some((tab) => tab.runId === event.runId)) {
            const messages = dataTab({ key: `${event.runId}:messages`, runId: event.runId, resultId: '', statementIndex: 0, title: '结果 1', ordinal: 1, columns: [] })
            store.update((s) => ({ ...s, tabs: [...s.tabs, messages], activeKey: messages.key }))
          }
          // Pull the first page of every result the run produced (bounded, already buffered on the Host).
          for (const tab of store.getSnapshot().tabs.filter((t) => t.runId === event.runId && t.columns.length > 0 && t.rows.length === 0)) {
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
      // The plan tab is the EXPLAIN's own channel: a new EXPLAIN replaces the previous plan, never the run's
      // result tabs (DBeaver keeps both side by side as well).
      planCounter += 1
      const key = `plan:${planCounter}`
      const draft: ResultTab = { ...dataTab({ key, runId: '', resultId: '', statementIndex: 0, title: 'EXPLAIN', ordinal: 1, columns: [] }), kind: 'plan', loadingMore: true }
      store.update((s) => ({ ...s, tabs: [...s.tabs.filter((tab) => tab.kind !== 'plan'), draft], activeKey: key, error: null }))
      try {
        const plan = await unwrap(api.explain(req))
        withTab(key, (tab) => ({ ...tab, title: `EXPLAIN · ${plan.durationMs} ms`, plan, loadingMore: false }))
      } catch (error) {
        withTab(key, (tab) => ({ ...tab, loadingMore: false, error: toErrorInfo(error) }))
      }
    },

    async fetchNext(key) {
      const tab = store.getSnapshot().tabs.find((t) => t.key === key)
      if (tab === undefined || tab.loadingMore || tab.fetchingAll) return
      if (!tab.hasMore) { await this.drain(key); return }
      withTab(key, (t) => ({ ...t, loadingMore: true, error: null, sourceNotice: null }))
      try {
        // Every declared parameter is a position on the wire (the Gateway refuses a short argument list):
        // `count` undefined = the Host's 每次取回 (M4 round 14, user report 2026-12-21).
        const append = await unwrap(api.resultFetchMore(tab.runId, tab.resultId, undefined))
        withTab(key, (t) => progress(t, append))
      } catch (error) {
        sourceFailed(key, error)
      }
      withTab(key, (t) => ({ ...t, loadingMore: false }))
      await drainPages(key)
    },

    async fetchAll(key, signal = new AbortController().signal) {
      const tab = store.getSnapshot().tabs.find((t) => t.key === key)
      if (tab === undefined) throw new Error(`no result tab ${key}`)
      if (tab.fetchingAll) return tab
      if (tab.hasMore) {
        withTab(key, (t) => ({ ...t, fetchingAll: true, error: null, sourceNotice: null }))
        try {
          for await (const event of api.fetchResults(tab.runId, tab.resultId, signal)) {
            withTab(key, (t) => progress(t, event))
            // The grid grows while the fetch runs: read what arrived after every batch.
            await drainPages(key)
          }
        } catch (error) {
          sourceFailed(key, error)
        } finally {
          withTab(key, (t) => ({ ...t, fetchingAll: false }))
        }
      }
      return this.drain(key)
    },

    async drain(key) {
      await drainPages(key)
      return store.getSnapshot().tabs.find((t) => t.key === key)!
    },

    setView(key, update) {
      withTab(key, (tab) => ({ ...tab, view: update(tab.view) }))
    },

    async cancel() {
      if (active?.runId === undefined || active.runId === null) return
      await api.cancel(active.runId).catch(() => undefined)
    },

    closeTab(key) {
      const tab = store.getSnapshot().tabs.find((t) => t.key === key)
      if (tab !== undefined && tab.runId !== '') {
        const rest = store.getSnapshot().tabs.filter((t) => t.runId === tab.runId && t.key !== key)
        // The last tab of a run takes the run with it (its held connection goes back); one of several only its result.
        void (rest.length === 0 ? api.releaseResults(tab.runId) : tab.resultId === '' ? Promise.resolve({ ok: true }) : api.releaseResult(tab.runId, tab.resultId)).catch(() => undefined)
      }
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
      // Where to read from: past the last page read, else from where the tab's rows end (a fetch added
      // rows behind a null cursor), else — an empty tab — the first page (no cursor).
      const cursor = tab.nextCursor ?? (tab.rows.length > 0 ? String(tab.rows.length) : null)
      withTab(key, (t) => ({ ...t, loadingMore: true, error: null }))
      try {
        const page = await unwrap(api.resultPage(tab.runId, tab.resultId, cursor, PAGE))
        withTab(key, (t) => ({
          ...t, rows: cursor === null && t.rows.length === 0 ? page.rows : [...t.rows, ...page.rows], nextCursor: page.nextCursor,
          bufferedRows: page.bufferedRows, truncated: page.truncated, hasMore: page.hasMore, loadingMore: false,
          ...(page.truncationReason === undefined ? {} : { truncationReason: page.truncationReason }),
        }))
      } catch (error) {
        sourceFailed(key, error)
      }
    },

    clear() {
      release(store.getSnapshot().tabs.filter((tab) => tab.runId !== ''))
      store.set({ runs: {}, tabs: [], activeKey: null, running: false, error: null, notice: null })
    },
  }
  return self
}

function upsert(reports: readonly StatementReport[], patch: Partial<StatementReport> & { index: number }): readonly StatementReport[] {
  const next = [...reports]
  const current = next.find((report) => report.index === patch.index)
  next[patch.index] = { rawSql: '', categories: [], status: 'pending', ...(current ?? {}), ...patch }
  return next
}
