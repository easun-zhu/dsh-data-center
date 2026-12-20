/**
 * Editor persistence (design §12 store `editor`): the strip as the user left it — SQL text, each tab's
 * database, connection detail tabs, the active tab — is restored once when the workbench opens, and every
 * later change is saved after a quiet period, so typing does not write per keystroke. Nothing here may
 * break the workbench: a Host that cannot be reached, or a strip it refuses, leaves the tabs in memory only.
 * A restored detail tab is kept only while its connection exists; the list may still be loading at restore
 * time, so the check runs again once it is in. The strip is never saved before the restore landed, or the
 * empty starting state would overwrite what the user left.
 */
import type { EditorLayout } from '../../shared/index.ts'
import type { DatabaseApi } from '../remote/index.ts'
import type { ConnectionsStore } from './connections.ts'
import type { EditorStore } from './editor.ts'

type PersistenceApi = Pick<DatabaseApi, 'editorLayout' | 'saveEditorLayout'>

export interface EditorPersistence {
  /** Saves what changed since the last save, if anything. */
  flush(): void
  dispose(): void
}

export function attachEditorPersistence(
  editor: EditorStore,
  api: PersistenceApi,
  connections: Pick<ConnectionsStore, 'getSnapshot' | 'subscribe'>,
  delayMs = 600,
): EditorPersistence {
  let timer: ReturnType<typeof setTimeout> | undefined
  let restored = false
  let lastSaved: string | undefined
  /** A connection counts as existing until the list says otherwise. */
  const exists = (connectionId: string): boolean => {
    const state = connections.getSnapshot()
    return state.phase !== 'ready' || state.items.some((item) => item.id === connectionId)
  }
  const save = (): void => {
    const snapshot = editor.snapshot()
    const serialized = JSON.stringify(snapshot)
    if (serialized === lastSaved) return
    lastSaved = serialized
    // A failing save is not the user's problem right now; the next change tries again.
    void Promise.resolve().then(() => api.saveEditorLayout(snapshot)).catch(() => undefined)
  }
  const flush = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (restored) save()
  }
  const dropOrphanDetailTabs = (): void => {
    for (const tab of editor.getSnapshot().tabs) {
      if (tab.kind === 'connection' && !exists(tab.connectionId)) editor.closeConnectionTabs(tab.connectionId)
    }
  }
  const unsubscribeEditor = editor.subscribe(() => {
    if (!restored) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(flush, delayMs)
  })
  const unsubscribeConnections = connections.subscribe(dropOrphanDetailTabs)
  const onHide = (): void => flush()
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onHide)
  void Promise.resolve()
    .then(() => api.editorLayout())
    .then((result) => (result.ok ? (result.value as EditorLayout | null | undefined) ?? null : null), () => null)
    .then((layout) => {
      editor.restore(layout, (tab) => tab.kind !== 'connection' || exists(tab.connectionId))
      dropOrphanDetailTabs()
      lastSaved = JSON.stringify(editor.snapshot())
      restored = true
    })
    .catch(() => { restored = true })
  return {
    flush,
    dispose() {
      flush()
      unsubscribeEditor()
      unsubscribeConnections()
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', onHide)
    },
  }
}
