/**
 * The old result area: tabbed results / plans / messages (contributions from the result view
 * registry), local grid, history and tasks overlays. The selected tab follows the user: a new run
 * selects its first item, but new results or plans never yank the user away from a tab they chose.
 */
import { useMemo, useRef, useState, type ReactNode } from 'react'
import type { ExportTaskRequest, RunId } from '../../shared/types.ts'
import { toUiError } from '../api.ts'
import { t } from '../i18n.ts'
import { sameArray, useStoreSelector } from '../store/react.ts'
import { selectActiveSqlTab } from '../store/editorStore.ts'
import { useWorkbench } from './bridge.ts'
import { useTargetSnapshot } from './catalog-hooks.ts'
import { featureReason, isSupported, manifestFor, missingRequiredNamespace } from './helpers.ts'
import { HistoryPanel } from './HistoryPanel.tsx'
import { collectResultItems, parseResultViewId, resultViewId, resultViewRegistry, type ResultViewActions, type ResultViewContext } from './resultViewRegistry.ts'
import { registerBuiltinResultViews } from './result-views.tsx'
import { executeDisabledReason, targetBinding } from './target-binding.ts'
import { TasksPanel } from './TasksPanel.tsx'
import { isRunLive } from './view-model.ts'
import { errorText, panelProps, SPLITTER_STEP, Splitter, TabList, type TabItem } from './ui.tsx'
import { statementsOf, terminalOf } from '../store/runStore.ts'
import { parseRowsPerInsert, ROWS_PER_INSERT_DEFAULT, ROWS_PER_INSERT_MAX, ROWS_PER_INSERT_MIN } from '../store/taskStore.ts'

function shareOf(raw: string | undefined): number { const n = Number(raw); return raw !== undefined && raw !== '' && Number.isFinite(n) ? Math.min(0.85, Math.max(0.15, n)) : 0.45 }
const NO_DISMISSED: ReadonlySet<string> = new Set()

interface Choice { readonly runId: RunId | undefined; readonly key: string | undefined; readonly dismissed: ReadonlySet<string> }

