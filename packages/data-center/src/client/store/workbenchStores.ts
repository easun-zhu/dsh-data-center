/**
 * Composes the feature stores with explicit dependency injection only: every cross-store call is a
 * closure over the stores created here, and every store-to-store notification goes through the
 * emitters each store exposes. Nothing is a module singleton. The shell constructs this once per
 * mount, calls `bootstrap()`, then `start()` (which opens the Host control watch); `dispose()`
 * closes the watch and aborts runs.
 */
import type { DatabaseApi } from '../generated-api.ts'
import { t } from '../i18n.ts'
import { subscribeDriverCatalog } from '../driver-catalog-events.ts'
import type { ControlInvalidationEvent } from '../../shared/types.ts'
import { targetFromConnection } from '../workbench/helpers.ts'
import { createCatalogStore, type CatalogStore } from './catalogStore.ts'
import { createConnectionsStore, type ConnectionsStore } from './connectionsStore.ts'
import { createEditorStore, type EditorStore } from './editorStore.ts'
import { createOutputStore, type OutputStore } from './outputStore.ts'
import type { OutputSource } from './outputStore.ts'
import { createPreferencesStore, type PreferencesStore } from './preferencesStore.ts'
import { createResultStore, type ResultStore } from './resultStore.ts'
import { createRunStore, type RunStore } from './runStore.ts'
import { createScriptsStore, type ScriptsStore } from './scriptsStore.ts'
import { createTaskStore, type TaskStore } from './taskStore.ts'
import { createTransactionStore, type TransactionStore } from './transactionStore.ts'
import { createUiStore, type UiStore } from './uiStore.ts'
import { createBrowserFileSinkFactory, type FileSinkFactory } from './file-sink.ts'
import { createWorkbenchCommands, type WorkbenchCommands } from '../commands/index.ts'
import { createControlWatch } from './control-watch.ts'

export interface WorkbenchStoreDependencies {
  readonly api: DatabaseApi
  /** Destination for downloaded artifacts; defaults to the browser FileSink (streaming when available). */
  readonly fileSink?: FileSinkFactory
}

export interface WorkbenchStores {
  readonly api: DatabaseApi
  readonly ui: UiStore
  readonly preferences: PreferencesStore
  readonly connections: ConnectionsStore
  readonly editor: EditorStore
  readonly catalog: CatalogStore
  readonly results: ResultStore
  readonly runs: RunStore
  /** The result area's "输出" tab: server messages from every tab's runs. */
  readonly output: OutputStore
  readonly transactions: TransactionStore
  readonly tasks: TaskStore
  /** SQL script files: tree of the configured folder, open into a tab, save a tab back. */
  readonly scripts: ScriptsStore
  /** Command layer: the single writer for connection/table-edit/catalog/binding/history flows. */
  readonly commands: WorkbenchCommands
  /** Connects the connection when needed and re-reads its default target snapshot; cached catalog entries are dropped first. */
  refreshConnection(connectionId: string): Promise<void>
  /**
   * Bootstraps once and starts the Host watches; later calls are no-ops. The shell holds the bundle
   * across panel switches, so a remounting Workbench calls this without re-bootstrapping.
   */
  open(): void
  /** 10 s Host session poll; starts once. */
  start(): void
  /** Stops the watches, drops every tab's run and flushes pending workspace/layout writes. */
  dispose(): void
}

const EMPTY_SAVE = (): void => undefined

