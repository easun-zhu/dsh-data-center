/**
 * Singletons the lazy chunks must share with the shell.
 *
 * Every client chunk is bundled on its own (`scripts/build.mjs`: one esbuild `bundle: true` per
 * entry, only React external). A module imported by both the shell and a chunk therefore exists
 * twice, and its module-level state is never shared: the context-menu registries, the SQL-fence
 * hand-off and the locale binding all silently split that way (the shell registered menu
 * contributions that resolved against a controller nobody wrote; the fence queued SQL in a
 * pending slot the workbench never read). The shell owns each bridge once and hands it to the
 * Workbench by reference; chunks import the types only.
 */
import type { ContextMenusLike, OpenContextMenu } from './workbench/context-menu.ts'
import type { WorkbenchStores } from './store/workbenchStores.ts'

export interface ContextMenuBridge {
  /** The DSH `contextMenus` service once the plugin's `inject(['contextMenus'])` scope mounted; `undefined` until then or without the service. */
  readonly get: () => ContextMenusLike | undefined
  /** Notified when `get()` changes value. */
  readonly subscribe: (listener: () => void) => () => void
  /** Fallback opener for the trigger bindings when the slot kit injected no `useContextMenu`; returns `false` (native menu stays) while the service is absent. */
  readonly open: OpenContextMenu
}

export interface WorkbenchRuntimeBridge {
  /** Shell side (the SQL fence's 「在工作台打开」): runs now, or holds the SQL until the workbench provides its handler. */
  openSql(sql: string): void
  /** Workbench side: installs the handler, drains SQL that arrived earlier and returns the disposer. */
  provide(runtime: { openSqlInTab(sql: string): void }): () => void
}

/** The OS folder chooser as far as the workbench is concerned: the picked absolute path, or `null` on cancel. */
export type DirectoryPick = () => Promise<string | null>

export interface DirectoryPickerBridge {
  /** DSH's directory picker once its `remote.directoryPicker` namespace mounted; `undefined` until then or without the service. */
  readonly get: () => DirectoryPick | undefined
  /** Notified when `get()` changes value. */
  readonly subscribe: (listener: () => void) => () => void
}

/**
 * Keeps the workbench's store bundle alive across panel switches. DSH's `main` slot mounts only the
 * selected panel, so switching away unmounts the Workbench component; the bundle it published stays
 * here and the next mount reuses it instead of re-bootstrapping, which keeps result grids, running
 * queries and view state exactly as they were. The shell disposes it only when the plugin scope
 * itself goes away.
 */
export interface WorkbenchStoresBridge {
  /** The bundle the mounted workbench published; `undefined` before the first mount or after teardown. */
  readonly get: () => WorkbenchStores | undefined
  /** Workbench side: publishes `stores` so a remount reuses it (idempotent for the same bundle). */
  provide(stores: WorkbenchStores): void
}

export interface ShellBindings {
  readonly contextMenus: ContextMenuBridge
  readonly workbenchRuntime: WorkbenchRuntimeBridge
  readonly directoryPicker: DirectoryPickerBridge
  readonly workbenchStores: WorkbenchStoresBridge
}

/** The service holder behind `ContextMenuBridge`; `mount` is what the shell's inject scope calls. */
export interface ContextMenuBridgeHandle {
  readonly bridge: ContextMenuBridge
  /** Publishes the service (and notifies subscribers); the returned disposer withdraws it again. */
  mount(service: ContextMenusLike): () => void
}

export function createContextMenuBridge(): ContextMenuBridgeHandle {
  let service: ContextMenusLike | undefined
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const listener of [...listeners]) listener() }
  const get = (): ContextMenusLike | undefined => service
  const subscribe = (listener: () => void): () => void => { listeners.add(listener); return () => { listeners.delete(listener) } }
  const open: OpenContextMenu = (target, point) => {
    if (service === undefined) return false
    service.open(target, point)
    return true
  }
  return {
    bridge: { get, subscribe, open },
    mount: (next) => {
      service = next
      notify()
      return () => { if (service === next) { service = undefined; notify() } }
    },
  }
}

/** Same holder shape for the directory picker: the shell's inject scope publishes the chooser it found. */
export interface DirectoryPickerBridgeHandle {
  readonly bridge: DirectoryPickerBridge
  mount(pick: DirectoryPick): () => void
}

export function createDirectoryPickerBridge(): DirectoryPickerBridgeHandle {
  let pick: DirectoryPick | undefined
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const listener of [...listeners]) listener() }
  const get = (): DirectoryPick | undefined => pick
  const subscribe = (listener: () => void): () => void => { listeners.add(listener); return () => { listeners.delete(listener) } }
  return {
    bridge: { get, subscribe },
    mount: (next) => {
      pick = next
      notify()
      return () => { if (pick === next) { pick = undefined; notify() } }
    },
  }
}

export interface WorkbenchStoresBridgeHandle {
  readonly bridge: WorkbenchStoresBridge
  /** Plugin teardown: disposes the held bundle (which flushes pending writes) and forgets it. */
  dispose(): void
}

export function createWorkbenchStoresBridge(): WorkbenchStoresBridgeHandle {
  let held: WorkbenchStores | undefined
  return {
    bridge: {
      get: () => held,
      provide: (stores) => { held = stores },
    },
    dispose: () => {
      const current = held
      held = undefined
      current?.dispose()
    },
  }
}

export function createWorkbenchRuntimeBridge(): WorkbenchRuntimeBridge {
  let runtime: { openSqlInTab(sql: string): void } | undefined
  let pending: string | undefined
  return {
    openSql: (sql) => {
      if (sql.trim() === '') return
      if (runtime !== undefined) runtime.openSqlInTab(sql)
      else pending = sql
    },
    provide: (next) => {
      runtime = next
      const held = pending
      pending = undefined
      if (held !== undefined) next.openSqlInTab(held)
      return () => { if (runtime === next) runtime = undefined }
    },
  }
}

export function createShellBindings(): ShellBindings & {
  readonly mountContextMenus: ContextMenuBridgeHandle['mount']
  readonly mountDirectoryPicker: DirectoryPickerBridgeHandle['mount']
  readonly disposeWorkbenchStores: WorkbenchStoresBridgeHandle['dispose']
} {
  const menus = createContextMenuBridge()
  const picker = createDirectoryPickerBridge()
  const stores = createWorkbenchStoresBridge()
  return {
    contextMenus: menus.bridge,
    workbenchRuntime: createWorkbenchRuntimeBridge(),
    directoryPicker: picker.bridge,
    workbenchStores: stores.bridge,
    mountContextMenus: menus.mount,
    mountDirectoryPicker: picker.mount,
    disposeWorkbenchStores: stores.dispose,
  }
}
