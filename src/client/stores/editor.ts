/**
 * Editor tabs: text only is local state (design §12); run-time ids never live here. Two kinds of tab:
 * SQL editors and connection details (库 / 表 / 会话), the latter opened by double-clicking a connection.
 * A SQL tab carries the database the user picked for it (M3 round 1), together with the connection it was
 * picked on: a run executes in that database while the toolbar shows that connection, else in the
 * connection's configured default database; when the connection has no configured database and nothing
 * was picked, the workbench refuses to run until one is chosen (no silent "no database selected").
 */
import { createStore, type Store } from './snapshot.ts'

export interface SqlTab {
  readonly kind: 'sql'
  readonly id: string
  readonly title: string
  readonly text: string
  /** The database picked for this tab and the connection it belongs to; null = the connection's configured default. */
  readonly database: { readonly connectionId: string; readonly name: string } | null
}

export interface ConnectionTab {
  readonly kind: 'connection'
  readonly id: string
  readonly title: string
  readonly connectionId: string
}

export type EditorTab = SqlTab | ConnectionTab

export interface EditorState {
  readonly tabs: readonly EditorTab[]
  readonly activeId: string
}

export interface EditorStore extends Store<EditorState> {
  setText(id: string, text: string): void
  setActive(id: string): void
  addTab(): string
  /** Puts SQL into a tab: the active one when it is an untouched SQL tab, else a new one; returns the tab id. */
  openSql(text: string): string
  /** Activates the connection's detail tab, opening it when there is none; returns the tab id. */
  openConnection(connectionId: string, title: string): string
  closeTab(id: string): void
  /** Removes every detail tab of a deleted connection (an empty strip gets a fresh SQL tab). */
  closeConnectionTabs(connectionId: string): void
  /** Picks (or clears, with null) the database a SQL tab runs in while the toolbar shows `connectionId`. */
  setDatabase(id: string, connectionId: string, database: string | null): void
  readonly active: () => EditorTab
}

export function createEditorStore(newId: () => string = () => Math.random().toString(36).slice(2, 10)): EditorStore {
  const first: SqlTab = { kind: 'sql', id: newId(), title: 'SQL 1', text: 'SELECT VERSION() AS version, DATABASE() AS db, NOW() AS now;\n', database: null }
  const store = createStore<EditorState>({ tabs: [first], activeId: first.id })
  const freshSql = (): SqlTab => ({
    kind: 'sql', id: newId(), title: `SQL ${store.getSnapshot().tabs.filter((tab) => tab.kind === 'sql').length + 1}`, text: '', database: null,
  })
  const replaceTabs = (tabs: readonly EditorTab[], activeId: string): void => {
    if (tabs.length === 0) {
      const replacement = freshSql()
      store.set({ tabs: [replacement], activeId: replacement.id })
      return
    }
    store.set({ tabs, activeId })
  }
  return {
    ...store,
    setText(id, text) { store.update((s) => ({ ...s, tabs: s.tabs.map((tab) => tab.kind === 'sql' && tab.id === id ? { ...tab, text } : tab) })) },
    setActive(id) { store.update((s) => ({ ...s, activeId: id })) },
    addTab() {
      const tab = freshSql()
      store.update((s) => ({ ...s, tabs: [...s.tabs, tab], activeId: tab.id }))
      return tab.id
    },
    openSql(text) {
      const s = store.getSnapshot()
      const active = s.tabs.find((tab) => tab.id === s.activeId)
      if (active !== undefined && active.kind === 'sql' && active.text.trim() === '') {
        store.update((state) => ({ ...state, tabs: state.tabs.map((tab) => (tab.id === active.id ? { ...tab, text } : tab)) }))
        return active.id
      }
      const tab: SqlTab = { ...freshSql(), text }
      store.update((state) => ({ ...state, tabs: [...state.tabs, tab], activeId: tab.id }))
      return tab.id
    },
    openConnection(connectionId, title) {
      const existing = store.getSnapshot().tabs.find((tab) => tab.kind === 'connection' && tab.connectionId === connectionId)
      if (existing !== undefined) {
        // The title follows the connection's current name.
        store.update((s) => ({ ...s, tabs: s.tabs.map((tab) => (tab.id === existing.id ? { ...tab, title } : tab)), activeId: existing.id }))
        return existing.id
      }
      const tab: ConnectionTab = { kind: 'connection', id: newId(), title, connectionId }
      store.update((s) => ({ ...s, tabs: [...s.tabs, tab], activeId: tab.id }))
      return tab.id
    },
    closeTab(id) {
      const s = store.getSnapshot()
      const tabs = s.tabs.filter((tab) => tab.id !== id)
      replaceTabs(tabs, s.activeId === id ? tabs[tabs.length - 1]?.id ?? '' : s.activeId)
    },
    closeConnectionTabs(connectionId) {
      const s = store.getSnapshot()
      const kept = s.tabs.filter((tab) => !(tab.kind === 'connection' && tab.connectionId === connectionId))
      if (kept.length === s.tabs.length) return
      replaceTabs(kept, kept.some((tab) => tab.id === s.activeId) ? s.activeId : kept[kept.length - 1]?.id ?? '')
    },
    setDatabase(id, connectionId, database) {
      store.update((s) => ({
        ...s,
        tabs: s.tabs.map((tab) => (tab.kind === 'sql' && tab.id === id ? { ...tab, database: database === null ? null : { connectionId, name: database } } : tab)),
      }))
    },
    active: () => store.getSnapshot().tabs.find((tab) => tab.id === store.getSnapshot().activeId) ?? store.getSnapshot().tabs[0]!,
  }
}