export function ResultPane(): ReactNode {
  const { stores } = useWorkbench()
  const { editor, runs, results, ui, preferences, tasks, connections, catalog } = stores
  const [insertTable, setInsertTable] = useState<string | undefined>(undefined)
  const [insertTableName, setInsertTableName] = useState('')
  const [rowsPerInsertText, setRowsPerInsertText] = useState(String(ROWS_PER_INSERT_DEFAULT))
  useMemo(() => registerBuiltinResultViews(resultViewRegistry), [])
  const activeSqlTab = useStoreSelector(editor.store, selectActiveSqlTab)
  const tabId = activeSqlTab?.id ?? ''
  const runId = useStoreSelector(runs.store, (state) => (tabId === '' ? undefined : state.runs[tabId]?.runId))
  const runState = useStoreSelector(runs.store, (state) => (tabId === '' ? undefined : state.runs[tabId]?.state))
  const runError = useStoreSelector(runs.store, (state) => (tabId === '' ? undefined : state.runs[tabId]?.error))
  const plan = useStoreSelector(runs.store, (state) => (tabId === '' ? undefined : state.plans[tabId]))
  const tabError = useStoreSelector(runs.store, (state) => (tabId === '' ? undefined : state.errors[tabId]))
  const runView = useStoreSelector(runs.store, (state) => (tabId === '' ? undefined : state.runs[tabId]))
  const overlay = useStoreSelector(ui.store, (state) => state.overlay)
  const resultsShare = useStoreSelector(preferences.store, (state) => state.layout.resultsShare)
  const runResults = useStoreSelector(results.store, (state) => results.resultsOfRun(runId), sameArray)
  const fetching = useStoreSelector(results.store, (state) => state.fetching)
  const connectionList = useStoreSelector(connections.store, (state) => state.connections)
  const drivers = useStoreSelector(connections.store, (state) => state.drivers)
  const target = activeSqlTab?.targetRef
  const snapshot = useTargetSnapshot(target)

  const [choice, setChoice] = useState<Choice>({ runId: undefined, key: undefined, dismissed: NO_DISMISSED })
  // A new run on this tab starts with a fresh selection; everything else keeps what the user chose.
  const current: Choice = choice.runId === runId ? choice : { runId, key: undefined, dismissed: NO_DISMISSED }
  const error = tabError ?? runError
  const running = isRunLive(runView)
  const terminal = runView === undefined ? undefined : terminalOf(runView)
  const statements = statementsOf(runView)
  const binding = targetBinding(target, connectionList)
  const exportConnection = connectionList.find((candidate) => candidate.id === target?.connectionId)
  const exportManifest = exportConnection === undefined ? undefined : manifestFor(drivers, exportConnection.driverId, exportConnection.productId)
  const exportReason = executeDisabledReason(activeSqlTab, binding, { running: false, queryBlocked: false, namespaceMissing: missingRequiredNamespace(target, exportConnection, exportManifest) }, {
    supported: isSupported(snapshot?.capabilities, 'query.execute') && isSupported(snapshot?.capabilities, 'result.continue'),
    reason: featureReason(snapshot?.capabilities.features['query.execute']) ?? featureReason(snapshot?.capabilities.features['result.continue']),
  })
  const paneRef = useRef<HTMLDivElement>(null)
  const geometry = useRef({ pane: 0, column: 0 })

  const actions = useMemo<ResultViewActions>(() => ({
    fetchMore: (resultId) => { if (runId !== undefined) void results.fetchMore(runId, resultId) },
    fetchAll: (resultId) => (runId === undefined ? Promise.resolve() : results.fetchAll(runId, resultId)),
    release: (resultId) => {
      if (runId === undefined) return
      void results.releaseResult(runId, resultId).catch((cause) => runs.setTabError(tabId, toUiError(cause)))
    },
    startExport: (format: ExportTaskRequest['format'], sql) => { void tasks.startExport(tabId, format, sql) },
  }), [results, runs, tasks, runId, tabId])
  const ctx = useMemo<ResultViewContext>(() => ({
    tabId, run: runView, plan, error, running, terminal, statements, results: runResults, fetching, sqlText: activeSqlTab?.text ?? '',
    targetUsable: exportReason === undefined, actions,
  }), [tabId, runView, plan, error, running, terminal, statements, runResults, fetching, activeSqlTab?.text, exportReason, actions])
  const items = useMemo(() => collectResultItems(resultViewRegistry, ctx), [ctx])
  const visibleTabs = useMemo<readonly TabItem[]>(() => items
    .filter((item) => !current.dismissed.has(resultViewId(item.kind, item.key)))
    .map((item) => ({ id: resultViewId(item.kind, item.key), label: item.label, closeLabel: item.closeLabel, title: item.title, extra: { 'data-dc-view-kind': item.dataKind } })), [items, current.dismissed])
  const visibleKey = current.key !== undefined && visibleTabs.some((tab) => tab.id === current.key) ? current.key : visibleTabs[0]?.id
  const activeItem = items.find((item) => resultViewId(item.kind, item.key) === visibleKey)
  const activeContribution = visibleKey === undefined ? undefined : parseResultViewId(resultViewRegistry, visibleKey)
  const activeResult = activeContribution?.kind === 'result' ? runResults.find((item) => item.info.resultId === activeContribution.key) : undefined

  // Keep the result bar (history/tasks/export) reachable on a fresh or empty SQL tab, as the old page did.
  if (tabId === '') return null
  const share = shareOf(resultsShare)
  const onCloseTab = (id: string): void => {
    const parsed = parseResultViewId(resultViewRegistry, id)
    const item = parsed === undefined ? undefined : items.find((candidate) => candidate.kind === parsed.kind && candidate.key === parsed.key)
    const contribution = parsed === undefined ? undefined : resultViewRegistry.get(parsed.kind)
    if (item !== undefined && contribution?.close !== undefined) contribution.close(item, ctx)
    else setChoice({ ...current, dismissed: new Set([...current.dismissed, id]) })
    if (visibleKey === id) setChoice({ ...current, key: visibleTabs.find((tab) => tab.id !== id)?.id })
  }
  const exportTask = (format: ExportTaskRequest['format'], options?: { table?: string; rowsPerInsert?: number }): void => {
    const statement = activeResult === undefined ? undefined : statements.find((candidate) => candidate.index === activeResult.info.statementIndex)
    void tasks.startExport(tabId, format, statement?.sql ?? activeSqlTab?.text, options)
  }
  const rowsPerInsert = parseRowsPerInsert(rowsPerInsertText)
  const submitInsert = (): void => {
    const table = insertTableName.trim()
    if (table === '' || rowsPerInsert === undefined) return
    exportTask('insert', { table, rowsPerInsert })
    setInsertTable(undefined)
  }
  const clear = (): void => { runs.clear(tabId); ui.setOverlay(undefined) }
  const pane = (children: ReactNode): ReactNode => (
    <>
      <Splitter orientation="horizontal" label={t('拖动调整结果区高度')} testId="data-dc-results-splitter"
        style={{ position: 'relative', flex: 'none', height: 6, marginTop: -3, marginBottom: -3, zIndex: 2 }}
        onDragStart={() => { const element = paneRef.current; geometry.current = { pane: element?.getBoundingClientRect().height ?? 0, column: element?.parentElement?.clientHeight ?? 0 } }}
        onDrag={(dy) => { if (geometry.current.column > 0) preferences.setLayoutValue('resultsShare', String(Math.min(0.85, Math.max(0.15, (geometry.current.pane - dy) / geometry.current.column)))) }}
        onStep={(direction) => { const column = paneRef.current?.parentElement?.clientHeight ?? 0; if (column > 0) preferences.setLayoutValue('resultsShare', String(Math.min(0.85, Math.max(0.15, share - (direction * SPLITTER_STEP) / column)))) }} />
      <div ref={paneRef} className="dc-panel" style={{ flex: `0 0 ${Math.round(share * 1000) / 10}%`, minHeight: 100, borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-results="">{children}</div>
    </>
  )
  const bar = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '2px 6px 0', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}>
      {visibleTabs.length > 0 ? <TabList label={t('结果')} activeId={visibleKey} onSelect={(id) => { ui.setOverlay(undefined); setChoice({ ...current, key: id }) }} onClose={onCloseTab} style={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0 }} tabs={visibleTabs} /> : <span style={{ flex: 1 }} />}
      <span style={{ marginLeft: 'auto' }} />
      {runResults.length > 0 && (
        <select className="dc-input" value="" onChange={(event) => {
          const value = event.target.value as '' | ExportTaskRequest['format']
          event.currentTarget.value = ''
          if (value === 'insert') { setInsertTable(''); setInsertTableName(''); setRowsPerInsertText(String(ROWS_PER_INSERT_DEFAULT)); return }
          if (value !== '') exportTask(value)
        }} style={{ width: 'auto', padding: '0 6px', marginLeft: 4 }} title={exportReason ?? t('由 Host 另起任务流式导出；CSV / JSON / JSONL / INSERT 任务产物可重新下载')} data-dc-export="" disabled={exportReason !== undefined}>
          <option value="">{t('导出')}</option><optgroup label={t('导出为后台任务（可离开页面）')}><option value="csv">CSV</option><option value="json">JSON</option><option value="jsonl">JSONL</option><option value="insert">{t('INSERT 语句…')}</option></optgroup>
        </select>
      )}
      {insertTable !== undefined && (
        <span style={{ ...{ display: 'inline-flex', alignItems: 'center', gap: 4 } as React.CSSProperties, marginLeft: 4 }} data-dc-export-insert="">
          <input className="dc-input" style={{ width: 160, padding: '0 6px' }} placeholder={t('INSERT 目标表名，如 app.items')} aria-label={t('INSERT 目标表名')} value={insertTableName} onChange={(event) => setInsertTableName(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') submitInsert(); if (event.key === 'Escape') setInsertTable(undefined) }} autoFocus />
          <input className="dc-input" style={{ width: 92, padding: '0 6px' }} placeholder={t('每批 100 行')} aria-label={t('每批 INSERT 行数')} inputMode="numeric" value={rowsPerInsertText}
            onChange={(event) => setRowsPerInsertText(event.target.value)} title={t('每条 INSERT 语句包含的行数（{default} 为默认值，允许 1–1000 的整数）', { default: ROWS_PER_INSERT_DEFAULT })}
            aria-invalid={rowsPerInsert === undefined} aria-describedby={rowsPerInsert === undefined ? 'dc-export-rows-issue' : undefined}
            onKeyDown={(event) => { if (event.key === 'Enter') submitInsert(); if (event.key === 'Escape') setInsertTable(undefined) }} data-dc-export-rows-per-insert="" />
          {rowsPerInsert === undefined && <span id="dc-export-rows-issue" className="dc-error" role="alert" style={{ whiteSpace: 'nowrap' }} data-dc-export-rows-error="">{t('每批 INSERT 行数须为 {min}–{max} 的整数', { min: ROWS_PER_INSERT_MIN, max: ROWS_PER_INSERT_MAX })}</span>}
          <button type="button" className="dc-btn" style={{ padding: '0 8px' }} disabled={insertTableName.trim() === '' || rowsPerInsert === undefined} onClick={submitInsert} data-dc-export-insert-submit="">{t('导出')}</button>
          <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => setInsertTable(undefined)}>{t('取消')}</button>
        </span>
      )}
      <button type="button" className={`dc-btn dc-btn-ghost${overlay === 'history' ? ' dc-tab-active' : ''}`} style={{ padding: '0 8px', marginLeft: 4 }} aria-pressed={overlay === 'history'} onClick={() => ui.toggleOverlay('history')} title={t('你手动运行过的 SQL（本机存储；在设置里可关闭或清空）')} data-dc-history-toggle="">{t('历史')}</button>
      <button type="button" className={`dc-btn dc-btn-ghost${overlay === 'tasks' ? ' dc-tab-active' : ''}`} style={{ padding: '0 8px' }} aria-pressed={overlay === 'tasks'} onClick={() => ui.toggleOverlay('tasks')} title={t('导出任务与产物（Host 后台任务）')} data-dc-tasks-toggle="">{t('任务')}</button>
      <button type="button" className="dc-btn dc-btn-danger" style={{ marginLeft: 4 }} onClick={clear} disabled={runView === undefined || running || overlay !== undefined} title={t('释放并关闭这个标签当前的结果与执行计划')} data-dc-results-clear="">{t('清空')}</button>
    </div>
  )
  if (overlay === 'history') return pane(<>{bar}<HistoryPanel onClose={() => ui.setOverlay(undefined)} /></>)
  if (overlay === 'tasks') return pane(<>{bar}<TasksPanel onClose={() => ui.setOverlay(undefined)} /></>)
  const noResultView = visibleKey === undefined || activeItem === undefined || activeContribution === undefined
  return pane(
    <>
      {bar}
      {error !== undefined && <div className="dc-error" style={{ padding: '4px 10px', flex: 'none' }} role="alert" data-dc-run-error="">{errorText(error)}</div>}
      {running && runResults.length === 0 && <div className="dc-muted" style={{ padding: '6px 10px', flex: 'none' }} role="status" data-dc-run-pending="">{runState === 'stopping' ? t('正在停止…') : t('执行中…')}</div>}
      {noResultView && !running && runResults.length === 0 && plan === undefined && error === undefined && <div className="dc-muted" style={{ padding: '6px 10px', flex: 'none' }}>{t('没有可显示的结果。')}</div>}
      {!noResultView && (
        <div {...panelProps(visibleKey)} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }} data-dc-result-panel={visibleKey}>
          {resultViewRegistry.get(activeContribution.kind)?.render(activeItem, ctx)}
        </div>
      )}
    </>
  )
}
