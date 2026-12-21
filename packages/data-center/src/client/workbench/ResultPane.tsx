/** The old result area: tabbed results / plans / messages, local grid, history and tasks overlays. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { StatementSummary } from '../../shared/types.ts'
import { useWorkbench } from './bridge.ts'
import { formatDuration } from './helpers.ts'
import { HistoryPanel } from './HistoryPanel.tsx'
import { ResultGrid } from './ResultGrid.tsx'
import { TasksPanel } from './TasksPanel.tsx'
import { PlanTreeTable } from './PlanTreeTable.tsx'
import { errorText, panelProps, SPLITTER_STEP, Splitter, TabList, type TabItem } from './ui.tsx'

function shareOf(raw: string | undefined): number { const n = Number(raw); return raw !== undefined && raw !== '' && Number.isFinite(n) ? Math.min(0.85, Math.max(0.15, n)) : 0.45 }

export function ResultPane(): ReactNode {
  const workbench = useWorkbench()
  const { activeSqlTab, runs, plans, runErrors, overlay, setOverlay, layout, setLayoutValue, fetchMore, fetchAll, releaseResult, startExport, clearResults, api } = workbench
  const tabId = activeSqlTab?.id ?? ''
  const run = tabId === '' ? undefined : runs[tabId]
  const plan = tabId === '' ? undefined : plans[tabId]
  const error = tabId === '' ? undefined : runErrors[tabId] ?? run?.error
  const activeKeyState = useState<string>()
  const activeKey = activeKeyState[0]; const setActiveKey = activeKeyState[1]
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set())
  const [showPlanRaw, setShowPlanRaw] = useState(false)
  const paneRef = useRef<HTMLDivElement>(null)
  const geometry = useRef({ pane: 0, column: 0 })
  const runId = run?.runId
  const results = run === undefined ? [] : Object.values(run.results).sort((left, right) => left.info.statementIndex - right.info.statementIndex)
  const resultsKey = results.map((item) => item.info.resultId).join('|')
  const terminal = run === undefined ? undefined : [...run.events].reverse().find((event) => event.type === 'run/terminal')
  const statements: readonly StatementSummary[] = terminal?.type === 'run/terminal' ? terminal.statements : run?.snapshot?.statements ?? []
  const running = run !== undefined && ['queued', 'running', 'stopping'].includes(run.state)
  const messagesTab = results.length === 0 && statements.some((statement) => statement.resultId === undefined)
  const tabItems: TabItem[] = [
    ...results.map((item, index) => ({ id: `result:${item.info.resultId}`, label: <span data-dc-result-kind={item.info.columns.length === 0 ? 'messages' : 'data'}>{item.info.columns.length === 0 ? '消息' : `结果 ${index + 1}`}{item.info.truncated.length > 0 ? <span className="dc-warn" title="结果达到预算上限"> ⚠</span> : null}</span>, closeLabel: `关闭结果 ${index + 1}`, title: statements.find((statement) => statement.index === item.info.statementIndex)?.sql }))
    , ...(plan === undefined ? [] : [{ id: `plan:${plan.at}`, label: <span data-dc-result-kind="plan" className="dc-tab-plan">执行计划 · {plan.analyze ? '实际' : '估计'}</span>, closeLabel: '关闭执行计划' }])
    , ...(messagesTab ? [{ id: 'messages', label: <span data-dc-result-kind="messages">消息</span>, closeLabel: '关闭消息' }] : []),
  ]
  const visibleTabs = tabItems.filter((item) => !dismissed.has(item.id))
  const derivedKey = plan !== undefined ? `plan:${plan.at}` : results.length > 0 ? `result:${results[0]!.info.resultId}` : messagesTab ? 'messages' : undefined
  useEffect(() => { setActiveKey(derivedKey); setDismissed(new Set()) }, [tabId, runId])
  useEffect(() => { setActiveKey(derivedKey) }, [resultsKey, plan?.at])
  useEffect(() => { setActiveKey(derivedKey); setDismissed(new Set()) }, [tabId])
  useEffect(() => { setShowPlanRaw(false) }, [tabId, plan?.at])

  // Keep the result bar (history/tasks/export) reachable on a fresh or empty SQL tab, as the old page did.
  if (tabId === '') return null
  const visibleKey = activeKey !== undefined && visibleTabs.some((tab) => tab.id === activeKey) ? activeKey : visibleTabs[0]?.id
  const resultKey = visibleKey?.startsWith('result:') ? visibleKey.slice('result:'.length) : undefined
  const activeResult = resultKey === undefined ? undefined : run?.results[resultKey]
  const share = shareOf(layout.resultsShare)
  const onCloseTab = (id: string): void => {
    const remaining = visibleTabs.filter((tab) => tab.id !== id)
    // Closing a result tab releases its Host cursor/buffer, not merely hides the tab.
    if (id.startsWith('result:')) void releaseResult(tabId, id.slice('result:'.length))
    else setDismissed((current) => new Set([...current, id]))
    if (visibleKey === id) setActiveKey(remaining[0]?.id)
  }
  const exportTask = (format: 'csv' | 'jsonl'): void => {
    const statement = activeResult === undefined ? undefined : statements.find((candidate) => candidate.index === activeResult.info.statementIndex)
    void startExport(tabId, format, statement?.sql ?? activeSqlTab?.text)
  }
  const clear = (): void => { clearResults(tabId); setOverlay(undefined) }
  const pane = (children: ReactNode): ReactNode => (
    <>
      <Splitter orientation="horizontal" label="拖动调整结果区高度" testId="data-dc-results-splitter"
        style={{ position: 'relative', flex: 'none', height: 6, marginTop: -3, marginBottom: -3, zIndex: 2 }}
        onDragStart={() => { const element = paneRef.current; geometry.current = { pane: element?.getBoundingClientRect().height ?? 0, column: element?.parentElement?.clientHeight ?? 0 } }}
        onDrag={(dy) => { if (geometry.current.column > 0) setLayoutValue('resultsShare', String(Math.min(0.85, Math.max(0.15, (geometry.current.pane - dy) / geometry.current.column)))) }}
        onStep={(direction) => { const column = paneRef.current?.parentElement?.clientHeight ?? 0; if (column > 0) setLayoutValue('resultsShare', String(Math.min(0.85, Math.max(0.15, share - (direction * SPLITTER_STEP) / column)))) }} />
      <div ref={paneRef} className="dc-panel" style={{ flex: `0 0 ${Math.round(share * 1000) / 10}%`, minHeight: 100, borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-results="">{children}</div>
    </>
  )
  const bar = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '2px 6px 0', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}>
      {visibleTabs.length > 0 ? <TabList label="结果" activeId={visibleKey} onSelect={(id) => { setOverlay(undefined); setActiveKey(id) }} onClose={onCloseTab} style={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0 }} tabs={visibleTabs} /> : <span style={{ flex: 1 }} />}
      <span style={{ marginLeft: 'auto' }} />
      {run !== undefined && run.results && Object.keys(run.results).length > 0 && (
        <select className="dc-input" value="" onChange={(event) => { const value = event.target.value as '' | 'csv' | 'jsonl'; event.currentTarget.value = ''; if (value !== '') exportTask(value) }} style={{ width: 'auto', padding: '0 6px', marginLeft: 4 }} title="由 Host 另起任务流式导出；CSV / JSONL 任务产物可重新下载" data-dc-export="" disabled={activeSqlTab?.targetRef === undefined}>
          <option value="">导出</option><optgroup label="导出为后台任务（可离开页面）"><option value="csv">CSV</option><option value="jsonl">JSONL</option></optgroup>
        </select>
      )}
      <button type="button" className={`dc-btn dc-btn-ghost${overlay === 'history' ? ' dc-tab-active' : ''}`} style={{ padding: '0 8px', marginLeft: 4 }} aria-pressed={overlay === 'history'} onClick={() => setOverlay(overlay === 'history' ? undefined : 'history')} title="你手动运行过的 SQL（本机存储；在设置里可关闭或清空）" data-dc-history-toggle="">历史</button>
      <button type="button" className={`dc-btn dc-btn-ghost${overlay === 'tasks' ? ' dc-tab-active' : ''}`} style={{ padding: '0 8px' }} aria-pressed={overlay === 'tasks'} onClick={() => setOverlay(overlay === 'tasks' ? undefined : 'tasks')} title="导出任务与产物（Host 后台任务）" data-dc-tasks-toggle="">任务</button>
      <button type="button" className="dc-btn dc-btn-danger" style={{ marginLeft: 4 }} onClick={clear} disabled={run === undefined || running || overlay !== undefined} title="释放并关闭这个标签当前的结果与执行计划" data-dc-results-clear="">清空</button>
    </div>
  )
  if (overlay === 'history') return pane(<>{bar}<HistoryPanel onClose={() => setOverlay(undefined)} /></>)
  if (overlay === 'tasks') return pane(<>{bar}<TasksPanel onClose={() => setOverlay(undefined)} /></>)
  return pane(
    <>
      {bar}
      {error !== undefined && <div className="dc-error" style={{ padding: '4px 10px', flex: 'none' }} role="alert" data-dc-run-error="">{errorText(error)}</div>}
      {running && results.length === 0 && <div className="dc-muted" style={{ padding: '6px 10px', flex: 'none' }} role="status" data-dc-run-pending="">{run?.state === 'stopping' ? '正在停止…' : '执行中…'}</div>}
      {!running && results.length === 0 && plan === undefined && visibleKey !== 'messages' && error === undefined && <div className="dc-muted" style={{ padding: '6px 10px', flex: 'none' }}>没有可显示的结果。</div>}
      {visibleKey !== undefined && activeResult !== undefined && (
        <div {...panelProps(visibleKey)} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }} data-dc-result-panel={visibleKey}>
          <ResultGrid key={activeResult.info.resultId} result={activeResult.info} rows={activeResult.rows} busy={running} fetching={run?.fetching[activeResult.info.resultId] === true} tabKey={tabId}
            onFetchMore={() => { void fetchMore(tabId, activeResult.info.resultId) }} onFetchAll={() => fetchAll(tabId, activeResult.info.resultId)} onRelease={() => { void releaseResult(tabId, activeResult.info.resultId) }} />
        </div>
      )}
      {visibleKey !== undefined && visibleKey.startsWith('plan:') && plan !== undefined && (
        <div {...panelProps(visibleKey)} style={{ flex: 1, minHeight: 0, flexDirection: 'column', display: 'flex', overflow: 'auto', padding: 10 }} data-dc-plan-view="">
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6, flexWrap: 'wrap' }}>
            <strong>{plan.analyze ? '实际执行计划' : '估计执行计划'}</strong><span className="dc-muted">生成于 {new Date(plan.at).toLocaleTimeString()}</span>
            {plan.tree !== undefined && <button type="button" className="dc-btn" onClick={() => setShowPlanRaw((value) => !value)} data-dc-plan-toggle-raw="">{showPlanRaw ? '查看计划树' : '查看原始计划'}</button>}
          </div>
          {plan.summary !== undefined && <pre className="dc-ddl">{plan.summary}</pre>}
          {plan.tree !== undefined && !showPlanRaw
            ? <PlanTreeTable tree={plan.tree} analyze={plan.analyze} />
            : <pre className="dc-ddl" style={{ flex: 1 }} data-dc-plan-text="">{plan.text}</pre>}
          {plan.tree === undefined && <div className="dc-muted" style={{ marginTop: 6 }} data-dc-plan-fallback="">此驱动返回了文本计划，未提供可归一化的算子节点；已显示服务器原文。</div>}
          {plan.raw !== undefined && <details style={{ marginTop: 8 }} data-dc-plan-raw=""><summary className="dc-muted">原始执行计划数据</summary><pre className="dc-ddl">{JSON.stringify(plan.raw, null, 2)}</pre></details>}
        </div>
      )}
      {visibleKey === 'messages' && (
        <div {...panelProps('messages')} style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 10 }} data-dc-messages="">
          <div className="dc-muted" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 6 }} data-dc-messages-summary="">
            <span>运行状态：{run?.state === 'completed' ? '完成' : run?.state === 'cancelled' ? '已取消' : run?.state === 'failed' ? '失败' : run?.state ?? '—'}</span>
            {terminal?.type === 'run/terminal' && <span>租约处置：{terminal.leaseDisposition === 'released' ? '已释放' : terminal.leaseDisposition === 'rolled-back' ? '已回滚' : terminal.leaseDisposition === 'held-for-result-feed' ? '保留给结果续取' : '已销毁'}</span>}
            <span>语句 {statements.length} 条 · 合计 {formatDuration(statements.reduce((sum, statement) => sum + (statement.durationMs ?? 0), 0))}</span>
          </div>
          <table className="dc-table"><thead><tr><th className="dc-th">#</th><th className="dc-th">状态</th><th className="dc-th">语句</th><th className="dc-th">影响行数</th><th className="dc-th">行数</th><th className="dc-th">耗时</th><th className="dc-th">错误</th></tr></thead><tbody>
            {statements.map((statement) => {
              const status = statement.status === 'completed' ? '完成' : statement.status === 'failed' ? '失败' : statement.status === 'skipped' ? '已跳过' : statement.status === 'running' ? '执行中' : '等待中'
              const resultInfo = Object.values(run?.results ?? {}).find((item) => item.info.statementIndex === statement.index)?.info
              return <tr key={statement.index}>
                <td className="dc-td">{statement.index + 1}</td><td className={statement.status === 'failed' ? 'dc-error dc-td' : 'dc-td'}>{status}</td>
                <td className="dc-td dc-mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', minWidth: 220 }}><code>{statement.sql}</code></td>
                <td className="dc-td">{statement.affectedRows ?? '—'}</td>
                <td className="dc-td">{statement.rowCount !== undefined ? `${statement.rowCount}${resultInfo?.truncated.length ? `（已截断：${resultInfo.truncated.join(' / ')}）` : ''}` : '—'}</td>
                <td className="dc-td dc-muted">{formatDuration(statement.durationMs)}</td>
                <td className="dc-td dc-error" style={{ whiteSpace: 'pre-wrap' }}>{statement.error === undefined ? '' : `[${statement.error.code}] ${statement.error.message}${statement.error.driverCode === undefined ? '' : ` (${statement.error.driverCode})`}${statement.error.sqlState === undefined ? '' : ` [${statement.error.sqlState}]`}`}</td>
              </tr>
            })}
          </tbody></table>
          {statements.length === 0 && <div className="dc-muted">这条运行没有返回结果集。</div>}
        </div>
      )}
    </>
  )
}
