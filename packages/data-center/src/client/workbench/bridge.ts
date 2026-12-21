/** Shared view model for the restored workbench. State lives in Workbench.tsx; this module only types it. */
import { createContext, useContext } from 'react'
import type { CellValue, ObjectInfo, PlanTree } from '@dsh-data-center/driver-sdk/wire'
import type {
  AiPolicy, AiPolicySettings, ConnectionSessionView, ConnectionView, DriverCatalogView, EditorTabRecord, ExportTaskRequest, HistoryList, HistoryListRequest,
  PreferencesPatch, PreferencesView, ResultSetInfo, RunEvent, RunId, RunSnapshot, RunState, TargetRequest, TargetSnapshot,
  TaskArtifact, TaskView, TransactionView,
} from '../../shared/types.ts'
import type { DatabaseApi } from '../generated-api.ts'
import type { UiError } from '../api.ts'
import type { ContextMenuBindingsLike } from './context-menu.ts'

export type WorkbenchMode = 'workbench' | 'settings'
export type RunScopeMode = 'current' | 'all'
export type ResultOverlay = 'history' | 'tasks' | undefined

export interface ResultView {
  readonly info: ResultSetInfo
  readonly rows: readonly (readonly CellValue[])[]
}

export interface RunView {
  readonly runId: RunId
  state: RunState
  events: readonly RunEvent[]
  readonly results: Record<string, ResultView>
  readonly fetching: Record<string, boolean>
  error?: UiError
  snapshot?: RunSnapshot
}

export interface PlanView {
  readonly text: string
  readonly summary?: string
  readonly tree?: PlanTree
  readonly analyze: boolean
  readonly at: number
  readonly raw?: unknown
}

export interface DetailTab {
  readonly id: string
  readonly connectionId: string
  readonly title: string
}
export interface DetailFocus {
  readonly connectionId: string
  readonly namespace: string
  readonly object: ObjectInfo
  readonly section: 'columns' | 'data'
  readonly nonce: number
}

export interface WorkbenchContextValue {
  readonly api: DatabaseApi
  readonly mode: WorkbenchMode
  readonly drivers: DriverCatalogView
  readonly connections: readonly ConnectionView[]
  readonly connectionSessions: Readonly<Record<string, ConnectionSessionView>>
  readonly connectionConnecting: Readonly<Record<string, boolean>>
  readonly connectionErrors: Readonly<Record<string, UiError>>
  readonly prefs: PreferencesView
  readonly policy: AiPolicy
  readonly selectedConnectionId: string
  readonly selectedConnection: ConnectionView | undefined
  readonly snapshots: Readonly<Record<string, TargetSnapshot>>
  readonly snapshotErrors: Readonly<Record<string, UiError>>
  readonly snapshotLoading: Readonly<Record<string, boolean>>
  readonly tabs: readonly EditorTabRecord[]
  readonly detailTabs: readonly DetailTab[]
  readonly detailFocus: DetailFocus | undefined
  readonly activeTabId: string | null
  readonly activeDetailId: string | undefined
  readonly activeSqlTab: EditorTabRecord | undefined
  readonly activeDetail: DetailTab | undefined
  readonly transactions: readonly TransactionView[]
  readonly manualTabs: Readonly<Record<string, boolean>>
  readonly runs: Readonly<Record<string, RunView>>
  readonly runErrors: Readonly<Record<string, UiError>>
  readonly plans: Readonly<Record<string, PlanView>>
  readonly notice: string
  readonly configError: string | undefined
  readonly overlay: ResultOverlay
  readonly historyTick: number
  readonly tasks: readonly TaskView[]
  readonly tasksError: UiError | undefined
  readonly layout: Readonly<Record<string, string>>
  readonly contextMenu: ContextMenuBindingsLike

  selectConnection(id: string): void
  connectConnection(id: string): Promise<boolean>
  disconnectConnection(id: string): Promise<void>
  reloadConnections(): Promise<void>
  notify(message: string): void
  dismissNotice(): void
  createTab(): void
  selectTab(id: string): void
  selectDetail(id: string | undefined): void
  updateTab(id: string, patch: Partial<EditorTabRecord>): void
  closeTab(id: string): void
  openDetail(connectionId: string): void
  openObjectDetail(connectionId: string, object: ObjectInfo, section?: 'columns' | 'data', namespace?: string): void
  refreshSnapshot(connectionId: string): Promise<void>
  closeDetail(id: string): void
  openSqlInTab(sql: string, title?: string, connectionId?: string): void
  rerunSql(connectionId: string, sql: string): void
  clearResults(tabId: string): void
  bindTab(tabId: string, connection: ConnectionView | undefined): void
  updateSelection(tabId: string, from: number, to: number): void
  execute(tabId: string, mode?: RunScopeMode, sqlOverride?: string): Promise<void>
  cancel(tabId: string): Promise<void>
  explain(tabId: string, analyze: boolean): Promise<void>
  format(tabId: string): void
  sendToAi(tabId: string): boolean
  toggleManual(tabId: string): Promise<void>
  commit(tabId: string): Promise<boolean>
  rollback(tabId: string): Promise<boolean>
  fetchMore(tabId: string, resultId: string): Promise<void>
  fetchAll(tabId: string, resultId: string): Promise<void>
  releaseResult(tabId: string, resultId: string): Promise<void>
  startExport(tabId: string, format: ExportTaskRequest['format'], sqlOverride?: string): Promise<void>
  reloadTasks(): Promise<void>
  cancelTask(taskId: string): Promise<void>
  deleteArtifact(artifact: TaskArtifact): Promise<void>
  downloadArtifact(artifact: TaskArtifact): Promise<void>
  setOverlay(overlay: ResultOverlay): void
  savePolicy(patch: Partial<AiPolicySettings>): Promise<void>
  savePrefs(patch: PreferencesPatch, failureLabel?: string): Promise<void>
  loadHistory(req: HistoryListRequest): Promise<HistoryList>
  clearHistory(): Promise<void>
  setLayoutValue(key: string, value: string): void
}

export const WorkbenchContext = createContext<WorkbenchContextValue | null>(null)

export function useWorkbench(): WorkbenchContextValue {
  const value = useContext(WorkbenchContext)
  if (value === null) throw new Error('Database workbench context is not mounted.')
  return value
}
