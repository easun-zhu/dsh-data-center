/**
 * Late-bound shell integrations that read the store bundle at call time: the shared connection
 * context menu (actions resolve against the mounted stores when the menu opens) and the SQL
 * fence's "open in workbench" runtime (consumes SQL that arrived before the workbench mounted).
 */
import { useEffect } from 'react'
import type { WorkbenchStores } from '../store/workbenchStores.ts'
import { provideConnectionDialogHooks, provideConnectionMenuController, requestConnectionDialog, type ConnectionDialogHooks } from './context-menu.ts'
import { provideWorkbenchRuntime, takePendingWorkbenchSql } from './workbench-runtime.ts'

/** Registers the connection menu actions once per store bundle; every action reads live store state. */
export function useConnectionMenu(stores: WorkbenchStores): void {
  useEffect(() => provideConnectionMenuController({
    actions: (value) => {
      const connection = stores.connections.connectionOf(value.connectionId)
      if (connection === undefined) return []
      const state = stores.connections.store.get()
      const connected = state.sessions[connection.id] !== undefined
      const connecting = state.connecting[connection.id] === true
      return [
        connected
          ? { id: 'disconnect', label: '断开连接', run: () => { void stores.connections.disconnect(connection.id) } }
          : { id: 'connect', label: connecting ? '正在连接…' : '连接', disabled: connecting, run: () => { stores.editor.selectConnection(connection.id) } },
        ...(connected ? [{ id: 'refresh', label: '刷新连接状态', run: () => { void stores.refreshConnection(connection.id) } }] : []),
        { id: 'open', label: '打开对象浏览', run: () => { stores.editor.selectConnection(connection.id); stores.editor.openDetail(connection.id) } },
        { id: 'new-sql', label: '新建 SQL 标签', run: () => { stores.editor.selectConnection(connection.id); stores.editor.createTab(connection) } },
        { id: 'edit', label: '编辑', run: () => { stores.editor.selectConnection(connection.id); requestConnectionDialog('edit', connection.id) } },
        { id: 'delete', label: '删除', danger: true, separatorBefore: true, run: () => requestConnectionDialog('delete', connection.id) },
      ]
    },
  }), [stores])
}

/** Installs the dialog hooks the context menu uses to open the sidebar's edit / delete dialogs. */
export function useConnectionDialogs(hooks: ConnectionDialogHooks): void {
  useEffect(() => provideConnectionDialogHooks(hooks), [hooks.edit, hooks.delete])
}

/** Publishes `openSqlInTab` for the SQL fence and drains SQL that was requested before mounting. */
export function useWorkbenchRuntime(stores: WorkbenchStores): void {
  useEffect(() => {
    const dispose = provideWorkbenchRuntime({ openSqlInTab: (sql) => { stores.editor.openSqlInTab(sql) } })
    const pending = takePendingWorkbenchSql()
    if (pending !== undefined) stores.editor.openSqlInTab(pending)
    return dispose
  }, [stores])
}
