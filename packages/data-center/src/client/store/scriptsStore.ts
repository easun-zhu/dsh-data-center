/**
 * SQL script files: the tree of the configured folder, opening a file into a SQL tab and saving a
 * tab back to disk. The folder is a workspace preference (persisted through the preferences store);
 * the OS folder chooser is the shell's directory-picker bridge, installed by the workbench once DSH
 * mounts it. Views dispatch here; the generated API is called only from this store.
 */
import type { EditorTabRecord, ScriptFile, ScriptNode, ScriptTree } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import type { DatabaseApi } from '../generated-api.ts'
import { t } from '../i18n.ts'
import type { EditorStore } from './editorStore.ts'
import type { PreferencesStore } from './preferencesStore.ts'
import { createStateStore, type StateStore } from './store.ts'
import type { UiStore } from './uiStore.ts'

/** The shell's OS folder chooser: the picked absolute path, or `null` when the operator cancels. */
export type FolderPicker = () => Promise<string | null>

export interface PendingScriptSave {
  readonly tabId: string
  readonly title: string
}

export interface ScriptsState {
  readonly tree: ScriptTree | undefined
  readonly loading: boolean
  readonly error: UiError | undefined
  /** The tab a save was requested for that has no script yet; the sidebar renders its name dialog. */
  readonly pendingSave: PendingScriptSave | undefined
  /** Failure of the last name-dialog save, shown inline; direct saves report through the notice. */
  readonly saveError: UiError | undefined
  readonly saving: boolean
  /** Folder paths the user collapsed; the tree starts fully expanded and the set outlives panel switches. */
  readonly collapsed: ReadonlySet<string>
}

export interface ScriptsStore {
  readonly store: StateStore<ScriptsState>
  /** Installs the shell's folder chooser; `undefined` while DSH mounted none (the UI then says so). */
  setFolderPicker(pick: FolderPicker | undefined): void
  folder(): string | undefined
  reload(): Promise<void>
  /** Persists the folder choice (clearing it on `undefined`) and reloads the tree. */
  setFolder(folder: string | undefined): Promise<void>
  /** Opens the OS chooser; `null` when cancelled, or unavailable (which is notified). */
  chooseFolder(): Promise<string | null>
  /** Saves the tab to its bound script, or asks for a name when it has none (picking a folder first when needed). */
  requestSave(tabId: string): Promise<void>
  /** Name-dialog confirm: writes the pending tab under `fileName` and binds the tab to the new file. */
  saveAs(fileName: string): Promise<void>
  cancelSave(): void
  /** Collapses or expands a tree folder. */
  toggleFolder(path: string): void
  /** Opens a tree file in a new SQL tab, or activates the tab already bound to it. */
  open(path: string): Promise<void>
}

export interface ScriptsStoreDependencies {
  readonly api: Pick<DatabaseApi, 'listScripts' | 'readScript' | 'writeScript'>
  readonly editor: EditorStore
  readonly preferences: Pick<PreferencesStore, 'savePatch'> & { readonly store: PreferencesStore['store'] }
  readonly ui: Pick<UiStore, 'notify'> & Partial<Pick<UiStore, 'notifyError'>>
}

const INITIAL: ScriptsState = { tree: undefined, loading: false, error: undefined, pendingSave: undefined, saveError: undefined, saving: false, collapsed: new Set() }

/** Every folder path in a tree. */
export function folderPathsOf(nodes: readonly ScriptNode[], out: Set<string> = new Set()): Set<string> {
  for (const node of nodes) if (node.kind === 'folder') { out.add(node.path); folderPathsOf(node.children ?? [], out) }
  return out
}

/** Drops collapsed entries that are no longer folders in the tree; keeps the same Set when nothing changed. */
function pruneCollapsed(collapsed: ReadonlySet<string>, known: ReadonlySet<string>): ReadonlySet<string> {
  const kept = [...collapsed].filter((path) => known.has(path))
  return kept.length === collapsed.size ? collapsed : new Set(kept)
}

/**
 * Normalises the name-dialog input into a folder-rooted wire path: `/` separators only, no drive,
 * `..` or empty segment, and the `.sql` suffix appended when missing. Subfolders are allowed
 * (`reports/daily.sql`); the Host creates them on save.
 */
export function scriptFileName(input: string): string {
  const path = input.trim().replace(/\\/g, '/')
  if (path === '') throw new Error(t('文件名不能为空'))
  const segments = path.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..' || /[:\0]/.test(segment))) {
    throw new Error(t('「{path}」不是脚本文件夹内的有效相对路径', { path }))
  }
  return /\.sql$/i.test(path) ? path : `${path}.sql`
}

