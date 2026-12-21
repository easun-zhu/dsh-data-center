/**
 * Result tabs: one per result set (or per EXPLAIN, M3 计划树); sub-views come from the registry; tabs close;
 * the pane appears after the first run. The 导出 menu (M3 round 5) writes a tab's bounded result — every page
 * the Host still holds — as CSV / JSON / Markdown / INSERT statements; since M4 round 3 (D30) a customized
 * grid also offers "current view": what the grid shows, in its order and visible columns.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Engine, StreamExportFormat } from '../../shared/index.ts'
import { EXPORT_FORMATS, exportFilePart, exportRows, type ExportFile, type ExportFormat } from '../exporters/index.ts'
import { applyView, isCustomized, type GridMenuTrigger } from '../grid/index.ts'
import { errorText, toErrorInfo, useStore, type ResultTab } from '../stores/index.ts'
import { ConfirmDialog, cx, Modal, TabList, tabPanelProps, resultViews, ui, type Translate } from '../views/index.ts'
import { fallbackContextMenu, type OpenContextMenu, type UseContextMenuLike } from './contextMenu.ts'
import { HistoryView } from './HistoryView.tsx'
import { SPLITTER_STEP, Splitter } from './Splitter.tsx'
import { useWorkbench } from './context.tsx'

type ExportScope = 'view' | 'all'
/** A streaming export in flight (M4 round 14): its cancel, and the tally the progress line shows. */
interface StreamingExport { readonly controller: AbortController; rows: number; bytes: number }
/** The formats the Host streams row by row (M4 round 14); HTML / XML / XLSX need the whole result and stay on the client. */
const STREAM_FORMATS: readonly StreamExportFormat[] = ['csv', 'json', 'insert']

