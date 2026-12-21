/**
 * Restored workbench shell: the old connection pane · two-row toolbar · editor tabs · results · status
 * bar layout now sits on the v2 Runtime API. No Host contract or store compatibility layer is involved;
 * every write still goes through the generated v2 Remote methods and the Host remains authoritative.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { CellValue, ObjectInfo, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import type {
  AiPolicy, AiPolicySettings, BootstrapView, ConnectionSessionView, ConnectionView, DriverCatalogView, EditorTabRecord, ExportTaskRequest,
  HistoryList, HistoryListRequest, PreferencesPatch, PreferencesView, ResultSetInfo, RunEvent, RunFailure, RunId,
  RunSnapshot, RunState, TargetRequest, TargetSnapshot, TaskArtifact, TaskView, TransactionView, WorkspaceDocument,
} from '../../shared/types.ts'
import type { DatabaseApi } from '../generated-api.ts'
import { isTargetProblem, toUiError, type UiError } from '../api.ts'
import { WorkbenchContext, type DetailFocus, type DetailTab, type PlanView, type ResultOverlay, type ResultView, type RunScopeMode, type RunView, type WorkbenchContextValue, type WorkbenchMode } from './bridge.ts'
import { ConnectionSidebar } from './ConnectionSidebar.tsx'
import { Toolbar } from './Toolbar.tsx'
import { EditorArea } from './EditorArea.tsx'
import { ResultPane } from './ResultPane.tsx'
import { StatusBar } from './StatusBar.tsx'
import { SettingsView } from './SettingsView.tsx'
import { formatSqlText, resolveScope, type EditorSelection } from './sql.ts'
import { featureReason, formatBytes, formatClock, formatDuration, isSupported, manifestFor, newId, targetFromConnection, targetKey } from './helpers.ts'
import { RefAiPanel } from './AiPanel.tsx'
import type { AiPanelBridge } from './AiPanel.tsx'
import type { RenderConversationSlot, SessionProviderLike } from './AiPanel.tsx'
import { ErrorBoundary } from './ErrorBoundary.tsx'
import { base64ToBytes } from '@dsh-data-center/driver-sdk/cells'
import {
  fallbackContextMenu, provideConnectionMenuController, requestConnectionDialog, type OpenContextMenu, type UseContextMenuLike,
} from './context-menu.ts'
import { provideWorkbenchRuntime, takePendingWorkbenchSql } from './workbench-runtime.ts'

const EMPTY_DRIVERS: DriverCatalogView = { apiVersion: 1, packs: [] }

function titleOf(text: string, fallback: string): string {
  const line = text.split('\n').find((candidate) => candidate.trim() !== '')?.trim() ?? ''
  return line === '' ? fallback : line.slice(0, 48)
}

function failureUi(failure: RunFailure | undefined): UiError | undefined {
  return failure === undefined ? undefined : {
    code: failure.code,
    message: `${failure.message}${failure.driverCode === undefined ? '' : ` (${failure.driverCode})`}${failure.sqlState === undefined ? '' : ` [${failure.sqlState}]`}`,
  }
}

function base64Bytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function planSummary(result: { readonly summary?: { readonly totalCost?: number; readonly estimatedRows?: number; readonly actualRows?: number; readonly actualTimeMs?: number; readonly text: string } }): string | undefined {
  const summary = result.summary
  if (summary === undefined) return undefined
  const parts: string[] = []
  if (summary.totalCost !== undefined) parts.push(`成本 ${summary.totalCost}`)
  if (summary.estimatedRows !== undefined) parts.push(`估计行 ${summary.estimatedRows}`)
  if (summary.actualRows !== undefined) parts.push(`实际行 ${summary.actualRows}`)
  if (summary.actualTimeMs !== undefined) parts.push(`${summary.actualTimeMs} ms`)
  return parts.length === 0 ? summary.text : `${parts.join(' · ')}\n${summary.text}`
}

export function Workbench({ api, initialView = 'workbench', report = () => undefined, renderSlot, SessionProvider, sessionServices, useContextMenu, openContextMenu }: {
  readonly api: DatabaseApi
  readonly initialView?: 'workbench' | 'settings'
  readonly report?: (message: string) => void
  readonly renderSlot?: RenderConversationSlot
  readonly SessionProvider?: SessionProviderLike
  readonly sessionServices?: AiPanelBridge['sessionServices']
  readonly useContextMenu?: UseContextMenuLike
  readonly openContextMenu?: OpenContextMenu
}): ReactNode {
  const [mode] = useState<WorkbenchMode>(initialView === 'settings' ? 'settings' : 'workbench')
  const [booting, setBooting] = useState(true)
  const [fatal, setFatal] = useState<UiError>()
  const [drivers, setDrivers] = useState<DriverCatalogView>(EMPTY_DRIVERS)
  const [connections, setConnections] = useState<readonly ConnectionView[]>([])
  const [connectionSessions, setConnectionSessions] = useState<Readonly<Record<string, ConnectionSessionView>>>({})
  const [connectionConnecting, setConnectionConnecting] = useState<Readonly<Record<string, boolean>>>({})
  const [connectionErrors, setConnectionErrors] = useState<Readonly<Record<string, UiError>>>({})
  const connectInflight = useRef(new Map<string, Promise<boolean>>())
  const [prefs, setPrefs] = useState<PreferencesView>()
  const [policy, setPolicy] = useState<AiPolicy>()
  const [selectedConnectionId, setSelectedConnectionId] = useState('')
  const [tabs, setTabs] = useState<readonly EditorTabRecord[]>([])
  const [activeTabId, setActiveTabId] = useState<string | null>(null)
  const [detailTabs, setDetailTabs] = useState<readonly DetailTab[]>([])
  const [detailFocus, setDetailFocus] = useState<DetailFocus>()
  const detailFocusNonce = useRef(0)
  const [activeDetailId, setActiveDetailId] = useState<string | undefined>(undefined)
  const [hydrated, setHydrated] = useState(false)
  const [layout, setLayout] = useState<Readonly<Record<string, string>>>({})
  const [layoutReady, setLayoutReady] = useState(false)
  const [snapshots, setSnapshots] = useState<Record<string, TargetSnapshot>>({})
  const [snapshotErrors, setSnapshotErrors] = useState<Record<string, UiError>>({})
  const [snapshotLoading, setSnapshotLoading] = useState<Record<string, boolean>>({})
  const snapshotInflight = useRef(new Set<string>())
  const [runs, setRuns] = useState<Record<string, RunView>>({})
  const [runErrors, setRunErrors] = useState<Record<string, UiError>>({})
  const [plans, setPlans] = useState<Record<string, PlanView>>({})
  const [transactions, setTransactions] = useState<readonly TransactionView[]>([])
  const [manualTabs, setManualTabs] = useState<Record<string, boolean>>({})
  const [configError, setConfigError] = useState<string>()
  const [notice, setNotice] = useState('')
  const [overlay, setOverlay] = useState<ResultOverlay>(undefined)
  const [historyTick, setHistoryTick] = useState(0)
  const [tasks, setTasks] = useState<readonly TaskView[]>([])
  const [tasksError, setTasksError] = useState<UiError>()
  const controllers = useRef(new Map<string, AbortController>())
  const [pendingRun, setPendingRun] = useState<{ readonly tabId: string }>()
  const editorSelection = useRef<{ readonly tabId: string; readonly from: number; readonly to: number }>({ tabId: '', from: 0, to: 0 })
  const contextMenu = useContextMenu?.() ?? fallbackContextMenu(openContextMenu)

  const activeSqlTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0]
  const activeDetail = detailTabs.find((tab) => tab.id === activeDetailId)
  const selectedConnection = connections.find((connection) => connection.id === selectedConnectionId) ?? connections[0]
  const activeTarget = activeSqlTab?.targetRef
  const activeTargetKey = activeTarget === undefined ? '' : targetKey(activeTarget)
  const selectedSessionGeneration = selectedConnection === undefined ? undefined : connectionSessions[selectedConnection.id]?.generationId
  const activeTargetSessionGeneration = activeTarget === undefined ? undefined : connectionSessions[activeTarget.connectionId]?.generationId

  const notify = (message: string): void => { setNotice(message) }
  const applyConnectionSessions = (items: readonly ConnectionSessionView[]): void => {
    setConnectionSessions(Object.fromEntries(items.map((item) => [item.connectionId, item])))
    setConnectionErrors((current) => {
      const next = { ...current }
      for (const item of items) delete next[item.connectionId]
      return next
    })
  }
  const refreshConnectionSessions = async (): Promise<void> => {
    try { applyConnectionSessions(await api.listConnectionSessions()) } catch { /* the next explicit action reports connectivity errors */ }
  }
  const connectConnection = (connectionId: string, expectedRevision?: number): Promise<boolean> => {
    const known = connections.find((candidate) => candidate.id === connectionId)
    if (known === undefined || known.driverInstalled === false) return Promise.resolve(false)
    const running = connectInflight.current.get(connectionId)
    if (running !== undefined) return running
    const revision = expectedRevision ?? known.revision
    setConnectionConnecting((current) => ({ ...current, [connectionId]: true }))
    const task = (async (): Promise<boolean> => {
      try {
        const view = await api.connectConnection(connectionId as never, revision)
        setConnectionSessions((current) => ({ ...current, [view.connectionId]: view }))
        setConnectionErrors((current) => { const next = { ...current }; delete next[connectionId]; return next })
        return true
      } catch (cause) {
        const error = toUiError(cause)
        if (!error.code.endsWith('cancelled') && !error.code.endsWith('shutdown')) setConnectionErrors((current) => ({ ...current, [connectionId]: error }))
        return false
      } finally {
        setConnectionConnecting((current) => { const next = { ...current }; delete next[connectionId]; return next })
        connectInflight.current.delete(connectionId)
      }
    })()
    connectInflight.current.set(connectionId, task)
    return task
  }
  const disconnectConnection = async (connectionId: string): Promise<void> => {
    const known = connections.find((candidate) => candidate.id === connectionId)
    if (known === undefined) return
    if (!window.confirm(`断开连接「${known.name}」？\n\n将关闭保留的浏览连接，并取消运行中的查询、回滚未提交事务、结束未取完的结果与导出任务。保存的连接配置和凭据不会被删除，之后仍可重新连接。`)) return
    try {
      await api.disconnectConnection(connectionId as never)
      setConnectionSessions((current) => { const next = { ...current }; delete next[connectionId]; return next })
      setConnectionErrors((current) => { const next = { ...current }; delete next[connectionId]; return next })
      const belongs = (key: string): boolean => { try { return (JSON.parse(key) as unknown[])[0] !== connectionId } catch { return true } }
      setSnapshots((current) => Object.fromEntries(Object.entries(current).filter(([key]) => belongs(key))))
      setSnapshotErrors((current) => Object.fromEntries(Object.entries(current).filter(([key]) => belongs(key))))
      setSnapshotLoading((current) => Object.fromEntries(Object.entries(current).filter(([key]) => belongs(key))))
      notify(`已断开连接「${known.name}」。保存的连接配置仍然保留。`)
    } catch (cause) {
      setConnectionErrors((current) => ({ ...current, [connectionId]: toUiError(cause) }))
    }
  }
  const setTabError = (tabId: string, error: UiError | undefined): void => {
    setRunErrors((current) => {
      const next = { ...current }
      if (error === undefined) delete next[tabId]; else next[tabId] = error
      return next
    })
  }

  const applyBootstrap = (boot: BootstrapView): void => {
    setDrivers(boot.drivers); setConnections(boot.connections); setPrefs(boot.preferences); setPolicy(boot.policy)
    const first = boot.connections[0]?.id ?? ''
    setSelectedConnectionId((current) => boot.connections.some((connection) => connection.id === current) ? current : first)
    if (!hydrated) {
      const workspace = boot.preferences.workspace
      setTabs(workspace.tabs); setActiveTabId(workspace.activeTabId ?? workspace.tabs[0]?.id ?? null)
      const savedDetails = (workspace.detailTabs ?? []).filter((tab) => boot.connections.some((connection) => connection.id === tab.connectionId))
      setDetailTabs(savedDetails)
      setActiveDetailId(savedDetails.some((tab) => tab.id === workspace.activeDetailId) ? workspace.activeDetailId ?? undefined : undefined)
      setLayout({ ...boot.preferences.preferences.layout }); setLayoutReady(true)
      setHydrated(true)
    }
  }
  const loadAll = async (): Promise<void> => {
    setBooting(true); setFatal(undefined)
    try {
      applyBootstrap(await api.bootstrap())
      await refreshConnectionSessions()
    } catch (cause) { setFatal(toUiError(cause)) } finally { setBooting(false) }
  }
  const reloadConnections = async (): Promise<void> => {
    const items = await api.listConnections()
    setConnections(items)
    // Keep already-loaded snapshots for unchanged connections; prune only removed/replaced targets.
    const keepKey = (key: string): boolean => {
      try {
        const [id, revision] = JSON.parse(key) as [string, number | null]
        const item = items.find((candidate) => candidate.id === id)
        return item !== undefined && (revision === null || revision === item.revision)
      } catch { return false }
    }
    const prune = <T,>(record: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(record).filter(([key]) => keepKey(key)))
    setSnapshots(prune); setSnapshotErrors(prune); setSnapshotLoading(prune); snapshotInflight.current.clear()
    setConnectionSessions((current) => Object.fromEntries(Object.entries(current).filter(([id]) => items.some((item) => item.id === id))))
    setConnectionErrors((current) => Object.fromEntries(Object.entries(current).filter(([id]) => items.some((item) => item.id === id))))
    setConnectionConnecting((current) => Object.fromEntries(Object.entries(current).filter(([id]) => items.some((item) => item.id === id))))
    // A deleted connection cannot leave live SQL targets behind: abort its runs and drop those tabs.
    const removedTabs = tabs.filter((tab) => tab.targetRef !== undefined && !items.some((item) => item.id === tab.targetRef?.connectionId))
    if (removedTabs.length > 0) {
      for (const tab of removedTabs) {
        controllers.current.get(tab.id)?.abort(); controllers.current.delete(tab.id)
        const run = runs[tab.id]
        if (run !== undefined) void api.releaseRunResults(run.runId).catch(() => undefined)
      }
      const removed = new Set(removedTabs.map((tab) => tab.id))
      const kept = tabs.filter((tab) => !removed.has(tab.id))
      setTabs(kept); setActiveTabId((current) => current !== null && kept.some((tab) => tab.id === current) ? current : kept[kept.length - 1]?.id ?? null)
      setManualTabs((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !removed.has(id))))
      setRuns((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !removed.has(id))))
      setPlans((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !removed.has(id))))
      setRunErrors((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !removed.has(id))))
    }
    setSelectedConnectionId((current) => items.some((item) => item.id === current) ? current : items[0]?.id ?? '')
    setDetailTabs((current) => current.filter((tab) => items.some((item) => item.id === tab.connectionId)))
    setActiveDetailId((current) => current !== undefined && items.some((item) => item.id === detailTabs.find((tab) => tab.id === current)?.connectionId) ? current : undefined)
  }
  const reloadTransactions = async (): Promise<void> => {
    try { setTransactions(await api.listTransactions()) } catch (cause) { notify(`事务对账失败：${toUiError(cause).message}`) }
  }
  useEffect(() => { void loadAll() }, [])
  useEffect(() => () => { for (const controller of controllers.current.values()) controller.abort() }, [])
  useEffect(() => {
    if (!hydrated) return
    const timer = setInterval(() => { void refreshConnectionSessions() }, 10_000)
    return () => clearInterval(timer)
  }, [hydrated])

  // Workspace writes are debounced and serialized by the Host; failures never masquerade as saved.
  useEffect(() => {
    if (!hydrated) return
    const timer = setTimeout(() => {
      const workspace: WorkspaceDocument = {
        schemaVersion: 1, tabs, activeTabId: tabs.some((tab) => tab.id === activeTabId) ? activeTabId : tabs[0]?.id ?? null,
        detailTabs, activeDetailId: activeDetailId !== undefined && detailTabs.some((tab) => tab.id === activeDetailId) ? activeDetailId : null,
      }
      void api.savePreferences({ workspace }).then((next) => { setPrefs(next); setConfigError(undefined) })
        .catch((cause) => setConfigError(`工作区保存失败：${toUiError(cause).message}`))
    }, 500)
    return () => clearTimeout(timer)
  }, [tabs, activeTabId, detailTabs, activeDetailId, hydrated])

  useEffect(() => {
    if (!layoutReady) return
    const timer = setTimeout(() => {
      void api.savePreferences({ layout }).then((next) => { setPrefs(next); setConfigError(undefined) })
        .catch((cause) => setConfigError(`布局保存失败：${toUiError(cause).message}`))
    }, 350)
    return () => clearTimeout(timer)
  }, [layout, layoutReady])

  const loadSnapshot = (target: TargetRequest): Promise<void> => {
    const key = targetKey(target)
    if (snapshotInflight.current.has(key)) return Promise.resolve()
    snapshotInflight.current.add(key)
    setSnapshotLoading((current) => ({ ...current, [key]: true }))
    return api.getTargetSnapshot(target).then((snapshot) => {
      setSnapshots((current) => ({ ...current, [key]: snapshot }))
      setSnapshotErrors((current) => { const next = { ...current }; delete next[key]; return next })
    }).catch((cause) => {
      setSnapshotErrors((current) => ({ ...current, [key]: toUiError(cause) }))
    }).finally(() => {
      snapshotInflight.current.delete(key)
      setSnapshotLoading((current) => { const next = { ...current }; delete next[key]; return next })
    })
  }
  const refreshSnapshot = async (connectionId: string): Promise<void> => {
    const connection = connections.find((candidate) => candidate.id === connectionId)
    if (connection === undefined) return
    if (!(await connectConnection(connectionId, connection.revision))) return
    await loadSnapshot(targetFromConnection(connection, drivers))
  }

  useEffect(() => {
    if (!hydrated) return
    if (selectedConnection !== undefined && selectedSessionGeneration !== undefined) loadSnapshot(targetFromConnection(selectedConnection, drivers))
    if (activeTarget !== undefined && activeTargetSessionGeneration !== undefined) loadSnapshot(activeTarget)
  }, [hydrated, selectedConnectionId, activeTargetKey, connections, drivers, selectedSessionGeneration, activeTargetSessionGeneration])

  useEffect(() => {
    if (!booting && hydrated) void reloadTransactions()
  }, [booting, hydrated])

  useEffect(() => {
    if (overlay !== 'tasks') return
    void reloadTasks()
    const timer = setInterval(() => { void reloadTasks() }, 1000)
    return () => clearInterval(timer)
  }, [overlay])

  const selectConnection = (id: string): void => {
    setSelectedConnectionId(id)
    void connectConnection(id)
  }
  const selectTab = (id: string): void => {
    setActiveDetailId(undefined); setActiveTabId(id); setOverlay(undefined); setDetailFocus(undefined)
    const tab = tabs.find((candidate) => candidate.id === id)
    const targetConnection = tab?.targetRef?.connectionId
    if (targetConnection !== undefined && connections.some((connection) => connection.id === targetConnection)) { setSelectedConnectionId(targetConnection); void connectConnection(targetConnection) }
  }
  const selectDetail = (id: string | undefined): void => {
    setActiveDetailId(id)
    setDetailFocus(undefined)
    if (id !== undefined) {
      const detail = detailTabs.find((candidate) => candidate.id === id)
      if (detail !== undefined) { setSelectedConnectionId(detail.connectionId); void connectConnection(detail.connectionId) }
      setOverlay(undefined)
    }
  }
  const createTabFor = (connection: ConnectionView | undefined): void => {
    const ref = connection === undefined ? undefined : targetFromConnection(connection, drivers)
    const id = newId('tab')
    const tab: EditorTabRecord = { id, title: `SQL ${tabs.length + 1}`, text: '', ...(ref === undefined ? {} : { targetRef: ref }), createdAt: Date.now() }
    setTabs((current) => [...current, tab]); setActiveTabId(id); setActiveDetailId(undefined); setOverlay(undefined); setNotice('')
    if (connection !== undefined) void connectConnection(connection.id)
  }
  const createTab = (): void => { createTabFor(selectedConnection) }
  const updateTab = (id: string, patch: Partial<EditorTabRecord>): void => {
    setTabs((current) => current.map((tab) => {
      if (tab.id !== id) return tab
      const next = { ...tab, ...patch }
      if (patch.text !== undefined) next.title = titleOf(patch.text, tab.title.startsWith('SQL ') ? tab.title : `SQL ${current.findIndex((candidate) => candidate.id === id) + 1}`)
      return next
    }))
  }
  const bindTab = (id: string, connection: ConnectionView | undefined): void => {
    if (connection === undefined) { updateTab(id, { targetRef: undefined }); return }
    updateTab(id, { targetRef: targetFromConnection(connection, drivers) })
    notify(`标签已显式重绑到「${connection.name}」rev ${connection.revision}。`)
    void connectConnection(connection.id, connection.revision)
  }
  const openDetail = (connectionId: string): void => {
    const connection = connections.find((candidate) => candidate.id === connectionId)
    if (connection === undefined) return
    setDetailFocus(undefined)
    setSelectedConnectionId(connectionId)
    void connectConnection(connectionId)
    const existing = detailTabs.find((tab) => tab.connectionId === connectionId)
    if (existing !== undefined) { setActiveDetailId(existing.id); setOverlay(undefined); return }
    const detail: DetailTab = { id: newId('detail'), connectionId, title: connection.name }
    setDetailTabs((current) => [...current, detail]); setActiveDetailId(detail.id); setOverlay(undefined)
  }
  const openObjectDetail = (connectionId: string, object: ObjectInfo, section: 'columns' | 'data' = 'columns', namespace?: string): void => {
    const connection = connections.find((candidate) => candidate.id === connectionId)
    if (connection === undefined) return
    setSelectedConnectionId(connectionId)
    void connectConnection(connectionId)
    const existing = detailTabs.find((tab) => tab.connectionId === connectionId)
    if (existing === undefined) {
      const detail: DetailTab = { id: newId('detail'), connectionId, title: connection.name }
      setDetailTabs((current) => [...current, detail]); setActiveDetailId(detail.id)
    } else setActiveDetailId(existing.id)
    detailFocusNonce.current += 1
    const defaultNamespace = targetFromConnection(connection, drivers).namespace?.[0] ?? ''
    setDetailFocus({ connectionId, namespace: namespace ?? (object.schema === undefined || object.schema === '' ? defaultNamespace : object.schema), object, section, nonce: detailFocusNonce.current })
    setOverlay(undefined)
  }
  const closeDetail = (id: string): void => {
    setDetailTabs((current) => current.filter((tab) => tab.id !== id))
    setActiveDetailId((current) => current === id ? undefined : current)
  }
  const closeTab = (id: string): void => {
    const tab = tabs.find((candidate) => candidate.id === id)
    const run = runs[id]
    if (run !== undefined) void api.releaseRunResults(run.runId).catch(() => undefined)
    controllers.current.get(id)?.abort()
    const rest = tabs.filter((candidate) => candidate.id !== id)
    setTabs(rest)
    if (activeTabId === id) setActiveTabId(rest[rest.length - 1]?.id ?? null)
    setManualTabs((current) => { const next = { ...current }; delete next[id]; return next })
    setRuns((current) => { const next = { ...current }; delete next[id]; return next })
    setPlans((current) => { const next = { ...current }; delete next[id]; return next })
    setTabError(id, undefined)
    if (tab === undefined) return
  }
  const openSqlInTab = (sql: string, title?: string, connectionId?: string): void => {
    const connection = connections.find((candidate) => candidate.id === (connectionId ?? selectedConnectionId)) ?? selectedConnection
    const ref = connection === undefined ? undefined : targetFromConnection(connection, drivers)
    const id = newId('tab')
    const tab: EditorTabRecord = { id, title: title ?? titleOf(sql, `SQL ${tabs.length + 1}`), text: sql, ...(ref === undefined ? {} : { targetRef: ref }), createdAt: Date.now() }
    setTabs((current) => [...current, tab]); setActiveTabId(id); setActiveDetailId(undefined); setOverlay(undefined)
    if (connection !== undefined) { setSelectedConnectionId(connection.id); void connectConnection(connection.id) }
  }
  // The SQL fence may be clicked while another panel is active: showWorkbench mounts this page, which
  // consumes the pending SQL here. While already mounted the runtime calls the latest openSqlInTab.
  useEffect(() => {
    if (mode !== 'workbench') return
    const dispose = provideWorkbenchRuntime({ openSqlInTab: (sql) => openSqlInTab(sql) })
    const pending = takePendingWorkbenchSql()
    if (pending !== undefined) openSqlInTab(pending)
    return dispose
  })
  const rerunSql = (connectionId: string, sql: string): void => {
    const connection = connections.find((candidate) => candidate.id === connectionId)
    if (connection === undefined) { notify('这条历史所属的连接已经不存在。'); return }
    const id = newId('tab')
    const tab: EditorTabRecord = { id, title: titleOf(sql, `SQL ${tabs.length + 1}`), text: sql, targetRef: targetFromConnection(connection, drivers), createdAt: Date.now() }
    setTabs((current) => [...current, tab]); setActiveTabId(id); setActiveDetailId(undefined); setOverlay(undefined); setSelectedConnectionId(connection.id); void connectConnection(connection.id)
    setPendingRun({ tabId: id })
  }
  const clearResults = (tabId: string): void => {
    const run = runs[tabId]
    if (run !== undefined) void api.releaseRunResults(run.runId).catch(() => undefined)
    setRuns((current) => { const next = { ...current }; delete next[tabId]; return next })
    setPlans((current) => { const next = { ...current }; delete next[tabId]; return next })
    setTabError(tabId, undefined)
  }
  const updateSelection = (tabId: string, from: number, to: number): void => { editorSelection.current = { tabId, from, to } }

  // The shared DSH context-menu contribution resolves at open time; this registration always reads
  // the latest render's connections, snapshots and tab helpers.
  useEffect(() => provideConnectionMenuController({
    actions: (value) => {
      const connection = connections.find((candidate) => candidate.id === value.connectionId)
      if (connection === undefined) return []
      const connected = connectionSessions[connection.id] !== undefined
      const connecting = connectionConnecting[connection.id] === true
      return [
        connected
          ? { id: 'disconnect', label: '断开连接', run: () => disconnectConnection(connection.id) }
          : { id: 'connect', label: connecting ? '正在连接…' : '连接', disabled: connecting, run: () => { selectConnection(connection.id) } },
        ...(connected ? [{ id: 'refresh', label: '刷新连接状态', run: () => refreshSnapshot(connection.id) }] : []),
        { id: 'open', label: '打开对象浏览', run: () => { selectConnection(connection.id); openDetail(connection.id) } },
        { id: 'new-sql', label: '新建 SQL 标签', run: () => { selectConnection(connection.id); createTabFor(connection) } },
        { id: 'edit', label: '编辑', run: () => { selectConnection(connection.id); requestConnectionDialog('edit', connection.id) } },
        { id: 'delete', label: '删除', danger: true, separatorBefore: true, run: () => requestConnectionDialog('delete', connection.id) },
      ]
    },
  }))

  const activeTxForTab = (tabId: string): TransactionView | undefined => transactions.find((transaction) => transaction.owner.kind === 'tab' && transaction.owner.id === tabId && transaction.state === 'active')

  const fetchResult = async (tabId: string, runId: RunId, resultId: string, offset = 0, append = false): Promise<void> => {
    const limit = append ? Math.max(50, prefs?.preferences.results.fetchSize ?? 200) : Math.max(100, prefs?.preferences.results.fetchSize ?? 200)
    const page = await api.resultPage({ resultId: resultId as never, offset, limit })
    setRuns((current) => {
      const run = current[tabId]
      if (run === undefined || run.runId !== runId) return current
      const existing = run.results[resultId]
      const rows = !append ? page.rows : page.offset >= (existing?.rows.length ?? 0) ? [...(existing?.rows ?? []), ...page.rows] : [...(existing?.rows ?? []).slice(0, page.offset), ...page.rows]
      return { ...current, [tabId]: { ...run, results: { ...run.results, [resultId]: { info: page.result, rows } } } }
    })
  }
  const loadResults = async (tabId: string, runId: RunId, resultIds: readonly string[]): Promise<void> => {
    for (const resultId of resultIds) {
      try { await fetchResult(tabId, runId, resultId) } catch (cause) {
        setRuns((current) => {
          const run = current[tabId]; if (run === undefined || run.runId !== runId) return current
          return { ...current, [tabId]: { ...run, error: toUiError(cause) } }
        })
      }
    }
  }

  const consumeRun = async (tabId: string, runId: RunId, controller: AbortController): Promise<void> => {
    let cursor = 0
    let terminalEvent: Extract<RunEvent, { type: 'run/terminal' }> | undefined
    const appendEvent = (event: RunEvent): void => {
      cursor = Math.max(cursor, event.seq)
      setRuns((current) => {
        const run = current[tabId]; if (run === undefined || run.runId !== runId) return current
        const error = event.type === 'run/terminal' ? failureUi(event.error) : event.type === 'statement/failed' ? failureUi(event.error) : run.error
        return { ...current, [tabId]: { ...run, events: [...run.events, event], error: error ?? run.error, state: event.type === 'run/terminal' ? event.state : event.type === 'run/stopping' ? 'stopping' : run.state } }
      })
    }
    try {
      for await (const event of api.watchRun(runId, cursor, controller.signal)) {
        appendEvent(event)
        if (event.type === 'run/terminal') { terminalEvent = event; break }
      }
      if (terminalEvent === undefined && !controller.signal.aborted) {
        const status = await api.runStatus(runId, cursor)
        setRuns((current) => {
          const run = current[tabId]; if (run === undefined || run.runId !== runId) return current
          return { ...current, [tabId]: { ...run, snapshot: status.run, state: status.run.state, error: failureUi(status.run.terminal?.error) ?? run.error } }
        })
        if (status.resyncRequired) {
          const full = await api.runStatus(runId, 0)
          setRuns((current) => {
            const run = current[tabId]; if (run === undefined || run.runId !== runId) return current
            return { ...current, [tabId]: { ...run, snapshot: full.run, state: full.run.state, error: failureUi(full.run.terminal?.error) ?? run.error } }
          })
        }
        const latest = await api.runStatus(runId, 0)
        if (!['queued', 'running', 'stopping'].includes(latest.run.state)) await loadResults(tabId, runId, latest.run.resultIds)
      } else if (terminalEvent !== undefined) {
        await loadResults(tabId, runId, terminalEvent.resultIds)
      }
    } catch (cause) {
      if (controller.signal.aborted) return
      const ui = toUiError(cause)
      if (ui.code.endsWith('events-resync-required')) {
        try {
          const latest = await api.runStatus(runId, 0)
          setRuns((current) => {
            const run = current[tabId]; if (run === undefined || run.runId !== runId) return current
            return { ...current, [tabId]: { ...run, state: latest.run.state, error: failureUi(latest.run.terminal?.error) ?? run.error } }
          })
          await loadResults(tabId, runId, latest.run.resultIds)
        } catch (inner) { setTabError(tabId, toUiError(inner)) }
      } else setTabError(tabId, ui)
    } finally {
      controllers.current.delete(tabId)
      void reloadTransactions()
      setHistoryTick((value) => value + 1)
    }
  }

  const execute = async (tabId: string, scopeMode: RunScopeMode = 'current', sqlOverride?: string): Promise<void> => {
    const tab = tabs.find((candidate) => candidate.id === tabId)
    if (tab === undefined) return
    if (tab.targetRef === undefined) { setTabError(tabId, { code: 'client/no-target', message: '请先给这个 SQL 标签绑定连接目标。' }); return }
    const current = runs[tabId]
    if (current !== undefined && ['queued', 'running', 'stopping'].includes(current.state)) { setTabError(tabId, { code: 'client/running', message: '当前标签已有运行中的查询，请先等待或停止。' }); return }
    let sql = sqlOverride
    if (sql === undefined) {
      if (scopeMode === 'all') sql = tab.text
      else {
        const connection = connections.find((candidate) => candidate.id === tab.targetRef?.connectionId)
        const profile = connection === undefined ? undefined : manifestFor(drivers, connection.driverId, connection.productId)?.authoring
        const selection: EditorSelection = editorSelection.current.tabId === tabId ? { from: editorSelection.current.from, to: editorSelection.current.to } : { from: 0, to: 0 }
        sql = profile === undefined ? (selection.to > selection.from ? tab.text.slice(selection.from, selection.to) : tab.text) : resolveScope(tab.text, selection, profile).sql
      }
    }
    if (sql.trim() === '') return
    setTabError(tabId, undefined); setNotice(''); setOverlay(undefined)
    if (!(await connectConnection(tab.targetRef.connectionId, tab.targetRef.expectedRevision))) {
      setTabError(tabId, { code: 'client/connection-failed', message: '无法建立数据库连接；请查看连接列表里的状态与错误，修正后重试。' })
      return
    }
    if (current !== undefined) void api.releaseRunResults(current.runId).catch(() => undefined)
    try {
      let tx = activeTxForTab(tabId)
      if (manualTabs[tabId] === true && tx === undefined) {
        tx = await api.beginTransaction({ target: tab.targetRef, owner: { kind: 'tab', id: tabId }, label: tab.title })
        setTransactions((currentTransactions) => [...currentTransactions.filter((candidate) => candidate.id !== tx!.id), tx!])
      }
      const started = await api.startRun({
        target: tab.targetRef, sql, ...(tx === undefined ? {} : { transactionId: tx.id }),
        fetchSize: prefs?.preferences.results.fetchSize, maxRows: prefs?.preferences.results.maxRows, maxMb: prefs?.preferences.results.maxMb,
      })
      const controller = new AbortController()
      controllers.current.get(tabId)?.abort(); controllers.current.set(tabId, controller)
      setPlans((values) => { const next = { ...values }; delete next[tabId]; return next })
      setRuns((values) => ({ ...values, [tabId]: { runId: started.runId, state: started.state, events: [], results: {}, fetching: {} } }))
      void consumeRun(tabId, started.runId, controller)
      void reloadTransactions()
    } catch (cause) { setTabError(tabId, toUiError(cause)) }
  }

  useEffect(() => {
    if (pendingRun === undefined) return
    if (!tabs.some((tab) => tab.id === pendingRun.tabId)) return
    const pending = pendingRun
    setPendingRun(undefined)
    void execute(pending.tabId, 'all')
  }, [pendingRun, tabs])

  const cancel = async (tabId: string): Promise<void> => {
    const run = runs[tabId]; if (run === undefined) return
    try {
      const result = await api.cancelRun(run.runId)
      setRuns((current) => {
        const value = current[tabId]; if (value === undefined) return current
        return { ...current, [tabId]: { ...value, state: result.state } }
      })
    } catch (cause) { setTabError(tabId, toUiError(cause)) }
  }

  const explain = async (tabId: string, analyze: boolean): Promise<void> => {
    const tab = tabs.find((candidate) => candidate.id === tabId)
    if (tab?.targetRef === undefined) return
    const connection = connections.find((candidate) => candidate.id === tab.targetRef?.connectionId)
    const profile: SqlAuthoringProfile | undefined = connection === undefined ? undefined : manifestFor(drivers, connection.driverId, connection.productId)?.authoring
    const selection: EditorSelection = editorSelection.current.tabId === tabId ? { from: editorSelection.current.from, to: editorSelection.current.to } : { from: 0, to: 0 }
    const sql = profile === undefined ? tab.text : resolveScope(tab.text, selection, profile).sql
    if (sql.trim() === '') return
    if (!(await connectConnection(tab.targetRef.connectionId, tab.targetRef.expectedRevision))) {
      setTabError(tabId, { code: 'client/connection-failed', message: '无法建立数据库连接；请查看连接列表里的状态与错误，修正后重试。' })
      return
    }
    try {
      const result = await api.explain({ target: tab.targetRef, sql, analyze })
      setPlans((current) => ({ ...current, [tabId]: { text: result.text, ...(planSummary(result) === undefined ? {} : { summary: planSummary(result) }), ...(result.tree === undefined ? {} : { tree: result.tree }), analyze, at: Date.now(), ...(result.raw === undefined ? {} : { raw: result.raw }) } }))
      setTabError(tabId, undefined); setOverlay(undefined)
    } catch (cause) { setTabError(tabId, toUiError(cause)) }
  }

  const format = (tabId: string): void => {
    const tab = tabs.find((candidate) => candidate.id === tabId); if (tab === undefined) return
    const connection = connections.find((candidate) => candidate.id === tab.targetRef?.connectionId)
    const profile = connection === undefined ? undefined : manifestFor(drivers, connection.driverId, connection.productId)?.authoring
    if (profile === undefined) return
    const selection = editorSelection.current.tabId === tabId ? { from: editorSelection.current.from, to: editorSelection.current.to } : { from: 0, to: 0 }
    const from = selection.to > selection.from ? selection.from : 0
    const to = selection.to > selection.from ? selection.to : tab.text.length
    const text = tab.text.slice(from, to)
    try {
      const formatted = formatSqlText(text, profile, prefs?.preferences.format)
      if (formatted !== '' && formatted !== text) updateTab(tabId, { text: tab.text.slice(0, from) + formatted + tab.text.slice(to) })
    } catch (cause) { setTabError(tabId, { code: 'database/split-error', message: `格式化失败：${toUiError(cause).message}` }) }
  }

  const setLayoutValue = (key: string, value: string): void => { setLayout((current) => ({ ...current, [key]: value })) }
  const sendToAi = (tabId: string): boolean => {
    const tab = tabs.find((candidate) => candidate.id === tabId)
    if (tab?.targetRef === undefined || tab.text.trim() === '') return false
    if (sessionServices === undefined) { notify('DSH 的会话服务尚未挂载，无法发送到 AI。'); return false }
    const sessionId = layout[`ai.session.${tab.targetRef.connectionId}`]
    if (sessionId === undefined || sessionId === '') { notify('这个连接还没有绑定的对话：先在右侧 AI 面板新建一个对话。'); return false }
    const connection = connections.find((candidate) => candidate.id === tab.targetRef?.connectionId)
    const profile = connection === undefined ? undefined : manifestFor(drivers, connection.driverId, connection.productId)?.authoring
    const selection: EditorSelection = editorSelection.current.tabId === tabId ? { from: editorSelection.current.from, to: editorSelection.current.to } : { from: 0, to: 0 }
    const sql = profile === undefined ? tab.text : resolveScope(tab.text, selection, profile).sql
    try {
      const scope = sessionServices.sessions.scope?.(sessionId)
      const conversation = scope?.get('conversation') as { readonly input: { for(ctx: unknown): { insertQuote(text: string): boolean } } } | undefined
      if (scope === undefined || conversation === undefined) { notify('找不到这个对话的可写草稿。'); return false }
      const inserted = conversation.input.for(scope).insertQuote(sql.replace(/\r\n?/g, '\n'))
      if (!inserted) { notify('对话草稿当前不可写入（可能正在发送）。'); return false }
      setLayoutValue('aiCollapsed', '0')
      notify('SQL 已作为引用放入 AI 对话草稿（尚未发送）。')
      return true
    } catch (cause) { notify(`发送到 AI 失败：${toUiError(cause).message}`); return false }
  }
  const ai: AiPanelBridge | undefined = renderSlot !== undefined && SessionProvider !== undefined
    ? { renderSlot, SessionProvider, sessionServices, report, latestSessionFor: (connectionId) => layout[`ai.session.${connectionId}`], rememberSession: (connectionId, sessionId) => setLayoutValue(`ai.session.${connectionId}`, sessionId ?? '') }
    : undefined

  const toggleManual = async (tabId: string): Promise<void> => {
    if (activeTxForTab(tabId) !== undefined) { notify('当前标签有未结束的事务，请先提交或回滚。'); return }
    setManualTabs((current) => {
      const manual = current[tabId] !== true
      const next = { ...current }
      if (manual) next[tabId] = true; else delete next[tabId]
      notify(manual ? '手动提交：下一次执行将开启事务。' : '已切换为自动提交。')
      return next
    })
  }
  const commit = async (tabId: string): Promise<boolean> => {
    const tx = activeTxForTab(tabId); if (tx === undefined) return false
    try {
      await api.commitTransaction({ transactionId: tx.id })
      await reloadTransactions()
      notify('事务已提交。')
      return true
    } catch (cause) { setTabError(tabId, toUiError(cause)); await reloadTransactions(); return false }
  }
  const rollback = async (tabId: string): Promise<boolean> => {
    const tx = activeTxForTab(tabId); if (tx === undefined) return false
    try {
      await api.rollbackTransaction({ transactionId: tx.id })
      await reloadTransactions()
      notify('事务已回滚。')
      return true
    } catch (cause) { setTabError(tabId, toUiError(cause)); await reloadTransactions(); return false }
  }

  const fetchMore = async (tabId: string, resultId: string): Promise<void> => {
    const run = runs[tabId]; if (run === undefined) return
    setRuns((current) => {
      const value = current[tabId]; if (value === undefined) return current
      return { ...current, [tabId]: { ...value, fetching: { ...value.fetching, [resultId]: true } } }
    })
    try {
      const page = await api.fetchMore({ resultId: resultId as never, count: prefs?.preferences.results.fetchSize })
      setRuns((current) => {
        const value = current[tabId]; if (value === undefined) return current
        const existing = value.results[resultId]
        const rows = page.offset >= (existing?.rows.length ?? 0) ? [...(existing?.rows ?? []), ...page.rows] : [...(existing?.rows ?? []).slice(0, page.offset), ...page.rows]
        return { ...current, [tabId]: { ...value, results: { ...value.results, [resultId]: { info: page.result, rows } }, fetching: { ...value.fetching, [resultId]: false } } }
      })
    } catch (cause) {
      setRuns((current) => {
        const value = current[tabId]; if (value === undefined) return current
        return { ...current, [tabId]: { ...value, error: toUiError(cause), fetching: { ...value.fetching, [resultId]: false } } }
      })
    }
  }
  const fetchAll = async (tabId: string, resultId: string): Promise<void> => {
    for (let pageNumber = 0; pageNumber < 10_000; pageNumber += 1) {
      const run = runs[tabId]
      const info = run?.results[resultId]?.info
      if (run === undefined || info === undefined || !info.hasMore || info.sourceClosed) return
      await fetchMore(tabId, resultId)
      // fetchMore updates React state asynchronously; re-read the fetched slice from the Host before deciding again.
      const after = await api.resultPage({ resultId: resultId as never, offset: 0, limit: 1 })
      if (!after.result.hasMore || after.result.sourceClosed) return
    }
  }
  const releaseResult = async (tabId: string, resultId: string): Promise<void> => {
    try {
      await api.releaseResult({ resultId: resultId as never })
      setRuns((current) => {
        const value = current[tabId]; if (value === undefined) return current
        const results = { ...value.results }; delete results[resultId]
        return { ...current, [tabId]: { ...value, results } }
      })
    } catch (cause) { setTabError(tabId, toUiError(cause)) }
  }

  const startExport = async (tabId: string, format: ExportTaskRequest['format'], sqlOverride?: string): Promise<void> => {
    const tab = tabs.find((candidate) => candidate.id === tabId)
    if (tab?.targetRef === undefined) { setTabError(tabId, { code: 'client/no-target', message: '请先给这个 SQL 标签绑定连接目标。' }); return }
    const sql = sqlOverride ?? tab.text
    if (sql.trim() === '') { setTabError(tabId, { code: 'client/validation', message: '没有可导出的 SQL。' }); return }
    try {
      const task = await api.startExport({ target: tab.targetRef, sql, format })
      setTasks((current) => [task, ...current.filter((candidate) => candidate.id !== task.id)])
      setTasksError(undefined); setOverlay('tasks'); notify(`已创建导出任务 ${task.id}`)
    } catch (cause) { setTabError(tabId, toUiError(cause)) }
  }
  const reloadTasks = async (): Promise<void> => {
    try { setTasks((await api.listTasks()).tasks); setTasksError(undefined) } catch (cause) { setTasksError(toUiError(cause)) }
  }
  const cancelTask = async (taskId: string): Promise<void> => {
    try { await api.cancelTask({ taskId: taskId as never }); setTasks((current) => current.map((task) => task.id === taskId ? { ...task, state: 'stopping' } : task)) }
    catch (cause) { setTasksError(toUiError(cause)) }
  }
  const deleteArtifact = async (artifact: TaskArtifact): Promise<void> => {
    if (!window.confirm('删除该任务产物文件？')) return
    try {
      await api.deleteArtifact({ artifactId: artifact.id })
      setTasks((current) => current.map((task) => ({ ...task, artifacts: task.artifacts.filter((candidate) => candidate.id !== artifact.id) })))
    } catch (cause) { setTasksError(toUiError(cause)) }
  }
  const downloadArtifact = async (artifact: TaskArtifact): Promise<void> => {
    const controller = new AbortController(); const parts: Uint8Array[] = []; let total = 0
    try {
      for await (const chunk of api.downloadArtifact({ artifactId: artifact.id }, controller.signal)) {
        const bytes = base64Bytes(chunk.base64); parts.push(bytes); total += bytes.length
      }
      if (total !== artifact.bytes) throw new Error(`下载字节数 ${total} 与产物登记 ${artifact.bytes} 不一致。`)
      const blob = new Blob(parts as BlobPart[], { type: artifact.mime })
      const url = URL.createObjectURL(blob); const anchor = document.createElement('a'); anchor.href = url; anchor.download = artifact.filename; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (cause) { setTasksError(toUiError(cause)) }
  }
  const savePolicy = async (patch: Partial<AiPolicySettings>): Promise<void> => {
    try { setPolicy(await api.updateAiPolicy(patch)) } catch (cause) { setConfigError(`策略保存失败：${toUiError(cause).message}`) }
  }
  const savePrefs = async (patch: PreferencesPatch, failureLabel = '设置保存失败'): Promise<void> => {
    try { setPrefs(await api.savePreferences(patch)); setConfigError(undefined) }
    catch (cause) { setConfigError(`${failureLabel}：${toUiError(cause).message}`) }
  }
  const loadHistory = (req: HistoryListRequest): Promise<HistoryList> => api.listHistory(req)
  const clearHistory = async (): Promise<void> => { await api.clearHistory() }

  if (booting) return <div className="dc-panel dc-muted" style={{ padding: 16, flex: 1 }} data-dc-loading="">数据库工作台正在装载…</div>
  if (fatal !== undefined || prefs === undefined || policy === undefined) {
    return (
      <div className="dc-panel" style={{ padding: 16, flex: 1, gap: 8 }} data-dc-fatal="">
        <strong>数据库工作台无法打开</strong>
        <div className="dc-error">[{fatal?.code ?? 'client/error'}] {fatal?.message ?? '缺少 bootstrap'}</div>
        <div><button type="button" className="dc-btn" onClick={() => void loadAll()}>重试</button></div>
      </div>
    )
  }

  const context: WorkbenchContextValue = {
    api, mode, drivers, connections, connectionSessions, connectionConnecting, connectionErrors, prefs, policy, selectedConnectionId, selectedConnection, snapshots, snapshotErrors, snapshotLoading,
    tabs, detailTabs, detailFocus, activeTabId, activeDetailId, activeSqlTab, activeDetail, transactions, manualTabs, runs, runErrors, plans,
    notice, configError, overlay, historyTick, tasks, tasksError, layout, contextMenu,
    selectConnection, connectConnection: (id) => connectConnection(id), disconnectConnection, reloadConnections, notify, dismissNotice: () => setNotice(''), createTab, selectTab, selectDetail, updateTab, closeTab,
    openDetail, openObjectDetail, refreshSnapshot, closeDetail, openSqlInTab, rerunSql, clearResults, bindTab, updateSelection, execute, cancel, explain, format, sendToAi, toggleManual, commit, rollback,
    fetchMore, fetchAll, releaseResult, startExport, reloadTasks, cancelTask, deleteArtifact, downloadArtifact, setOverlay, savePolicy, savePrefs,
    loadHistory, clearHistory, setLayoutValue,
  }

  if (mode === 'settings') {
    return <WorkbenchContext.Provider value={context}><SettingsView /></WorkbenchContext.Provider>
  }

  return (
    <WorkbenchContext.Provider value={context}>
      <div data-dc-page="" className="dc-panel" style={{ flex: 1, paddingTop: 'var(--dsh-frame-top-clearance, 0px)' }}>
        <div className="dc-page-row" style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <ConnectionSidebar />
          <div className="dc-panel dc-workarea" data-dc-workarea="" style={{ flex: 1, minWidth: 0 }}>
            <Toolbar />
            {notice !== '' && (
              <div className="dc-muted" role="status" style={{ display: 'flex', gap: 6, alignItems: 'center', padding: '3px 10px', flex: 'none', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-notice="">
                <span style={{ flex: 1 }}>{notice}</span>
                <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => setNotice('')} aria-label="关闭提示">×</button>
              </div>
            )}
            {configError !== undefined && <div className="dc-error" role="alert" style={{ padding: '3px 10px', flex: 'none' }}>{configError}</div>}
            <EditorArea />
            <ResultPane />
            <StatusBar />
          </div>
          {ai !== undefined && <ErrorBoundary report={report}><RefAiPanel bridge={ai} /></ErrorBoundary>}
        </div>
      </div>
    </WorkbenchContext.Provider>
  )
}
