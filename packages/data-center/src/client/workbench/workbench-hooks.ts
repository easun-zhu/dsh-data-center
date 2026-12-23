/**
 * Late-bound shell integrations that read the store bundle at call time: the shared connection
 * context menu (actions resolve against the mounted stores when the menu opens) and the SQL
 * fence's "open in workbench" runtime (consumes SQL that arrived before the workbench mounted).
 * Both reach DSH through the shell-owned bridges (`shell-bindings.ts`): this module is bundled
 * with the workbench chunk only, so its module-level registries are the very ones the mounted
 * Workbench writes and the shell must never import it at runtime (see check-architecture R6b).
 */
import { useEffect, useSyncExternalStore } from 'react'
import { t } from '../i18n.ts'
import type { WorkbenchStores } from '../store/workbenchStores.ts'
import type { ContextMenuBridge, WorkbenchRuntimeBridge } from '../shell-bindings.ts'
import { provideConnectionDialogHooks, provideConnectionMenuController, registerDataCenterMenus, requestConnectionDialog, type ConnectionDialogHooks } from './context-menu.ts'

const NO_MENUS = (): undefined => undefined
const NO_SUBSCRIBE = (): (() => void) => () => undefined

/**
 * Publishes the connection menu actions for the mounted stores and, once the shell bridge holds
 * the `contextMenus` service, registers every data-center contribution on DSH's shared menus.
 * The registration lives exactly as long as this workbench (or the service) does.
 */
export function useConnectionMenu(stores: WorkbenchStores, bridge: ContextMenuBridge | undefined, report?: (message: string) => void): void {
  useEffect(() => provideConnectionMenuController({
    actions: (value) => {
      const connection = stores.connections.connectionOf(value.connectionId)
      if (connection === undefined) return []
      const state = stores.connections.store.get()
      const connected = state.sessions[connection.id] !== undefined
      const connecting = state.connecting[connection.id] === true
      return [
        connected
          ? { id: 'disconnect', label: t('断开连接'), run: () => { void stores.connections.disconnect(connection.id) } }
          : { id: 'connect', label: connecting ? t('正在连接…') : t('连接'), disabled: connecting, run: () => { stores.editor.selectConnection(connection.id) } },
        ...(connected ? [{ id: 'refresh', label: t('刷新连接状态'), run: () => { void stores.refreshConnection(connection.id) } }] : []),
        { id: 'open', label: t('打开对象浏览'), run: () => { stores.editor.selectConnection(connection.id); stores.editor.openDetail(connection.id) } },
        { id: 'new-sql', label: t('新建 SQL 标签'), run: () => { stores.editor.selectConnection(connection.id); stores.editor.createTab(connection) } },
        { id: 'edit', label: t('编辑'), run: () => { stores.editor.selectConnection(connection.id); requestConnectionDialog('edit', connection.id) } },
        { id: 'delete', label: t('删除'), danger: true, separatorBefore: true, run: () => requestConnectionDialog('delete', connection.id) },
      ]
    },
  }), [stores])
  const menus = useSyncExternalStore(bridge?.subscribe ?? NO_SUBSCRIBE, bridge?.get ?? NO_MENUS, bridge?.get ?? NO_MENUS)
  useEffect(() => {
    if (bridge === undefined || menus === undefined) return
    try { return registerDataCenterMenus(menus) }
    catch (error) {
      // A duplicate id after a hot reload or a disposed registry must not fail the workbench mount; it must be visible.
      report?.(`database: context menu registration failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }, [bridge, menus, report])
}

/** Installs the dialog hooks the context menu uses to open the sidebar's edit / delete dialogs. */
export function useConnectionDialogs(hooks: ConnectionDialogHooks): void {
  useEffect(() => provideConnectionDialogHooks(hooks), [hooks.edit, hooks.delete])
}

/** Hands `openSqlInTab` to the shell bridge and drains SQL the fence queued before mounting. */
export function useWorkbenchRuntime(stores: WorkbenchStores, bridge: WorkbenchRuntimeBridge | undefined): void {
  useEffect(() => {
    if (bridge === undefined) return
    return bridge.provide({ openSqlInTab: (sql) => { stores.editor.openSqlInTab(sql) } })
  }, [bridge, stores])
}