/** The results pane: below the editor, its share of the workbench's height (draggable since M4 round 13), from the first run on. */
const panelStyle = (share: number) => ({ flex: `0 0 ${Math.round(share * 1000) / 10}%`, minHeight: 100, borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }) as const
/** The drag strip straddles the pane's top border: no net height, 3 px over the editor's bottom and 3 px over the pane. */
const SPLITTER_STYLE = { position: 'relative', flex: 'none', height: 6, marginTop: -3, marginBottom: -3, zIndex: 2 } as const
const BAR_STYLE = { display: 'flex', alignItems: 'center', gap: 2, padding: '2px 6px 0', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' } as const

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

/** Saves byte parts as one file — a streaming export's chunks, never joined into a string. */
function downloadParts(parts: BlobPart[], file: { readonly filename: string; readonly mime: string }): void {
  const url = URL.createObjectURL(new Blob(parts, { type: file.mime }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = file.filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** One base64 chunk of the Host's export stream as the bytes it encodes. */
export function base64Bytes(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

export function ResultTabs(props: { readonly t: Translate; readonly useContextMenu?: UseContextMenuLike; readonly openContextMenu?: OpenContextMenu }): ReactNode {
  const { t, useContextMenu, openContextMenu } = props
  const workbench = useWorkbench()
  const state = useStore(workbench.results)
  const results = useStore(workbench.results)
  const connections = useStore(workbench.connections)
  const layout = useStore(workbench.layout)
  /** The pane and its column (the work area) as a drag starts: the share is the pane's height over the column's. */
  const paneRef = useRef<HTMLDivElement>(null)
  const geometry = useRef({ pane: 0, column: 0 })
  const [viewChoice, setViewChoice] = useState<Record<string, string>>({})
  /** INSERT export asks for the target table first; null while no dialog is open. */
  const [insertFor, setInsertFor] = useState<{ readonly tab: ResultTab; readonly scope: ExportScope; readonly stream?: StreamExportFormat } | null>(null)
  const [tableName, setTableName] = useState('')
  const [exportError, setExportError] = useState<string | null>(null)
  const [streaming, setStreaming] = useState<StreamingExport | null>(null)
  /** The execution history panel (M4 round 6, D29) replaces the active view while open; reachable with or without result tabs. */
  const [historyOpen, setHistoryOpen] = useState(false)
  /** 「清空」 asks first (review P1-18): every result and plan tab goes at once and cannot come back. */
  const [confirmingClear, setConfirmingClear] = useState(false)
  // The history panel replaces the active view while open (user report 2026-12-21): a run that starts, a
  // tab chosen in the strip or a view button pressed all mean "show me that result", so the panel steps aside.
  useEffect(() => { if (results.running) setHistoryOpen(false) }, [results.running])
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
  /** The pane with its drag strip above: the strip reports travel since the press, which becomes the share (up = more results). */
  const pane = (children: ReactNode): ReactNode => (
    <>
      <Splitter orientation="horizontal" label={t('results.resize')} testId="data-dc-results-splitter" style={SPLITTER_STYLE}
        onDragStart={() => { const element = paneRef.current; geometry.current = { pane: element?.getBoundingClientRect().height ?? 0, column: element?.parentElement?.clientHeight ?? 0 } }}
        onDrag={(dy) => { if (geometry.current.column > 0) workbench.layout.setResultsShare((geometry.current.pane - dy) / geometry.current.column) }}
        onStep={(direction) => { const column = paneRef.current?.parentElement?.clientHeight ?? 0; if (column > 0) workbench.layout.setResultsShare(layout.resultsShare - (direction * SPLITTER_STEP) / column) }} />
      <div ref={paneRef} className="dc-panel" style={panelStyle(layout.resultsShare)} data-dc-results="">{children}</div>
    </>
  )
  /** A tab's name: 「结果 n」 for a result set, 「消息」 for a run that returned none, the plan with its time. */
  const tabTitle = (tab: ResultTab): string => tab.kind === 'plan'
    ? (tab.plan === undefined ? t('toolbar.explain') : t('results.planTabTitle', { ms: tab.plan.durationMs }))
    : t(tab.columns.length === 0 ? 'results.messagesTabTitle' : 'results.tabTitle', { n: tab.ordinal })
  if (state.tabs.length === 0 && !historyOpen) {
    // A run that has started replaced the previous tabs (one run owns the area): keep the pane's height while
    // it runs — otherwise the area collapses and springs back on every execution — and say that it runs.
    if (results.running) {
      return (
        pane(<>
          <div style={BAR_STYLE}>
            <span style={{ flex: 1 }} />
            {historyButton}
          </div>
          <div className="dc-muted" style={{ padding: '4px 10px', flex: 'none' }} role="status" data-dc-run-pending="">{t('status.running')}</div>
        </>)
      )
    }
    return results.error || noticeLine !== null
      ? <>{results.error ? <div className="dc-error" style={{ padding: '6px 10px', flex: 'none' }} role="alert" data-dc-run-error="">{errorText(results.error)}</div> : null}{noticeLine}</>
      : null
  }
  if (state.tabs.length === 0) {
    return (
      pane(<>
        <div style={BAR_STYLE}>
          <span style={{ flex: 1 }} />
          {historyButton}
        </div>
        {results.error && <div className="dc-error" style={{ padding: '4px 10px', flex: 'none' }} role="alert" data-dc-run-error="">{errorText(results.error)}</div>}
        {noticeLine}
        <HistoryView t={t} workbench={workbench} onClose={() => setHistoryOpen(false)} />
      </>)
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
      // 「全部」= every row fetched so far (the Host's store), as before 续取; the whole table is the stream export's job.
      const full = await workbench.results.drain(tab.key)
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
    if (choice.startsWith('stream:')) {
      const format = choice.slice('stream:'.length) as StreamExportFormat
      if (format === 'insert') { setInsertFor({ tab: active, scope: 'all', stream: format }); setTableName(''); return }
      void streamExport(active, format)
      return
    }
    const scope: ExportScope = choice.startsWith('view:') ? 'view' : 'all'
    const format = choice.slice(choice.indexOf(':') + 1) as ExportFormat
    if (format === 'insert') { setInsertFor({ tab: active, scope }); setTableName(''); return }
    void exportTab(active, format, scope)
  }
  /**
   * The streaming export (M4 round 14): the Host runs the result's statement again off a fresh cursor and
   * streams the file's bytes in base64 chunks; the parts go into one Blob at the end, so no string of the
   * file's size ever exists. 取消 aborts the stream; the parts are dropped.
   */
  const streamExport = async (tab: ResultTab, format: StreamExportFormat, table?: string): Promise<void> => {
    setExportError(null)
    const controller = new AbortController()
    setStreaming({ controller, rows: 0, bytes: 0 })
    const parts: BlobPart[] = []
    let file: { filename: string; mime: string } | null = null
    let rows = 0
    let bytes = 0
    try {
      for await (const event of workbench.api.exportStream({ runId: tab.runId, resultId: tab.resultId, format, ...(table === undefined ? {} : { table }) }, controller.signal)) {
        if (event.type === 'export/started') file = { filename: event.filename, mime: event.mime }
        else if (event.type === 'export/chunk') {
          const chunk = base64Bytes(event.data)
          parts.push(chunk)
          bytes += chunk.byteLength
          setStreaming((current) => (current === null ? current : { ...current, bytes }))
        } else {
          rows = event.rows
          setStreaming((current) => (current === null ? current : { ...current, rows }))
        }
      }
      if (file === null) throw new Error('The export stream ended without a file.')
      if (!controller.signal.aborted) {
        downloadParts(parts, file)
        workbench.results.reportNotice(t('results.exported', { format: t(`results.export.${format}`), rows }))
      }
    } catch (error) {
      // A cancelled stream ends as an error on the transport; the user asked for it.
      if (!controller.signal.aborted) setExportError(errorText(toErrorInfo(error)))
    } finally {
      setStreaming(null)
    }
  }
  return (
    pane(<>
      <div style={BAR_STYLE}>
        <TabList
          label={t('results.tabsLabel')}
          activeId={active.key}
          onSelect={(key) => { setHistoryOpen(false); workbench.results.setActive(key) }}
          onClose={(key) => workbench.results.closeTab(key)}
          style={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0 }}
          tabs={state.tabs.map((tab: ResultTab) => ({
            id: tab.key,
            label: <span data-dc-result-kind={tab.kind}>{tabTitle(tab)}{tab.truncated ? <span className="dc-warn" title={t('results.truncated')} aria-label={t('results.truncated')}> ⚠</span> : null}{tab.loadingMore ? <span className="dc-muted" aria-label={t('status.loading')}> …</span> : null}</span>,
            // The tooltip carries the statement (first 120 characters), so several 「结果 n」 tabs can be told apart (review P1-17).
            title: results.runs[tab.runId]?.statements[tab.statementIndex]?.rawSql.replace(/\s+/g, ' ').trim().slice(0, 120),
            closeLabel: t('results.closeTabNamed', { title: tabTitle(tab) }),
            className: tab.kind === 'plan' ? 'dc-tab-plan' : undefined,
          }))}
        />
        <span style={{ marginLeft: 'auto' }} />
        {views.map((candidate) => (
          <button key={candidate.id} type="button" onMouseDown={(event) => { event.preventDefault() }}
            onClick={() => { setHistoryOpen(false); setViewChoice((current) => ({ ...current, [active.key]: candidate.id })) }}
            className={cx('dc-btn dc-btn-ghost', !historyOpen && candidate.id === view?.id && 'dc-tab-active')} style={{ padding: '0 8px' }}
            aria-pressed={!historyOpen && candidate.id === view?.id}>
            {candidate.label(t)}
          </button>
        ))}
        {historyButton}
        {active.kind === 'data' && active.columns.length > 0 && (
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
            <optgroup label={t('results.export.stream')} data-dc-export-stream="">
              {STREAM_FORMATS.map((format) => <option key={`stream-${format}`} value={`stream:${format}`}>{t(`results.export.${format}`)}</option>)}
            </optgroup>
          </select>
        )}
        <button type="button" className="dc-btn dc-btn-danger" style={{ marginLeft: 4 }} onClick={() => setConfirmingClear(true)} title={t('results.clearHint')} data-dc-results-clear="">{t('results.clear')}</button>
      </div>
      {(results.error || exportError !== null) && <div className="dc-error" style={{ padding: '4px 10px', flex: 'none' }} role="alert" data-dc-run-error="">{exportError ?? (results.error ? errorText(results.error) : '')}</div>}
      {streaming !== null && (
        <div className="dc-muted" style={{ padding: '4px 10px', flex: 'none', display: 'flex', gap: 8, alignItems: 'center' }} role="status" data-dc-export-streaming="">
          <span>{t('results.export.streaming', { rows: streaming.rows, mb: Math.max(1, Math.round(streaming.bytes / 1024 / 1024)) })}</span>
          <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => { streaming.controller.abort() }} data-dc-export-stream-stop="">{t('results.export.streamStop')}</button>
        </div>
      )}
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
          <div style={{ lineHeight: 1.6 }}>{insertFor.stream === undefined
            ? t('results.export.insertBody', { n: insertFor.scope === 'view' ? applyView(insertFor.tab.columns, insertFor.tab.rows, insertFor.tab.view).rows.length : insertFor.tab.bufferedRows, engine: engineOf(insertFor.tab) })
            : t('results.export.insertBodyStream', { engine: engineOf(insertFor.tab) })}</div>
          <input data-dc-modal-autofocus="" aria-label={t('results.export.tableLabel')} value={tableName} onChange={(event) => setTableName(event.target.value)} placeholder="app.orders" className="dc-input dc-mono" style={{ marginTop: 6 }} data-dc-export-table=""
            onKeyDown={(event) => { if (event.key === 'Enter' && tableName.trim() !== '') { const pending = insertFor; setInsertFor(null); void (pending.stream === undefined ? exportTab(pending.tab, 'insert', pending.scope, tableName.trim()) : streamExport(pending.tab, 'insert', tableName.trim())) } }} />
          <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
            <button type="button" className="dc-btn" onClick={() => setInsertFor(null)} data-dc-export-cancel="">{t('connections.cancel')}</button>
            <button type="button" className="dc-btn dc-btn-primary" disabled={tableName.trim() === ''} data-dc-export-ok=""
              onClick={() => { const pending = insertFor; setInsertFor(null); void (pending.stream === undefined ? exportTab(pending.tab, 'insert', pending.scope, tableName.trim()) : streamExport(pending.tab, 'insert', tableName.trim())) }}>{t('results.export.insert')}</button>
          </div>
        </Modal>
      )}
    </>)
  )
}
