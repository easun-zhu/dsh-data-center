/**
 * Editor tabs: text only is local state (design §12); run-time ids never live here. Two kinds of tab:
 * SQL editors and connection details (库 / 表 / 会话), the latter opened by double-clicking a connection.
 * A SQL tab carries the database the user picked for it (M3 round 1), together with the connection it was
 * picked on: a run executes in that database while the toolbar shows that connection, else in the
 * connection's configured default database; when the connection has no configured database and nothing
 * was picked, the workbench refuses to run until one is chosen (no silent "no database selected").
 *
 * The strip starts empty and may be emptied (M3 round 11): no sample tab appears on its own, and closing
 * the last tab leaves an empty editor with a way to open a new one. What the user left is restored by
 * `stores/editor-persistence.ts`, which also saves every change.
 */
import type { EditorLayout, EditorTabConnection, EditorTabRecord, EditorTabSql } from '../../shared/index.ts'
import { createStore, type Store } from './snapshot.ts'

export type SqlTab = EditorTabSql
export type ConnectionTab = EditorTabConnection
export type EditorTab = EditorTabRecord

export interface EditorState {
  readonly tabs: readonly EditorTab[]
  /** The active tab; null while the strip is empty. */
  readonly activeId: string | null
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
  /** Removes every detail tab of a deleted connection. */
  closeConnectionTabs(connectionId: string): void
  /** Picks (or clears, with null) the database a SQL tab runs in while the toolbar shows `connectionId`. */
  setDatabase(id: string, connectionId: string, database: string | null): void
  /** The strip as it is persisted (design §12). */
  snapshot(): EditorLayout
  /**
   * Replays a saved strip, only while the store is still empty (never over what the user already opened).
   * A tab failing `keep` is dropped; the active tab falls back to the last one, or null when nothing is left.
   */
  restore(layout: EditorLayout | null | undefined, keep?: (tab: EditorTab) => boolean): void
  /** The active tab, undefined while the strip is empty. */
  readonly active: () => EditorTab | undefined
}

export function createEditorStore(newId: () => string = () => Math.random().toString(36).slice(2, 10)): EditorStore {
  const store = createStore<EditorState>({ tabs: [], activeId: null })
  /** `SQL n` with n one past the highest number still open, so restored and new tabs never share a title. */
  const nextSqlTitle = (): string => {
    const numbers = store.getSnapshot().tabs.flatMap((tab) => {
      const match = tab.kind === 'sql' ? /^SQL (\d+)$/.exec(tab.title) : null
      return match === null ? [] : [Number(match[1])]
    })
    return `SQL ${Math.max(0, ...numbers.filter(Number.isFinite)) + 1}`
  }
  const freshSql = (): SqlTab => ({ kind: 'sql', id: newId(), title: nextSqlTitle(), text: '', database: null })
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
      // Closing the active tab activates the last remaining one; closing the last leaves an empty strip.
      const s = store.getSnapshot()
      const tabs = s.tabs.filter((tab) => tab.id !== id)
      const activeId = s.activeId === id ? tabs[tabs.length - 1]?.id ?? null : s.activeId
      store.set({ tabs, activeId })
    },
    closeConnectionTabs(connectionId) {
      const s = store.getSnapshot()
      const kept = s.tabs.filter((tab) => !(tab.kind === 'connection' && tab.connectionId === connectionId))
      if (kept.length === s.tabs.length) return
      store.set({ tabs: kept, activeId: kept.some((tab) => tab.id === s.activeId) ? s.activeId : kept[kept.length - 1]?.id ?? null })
    },
    setDatabase(id, connectionId, database) {
      store.update((s) => ({
        ...s,
        tabs: s.tabs.map((tab) => (tab.kind === 'sql' && tab.id === id ? { ...tab, database: database === null ? null : { connectionId, name: database } } : tab)),
      }))
    },
    snapshot() {
      const s = store.getSnapshot()
      return { tabs: s.tabs, activeId: s.activeId }
    },
    restore(layout, keep) {
      const s = store.getSnapshot()
      if (s.tabs.length > 0 || layout === null || layout === undefined) return
      const tabs = layout.tabs.filter((tab) => keep?.(tab) ?? true)
      const activeId = layout.activeId !== null && tabs.some((tab) => tab.id === layout.activeId) ? layout.activeId : tabs[tabs.length - 1]?.id ?? null
      store.set({ tabs, activeId })
    },
    active: () => {
      const s = store.getSnapshot()
      return s.tabs.find((tab) => tab.id === s.activeId) ?? s.tabs[0]
    },
  }
}
