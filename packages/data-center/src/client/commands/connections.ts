/**
 * Connection commands: the single writer for connection save/test/delete/import/export flows.
 * Views dispatch these commands and render local draft/error state; cross-store coordination
 * (reload connections, select the saved connection, notify) lives here.
 */
import type {
  ConnectionsExport, ConnectionsImportOptions, ConnectionsImportResult, ConnectionSaveInput, ConnectionTestInput,
  ConnectionTestResult, ConnectionView,
} from '../../shared/types.ts'
import type { DatabaseApi } from '../generated-api.ts'
import { t } from '../i18n.ts'
import type { UiStore } from '../store/uiStore.ts'

export interface ConnectionCommandDeps {
  readonly api: Pick<DatabaseApi, 'saveConnection' | 'testConnection' | 'deleteConnection' | 'exportConnections' | 'importConnections'>
  readonly ui: Pick<UiStore, 'notify'>
  readonly reloadConnections: () => Promise<void>
  readonly selectConnection: (connectionId: string) => void
}

export interface ConnectionCommands {
  save(input: ConnectionSaveInput): Promise<ConnectionView>
  test(input: ConnectionTestInput): Promise<ConnectionTestResult>
  remove(connection: Pick<ConnectionView, 'id' | 'name' | 'revision'>): Promise<void>
  exportAll(): Promise<ConnectionsExport>
  importConnections(file: ConnectionsExport, options: ConnectionsImportOptions | undefined): Promise<ConnectionsImportResult>
}

export function createConnectionCommands(deps: ConnectionCommandDeps): ConnectionCommands {
  return {
    save: async (input) => {
      const saved = await deps.api.saveConnection(input)
      await deps.reloadConnections()
      deps.selectConnection(saved.id)
      deps.ui.notify(t('已保存连接「{name}」。凭据只保存在 Host 的凭据记录中。', { name: input.name.trim() }))
      return saved
    },
    test: async (input) => {
      const result = await deps.api.testConnection(input)
      deps.ui.notify(t('连接测试成功：{version}（{probe} ms）', { version: result.serverVersion, probe: result.probeMs }))
      return result
    },
    remove: async (connection) => {
      await deps.api.deleteConnection(connection.id, connection.revision)
      await deps.reloadConnections()
      deps.ui.notify(t('已删除连接「{name}」。', { name: connection.name }))
    },
    exportAll: () => deps.api.exportConnections(),
    importConnections: async (file, options) => {
      try {
        const result = await deps.api.importConnections(file, options)
        await deps.reloadConnections()
        deps.ui.notify(result.skipped.length > 0
          ? t('已导入 {imported} 个连接，跳过 {skipped} 个（v2，不含秘密）。请为缺失的凭据配置值。', { imported: result.imported.length, skipped: result.skipped.length })
          : t('已导入 {imported} 个连接（v2，不含秘密）。请为缺失的凭据配置值。', { imported: result.imported.length }))
        return result
      } catch (cause) {
        // Host saves entries sequentially: refresh rows already written, then show the failure.
        try { await deps.reloadConnections() } catch { /* keep the original import failure visible */ }
        throw cause
      }
    },
  }
}