export function createScriptsStore(deps: ScriptsStoreDependencies): ScriptsStore {
  const state = createStateStore<ScriptsState>(INITIAL)
  let picker: FolderPicker | undefined
  const folder = (): string | undefined => {
    const configured = deps.preferences.store.get().prefs?.preferences.scriptsFolder
    return configured === undefined || configured === '' ? undefined : configured
  }
  const errorText = (cause: unknown): string => { const error = toUiError(cause); return `[${error.code}] ${error.message}` }

  const reload = async (): Promise<void> => {
    if (folder() === undefined) {
      state.update((current) => (current.tree !== undefined && current.tree.entries.length === 0 && current.error === undefined ? current : { ...current, tree: { entries: [] }, error: undefined }))
      return
    }
    state.update((current) => (current.loading ? current : { ...current, loading: true }))
    try {
      const tree = await deps.api.listScripts()
      const known = folderPathsOf(tree.entries)
      state.update((current) => ({ ...current, tree, loading: false, error: undefined, collapsed: pruneCollapsed(current.collapsed, known) }))
    } catch (cause) {
      state.update((current) => ({ ...current, loading: false, error: toUiError(cause) }))
    }
  }

  const write = async (tab: EditorTabRecord, path: string): Promise<ScriptFile | undefined> => {
    state.update((current) => ({ ...current, saving: true, saveError: undefined }))
    try {
      const file = await deps.api.writeScript(path, tab.text)
      deps.editor.setScriptPath(tab.id, file.path, file.name, tab.text)
      deps.ui.notify(t('已保存到 {path}', { path: file.path }))
      void reload()
      return file
    } catch (cause) {
      const inDialog = state.get().pendingSave !== undefined
      if (inDialog) state.update((current) => ({ ...current, saveError: toUiError(cause) }))
      else if (deps.ui.notifyError !== undefined) deps.ui.notifyError(toUiError(cause), { sticky: true })
      else deps.ui.notify(errorText(cause), { sticky: true })
      return undefined
    } finally {
      state.update((current) => ({ ...current, saving: false }))
    }
  }

  const cancelSave = (): void => {
    state.update((current) => (current.pendingSave === undefined && current.saveError === undefined ? current : { ...current, pendingSave: undefined, saveError: undefined }))
  }

  const setFolder = async (next: string | undefined): Promise<void> => {
    await deps.preferences.savePatch(next === undefined ? { scriptsFolder: null } : { scriptsFolder: next }, t('脚本文件夹保存失败'))
    state.update((current) => ({ ...current, tree: undefined, error: undefined }))
    await reload()
  }

  const chooseFolder = async (): Promise<string | null> => {
    if (picker === undefined) { deps.ui.notify(t('目录选择器不可用，无法选择脚本文件夹。'), { sticky: true }); return null }
    try { return await picker() }
    catch (cause) {
      if (deps.ui.notifyError !== undefined) deps.ui.notifyError(toUiError(cause), { sticky: true })
      else deps.ui.notify(errorText(cause), { sticky: true })
      return null
    }
  }

  return {
    store: state,
    setFolderPicker: (pick) => { picker = pick },
    folder,
    reload,
    setFolder,
    chooseFolder,
    requestSave: async (tabId) => {
      const tab = deps.editor.tabOf(tabId)
      if (tab === undefined) return
      if (tab.scriptPath !== undefined) { await write(tab, tab.scriptPath); return }
      if (folder() === undefined) {
        const picked = await chooseFolder()
        if (picked === null) return
        await setFolder(picked)
      }
      state.update((current) => ({ ...current, pendingSave: { tabId, title: tab.title }, saveError: undefined }))
    },
    saveAs: async (fileName) => {
      const pending = state.get().pendingSave
      if (pending === undefined) return
      const tab = deps.editor.tabOf(pending.tabId)
      if (tab === undefined) { cancelSave(); return }
      let path: string
      try { path = scriptFileName(fileName) }
      catch (cause) { state.update((current) => ({ ...current, saveError: toUiError(cause) })); return }
      const file = await write(tab, path)
      if (file !== undefined) state.update((current) => ({ ...current, pendingSave: undefined, saveError: undefined }))
    },
    cancelSave,
    toggleFolder: (path) => {
      state.update((current) => {
        const next = new Set(current.collapsed)
        if (next.has(path)) next.delete(path); else next.add(path)
        return { ...current, collapsed: next }
      })
    },
    open: async (path) => {
      const existing = deps.editor.store.get().tabs.find((tab) => tab.scriptPath === path)
      if (existing !== undefined) { deps.editor.activateTab(existing.id); return }
      try {
        const file = await deps.api.readScript(path)
        const tabId = deps.editor.openSqlInTab(file.content, file.name)
        deps.editor.setScriptPath(tabId, file.path, file.name)
        deps.ui.notify(t('已打开脚本 {name}', { name: file.name }))
      } catch (cause) {
        state.update((current) => ({ ...current, error: toUiError(cause) }))
      }
    },
  }
}
