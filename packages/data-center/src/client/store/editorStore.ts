/**
 * SQL tabs, connection-detail tabs and the working connection selection. A tab executes against
 * exactly its own `targetRef`; nothing here guesses a replacement connection: restored tabs keep
 * their saved target and `bindingOf` reports `missing` / `changed` so the toolbar can ask for a
 * rebind. Switching the working connection from the sidebar activates that connection's last-used
 * SQL tab when one is already open; the SQL toolbar dropdown instead calls `bindTarget` for the
 * active tab. Workspace persistence is delegated to the debounced writer installed by the composer
 * (`persist()`), which reads `document()` at flush time.
 */
import type { ObjectInfo } from '@dsh-data-center/driver-sdk/wire'
import type { ConnectionView, DriverCatalogView, EditorTabRecord, TargetRequest, WorkspaceDocument } from '../../shared/types.ts'
import { t } from '../i18n.ts'
import { newId, scriptNameOf, titleOf, targetFromConnection } from '../workbench/helpers.ts'
import { targetBinding, type TargetBinding } from '../workbench/target-binding.ts'
import type { DetailFocus, DetailTab } from '../workbench/view-model.ts'
import type { EditorSelection } from '../workbench/sql.ts'
import type { UiStore } from './uiStore.ts'
import { createEmitter, createStateStore, type Emitter, type StateStore } from './store.ts'

export interface EditorState {
  readonly tabs: readonly EditorTabRecord[]
  readonly activeTabId: string | null
  readonly detailTabs: readonly DetailTab[]
  readonly activeDetailId: string | undefined
  readonly detailFocus: DetailFocus | undefined
  /** The connection new tabs inherit; only an explicit selection sets it. */
  readonly selectedConnectionId: string
  readonly hydrated: boolean
}

/** Non-persisted CodeMirror view of a tab: document, selection and undo history as JSON, plus the scroll offset. */
export interface EditorViewState {
  readonly json: unknown
  readonly scrollTop: number
  readonly scrollLeft: number
}

export interface EditorStoreDependencies {
  readonly drivers: () => DriverCatalogView
  readonly connections: () => readonly ConnectionView[]
  readonly connect: (connectionId: string, expectedRevision?: number) => Promise<boolean>
  readonly ui: Pick<UiStore, 'notify' | 'dismissNotice' | 'setOverlay'>
  /** Debounced workspace write; a no-op until the composer installs the preferences writer. */
  readonly persist: () => void
}

export interface EditorStore {
  readonly store: StateStore<EditorState>
  /**
   * Makes `id` the connection new tabs inherit and highlights it. Activates the connection's
   * last-used SQL tab when one exists; otherwise the active editor stays as it is. Never dials or
   * rewrites a tab's targetRef.
   */
  pickConnection(id: string): void
  /** `pickConnection` plus an on-demand dial (sidebar, menu "连接", explicit actions). */
  selectConnection(id: string): void
  activateTab(id: string): void
  activateDetail(id: string | undefined): void
  /** New SQL tab inheriting `connection`'s current target (unbound when no connection is selected). */
  createTab(connection?: ConnectionView): string
  openSqlInTab(sql: string, title?: string, connectionId?: string): string
  closeTab(id: string): void
  bindTarget(tabId: string, connection: ConnectionView | undefined): void
  /**
   * Binds a tab to a saved script (folder-rooted path), renames it after the file and records the
   * exact content snapshot the write captured. Edits made while a save is in flight therefore stay
   * dirty instead of being cleared by the late response.
   */
  setScriptPath(tabId: string, path: string | undefined, title?: string, savedText?: string): void
  setText(tabId: string, text: string): void
  patchTarget(tabId: string, target: TargetRequest): void
  openDetail(connectionId: string): void
  openObjectDetail(connectionId: string, object: ObjectInfo, section?: 'columns' | 'data', namespace?: string): void
  closeDetail(id: string): void
  /** Restores the saved document once; dead targets are reported by `bindingOf`, never rewritten. */
  restore(workspace: WorkspaceDocument, connections: readonly ConnectionView[]): void
  /** Drops every tab whose connection no longer exists (the runs are released by the composer). */
  removeConnections(removed: readonly ConnectionView[]): readonly string[]
  updateSelection(tabId: string, from: number, to: number): void
  selectionOf(tabId: string): EditorSelection
  /** Remembers a tab's editor view (caret, undo history, scroll) so it resumes where it left off after a tab or panel switch. */
  saveViewState(tabId: string, state: EditorViewState): void
  viewStateOf(tabId: string): EditorViewState | undefined
  tabOf(tabId: string): EditorTabRecord | undefined
  bindingOf(tabId: string): TargetBinding
  document(): WorkspaceDocument
  /** Every tab closure (user, removed connection) so run/result stores can release Host resources. */
  readonly onTabClosed: Emitter<string>
}

