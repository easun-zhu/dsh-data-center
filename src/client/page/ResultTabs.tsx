/**
 * Result tabs: one per result set (or per EXPLAIN, M3 计划树); sub-views come from the registry; tabs close;
 * the pane appears after the first run. The 导出 menu (M3 round 5) writes a tab's whole bounded result —
 * every page the Host still holds — as CSV / JSON / Markdown / INSERT statements.
 */
import { useState, type ReactNode } from 'react'
import { EXPORT_FORMATS, exportRows, type ExportFile, type ExportFormat } from '../exporters/index.ts'
import { errorText, useStore, type ResultTab } from '../stores/index.ts'
import { resultViews, ui, type Translate } from '../views/index.ts'
import { Modal } from './Modal.tsx'
import { useWorkbench } from './context.tsx'

/** Saves a file through the browser's download machinery; the only DOM the export touches. */
export function downloadFile(file: ExportFile): void {
  const url = URL.createObjectURL(new Blob([file.text], { type: file.mime }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = file.filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function ResultTabs(props: { readonly t: Translate }): ReactNode {
  const { t } = props
  const workbench = useWorkbench()
  const state = useStore(workbench.results)
  const results = useStore(workbench.results)
  const connections = useStore(workbench.connections)
  const [viewChoice, setViewChoice] = useState<Record<string, string>>({})
  /** INSERT export asks for the target table first; null while no dialog is open. */
  const [insertFor, setInsertFor] = useState<ResultTab | null>(null)
  const [tableName, setTableName] = useState('')
  const [exportError, setExportError] = useState<string | null>(null)
  if (state.tabs.length === 0) {
    return results.error ? <div style={{ ...ui.error, padding: '6px 10px', flex: 'none' }} data-dc-run-error="">{errorText(results.error)}</div> : null
  }
  const active = state.tabs.find((tab) => tab.key === state.activeKey) ?? state.tabs[state.tabs.length - 1]
  const run = active === undefined ? undefined : state.runs[active.runId]
  const views = active === undefined ? [] : resultViews.for(active)
  const viewId = viewChoice[active!.key] ?? views[0]?.id
  const view = views.find((candidate) => candidate.id === viewId) ?? views[0]
  const exportTab = async (tab: ResultTab, format: ExportFormat, table?: string): Promise<void> => {
    setExportError(null)
    try {
      const full = await workbench.results.fetchAll(tab.key)
      const connectionId = results.runs[full.runId]?.connectionId ?? connections.selectedId
      const engine = connections.items.find((item) => item.id === connectionId)?.engine ?? 'mysql'
      downloadFile(exportRows(format, full.columns, full.rows, { engine, ...(table === undefined ? {} : { table }) }))
    } catch (error) {
      setExportError(error instanceof Error ? error.message : String(error))
    }
  }
  const pickExport = (format: string): void => {
    if (active === undefined || format === '') return
    if (format === 'insert') { setInsertFor(active); setTableName(''); return }
    void exportTab(active, format as ExportFormat)
  }
  return (
    <div style={{ ...ui.panel, flex: '0 0 45%', minHeight: 100, borderTop: '1px solid var(--dsw-alias-border-l3)' }} data-dc-results="">
      <div style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '2px 6px 0', borderBottom: '1px solid var(--dsw-alias-border-l3)', flex: 'none' }}>
        {state.tabs.map((tab: ResultTab) => (
          <div key={tab.key} onMouseDown={() => workbench.results.setActive(tab.key)}
            style={{ padding: '3px 8px', cursor: 'pointer', fontSize: 12, borderRadius: '6px 6px 0 0', display: 'flex', alignItems: 'center', gap: 6, background: tab.key === active?.key ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent', ...(tab.kind === 'plan' ? { color: 'var(--dsw-alias-state-business-primary)' } : {}) }}>
            <span data-dc-result-kind={tab.kind}>{tab.title}{tab.truncated ? ' ⚠' : ''}{tab.loadingMore ? ' …' : ''}</span>
            <span onMouseDown={(e) => e.stopPropagation()} onClick={() => workbench.results.closeTab(tab.key)} style={{ cursor: 'pointer', opacity: 0.6 }} title={t('results.close')}>×</span>
          </div>
        ))}
        <span style={{ marginLeft: 'auto' }} />
        {views.map((candidate) => (
          <button key={candidate.id} type="button" onMouseDown={() => setViewChoice((current) => ({ ...current, [active!.key]: candidate.id }))}
            style={{ ...ui.button, border: 'none', background: candidate.id === view?.id ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent', padding: '2px 8px', fontSize: 12 }}>
            {candidate.label(t)}
          </button>
        ))}
        {active !== undefined && active.kind === 'data' && (
          <select value="" onChange={(event) => pickExport(event.target.value)} style={{ ...ui.input, width: 'auto', padding: '2px 6px', marginLeft: 4, fontSize: 12 }} title={t('results.exportHint')} data-dc-export="">
            <option value="">{t('results.export')}</option>
            {EXPORT_FORMATS.map((format) => <option key={format} value={format}>{t(`results.export.${format}`)}</option>)}
          </select>
        )}
        <button type="button" style={{ ...ui.buttonDanger, marginLeft: 4 }} onClick={() => workbench.results.clear()} title={t('results.clear')}>✕</button>
      </div>
      {(results.error || exportError !== null) && <div style={{ ...ui.error, padding: '4px 10px', flex: 'none' }} data-dc-run-error="">{exportError ?? (results.error ? errorText(results.error) : '')}</div>}
      {view !== undefined && active !== undefined && <view.component tab={active} run={run} t={t} />}
      {insertFor !== null && (
        <Modal title={t('results.export.insertTitle')} onClose={() => setInsertFor(null)}>
          <div style={{ lineHeight: 1.6 }}>{t('results.export.insertBody', { n: insertFor.bufferedRows, engine: connections.items.find((item) => item.id === (results.runs[insertFor.runId]?.connectionId ?? connections.selectedId))?.engine ?? 'mysql' })}</div>
          <input autoFocus value={tableName} onChange={(event) => setTableName(event.target.value)} placeholder="app.orders" style={{ ...ui.input, ...ui.monospace, marginTop: 6 }} data-dc-export-table="" onKeyDown={(event) => { if (event.key === 'Enter' && tableName.trim() !== '') { const tab = insertFor; setInsertFor(null); void exportTab(tab, 'insert', tableName.trim()) } }} />
          <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
            <button type="button" style={ui.button} onClick={() => setInsertFor(null)} data-dc-export-cancel="">{t('connections.cancel')}</button>
            <button type="button" style={ui.buttonPrimary} disabled={tableName.trim() === ''} data-dc-export-ok=""
              onClick={() => { const tab = insertFor; setInsertFor(null); void exportTab(tab, 'insert', tableName.trim()) }}>{t('results.export.insert')}</button>
          </div>
        </Modal>
      )}
    </div>
  )
}
