/**
 * Composes the feature stores with explicit dependency injection only: every cross-store call is a
 * closure over the stores created here, and every store-to-store notification goes through the
 * emitters each store exposes. Nothing is a module singleton. The shell constructs this once per
 * mount, calls `bootstrap()`, then `start()`; `dispose()` stops polling and aborts runs.
 */
import type { DatabaseApi } from '../generated-api.ts'
import { targetFromConnection } from '../workbench/helpers.ts'
import { createCatalogStore, type CatalogStore } from './catalogStore.ts'
import { createConnectionsStore, type ConnectionsStore } from './connectionsStore.ts'
import { createEditorStore, type EditorStore } from './editorStore.ts'
import { createPreferencesStore, type PreferencesStore } from './preferencesStore.ts'
import { createResultStore, type ResultStore } from './resultStore.ts'
import { createRunStore, type RunStore } from './runStore.ts'
import { createTaskStore, type TaskStore } from './taskStore.ts'
import { createTransactionStore, type TransactionStore } from './transactionStore.ts'
import { createUiStore, type UiStore } from './uiStore.ts'

export interface WorkbenchStoreDependencies {
  readonly api: DatabaseApi
  /** Persists a downloaded artifact; defaults to the browser Blob + anchor download. */
  readonly saveFile?: (bytes: Uint8Array, mime: string, filename: string) => void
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
  readonly transactions: TransactionStore
  readonly tasks: TaskStore
  /** Connects the connection when needed and re-reads its default target snapshot; cached catalog entries are dropped first. */
  refreshConnection(connectionId: string): Promise<void>
  /** 10 s Host session poll; starts once. */
  start(): void
  dispose(): void
}

const SESSION_POLL_MS = 10_000

/** Browser download of an in-memory file (the only DOM use in the store layer, injected by the shell). */
export function saveFileInBrowser(bytes: Uint8Array, mime: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const EMPTY_SAVE = (): void => undefined

export function createWorkbenchStores(deps: WorkbenchStoreDependencies): WorkbenchStores {
  const { api } = deps
  const saveFile = deps.saveFile ?? saveFileInBrowser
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
  const tasks = createTaskStore({
    api, ui, saveFile,
    exportTarget: (tabId) => { const tab = editor.tabOf(tabId); return tab?.targetRef === undefined ? undefined : { target: tab.targetRef, sql: tab.text } },
    onError: (tabId, error) => runs.setTabError(tabId, error),
  })

  connections.onRemoved.listen((removed) => {
    editor.removeConnections(removed)
    for (const connection of removed) catalog.invalidate(connection.id)
  })
  connections.onDisconnected.listen((connectionId) => catalog.invalidate(connectionId))
  editor.onTabClosed.listen((tabId) => { runs.dropTab(tabId); transactions.forgetTab(tabId) })
  let tasksPolling = false
  ui.store.store.subscribe(() => {
    const open = ui.store.get().overlay === 'tasks'
    if (open === tasksPolling) return
    tasksPolling = open
    if (open) tasks.startPolling(); else tasks.stopPolling()
  })

  let sessionTimer: ReturnType<typeof setInterval> | undefined
  let transactionWatch: AbortController | undefined
  const pageHide = (): void => { preferences.flush() }
  return {
    api, ui, preferences, connections, editor, catalog, results, runs, transactions, tasks,
    refreshConnection: async (connectionId) => {
      const connection = connections.connectionOf(connectionId)
      if (connection === undefined) return
      catalog.invalidate(connectionId)
      if (!(await connections.connect(connectionId, connection.revision))) return
      await catalog.ensureSnapshot(targetFromConnection(connection, connections.store.get().drivers), { refresh: true }).catch(() => undefined)
    },
    start: () => {
      if (sessionTimer !== undefined) return
      sessionTimer = setInterval(() => { void connections.refreshSessions() }, SESSION_POLL_MS)
      transactionWatch = new AbortController()
      void transactions.watch(transactionWatch.signal)
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('pagehide', pageHide)
    },
    dispose: () => {
      if (sessionTimer !== undefined) { clearInterval(sessionTimer); sessionTimer = undefined }
      transactionWatch?.abort(); transactionWatch = undefined
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('pagehide', pageHide)
      tasks.stopPolling()
      preferences.dispose()
      for (const tabId of Object.keys(runs.store.get().runs)) runs.dropTab(tabId)
    },
  }
}
