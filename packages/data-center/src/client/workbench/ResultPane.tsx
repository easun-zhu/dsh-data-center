/**
 * The result area under the SQL editor: tabbed results / plans / messages (contributions from the
 * result view registry) plus the workbench-wide history and tasks views as the last two
 * tabs of the same strip (each with a × like a result tab; a closed one comes back through the
 * editor header's 历史 / 任务 button). The selected tab follows the user:
 * a new run selects its first item and a new plan (the user clicked 执行计划) selects the plan
 * tab, but new results never yank the user away from a tab they chose. The area exists only while
 * the active tab has something to show (a run, a plan, an error or the history / tasks view being
 * selected): a fresh tab renders nothing, the first run opens it, the editor header's 历史 / 任务
 * buttons open it with that tab selected, and the close button clears the tab's run, plan and
 * error, which hides it again until the next run.
 * Server messages (NOTICE / warning / compiler warnings) are not a tab of their own: they render
 * inline on the result / statement card that raised them, like errors.
 */
import { useMemo, useRef, useState, type ReactNode } from 'react'
import type { ExportTaskRequest, RunId } from '../../shared/types.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import { toUiError } from '../api.ts'
import { t } from '../i18n.ts'
import { sameArray, useStoreSelector } from '../store/react.ts'
import type { FixedView } from '../store/uiStore.ts'
import { selectActiveSqlTab } from '../store/editorStore.ts'
import { useWorkbench } from './bridge.ts'
import { useTargetSnapshot } from './catalog-hooks.ts'
import { featureReason, isSupported, manifestFor, missingRequiredNamespace } from './helpers.ts'
import { HistoryPanel } from './HistoryPanel.tsx'
import { ErrorCard } from './ErrorCard.tsx'
import { LiveDuration } from './live-duration.tsx'
import { OperationProgressLine } from './operation-progress.tsx'
import { suggestInsertTable } from './insert-target.ts'
import { collectResultItems, parseResultViewId, resultViewId, type ResultViewActions, type ResultViewContext } from './resultViewRegistry.ts'
import { executeDisabledReason, planGate, targetBinding } from './target-binding.ts'
import { TasksPanel } from './TasksPanel.tsx'
import { isRunLive } from './view-model.ts'
import { panelProps, SPLITTER_STEP, Splitter, TabList, type TabItem } from './ui.tsx'
import { statementsOf, terminalOf } from '../store/runStore.ts'
import { parseRowsPerInsert, ROWS_PER_INSERT_DEFAULT, ROWS_PER_INSERT_MAX, ROWS_PER_INSERT_MIN } from '../store/taskStore.ts'

function shareOf(raw: string | undefined): number { const n = Number(raw); return raw !== undefined && raw !== '' && Number.isFinite(n) ? Math.min(0.85, Math.max(0.15, n)) : 0.45 }
const NO_DISMISSED: ReadonlySet<string> = new Set()
/** Tab ids of the fixed views; selecting one is the ui store's `overlay` state, so the header buttons and the strip agree. */
const HISTORY_TAB = 'history'
const TASKS_TAB = 'tasks'
const FIXED_TABS: readonly string[] = [HISTORY_TAB, TASKS_TAB]

interface Choice { readonly runId: RunId | undefined; readonly planAt: number | undefined; readonly key: string | undefined; readonly dismissed: ReadonlySet<string> }