type NewTab = { readonly text: string; readonly title: string; readonly connection?: ConnectionView }
interface MutableSelection { tabId: string; from: number; to: number }

const INITIAL: EditorState = { tabs: [], activeTabId: null, detailTabs: [], activeDetailId: undefined, detailFocus: undefined, selectedConnectionId: '', hydrated: false }

export function selectActiveSqlTab(state: EditorState): EditorTabRecord | undefined {
  return state.activeTabId === null ? undefined : state.tabs.find((tab) => tab.id === state.activeTabId)
}
export function selectActiveDetail(state: EditorState): DetailTab | undefined {
  return state.activeDetailId === undefined ? undefined : state.detailTabs.find((tab) => tab.id === state.activeDetailId)
}
export function selectActiveEditorId(state: EditorState): string | undefined {
  return selectActiveDetail(state)?.id ?? selectActiveSqlTab(state)?.id
}
/**
 * The connection the active editor targets (detail tab first, then the SQL tab), or `''` when the
 * active editor has no target or its connection no longer exists. The toolbar picker shows this
 * connection: `activateTab` / `activateDetail` keep it in step on user switches, and restore /
 * removal apply the same rule so a restored tab never runs against a target the picker hides.
 */
export function connectionOfActiveEditor(state: EditorState, connections: readonly ConnectionView[]): string {
  const detail = selectActiveDetail(state)
  const id = detail !== undefined ? detail.connectionId : selectActiveSqlTab(state)?.targetRef?.connectionId
  return id !== undefined && connections.some((connection) => connection.id === id) ? id : ''
}

