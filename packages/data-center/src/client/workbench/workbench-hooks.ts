/**
 * Late-bound shell integrations that read the store bundle at call time: the shared connection
 * context menu (actions resolve against the mounted stores when the menu opens) and the SQL
 * fence's "open in workbench" runtime (consumes SQL that arrived before the workbench mounted).
 * Also hosts the settings page's diagnostics poller (`useDiagnostics`) and its pure row model
 * (`diagnosticsRows`), kept in a `.ts` module so the model is testable without a JSX transform.
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import type { DiagnosticsView, DriverCatalogView, MetricsSnapshot } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import type { DatabaseApi } from '../generated-api.ts'
import { t } from '../i18n.ts'
import { useStoreState } from '../store/react.ts'
import { createStateStore, Sequence, type StateStore } from '../store/store.ts'
import type { WorkbenchStores } from '../store/workbenchStores.ts'
import { provideConnectionDialogHooks, provideConnectionMenuController, requestConnectionDialog, type ConnectionDialogHooks } from './context-menu.ts'
import { localized } from './helpers.ts'
import { provideWorkbenchRuntime, takePendingWorkbenchSql } from './workbench-runtime.ts'

/** Registers the connection menu actions once per store bundle; every action reads live store state. */
export function useConnectionMenu(stores: WorkbenchStores): void {
  useEffect(() => provideConnectionMenuController({
    actions: (value) => {
      const connection = stores.connections.connectionOf(value.connectionId)
      if (connection === undefined) return []
      const state = stores.connections.store.get()
      const connected = state.sessions[connection.id] !== undefined
      const connecting = state.connecting[connection.id] === true
      return [
        connected
          ? { id: 'disconnect', label: t('断开连接'), run: () => { void stores.connections.disconnect(connection.id) } }
          : { id: 'connect', label: connecting ? t('正在连接…') : t('连接'), disabled: connecting, run: () => { stores.editor.selectConnection(connection.id) } },
        ...(connected ? [{ id: 'refresh', label: t('刷新连接状态'), run: () => { void stores.refreshConnection(connection.id) } }] : []),
        { id: 'open', label: t('打开对象浏览'), run: () => { stores.editor.selectConnection(connection.id); stores.editor.openDetail(connection.id) } },
        { id: 'new-sql', label: t('新建 SQL 标签'), run: () => { stores.editor.selectConnection(connection.id); stores.editor.createTab(connection) } },
        { id: 'edit', label: t('编辑'), run: () => { stores.editor.selectConnection(connection.id); requestConnectionDialog('edit', connection.id) } },
        { id: 'delete', label: t('删除'), danger: true, separatorBefore: true, run: () => requestConnectionDialog('delete', connection.id) },
      ]
    },
  }), [stores])
}

/** Installs the dialog hooks the context menu uses to open the sidebar's edit / delete dialogs. */
export function useConnectionDialogs(hooks: ConnectionDialogHooks): void {
  useEffect(() => provideConnectionDialogHooks(hooks), [hooks.edit, hooks.delete])
}

/** Publishes `openSqlInTab` for the SQL fence and drains SQL that was requested before mounting. */
export function useWorkbenchRuntime(stores: WorkbenchStores): void {
  useEffect(() => {
    const dispose = provideWorkbenchRuntime({ openSqlInTab: (sql) => { stores.editor.openSqlInTab(sql) } })
    const pending = takePendingWorkbenchSql()
    if (pending !== undefined) stores.editor.openSqlInTab(pending)
    return dispose
  }, [stores])
}

/* --------------------------------- diagnostics ---------------------------------
 *
 * The settings page polls `api.diagnostics()` while its "运行状态（诊断）" section is open and the
 * tab is visible. Like the feature stores, the poller owns one immutable snapshot, keeps the last
 * good one across failures, and guards every write with a `Sequence` token so a response that lands
 * after `stop()` (or after a newer poll) is dropped instead of overwriting newer state.
 */

export const DIAGNOSTICS_POLL_MS = 5_000
/** Shortest period `createDiagnosticsPoller` accepts, so a stray 0 cannot spin the Remote. */
const MIN_DIAGNOSTICS_POLL_MS = 250

/** The one Remote method the diagnostics section needs; `DatabaseApi` itself satisfies it. */
export type DiagnosticsApi = Pick<DatabaseApi, 'diagnostics'>

