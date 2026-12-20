/**
 * Result tabs: one per result set (or per EXPLAIN, M3 计划树); sub-views come from the registry; tabs close;
 * the pane appears after the first run. The 导出 menu (M3 round 5) writes a tab's bounded result — every page
 * the Host still holds — as CSV / JSON / Markdown / INSERT statements; since M4 round 3 (D30) a customized
 * grid also offers "current view": what the grid shows, in its order and visible columns.
 */
import { useState, type ReactNode } from 'react'
import type { Engine } from '../../shared/index.ts'
import { EXPORT_FORMATS, exportFilePart, exportRows, type ExportFile, type ExportFormat } from '../exporters/index.ts'
import { applyView, isCustomized, type GridMenuTrigger } from '../grid/index.ts'
import { errorText, toErrorInfo, useStore, type ResultTab } from '../stores/index.ts'
import { ConfirmDialog, cx, Modal, TabList, tabPanelProps, resultViews, ui, type Translate } from '../views/index.ts'
import { fallbackContextMenu, type OpenContextMenu, type UseContextMenuLike } from './contextMenu.ts'
import { HistoryView } from './HistoryView.tsx'
import { useWorkbench } from './context.tsx'

type ExportScope = 'view' | 'all'

/** Saves a file through the browser's download machinery; the only DOM the export touches. Text or bytes (XLSX, M4 round 8). */
export function downloadFile(file: ExportFile): void {
  const url = URL.createObjectURL(new Blob([exportFilePart(file)], { type: file.mime }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = file.filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function ResultTabs(props: { readonly t: Translate; readonly useContextMenu?: UseContextMenuLike; readonly openContextMenu?: OpenContextMenu }): ReactNode {
  const { t, useContextMenu, openContextMenu } = props
  const workbench = useWorkbench()
  const state = useStore(workbench.results)
  const results = useStore(workbench.results)
  const connections = useStore(workbench.connections)
  const [viewChoice, setViewChoice] = useState<Record<string, string>>({})
  /** INSERT export asks for the target table first; null while no dialog is open. */
  const [insertFor, setInsertFor] = useState<{ readonly tab: ResultTab; readonly scope: ExportScope } | null>(null)
  const [tableName, setTableName] = useState('')
  const [exportError, setExportError] = useState<string | null>(null)
  /** The execution history panel (M4 round 6, D29) replaces the active view while open; reachable with or without result tabs. */
  const [historyOpen, setHistoryOpen] = useState(false)
  /** 「清空」 asks first (review P1-18): every result and plan tab goes at once and cannot come back. */
  const [confirmingClear, setConfirmingClear] = useState(false)
  // Hooks run unconditionally: the empty-result return below comes after them. The grid's headers and rows
  // open their menus through the service's bindings, or the entry's fallback; nothing when neither exists.
  const menu = useContextMenu?.() ?? fallbackContextMenu(openContextMenu)
  const contextMenu: GridMenuTrigger | undefined = useContextMenu === undefined && openContextMenu === undefined ? undefined : (target) => menu.getTriggerProps(target)
  const historyButton = (
    <button type="button" className={cx('dc-btn dc-btn-ghost', historyOpen && 'dc-tab-active')} style={{ padding: '0 8px', marginLeft: 4 }} aria-pressed={historyOpen}
      onMouseDown={(event) => { event.preventDefault() }}
      onClick={() => setHistoryOpen((current) => !current)} title={t('history.hint')} data-dc-history-toggle="">{t('history.title')}</button>
  )
  const noticeLine = results.notice === null ? null : <div className="dc-muted" style={{ padding: '4px 10px', flex: 'none' }} role="status" data-dc-run-notice="">{results.notice}</div>
  if (state.tabs.length === 0 && !historyOpen) {
    return results.error || noticeLine !== null
      ? <>{results.error ? <div className="dc-error" style={{ padding: '6px 10px', flex: 'none' }} role="alert" data-dc-run-error="">{errorText(results.error)}</div> : null}{noticeLine}</>
      : null
  }
  if (state.tabs.length === 0) {
    return (
      <div className="dc-panel" style={{ flex: '0 0 45%', minHeight: 100, borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-results="">
        <div style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '2px 6px 0', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}>
          <span style={{ flex: 1 }} />
          {historyButton}
        </div>
        {results.error && <div className="dc-error" style={{ padding: '4px 10px', flex: 'none' }} role="alert" data-dc-run-error="">{errorText(results.error)}</div>}
        {noticeLine}
        <HistoryView t={t} workbench={workbench} onClose={() => setHistoryOpen(false)} />
      </div>
    )
  }
  const active = state.tabs.find((tab) => tab.key === state.activeKey) ?? state.tabs[state.tabs.length - 1]!
  const run = state.runs[active.runId]
  const views = resultViews.for(active)
  const viewId = viewChoice[active.key] ?? views[0]?.id
  const view = views.find((candidate) => candidate.id === viewId) ?? views[0]
  const engineOf = (tab: ResultTab): string => connections.items.find((item) => item.id === (results.runs[tab.runId]?.connectionId ?? connections.selectedId))?.engine ?? 'mysql'
  const exportTab = async (tab: ResultTab, format: ExportFormat, scope: ExportScope, table?: string): Promise<void> => {
    setExportError(null)
    try {
      const full = await workbench.results.fetchAll(tab.key)
      // `view` follows what the grid shows (sorted, filtered, visible columns); `all` is the server's result as fetched.
      const shown = scope === 'view' ? applyView(full.columns, full.rows, full.view) : { columns: full.columns, rows: full.rows }
      // The HTML caption (M4 round 8) names the connection and the statement; harmless for the other formats.
      const run = results.runs[full.runId]
      const connectionName = connections.items.find((item) => item.id === run?.connectionId)?.name
      const statement = run?.statements[full.statementIndex]?.rawSql
      downloadFile(exportRows(format, shown.columns, shown.rows, {
        engine: engineOf(full) as Engine, ...(table === undefined ? {} : { table }),
        ...(connectionName === undefined ? {} : { connection: connectionName }), ...(statement === undefined ? {} : { statement }),
      }))
      // A download can be silent on the desktop (review P1-10): say what was written.
      workbench.results.reportNotice(t('results.exported', { format: t(`results.export.${format}`), rows: shown.rows.length }))
    } catch (error) {
      setExportError(errorText(toErrorInfo(error)))
    }
  }
  const pickExport = (choice: string): void => {
    if (choice === '') return
    const scope: ExportScope = choice.startsWith('view:') ? 'view' : 'all'
    const format = choice.slice(choice.indexOf(':') + 1) as ExportFormat
    if (format === 'insert') { setInsertFor({ tab: active, scope }); setTableName(''); return }
    void exportTab(active, format, scope)
  }
  return (
    <div className="dc-panel" style={{ flex: '0 0 45%', minHeight: 100, borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-results="">
      <div style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '2px 6px 0', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}>
        <TabList
          label={t('results.tabsLabel')}
          activeId={active.key}
          onSelect={(key) => workbench.results.setActive(key)}
          onClose={(key) => workbench.results.closeTab(key)}
          style={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0 }}
          tabs={state.tabs.map((tab: ResultTab) => ({
            id: tab.key,
            label: <span data-dc-result-kind={tab.kind}>{tab.kind === 'data' ? t('results.tabTitle', { n: tab.ordinal }) : tab.title}{tab.truncated ? <span className="dc-warn" title={t('results.truncated')} aria-label={t('results.truncated')}> ⚠</span> : null}{tab.loadingMore ? <span className="dc-muted" aria-label={t('status.loading')}> …</span> : null}</span>,
            // The tooltip carries the statement (first 120 characters), so several 「结果 n」 tabs can be told apart (review P1-17).
            title: results.runs[tab.runId]?.statements[tab.statementIndex]?.rawSql.replace(/\s+/g, ' ').trim().slice(0, 120),
            closeLabel: t('results.closeTabNamed', { title: tab.title }),
            className: tab.kind === 'plan' ? 'dc-tab-plan' : undefined,
          }))}
        />
        <span style={{ marginLeft: 'auto' }} />
        {views.map((candidate) => (
          <button key={candidate.id} type="button" onMouseDown={(event) => { event.preventDefault() }}
            onClick={() => setViewChoice((current) => ({ ...current, [active.key]: candidate.id }))}
            className={cx('dc-btn dc-btn-ghost', !historyOpen && candidate.id === view?.id && 'dc-tab-active')} style={{ padding: '0 8px' }}
            aria-pressed={!historyOpen && candidate.id === view?.id}>
            {candidate.label(t)}
          </button>
        ))}
        {historyButton}
        {active.kind === 'data' && (
          <select value="" onChange={(event) => pickExport(event.target.value)} className="dc-input" style={{ width: 'auto', padding: '0 6px', marginLeft: 4 }} title={t('results.exportHint')} data-dc-export="">
            <option value="">{t('results.export')}</option>
            {isCustomized(active.view) && (
              <optgroup label={t('results.export.view', { rows: applyView(active.columns, active.rows, active.view).rows.length, columns: active.columns.length - active.view.hidden.length })} data-dc-export-view="">
                {EXPORT_FORMATS.map((format) => <option key={`view-${format}`} value={`view:${format}`}>{t(`results.export.${format}`)}</option>)}
              </optgroup>
            )}
            <optgroup label={t('results.export.all')}>
              {EXPORT_FORMATS.map((format) => <option key={format} value={`all:${format}`}>{t(`results.export.${format}`)}</option>)}
            </optgroup>
          </select>
        )}
        <button type="button" className="dc-btn dc-btn-danger" style={{ marginLeft: 4 }} onClick={() => setConfirmingClear(true)} title={t('results.clearHint')} data-dc-results-clear="">{t('results.clear')}</button>
      </div>
      {(results.error || exportError !== null) && <div className="dc-error" style={{ padding: '4px 10px', flex: 'none' }} role="alert" data-dc-run-error="">{exportError ?? (results.error ? errorText(results.error) : '')}</div>}
      {noticeLine}
      {historyOpen && <HistoryView t={t} workbench={workbench} onClose={() => setHistoryOpen(false)} />}
      {!historyOpen && view !== undefined && <div {...tabPanelProps(active.key)} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }} data-dc-result-panel={active.key}><view.component tab={active} run={run} t={t} workbench={workbench} contextMenu={contextMenu} /></div>}
      {confirmingClear && (
        <ConfirmDialog title={t('results.clearTitle')} confirmLabel={t('results.clear')} cancelLabel={t('connections.cancel')} danger
          onConfirm={() => { setConfirmingClear(false); workbench.results.clear() }} onCancel={() => setConfirmingClear(false)}>
          <div>{t('results.clearBody', { n: state.tabs.length })}</div>
        </ConfirmDialog>
      )}
      {insertFor !== null && (
        <Modal title={t('results.export.insertTitle')} onClose={() => setInsertFor(null)}>
          <div style={{ lineHeight: 1.6 }}>{t('results.export.insertBody', { n: insertFor.scope === 'view' ? applyView(insertFor.tab.columns, insertFor.tab.rows, insertFor.tab.view).rows.length : insertFor.tab.bufferedRows, engine: engineOf(insertFor.tab) })}</div>
          <input data-dc-modal-autofocus="" aria-label={t('results.export.tableLabel')} value={tableName} onChange={(event) => setTableName(event.target.value)} placeholder="app.orders" className="dc-input dc-mono" style={{ marginTop: 6 }} data-dc-export-table=""
            onKeyDown={(event) => { if (event.key === 'Enter' && tableName.trim() !== '') { const pending = insertFor; setInsertFor(null); void exportTab(pending.tab, 'insert', pending.scope, tableName.trim()) } }} />
          <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
            <button type="button" className="dc-btn" onClick={() => setInsertFor(null)} data-dc-export-cancel="">{t('connections.cancel')}</button>
            <button type="button" className="dc-btn dc-btn-primary" disabled={tableName.trim() === ''} data-dc-export-ok=""
              onClick={() => { const pending = insertFor; setInsertFor(null); void exportTab(pending.tab, 'insert', pending.scope, tableName.trim()) }}>{t('results.export.insert')}</button>
          </div>
        </Modal>
      )}
    </div>
  )
}