export function createEditorStore(deps: EditorStoreDependencies): EditorStore {
  const state = createStateStore<EditorState>(INITIAL)
  const onTabClosed = createEmitter<string>()
  const selection: MutableSelection = { tabId: '', from: 0, to: 0 }
  const viewStates = new Map<string, EditorViewState>()
  /** Content known to be on disk for each bound tab; absent for a dirty tab restored without its old snapshot. */
  const savedTexts = new Map<string, string>()
  /** Last SQL tab activated for each connection, so switching back resumes where the user left off. */
  const lastSqlTabByConnection = new Map<string, string>()
  let focusNonce = 0
  const tabOf = (id: string): EditorTabRecord | undefined => state.get().tabs.find((tab) => tab.id === id)
  const hasConnection = (id: string): boolean => deps.connections().some((connection) => connection.id === id)
  const rememberTab = (tab: EditorTabRecord | undefined): void => {
    const connectionId = tab?.targetRef?.connectionId
    if (tab !== undefined && connectionId !== undefined) lastSqlTabByConnection.set(connectionId, tab.id)
  }
  const forgetTab = (tabId: string): void => {
    for (const [connectionId, remembered] of lastSqlTabByConnection) {
      if (remembered === tabId) lastSqlTabByConnection.delete(connectionId)
    }
  }
  const rememberIfActive = (tabId: string): void => {
    const current = state.get()
    if (current.activeDetailId === undefined && current.activeTabId === tabId) rememberTab(current.tabs.find((tab) => tab.id === tabId))
  }
  const sqlTabForConnection = (connectionId: string): EditorTabRecord | undefined => {
    const tabs = state.get().tabs
    const rememberedId = lastSqlTabByConnection.get(connectionId)
    const remembered = rememberedId === undefined ? undefined : tabs.find((tab) => tab.id === rememberedId && tab.targetRef?.connectionId === connectionId)
    if (remembered !== undefined) return remembered
    for (let index = tabs.length - 1; index >= 0; index -= 1) {
      const tab = tabs[index]!
      if (tab.targetRef?.connectionId === connectionId) return tab
    }
    return undefined
  }
  const setWorkingConnection = (id: string, dial: boolean): void => {
    state.update((current) => (current.selectedConnectionId === id ? current : { ...current, selectedConnectionId: id }))
    if (dial) void deps.connect(id)
  }
  /** Activates an existing SQL tab for `connectionId`; returns false when the connection has none. */
  const activateConnectionTab = (connectionId: string): boolean => {
    const tab = sqlTabForConnection(connectionId)
    if (tab === undefined) return false
    lastSqlTabByConnection.set(connectionId, tab.id)
    const changed = state.update((current) => (
      current.selectedConnectionId === connectionId && current.activeTabId === tab.id && current.activeDetailId === undefined && current.detailFocus === undefined
        ? current
        : { ...current, selectedConnectionId: connectionId, activeTabId: tab.id, activeDetailId: undefined, detailFocus: undefined }
    ))
    if (changed) {
      deps.ui.setOverlay(undefined)
      deps.persist()
    }
    return true
  }

  const insertTab = (draft: NewTab, select: boolean): string => {
    const target = draft.connection === undefined ? undefined : targetFromConnection(draft.connection, deps.drivers())
    const id = newId('tab')
    const tab: EditorTabRecord = { id, title: draft.title, text: draft.text, ...(target === undefined ? {} : { targetRef: target }), createdAt: Date.now() }
    state.update((current) => ({
      ...current,
      // New SQL tabs stay at the front of the strip, so they always land on its first page.
      tabs: [tab, ...current.tabs],
      ...(select ? { activeTabId: id, activeDetailId: undefined, detailFocus: undefined } : {}),
      ...(draft.connection === undefined ? {} : { selectedConnectionId: draft.connection.id }),
    }))
    if (select) {
      if (target !== undefined) lastSqlTabByConnection.set(target.connectionId, id)
      deps.ui.setOverlay(undefined)
      deps.ui.dismissNotice()
      if (draft.connection !== undefined) void deps.connect(draft.connection.id)
    }
    deps.persist()
    return id
  }

  const pickConnection = (id: string): void => {
    if (!activateConnectionTab(id)) setWorkingConnection(id, false)
  }
  const selectConnection = (id: string): void => {
    pickConnection(id)
    void deps.connect(id)
  }

  return {
    store: state,
    onTabClosed,
    pickConnection,
    selectConnection,
    activateTab: (id) => {
      const tab = tabOf(id)
      if (tab === undefined) return
      state.update((current) => ({ ...current, activeDetailId: undefined, activeTabId: id, detailFocus: undefined }))
      deps.ui.setOverlay(undefined)
      rememberTab(tab)
      const connectionId = tab.targetRef?.connectionId
      if (connectionId !== undefined && hasConnection(connectionId)) setWorkingConnection(connectionId, true)
    },
    activateDetail: (id) => {
      state.update((current) => ({ ...current, activeDetailId: id, detailFocus: undefined }))
      if (id === undefined) return
      const detail = state.get().detailTabs.find((tab) => tab.id === id)
      if (detail !== undefined) setWorkingConnection(detail.connectionId, true)
      deps.ui.setOverlay(undefined)
    },
    createTab: (connection) => {
      const count = state.get().tabs.length + 1
      return insertTab({ text: '', title: `SQL ${count}`, ...(connection === undefined ? {} : { connection }) }, true)
    },
    openSqlInTab: (sql, title, connectionId) => {
      const selected = state.get().selectedConnectionId
      const connection = deps.connections().find((candidate) => candidate.id === (connectionId ?? selected))
      const count = state.get().tabs.length + 1
      return insertTab({ text: sql, title: title ?? titleOf(sql, `SQL ${count}`), ...(connection === undefined ? {} : { connection }) }, true)
    },
    closeTab: (id) => {
      const before = state.get()
      const closedIndex = before.tabs.findIndex((tab) => tab.id === id)
      const rest = before.tabs.filter((tab) => tab.id !== id)
      // Activate the tab that takes the closed tab's place (or the new last tab at the right edge).
      // New tabs are inserted at the front, so falling back to the rightmost tab would jump to the oldest.
      const fallback = rest[Math.min(Math.max(closedIndex, 0), rest.length - 1)]?.id ?? null
      state.update((current) => ({
        ...current,
        tabs: rest,
        activeTabId: current.activeTabId === id ? fallback : current.activeTabId,
      }))
      forgetTab(id)
      const activeTabId = state.get().activeTabId
      if (activeTabId !== null) rememberIfActive(activeTabId)
      onTabClosed.emit(id)
      viewStates.delete(id)
      savedTexts.delete(id)
      deps.persist()
    },
    bindTarget: (tabId, connection) => {
      if (connection === undefined) {
        forgetTab(tabId)
        state.update((current) => ({ ...current, tabs: current.tabs.map((tab) => tab.id === tabId ? { ...tab, targetRef: undefined } : tab) }))
        deps.persist()
        return
      }
      forgetTab(tabId)
      state.update((current) => ({
        ...current,
        selectedConnectionId: connection.id,
        tabs: current.tabs.map((tab) => tab.id === tabId ? { ...tab, targetRef: targetFromConnection(connection, deps.drivers()) } : tab),
      }))
      rememberIfActive(tabId)
      deps.ui.notify(t('标签已重绑到「{name}」rev {revision}。', { name: connection.name, revision: connection.revision }))
      void deps.connect(connection.id, connection.revision)
      deps.persist()
    },
    setScriptPath: (tabId, path, title, savedText) => {
      const existing = tabOf(tabId)
      if (existing === undefined) return
      if (path === undefined) {
        savedTexts.delete(tabId)
        state.update((current) => ({
          ...current,
          tabs: current.tabs.map((tab) => tab.id !== tabId ? tab : {
            ...tab, scriptPath: undefined, dirty: undefined, ...(title === undefined ? {} : { title }),
          }),
        }))
      } else {
        const baseline = savedText ?? existing.text
        savedTexts.set(tabId, baseline)
        state.update((current) => ({
          ...current,
          tabs: current.tabs.map((tab) => tab.id !== tabId ? tab : {
            ...tab, scriptPath: path, title: title ?? scriptNameOf(path), dirty: existing.text !== baseline,
          }),
        }))
      }
      deps.persist()
    },
    setText: (tabId, text) => {
      state.update((current) => ({ ...current, tabs: current.tabs.map((tab) => {
        if (tab.id !== tabId || tab.text === text) return tab
        if (tab.scriptPath !== undefined) {
          const baseline = savedTexts.get(tabId)
          return { ...tab, text, dirty: baseline === undefined ? true : text !== baseline }
        }
        const fallback = tab.title.startsWith('SQL ') ? tab.title : `SQL ${current.tabs.findIndex((candidate) => candidate.id === tabId) + 1}`
        return { ...tab, text, title: titleOf(text, fallback), dirty: undefined }
      }) }))
      deps.persist()
    },
    patchTarget: (tabId, target) => {
      forgetTab(tabId)
      state.update((current) => ({ ...current, tabs: current.tabs.map((tab) => tab.id === tabId ? { ...tab, targetRef: target } : tab) }))
      rememberIfActive(tabId)
      deps.persist()
    },
    openDetail: (connectionId) => {
      const connection = deps.connections().find((candidate) => candidate.id === connectionId)
      if (connection === undefined) return
      state.update((current) => ({ ...current, detailFocus: undefined, selectedConnectionId: connectionId }))
      void deps.connect(connectionId)
      const existing = state.get().detailTabs.find((tab) => tab.connectionId === connectionId)
      if (existing !== undefined) { state.update((current) => ({ ...current, activeDetailId: existing.id })); deps.ui.setOverlay(undefined); return }
      const detail: DetailTab = { id: newId('detail'), connectionId, title: connection.name }
      state.update((current) => ({ ...current, detailTabs: [...current.detailTabs, detail], activeDetailId: detail.id }))
      deps.ui.setOverlay(undefined)
      deps.persist()
    },
    openObjectDetail: (connectionId, object, section = 'columns', namespace) => {
      const connection = deps.connections().find((candidate) => candidate.id === connectionId)
      if (connection === undefined) return
      const defaultNamespace = targetFromConnection(connection, deps.drivers()).namespace?.[0] ?? ''
      focusNonce += 1
      const focus: DetailFocus = {
        connectionId, object, section, nonce: focusNonce,
        namespace: namespace ?? (object.schema === undefined || object.schema === '' ? defaultNamespace : object.schema),
      }
      const existing = state.get().detailTabs.find((tab) => tab.connectionId === connectionId)
      const detail: DetailTab = existing ?? { id: newId('detail'), connectionId, title: connection.name }
      state.update((current) => ({
        ...current,
        selectedConnectionId: connectionId,
        detailFocus: focus,
        activeDetailId: detail.id,
        detailTabs: existing === undefined ? [...current.detailTabs, detail] : current.detailTabs,
      }))
      void deps.connect(connectionId)
      deps.ui.setOverlay(undefined)
      if (existing === undefined) deps.persist()
    },
    closeDetail: (id) => {
      const closing = state.get().detailTabs.find((tab) => tab.id === id)
      const live = deps.connections()
      state.update((current) => {
        const next: EditorState = {
          ...current,
          detailTabs: current.detailTabs.filter((tab) => tab.id !== id),
          activeDetailId: current.activeDetailId === id ? undefined : current.activeDetailId,
        }
        // The detail in front was what the picker showed: hand it back to the SQL tab now in front.
        const reselect = current.activeDetailId === id && closing !== undefined && current.selectedConnectionId === closing.connectionId
        return reselect ? { ...next, selectedConnectionId: connectionOfActiveEditor(next, live) } : next
      })
      deps.persist()
    },
    restore: (workspace, connections) => {
      if (state.get().hydrated) return
      // Older workspace documents could have overwritten a bound tab's title with its SQL first
      // line. The file path is authoritative, so restoring always puts the real file name back.
      const tabs = workspace.tabs.map((tab) => tab.scriptPath === undefined ? tab : { ...tab, title: scriptNameOf(tab.scriptPath) })
      const detailTabs = (workspace.detailTabs ?? []).filter((tab) => connections.some((connection) => connection.id === tab.connectionId))
      const activeDetailId = workspace.activeDetailId ?? undefined
      const next: EditorState = {
        tabs,
        activeTabId: tabs.some((tab) => tab.id === workspace.activeTabId) ? workspace.activeTabId : tabs[0]?.id ?? null,
        detailTabs,
        activeDetailId: detailTabs.some((tab) => tab.id === activeDetailId) ? activeDetailId : undefined,
        detailFocus: undefined,
        selectedConnectionId: '',
        hydrated: true,
      }
      lastSqlTabByConnection.clear()
      savedTexts.clear()
      for (const tab of tabs) {
        const connectionId = tab.targetRef?.connectionId
        if (connectionId !== undefined && connections.some((connection) => connection.id === connectionId)) lastSqlTabByConnection.set(connectionId, tab.id)
        if (tab.scriptPath !== undefined && tab.dirty !== true) savedTexts.set(tab.id, tab.text)
      }
      if (next.activeDetailId === undefined && next.activeTabId !== null) rememberTab(tabs.find((tab) => tab.id === next.activeTabId))
      // A restored SQL tab keeps its explicit targetRef; the picker must show that connection
      // instead of "选择连接…" while the tab can still execute against it.
      state.set({ ...next, selectedConnectionId: connectionOfActiveEditor(next, connections) })
    },
    removeConnections: (removed) => {
      const before = state.get()
      const gone = new Set<string>(removed.map((connection) => connection.id))
      const doomed = before.tabs.filter((tab) => tab.targetRef !== undefined && gone.has(tab.targetRef.connectionId)).map((tab) => tab.id)
      const lostDetail = before.detailTabs.some((tab) => gone.has(tab.connectionId))
      const lostPick = gone.has(before.selectedConnectionId)
      if (doomed.length === 0 && !lostDetail && !lostPick) return []
      const kept = before.tabs.filter((tab) => !doomed.includes(tab.id))
      const detailTabs = before.detailTabs.filter((tab) => !gone.has(tab.connectionId))
      const live = deps.connections()
      state.update((current) => {
        const next: EditorState = {
          ...current,
          tabs: kept,
          activeTabId: current.activeTabId !== null && kept.some((tab) => tab.id === current.activeTabId) ? current.activeTabId : kept[kept.length - 1]?.id ?? null,
          detailTabs,
          activeDetailId: detailTabs.some((tab) => tab.id === current.activeDetailId) ? current.activeDetailId : undefined,
          detailFocus: current.detailFocus !== undefined && gone.has(current.detailFocus.connectionId) ? undefined : current.detailFocus,
          selectedConnectionId: gone.has(current.selectedConnectionId) ? '' : current.selectedConnectionId,
        }
        // The removed connection was the picked one: fall back to what the active editor targets.
        return { ...next, selectedConnectionId: gone.has(current.selectedConnectionId) ? connectionOfActiveEditor(next, live) : current.selectedConnectionId }
      })
      for (const id of doomed) forgetTab(id)
      for (const connection of removed) lastSqlTabByConnection.delete(connection.id)
      const activeTabId = state.get().activeTabId
      if (activeTabId !== null) rememberIfActive(activeTabId)
      for (const id of doomed) onTabClosed.emit(id)
      for (const id of doomed) viewStates.delete(id)
      for (const id of doomed) savedTexts.delete(id)
      deps.persist()
      return doomed
    },
    updateSelection: (tabId, from, to) => { selection.tabId = tabId; selection.from = from; selection.to = to },
    selectionOf: (tabId) => (selection.tabId === tabId ? { from: selection.from, to: selection.to } : { from: 0, to: 0 }),
    saveViewState: (tabId, state) => { viewStates.set(tabId, state) },
    viewStateOf: (tabId) => viewStates.get(tabId),
    tabOf,
    bindingOf: (tabId) => targetBinding(tabOf(tabId)?.targetRef, deps.connections()),
    document: () => {
      const current = state.get()
      return {
        schemaVersion: 1,
        tabs: current.tabs,
        activeTabId: selectActiveSqlTab(current)?.id ?? null,
        detailTabs: current.detailTabs,
        activeDetailId: selectActiveDetail(current)?.id ?? null,
      }
    },
  }
}