export interface DiagnosticsState {
  /** Latest successful snapshot; kept as-is across failures so the page never blanks out. */
  readonly view: DiagnosticsView | undefined
  readonly error: UiError | undefined
  /** True only while the first fetch or a user-triggered refresh is in flight; the 5 s poll stays silent. */
  readonly loading: boolean
}

export interface DiagnosticsPoller {
  readonly store: StateStore<DiagnosticsState>
  /** Fetches immediately, then every `intervalMs`; starting twice is a no-op. */
  start(): void
  /** Stops the interval and invalidates the in-flight poll so its late response is dropped. */
  stop(): void
  /** One user-triggered fetch; the interval restarts so the next poll is a full period away. */
  refresh(): Promise<void>
  polling(): boolean
}

export function createDiagnosticsPoller(api: DiagnosticsApi, intervalMs = DIAGNOSTICS_POLL_MS): DiagnosticsPoller {
  const period = Math.max(MIN_DIAGNOSTICS_POLL_MS, Math.trunc(intervalMs))
  const store = createStateStore<DiagnosticsState>({ view: undefined, error: undefined, loading: false })
  const sequence = new Sequence()
  let timer: ReturnType<typeof setInterval> | undefined

  const poll = async (userTriggered: boolean): Promise<void> => {
    const token = sequence.begin('poll')
    if (userTriggered || store.get().view === undefined) store.update((current) => (current.loading ? current : { ...current, loading: true }))
    try {
      const view = await api.diagnostics()
      if (!sequence.isCurrent('poll', token)) return
      store.update((current) => ({ ...current, view, error: undefined, loading: false }))
    } catch (cause) {
      if (!sequence.isCurrent('poll', token)) return
      store.update((current) => ({ ...current, error: toUiError(cause), loading: false }))
    }
  }
  const schedule = (): void => {
    timer = setInterval(() => { void poll(false) }, period)
  }
  return {
    store,
    start: () => {
      if (timer !== undefined) return
      void poll(false)
      schedule()
    },
    stop: () => {
      if (timer !== undefined) { clearInterval(timer); timer = undefined }
      sequence.invalidate('poll')
      // The dropped poll never clears the flag itself, so a stop during a refresh must not leave "刷新中…" stuck.
      store.update((current) => (current.loading ? { ...current, loading: false } : current))
    },
    refresh: async () => {
      if (timer !== undefined) { clearInterval(timer); schedule() }
      await poll(true)
    },
    polling: () => timer !== undefined,
  }
}

/** `document.visibilityState` as an external store, so polling pauses while the tab is hidden. */
function usePageVisible(): boolean {
  const subscribe = useCallback((listener: () => void) => {
    document.addEventListener('visibilitychange', listener)
    return () => { document.removeEventListener('visibilitychange', listener) }
  }, [])
  return useSyncExternalStore(subscribe, () => document.visibilityState === 'visible', () => true)
}

const NO_DIAGNOSTICS = createStateStore<DiagnosticsState>({ view: undefined, error: undefined, loading: false })

export interface DiagnosticsFeed {
  readonly view: DiagnosticsView | undefined
  readonly error: UiError | undefined
  readonly loading: boolean
  readonly refresh: () => void
}

/**
 * Polls `api.diagnostics()` every `intervalMs` while `enabled` and the tab is visible; the last
 * snapshot stays available while paused. `api` must be a stable object (as `createDatabaseApi`
 * returns): a new identity recreates the poller and restarts the poll. Without an `api` nothing is
 * fetched and the empty feed is returned.
 */
export function useDiagnostics(api: DiagnosticsApi | undefined, enabled: boolean, intervalMs = DIAGNOSTICS_POLL_MS): DiagnosticsFeed {
  const poller = useMemo(() => (api === undefined ? undefined : createDiagnosticsPoller(api, intervalMs)), [api, intervalMs])
  const visible = usePageVisible()
  const active = poller !== undefined && enabled && visible
  useEffect(() => {
    if (poller === undefined || !active) return
    poller.start()
    return () => poller.stop()
  }, [poller, active])
  const state = useStoreState(poller?.store ?? NO_DIAGNOSTICS)
  const refresh = useCallback((): void => { void poller?.refresh() }, [poller])
  return { view: state.view, error: state.error, loading: state.loading, refresh }
}

