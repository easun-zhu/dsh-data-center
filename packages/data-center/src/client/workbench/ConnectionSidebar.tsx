/** Connection pane restored to the old workbench shape: header actions, search, list, object hits, resize/collapse rail; dialogs for edit / delete / import. */
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ConnectionView, ConnectionsExport, ConnectionsImportResult } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import { t } from '../i18n.ts'
import { useStoreSelector } from '../store/react.ts'
import { useWorkbench } from './bridge.ts'
import { ConnectionImportDialog, downloadConnections, parseConnectionsExport } from './ConnectionImportDialog.tsx'
import { ConnectionList, matchesConnection } from './ConnectionList.tsx'
import { ManifestForm } from './ManifestForm.tsx'
import { ObjectSearchBox } from './ObjectSearchBox.tsx'
import { connectionAddress } from './helpers.ts'
import { ConfirmDialog, errorText, Splitter, SPLITTER_STEP, ui } from './ui.tsx'
import { useConnectionDialogs } from './workbench-hooks.ts'

function widthOf(raw: string | undefined): number { const n = Number(raw); return Number.isFinite(n) && raw !== undefined && raw !== '' ? Math.min(560, Math.max(160, Math.round(n))) : 240 }

export function ConnectionSidebar(): ReactNode {
  const { api, stores } = useWorkbench()
  const { connections, editor, preferences } = stores
  const connectionList = useStoreSelector(connections.store, (state) => state.connections)
  const selectedConnectionId = useStoreSelector(editor.store, (state) => state.selectedConnectionId)
  const layout = useStoreSelector(preferences.store, (state) => state.layout)
  const [query, setQuery] = useState('')
  const [cursorId, setCursorId] = useState('')
  const [editing, setEditing] = useState<ConnectionView | 'new' | undefined>(undefined)
  const [deleting, setDeleting] = useState<ConnectionView | undefined>(undefined)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<UiError>()
  const [panelError, setPanelError] = useState<UiError>()
  const [busy, setBusy] = useState(false)
  const [pendingImport, setPendingImport] = useState<ConnectionsExport>()
  const [importOverwrite, setImportOverwrite] = useState(false)
  const [importResult, setImportResult] = useState<ConnectionsImportResult>()
  const importInput = useRef<HTMLInputElement>(null)
  const dragStart = useRef(240)
  const collapsed = layout.connectionsCollapsed === '1'
  const width = widthOf(layout.connectionsWidth)

  // Shared-menu edit/delete open the same modal state as the inline row buttons.
  const openEdit = useCallback((connectionId: string) => {
    const item = connections.connectionOf(connectionId)
    if (item !== undefined) { setPanelError(undefined); setEditing(item) }
  }, [connections])
  const openDelete = useCallback((connectionId: string) => {
    const item = connections.connectionOf(connectionId)
    if (item !== undefined) { setDeleteError(undefined); setDeleting(item) }
  }, [connections])
  useConnectionDialogs(useMemo(() => ({ edit: openEdit, delete: openDelete }), [openEdit, openDelete]))

  const refresh = async (): Promise<void> => {
    setBusy(true); setPanelError(undefined)
    try { await connections.reload() } catch (cause) { setPanelError(toUiError(cause)) } finally { setBusy(false) }
  }
  const exportAll = async (): Promise<void> => {
    try {
      const file = await api.exportConnections()
      downloadConnections(file)
      stores.ui.notify(t('已导出 {count} 个连接（v2，不含秘密）。', { count: connectionList.length }))
    } catch (cause) { setPanelError(toUiError(cause)) }
  }
  const importFile = async (event: React.ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]; if (file === undefined) return
    setPanelError(undefined); setImportResult(undefined)
    try { setPendingImport(parseConnectionsExport(await file.text())) }
    catch (cause) { setPanelError(toUiError(cause)) }
    finally { event.target.value = '' }
  }
  const confirmImport = async (): Promise<void> => {
    if (pendingImport === undefined) return
    setBusy(true); setPanelError(undefined)
    try {
      const result = await api.importConnections(pendingImport, { overwrite: importOverwrite })
      await connections.reload()
      stores.ui.notify(result.skipped.length > 0
        ? t('已导入 {imported} 个连接，跳过 {skipped} 个（v2，不含秘密）。请为缺失的凭据配置值。', { imported: result.imported.length, skipped: result.skipped.length })
        : t('已导入 {imported} 个连接（v2，不含秘密）。请为缺失的凭据配置值。', { imported: result.imported.length }))
      // The dialog stays open to show the per-item outcome; "关闭" dismisses it.
      setImportResult(result)
    } catch (cause) {
      // Host saves entries sequentially: refresh rows already written, then show the failure.
      setPanelError(toUiError(cause))
      try { await connections.reload() } catch { /* keep the original import failure visible */ }
    } finally { setBusy(false) }
  }
  const confirmDelete = async (): Promise<void> => {
    if (deleting === undefined) return
    setDeleteBusy(true); setDeleteError(undefined)
    try { await api.deleteConnection(deleting.id, deleting.revision); await connections.reload(); stores.ui.notify(t('已删除连接「{name}」。', { name: deleting.name })); setDeleting(undefined) }
    catch (cause) { setDeleteError(toUiError(cause)) } finally { setDeleteBusy(false) }
  }
  const setLayoutValue = (key: string, value: string): void => preferences.setLayoutValue(key, value)
  const drivers = connections.store.get().drivers
  const needle = query.trim().toLowerCase()
  const noMatch = connectionList.length > 0 && needle !== '' && !connectionList.some((item) => matchesConnection(item, needle, drivers))
  const expand = (): void => setLayoutValue('connectionsCollapsed', '0')
  const collapse = (): void => setLayoutValue('connectionsCollapsed', '1')
  const resize = (delta: number, start?: number): void => { setLayoutValue('connectionsWidth', String(Math.min(560, Math.max(160, Math.round((start ?? dragStart.current) + delta))))) }

  return (
    <div className="dc-panel" style={{ width: collapsed ? 36 : width, flex: 'none', position: 'relative' }} data-dc-connections="" data-dc-connections-collapsed={collapsed ? '' : undefined} data-dc-v2-restored="">
      {collapsed ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'space-between', padding: '8px 0 6px', minHeight: 0 }}>
          <button type="button" className="dc-btn dc-btn-ghost" style={{ writingMode: 'vertical-rl', padding: '8px 2px' }} onClick={expand} title={t('展开连接列表')} aria-label={t('展开连接列表')} data-dc-connections-expand="">{t('连接')}</button>
          <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={expand} title={t('展开连接列表')} aria-label={t('展开连接列表')} data-dc-connections-toggle="">›</button>
        </div>
      ) : (
        <>
          <div className="dc-header" style={{ flexWrap: 'wrap' }}>
            <span style={{ flex: 1 }}>{t('连接')}</span>
            <button type="button" className="dc-btn dc-btn-ghost" onClick={() => importInput.current?.click()} title={t('导入 v2 连接文件（不含秘密）')} data-dc-import-open="">{t('导入')}</button>
            <button type="button" className="dc-btn dc-btn-ghost" onClick={() => void exportAll()} disabled={connectionList.length === 0} title={t('导出 v2 连接文件（不含秘密）')} data-dc-export="">{t('导出')}</button>
            <button type="button" className="dc-btn dc-btn-ghost" onClick={() => void refresh()} disabled={busy} title={t('重新加载')} aria-label={t('重新加载')}>⟳</button>
            <button type="button" className="dc-btn dc-btn-primary" onClick={() => { setPanelError(undefined); setEditing('new') }}>{t('新建')}</button>
          </div>
          <input ref={importInput} type="file" accept="application/json,.json" style={{ display: 'none' }} onChange={(event) => void importFile(event)} aria-label={t('导入连接文件')} />
          <div style={{ padding: '6px 10px 0' }}>
            <input className="dc-input" type="search" value={query} placeholder={t('搜索连接，或输入至少 2 个字符搜索当前连接的对象')} aria-label={t('搜索连接与对象')} onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown') { event.preventDefault(); document.querySelector<HTMLElement>('[data-dc-connection-list] [role="option"][tabindex="0"]')?.focus() }
                else if (event.key === 'Escape') { if (query !== '') setQuery(''); else event.currentTarget.blur() }
              }} data-dc-connection-search="" style={{ width: '100%', boxSizing: 'border-box' }} />
          </div>
          <div style={ui.scroll}>
            {panelError !== undefined && <div className="dc-error" role="alert" style={{ padding: '4px 10px' }} data-dc-connections-error="">{errorText(panelError)}</div>}
            {connectionList.length === 0 && <div className="dc-muted" style={{ padding: '6px 10px' }}>{t('还没有连接。点「新建」添加一个。')}</div>}
            {noMatch && <div className="dc-muted" style={{ padding: '6px 10px' }}>{t('没有匹配的连接')}</div>}
            <ConnectionList query={query} cursorId={cursorId} onCursor={setCursorId}
              onEdit={(item) => { setPanelError(undefined); setEditing(item) }}
              onDelete={(item) => { setDeleteError(undefined); setDeleting(item) }} />
            <ObjectSearchBox query={query} connectionId={selectedConnectionId} />
          </div>
          <div style={{ flex: 'none', display: 'flex', justifyContent: 'flex-end', padding: '2px 6px', borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-connections-footer="">
            <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={collapse} title={t('收起连接列表')} aria-label={t('收起连接列表')} data-dc-connections-toggle="">‹</button>
          </div>
          <Splitter orientation="vertical" label={t('拖动调整连接列表宽度')} testId="data-dc-connections-splitter"
            style={{ position: 'absolute', top: 0, bottom: 0, right: 0, width: 6, zIndex: 2 }}
            onDragStart={() => { dragStart.current = width }} onDrag={(dx) => resize(dx)} onStep={(direction) => resize(direction * SPLITTER_STEP, width)} />
        </>
      )}
      {editing !== undefined && (
        <ManifestForm
          editing={editing === 'new' ? undefined : editing}
          onClose={() => setEditing(undefined)}
          onSaved={async (saved) => { await connections.reload(); editor.selectConnection(saved.id) }}
        />
      )}
      {deleting !== undefined && (
        <ConfirmDialog title={t('删除连接')} confirmLabel={t('删除')} cancelLabel={t('取消')} danger busy={deleteBusy}
          onConfirm={() => void confirmDelete()} onCancel={() => { setDeleting(undefined); setDeleteError(undefined) }}>
          <div>{t('删除连接「{name}」（{address}）？此操作不可撤销。', { name: deleting.name, address: connectionAddress(deleting, drivers) })}</div>
          <div className="dc-muted">{t('该连接保存在 Host 凭据记录中的专用凭据也会被清理；原凭据记录不用于其它连接时不会被其它地方复用。')}</div>
          {deleteError !== undefined && <div className="dc-error" role="alert">{errorText(deleteError)}</div>}
        </ConfirmDialog>
      )}
      {pendingImport !== undefined && (
        <ConnectionImportDialog file={pendingImport} busy={busy} error={panelError} overwrite={importOverwrite} onOverwriteChange={setImportOverwrite} result={importResult}
          onClose={() => { setPendingImport(undefined); setPanelError(undefined) }} onConfirm={confirmImport} />
      )}
    </div>
  )
}