export function ResultPane(): ReactNode {
  const { stores, resultViews } = useWorkbench()
  const { editor, runs, results, ui, preferences, tasks, connections } = stores
  const [insertTable, setInsertTable] = useState<string | undefined>(undefined)
  const [insertTableName, setInsertTableName] = useState('')
  const [rowsPerInsertText, setRowsPerInsertText] = useState(String(ROWS_PER_INSERT_DEFAULT))
  const activeSqlTab = useStoreSelector(editor.store, selectActiveSqlTab)
  const tabId = activeSqlTab?.id ?? ''
  const runId = useStoreSelector(runs.store, (state) => (tabId === '' ? undefined : state.runs[tabId]?.runId))
  const runState = useStoreSelector(runs.store, (state) => (tabId === '' ? undefined : state.runs[tabId]?.state))
  const runError = useStoreSelector(runs.store, (state) => (tabId === '' ? undefined : state.runs[tabId]?.error))
  const plan = useStoreSelector(runs.store, (state) => (tabId === '' ? undefined : state.plans[tabId]))
  const tabError = useStoreSelector(runs.store, (state) => (tabId === '' ? undefined : state.errors[tabId]))
  const runView = useStoreSelector(runs.store, (state) => (tabId === '' ? undefined : state.runs[tabId]))
  const overlay = useStoreSelector(ui.store, (state) => state.overlay)
  const resultOperation = useStoreSelector(ui.store, (state) => (state.operation === undefined || state.operation.tabId === '' ? undefined : state.operation.status))
  const closedViews = useStoreSelector(ui.store, (state) => state.closedViews)
  const resultsShare = useStoreSelector(preferences.store, (state) => state.layout.resultsShare)
  const prefs = useStoreSelector(preferences.store, (state) => state.prefs)
  const runResults = useStoreSelector(results.store, (state) => results.resultsOfRun(runId), sameArray)
  const fetching = useStoreSelector(results.store, (state) => state.fetching)
  const connectionList = useStoreSelector(connections.store, (state) => state.connections)
  const drivers = useStoreSelector(connections.store, (state) => state.drivers)
  const target = activeSqlTab?.targetRef
  const snapshot = useTargetSnapshot(target)

  const [choice, setChoice] = useState<Choice>({ runId: undefined, planAt: undefined, key: undefined, dismissed: NO_DISMISSED })
  // A new run on this tab starts with a fresh selection. A new plan is the user's own click on
  // 执行计划, so it selects the plan tab while keeping the result tabs they closed dismissed (a
  // closed plan tab comes back selected on the next explain). Everything else keeps their choice.
  // The derived value is written back during render, so a later unrelated re-render keeps it too.
  const planAt = plan?.at
  const current: Choice = choice.runId !== runId
    ? { runId, planAt, key: undefined, dismissed: NO_DISMISSED }
    : choice.planAt !== planAt ? { ...choice, planAt, key: planAt === undefined ? undefined : resultViewId('plan', String(planAt)) } : choice
  if (current !== choice) setChoice(current)
  const error = tabError ?? runError
  const running = isRunLive(runView)
  const terminal = runView === undefined ? undefined : terminalOf(runView)
  const statements = statementsOf(runView)
  const binding = targetBinding(target, connectionList)
  const exportConnection = connectionList.find((candidate) => candidate.id === target?.connectionId)
  const exportManifest = exportConnection === undefined ? undefined : manifestFor(drivers, exportConnection.driverId, exportConnection.productId)
  const exportReason = executeDisabledReason(activeSqlTab, binding, { running: false, queryBlocked: false, namespaceMissing: missingRequiredNamespace(target, exportConnection, exportManifest) }, {
    supported: isSupported(snapshot?.capabilities, FEATURE_SLICES.query.execute) && isSupported(snapshot?.capabilities, FEATURE_SLICES.result.continue),
    reason: featureReason(snapshot?.capabilities.features[FEATURE_SLICES.query.execute]) ?? featureReason(snapshot?.capabilities.features[FEATURE_SLICES.result.continue]),
  })
  const planExecuteGate = {
    running,
    queryBlocked: snapshot !== undefined && !isSupported(snapshot.capabilities, FEATURE_SLICES.query.execute),
    queryReason: featureReason(snapshot?.capabilities.features[FEATURE_SLICES.query.execute]),
    namespaceMissing: missingRequiredNamespace(target, exportConnection, exportManifest),
  }
  const actualPlanGate = planGate(snapshot, activeSqlTab, binding, planExecuteGate, true)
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
    explain: (analyze) => (tabId === '' ? Promise.resolve() : runs.explain(tabId, analyze)),
    clearPlan: () => runs.clearPlan(tabId),
  }), [results, runs, tasks, runId, tabId])
  const ctx = useMemo<ResultViewContext>(() => ({
    tabId, run: runView, plan, error, running, terminal, statements, results: runResults, fetching, sqlText: activeSqlTab?.text ?? '',
    targetUsable: exportReason === undefined, actualPlanGate, actions,
  }), [tabId, runView, plan, error, running, terminal, statements, runResults, fetching, activeSqlTab?.text, exportReason, actualPlanGate, actions])
  const items = useMemo(() => collectResultItems(resultViews, ctx), [resultViews, ctx])
  const visibleTabs = useMemo<readonly TabItem[]>(() => items
    .filter((item) => !current.dismissed.has(resultViewId(item.kind, item.key)))
    .map((item) => ({ id: resultViewId(item.kind, item.key), label: item.label, closeLabel: item.closeLabel, title: item.title, extra: { 'data-dc-view-kind': item.dataKind } })), [items, current.dismissed])
  const visibleKey = current.key !== undefined && visibleTabs.some((tab) => tab.id === current.key) ? current.key : visibleTabs[0]?.id
  // History and tasks are not result views: they are always listed after the tab's own items and
  // their selection is the `overlay` state the editor header toggles as well; a × hides the tab
  // until that button (or `toggleOverlay`) lists it again.
  const paneTabs: readonly TabItem[] = [
    ...visibleTabs,
    ...(closedViews.includes('history') ? [] : [{ id: HISTORY_TAB, label: <span data-dc-result-kind="history">{t('历史')}</span>, closeLabel: t('关闭历史'), title: t('你手动运行过的 SQL（本机存储；在设置里可关闭或清空）'), extra: { 'data-dc-view-kind': 'history' } }]),
    ...(closedViews.includes('tasks') ? [] : [{ id: TASKS_TAB, label: <span data-dc-result-kind="tasks">{t('任务')}</span>, closeLabel: t('关闭任务'), title: t('导出任务与产物（Host 后台任务）'), extra: { 'data-dc-view-kind': 'tasks' } }]),
  ]
  const selectedId = overlay ?? visibleKey
  const activeItem = items.find((item) => resultViewId(item.kind, item.key) === visibleKey)
  const activeContribution = visibleKey === undefined ? undefined : parseResultViewId(resultViews, visibleKey)
  const activeResult = activeContribution?.kind === 'result' ? runResults.find((item) => item.info.resultId === activeContribution.key) : undefined
  const exportStatement = activeResult === undefined ? undefined : statements.find((candidate) => candidate.index === activeResult.info.statementIndex)
  const exportSql = exportStatement?.sql ?? activeSqlTab?.text
  const suggestedInsertTable = activeResult === undefined
    ? undefined
    : suggestInsertTable(exportSql, exportManifest?.authoring, activeResult.info.columns)

  // Nothing to show: no active SQL tab, or a tab without a run, plan, error or open overlay. The
  // history / tasks toggles live in the editor header so they stay reachable while this is hidden.
  if (tabId === '') return null
  if (overlay === undefined && runView === undefined && plan === undefined && error === undefined) return null
  const share = shareOf(resultsShare)
  const selectTab = (id: string): void => {
    if (FIXED_TABS.includes(id)) { ui.setOverlay(id as FixedView); return }
    ui.setOverlay(undefined)
    setChoice({ ...current, key: id })
  }
  const onCloseTab = (id: string): void => {
    if (FIXED_TABS.includes(id)) {
      ui.closeView(id as FixedView)
      if (overlay === id) ui.setOverlay(undefined)
      return
    }
    const parsed = parseResultViewId(resultViews, id)
    const item = parsed === undefined ? undefined : items.find((candidate) => candidate.kind === parsed.kind && candidate.key === parsed.key)
    const contribution = parsed === undefined ? undefined : resultViews.get(parsed.kind)
    if (item !== undefined && contribution?.close !== undefined) {
      contribution.close(item, ctx)
      if (visibleKey === id) setChoice((previous) => ({ ...previous, key: visibleTabs.find((tab) => tab.id !== id)?.id }))
      return
    }
    // Result / status / message tabs only hide locally: the result source may be shared by the
    // sibling result tabs of the same statement, so closing one must not release it. Whole-run
    // cleanup (re-run, clear, tab close, TTL) releases the Host buffers.
    setChoice((previous) => ({
      ...previous,
      dismissed: new Set([...previous.dismissed, id]),
      ...(visibleKey === id || previous.key === id ? { key: visibleTabs.find((tab) => tab.id !== id)?.id } : {}),
    }))
  }
  const exportTask = (format: ExportTaskRequest['format'], options?: { table?: string; rowsPerInsert?: number }): void => {
    void tasks.startExport(tabId, format, exportSql, options)
  }
  // The export menu's tooltip names the deployment export settings in effect (CSV guard, NULL text),
  // so the user sees what the next CSV will contain without opening the settings page.
  const exportSettings = prefs?.runtime.settings.values
  const exportTitle = `${exportReason ?? t('由 Host 另起后台任务流式导出完整结果（不受已取回行数限制，可离开页面）；CSV 带 BOM，可直接用 Excel 打开')}${exportSettings === undefined ? '' : t(' · CSV 公式防护：{state} · NULL 标记：{value}', {
    state: exportSettings['exports.csvFormulaGuard'] === false ? t('关') : t('开'),
    value: typeof exportSettings['exports.csvNullText'] === 'string' && exportSettings['exports.csvNullText'] !== '' ? exportSettings['exports.csvNullText'] : t('（空）'),
  })}`
  const rowsPerInsert = parseRowsPerInsert(rowsPerInsertText)
  const submitInsert = (): void => {
    const table = insertTableName.trim()
    if (table === '' || rowsPerInsert === undefined) return
    exportTask('insert', { table, rowsPerInsert })
    setInsertTable(undefined)
  }
  // Closing releases the tab's results on the Host and drops its run, plan and error, so the area
  // disappears; a live run must be stopped first because its stream would keep feeding this tab.
  const close = (): void => { ui.setOverlay(undefined); runs.clear(tabId) }
  const leaveOverlay = (): void => { ui.setOverlay(undefined) }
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
      {paneTabs.length > 0
        ? <TabList label={t('结果')} activeId={selectedId} onSelect={selectTab} onClose={onCloseTab} style={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0 }} tabs={paneTabs} />
        : <span style={{ flex: 1 }} />}
      <span style={{ marginLeft: 'auto' }} />
      {overlay === undefined && runResults.length > 0 && (
        <select className="dc-input" value="" onChange={(event) => {
          const value = event.target.value as '' | ExportTaskRequest['format']
          event.currentTarget.value = ''
          if (value === 'insert') {
            setInsertTable('')
            setInsertTableName(suggestedInsertTable ?? '')
            setRowsPerInsertText(String(ROWS_PER_INSERT_DEFAULT))
            return
          }
          if (value !== '') exportTask(value)
        }} style={{ width: 'auto', padding: '0 6px', marginLeft: 4 }} title={exportTitle} data-dc-export="" disabled={exportReason !== undefined}>
          <option value="">{t('导出')}</option>
          <option value="csv">CSV</option><option value="json">JSON</option><option value="jsonl">JSONL</option><option value="markdown">Markdown</option><option value="html">HTML</option><option value="xml">XML</option><option value="insert">{t('INSERT 语句…')}</option>
        </select>
      )}
      {overlay === undefined && insertTable !== undefined && (
        <span style={{ ...{ display: 'inline-flex', alignItems: 'center', gap: 4 } as React.CSSProperties, marginLeft: 4 }} data-dc-export-insert="">
          <input className="dc-input" style={{ width: 160, padding: '0 6px' }} placeholder={t('INSERT 目标表名，如 app.items')} aria-label={t('INSERT 目标表名')} value={insertTableName} onChange={(event) => setInsertTableName(event.target.value)}
            title={suggestedInsertTable !== undefined && insertTableName === suggestedInsertTable ? t('已从当前单表查询自动识别，可修改') : undefined}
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
      <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 8px', marginLeft: 4 }} onClick={close} disabled={running}
        aria-label={t('关闭结果区')} title={running ? t('执行中：先停止再关闭结果区') : t('关闭结果区并释放这个标签的结果与执行计划；再次执行 SQL 时重新显示')} data-dc-results-close="">×</button>
    </div>
  )
  const noResultView = visibleKey === undefined || activeItem === undefined || activeContribution === undefined
  return pane(
    <>
      {bar}
      {overlay !== undefined
        ? <div {...panelProps(selectedId)} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }} data-dc-result-panel={selectedId}>
          {overlay === 'history' ? <HistoryPanel onClose={leaveOverlay} /> : <TasksPanel />}
        </div>
        : <>
          <ErrorCard error={error} testId="data-dc-run-error" />
          {resultOperation !== undefined && (resultOperation === 'running' || !running)
            ? <OperationProgressLine scope="result" />
            : running && <div className="dc-muted" style={{ padding: '6px 10px', flex: 'none' }} role="status" data-dc-run-pending="">{runState === 'stopping'
              ? t('正在停止…')
              : runView?.startedAt === undefined ? t('执行中…') : <>{t('执行中…')} · {t('耗时')} <LiveDuration startedAt={runView.startedAt} /></>}</div>}
          {noResultView && !running && runResults.length === 0 && plan === undefined && error === undefined && <div className="dc-muted" style={{ padding: '6px 10px', flex: 'none' }}>{t('没有可显示的结果。')}</div>}
          {!noResultView && (
            <div {...panelProps(visibleKey)} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }} data-dc-result-panel={visibleKey}>
              {resultViews.get(activeContribution.kind)?.render(activeItem, ctx)}
            </div>
          )}
        </>}
    </>
  )
}