/*------------------------------ diagnostics row model ------------------------------ */

export interface DiagnosticsRow {
  /** Stable row key: the wire field name where one exists. */
  readonly key: string
  /** First-column heading (会话 / 运行 / 资源 / 计数器). */
  readonly group: string
  readonly label: string
  /** Display value; numbers stay plain digits so the model is deterministic and copyable. */
  readonly value: string
}

export interface GenerationRow {
  readonly id: string
  readonly connectionId: string
  readonly state: string
  readonly leases: number
}

export interface DriverRow {
  readonly id: string
  readonly version: string
  /** Localised pack label (zh first), or the id when the pack has none. */
  readonly label: string
  /** Product labels (falling back to product ids) joined with '、'. */
  readonly products: string
}

/** Row model of the "运行状态（诊断）" section; the view only maps these to table cells. */
export interface DiagnosticsRows {
  /** `metrics.at`: when the Host took the snapshot. */
  readonly sampledAt: number
  /** Gauges in display order: 会话 → 运行 → 资源. */
  readonly metrics: readonly DiagnosticsRow[]
  /** Live connection generations in Host order. */
  readonly generations: readonly GenerationRow[]
  /** `metrics.counters` sorted by key, so the table does not jump between polls. */
  readonly counters: readonly DiagnosticsRow[]
  readonly drivers: readonly DriverRow[]
  /** Host workbench version (`WORKBENCH_VERSION`). */
  readonly version: string
}

export const DIAGNOSTICS_GROUPS = {
  get sessions(): string { return t('会话') },
  get runs(): string { return t('运行') },
  get resources(): string { return t('资源') },
  get counters(): string { return t('计数器') },
} as const

const count = (value: number): string => String(value)

/** Flattens a diagnostics view into display rows. Pure: no clock, no DOM, deterministic ordering. */
export function diagnosticsRows(view: DiagnosticsView): DiagnosticsRows {
  const metrics: MetricsSnapshot = view.metrics
  const { sessions, runs, resources } = DIAGNOSTICS_GROUPS
  return {
    sampledAt: metrics.at,
    metrics: [
      { key: 'openSessions', group: sessions, label: t('打开的会话'), value: count(metrics.openSessions) },
      { key: 'busySessions', group: sessions, label: t('忙碌会话'), value: count(metrics.busySessions) },
      { key: 'idleSessions', group: sessions, label: t('空闲会话'), value: count(metrics.idleSessions) },
      { key: 'zombieSessions', group: sessions, label: t('僵尸会话'), value: count(metrics.zombieSessions) },
      { key: 'activeRuns', group: runs, label: t('活动运行'), value: count(metrics.activeRuns) },
      { key: 'queuedRuns', group: runs, label: t('排队运行'), value: count(metrics.queuedRuns) },
      { key: 'resultSources', group: resources, label: t('结果源'), value: count(metrics.resultSources) },
      { key: 'activeTransactions', group: resources, label: t('活动事务'), value: count(metrics.activeTransactions) },
      { key: 'taskQueue', group: resources, label: t('任务队列'), value: count(metrics.taskQueue) },
      { key: 'generations', group: resources, label: t('generation 数'), value: count(metrics.generations.length) },
    ],
    generations: metrics.generations.map((generation) => ({ id: generation.id, connectionId: generation.connectionId, state: generation.state, leases: generation.leases })),
    counters: sortedCounters(metrics.counters),
    drivers: driverRows(view.drivers),
    version: view.version,
  }
}

/**
 * `Object.keys` order is "integer-like keys first, then insertion order"; sorting by key gives the
 * table a stable code-unit order regardless of how the Host merged its counter sources.
 */
export function sortedCounters(counters: Readonly<Record<string, number>>): readonly DiagnosticsRow[] {
  return Object.keys(counters).sort().map((key) => {
    const value: unknown = counters[key]
    return { key, group: DIAGNOSTICS_GROUPS.counters, label: key, value: typeof value === 'number' ? count(value) : '—' }
  })
}

function driverRows(catalog: DriverCatalogView): readonly DriverRow[] {
  return catalog.packs.map((pack) => ({
    id: pack.id,
    version: pack.version,
    label: localized(pack.label) || pack.id,
    products: pack.products.map((product) => localized(product.manifest.label) || product.manifest.id).join(t('、')),
  }))
}
