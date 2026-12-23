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

export interface ShellBindings {
  readonly contextMenus: ContextMenuBridge
  readonly workbenchRuntime: WorkbenchRuntimeBridge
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

export function createShellBindings(): ShellBindings & { readonly mountContextMenus: ContextMenuBridgeHandle['mount'] } {
  const menus = createContextMenuBridge()
  return {
    contextMenus: menus.bridge,
    workbenchRuntime: createWorkbenchRuntimeBridge(),
    mountContextMenus: menus.mount,
  }
}
