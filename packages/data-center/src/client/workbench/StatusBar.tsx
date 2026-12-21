/** Bottom status bar, same order as the original: connection · transaction · run · rows · release note. */
import type { ReactNode } from 'react'
import { useWorkbench } from './bridge.ts'
import { connectionSummary } from './ConnectionSidebar.tsx'
import { formatDuration } from './helpers.ts'

export function StatusBar(): ReactNode {
  const { connections, drivers, selectedConnectionId, activeSqlTab, transactions, manualTabs, runs, selectedConnection } = useWorkbench()
  const workbench = useWorkbench()
  const sqlTab = workbench.activeDetail === undefined ? activeSqlTab : undefined
  const targetConnection = sqlTab?.targetRef?.connectionId
  const connection = connections.find((candidate) => candidate.id === (targetConnection ?? selectedConnectionId)) ?? selectedConnection
  const run = sqlTab === undefined ? undefined : runs[sqlTab.id]
  const terminal = run === undefined ? undefined : [...run.events].reverse().find((event) => event.type === 'run/terminal')
  const tx = sqlTab === undefined ? undefined : transactions.find((candidate) => candidate.owner.kind === 'tab' && candidate.owner.id === sqlTab.id && candidate.state === 'active')
  const manual = sqlTab !== undefined && manualTabs[sqlTab.id] === true
  const duration = terminal?.type === 'run/terminal' ? terminal.statements.reduce((sum, statement) => sum + (statement.durationMs ?? 0), 0) : undefined
  const rows = run === undefined ? 0 : Object.values(run.results).reduce((sum, result) => sum + result.rows.length, 0)
  const expected = run === undefined ? 0 : Object.values(run.results).reduce((sum, result) => sum + result.info.rowCount, 0)
  const state = run?.state
  const stateLabel = state === 'completed' ? '已完成' : state === 'failed' ? '失败' : state === 'cancelled' ? '已取消' : state === 'queued' ? '排队中' : state === 'stopping' ? '正在停止…' : state === 'running' ? '执行中' : undefined
  const lease = terminal?.type === 'run/terminal' ? terminal.leaseDisposition : undefined
  return (
    <div className="dc-statusbar" role="status" aria-live="polite" data-dc-statusbar="">
      <span data-dc-status-connection="">{connection === undefined ? '未选择连接' : `${connection.name} · ${connectionSummary(connection, drivers)}`}</span>
      {tx !== undefined && <span data-dc-status-tx="">事务：{tx.statementCount} 条语句{tx.busy ? ' · busy' : ''}</span>}
      {tx === undefined && manual && sqlTab !== undefined && <span className="dc-muted" data-dc-status-tx="manual">手动提交</span>}
      {stateLabel !== undefined && <span data-dc-run-state={state}>{stateLabel}</span>}
      {duration !== undefined && duration > 0 && <span className="dc-muted" data-dc-status-duration="">耗时 {formatDuration(duration)}</span>}
      {run !== undefined && <span className="dc-muted" data-dc-status-rows="">已取回 {rows} 行{expected > rows ? ` / 首轮 ${expected} 行` : ''}</span>}
      {run !== undefined && Object.values(run.results).some((result) => result.info.truncated.length > 0) && <span className="dc-warn">结果已截断</span>}
      {lease !== undefined && lease !== 'released' && <span className="dc-warn" title="Host 事件中的 leaseDisposition">租约：{lease}</span>}
    </div>
  )
}