export function createWorkbenchStores(deps: WorkbenchStoreDependencies): WorkbenchStores {
  const { api } = deps
  const fileSink = deps.fileSink ?? createBrowserFileSinkFactory()
  // Late-bound hook: the editor store persists through the preferences writer, which is created after it.
  const hooks: { persist: () => void } = { persist: EMPTY_SAVE }
  const ui = createUiStore()
  const connections = createConnectionsStore({
    api, ui,
    onBootstrap: (boot) => {
      preferences.apply(boot.preferences, boot.policy)
      editor.restore(boot.preferences.workspace, boot.connections)
    },
  })
  // A driver pack loaded / unloaded in the separate settings mount is broadcast over the window;
  // keep the product picker and the saved connections' `driverInstalled` flags in step without a
  // full workbench reload.
  const unsubscribeDriverCatalog = subscribeDriverCatalog((view) => {
    connections.setDrivers(view)
    void connections.reload().catch(() => undefined)
  })
  const editor = createEditorStore({
    drivers: () => connections.store.get().drivers,
    connections: () => connections.store.get().connections,
    connect: (id, revision) => connections.connect(id, revision),
    ui,
    persist: () => hooks.persist(),
  })
  const preferences = createPreferencesStore({ api, workspace: () => editor.document() })
  hooks.persist = () => { if (editor.store.get().hydrated) preferences.scheduleWorkspaceSave() }
  const catalog = createCatalogStore({ api })
  const results = createResultStore({ api, fetchSize: () => preferences.store.get().prefs?.preferences.results.fetchSize })
  // The output log is fed by both producers; the label names the tab and connection the run
  // belonged to, looked up while the run is still listed (a cleared tab degrades to "语句 N").
  const output = createOutputStore({
    describe: (source: OutputSource): string => {
      const runsState = runs.store.get().runs
      const tabId = Object.keys(runsState).find((id) => runsState[id]?.runId === source.runId)
      const tab = tabId === undefined ? undefined : editor.tabOf(tabId)
      const connectionName = connections.store.get().connections.find((candidate) => candidate.id === tab?.targetRef?.connectionId)?.name
      const parts = [connectionName, tab?.title].filter((part): part is string => part !== undefined && part !== '')
      parts.push(t('语句 {index}', { index: source.statementIndex + 1 }))
      if (source.resultIndex !== undefined) parts.push(t('结果 {index}', { index: source.resultIndex + 1 }))
      return parts.join(' · ')
    },
  })
  results.onDiagnostics.listen((event) => { output.record(event, event.diagnostics) })
  const transactions = createTransactionStore({ api, ui, onError: (tabId, error) => runs.setTabError(tabId, error) })
  const runs = createRunStore({
    api, editor, results, ui,
    drivers: () => connections.store.get().drivers,
    connections: () => connections.store.get().connections,
    connect: (id, revision) => connections.connect(id, revision),
    snapshotOf: (target) => catalog.snapshotOf(target),
    transactions,
    runOptions: () => preferences.store.get().prefs?.preferences.results ?? {},
    onSettled: (tabId) => {
      void transactions.reload()
      const target = editor.tabOf(tabId)?.targetRef
      // A statement may have changed the catalog (DDL): force a fresh snapshot / catalogEpoch.
      if (target !== undefined) void catalog.ensureSnapshot(target, { refresh: true }).catch(() => undefined)
    },
  })
  runs.onDiagnostics.listen((event) => { output.record(event, event.diagnostics) })
  const tasks = createTaskStore({
    api, ui, fileSink,
    exportTarget: (tabId) => { const tab = editor.tabOf(tabId); return tab?.targetRef === undefined ? undefined : { target: tab.targetRef, sql: tab.text } },
    onError: (tabId, error) => runs.setTabError(tabId, error),
  })
  const scripts = createScriptsStore({ api, editor, preferences, ui })
  const commands = createWorkbenchCommands({
    api, ui,
    reloadConnections: () => connections.reload(),
    selectConnection: (connectionId) => editor.selectConnection(connectionId),
  })

  connections.onRemoved.listen((removed) => {
    editor.removeConnections(removed)
    for (const connection of removed) catalog.invalidate(connection.id)
  })
  connections.onDisconnected.listen((connectionId) => catalog.invalidate(connectionId))
  editor.onTabClosed.listen((tabId) => { runs.dropTab(tabId); transactions.forgetTab(tabId) })
  let tasksVisible = false
  ui.store.store.subscribe(() => {
    const open = ui.store.get().overlay === 'tasks'
    if (open === tasksVisible) return
    tasksVisible = open
    if (open) void tasks.reload()
  })

  // Control-plane invalidation drives refreshes (no per-feature polling timers). Bursts of events
  // for one area coalesce into a single refresh task.
  const pendingRefreshes = new Map<string, ReturnType<typeof setTimeout>>()
  const scheduleRefresh = (key: string, work: () => void): void => {
    if (pendingRefreshes.has(key)) return
    pendingRefreshes.set(key, setTimeout(() => { pendingRefreshes.delete(key); work() }, 50))
  }
  const invalidateAllCatalog = (): void => { for (const connection of connections.store.get().connections) catalog.invalidate(connection.id) }
  const refreshConnections = (): void => {
    void connections.reload().catch(() => undefined)
    void connections.refreshSessions()
  }
  const handleControlEvent = (event: ControlInvalidationEvent): void => {
    switch (event.kind) {
      case 'connection':
        scheduleRefresh('connections', () => {
          refreshConnections()
          if (event.id === undefined) invalidateAllCatalog()
          else catalog.invalidate(event.id)
        })
        break
      case 'credential':
        scheduleRefresh('connections', () => { refreshConnections(); invalidateAllCatalog() })
        break
      case 'catalog':
        scheduleRefresh(`catalog:${event.id ?? '*'}`, () => {
          if (event.id === undefined) invalidateAllCatalog()
          else catalog.invalidate(event.id)
        })
        break
      case 'task':
        if (tasksVisible) scheduleRefresh('tasks', () => { void tasks.reload() })
        break
      default:
        break
    }
  }
  const refreshAll = async (): Promise<void> => {
    invalidateAllCatalog()
    await Promise.allSettled([connections.reload(), connections.refreshSessions(), tasks.reload()])
  }
  const controlWatch = createControlWatch({ api, onInvalidation: handleControlEvent, onResync: refreshAll })

  let started = false
  let opened = false
  let generation = 0
  let transactionWatch: AbortController | undefined
  const pageHide = (): void => { preferences.flush() }
  const start = (): void => {
    if (started) return
    started = true
    controlWatch.start()
    transactionWatch = new AbortController()
    void transactions.watch(transactionWatch.signal)
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('pagehide', pageHide)
  }
  return {
    api, ui, preferences, connections, editor, catalog, results, runs, output, transactions, tasks, scripts, commands,
    refreshConnection: async (connectionId) => {
      const connection = connections.connectionOf(connectionId)
      if (connection === undefined) return
      catalog.invalidate(connectionId)
      if (!(await connections.connect(connectionId, connection.revision))) return
      await catalog.ensureSnapshot(targetFromConnection(connection, connections.store.get().drivers), { refresh: true }).catch(() => undefined)
    },
    open: () => {
      if (opened) return
      opened = true
      const mine = generation
      void connections.bootstrap().then(() => { if (generation === mine) start() })
    },
    start,
    dispose: () => {
      // A bootstrap still in flight must not start the watches of a disposed bundle.
      generation += 1
      opened = false
      started = false
      controlWatch.stop()
      unsubscribeDriverCatalog()
      for (const timer of pendingRefreshes.values()) clearTimeout(timer)
      pendingRefreshes.clear()
      transactionWatch?.abort(); transactionWatch = undefined
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('pagehide', pageHide)
      // Pending debounced writes must reach the Host before their timers go away.
      preferences.flush()
      preferences.dispose()
      for (const tabId of Object.keys(runs.store.get().runs)) runs.dropTab(tabId)
    },
  }
}
