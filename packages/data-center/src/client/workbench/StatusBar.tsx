/** Bottom status bar, same order as the original: connection · transaction · run · rows · release note. */
import type { ReactNode } from 'react'
import { useStoreSelector } from '../store/react.ts'
import { selectActiveDetail, selectActiveSqlTab } from '../store/editorStore.ts'
import { selectActiveForTab } from '../store/transactionStore.ts'
import { sameArray } from '../store/react.ts'
import { useWorkbench } from './bridge.ts'
import { connectionAddress, formatDuration, transactionErrorForTab } from './helpers.ts'
import { statementsOf, terminalOf } from '../store/runStore.ts'

const STATE_LABEL: Readonly<Record<string, string>> = { completed: '已完成', failed: '失败', cancelled: '已取消', queued: '排队中', stopping: '正在停止…', running: '执行中' }

export function StatusBar(): ReactNode {
  const { stores } = useWorkbench()
  const { connections, editor, transactions, runs, results } = stores
  const connectionList = useStoreSelector(connections.store, (state) => state.connections)
  const drivers = useStoreSelector(connections.store, (state) => state.drivers)
  const selectedConnectionId = useStoreSelector(editor.store, (state) => state.selectedConnectionId)
  const activeSqlTab = useStoreSelector(editor.store, selectActiveSqlTab)
  const activeDetail = useStoreSelector(editor.store, selectActiveDetail)
  const transactionList = useStoreSelector(transactions.store, (state) => state.transactions)
  const manualTabs = useStoreSelector(transactions.store, (state) => state.manualTabs)
  const sqlTab = activeDetail === undefined ? activeSqlTab : undefined
  const runId = useStoreSelector(runs.store, (state) => (sqlTab === undefined ? undefined : state.runs[sqlTab.id]?.runId))
  const run = useStoreSelector(runs.store, (state) => (sqlTab === undefined ? undefined : state.runs[sqlTab.id]))
  const runResults = useStoreSelector(results.store, (state) => results.resultsOfRun(runId), sameArray)
  // The status bar names the tab's target connection, else the working connection; never a guessed first entry.
  const connection = connectionList.find((candidate) => candidate.id === (sqlTab?.targetRef?.connectionId ?? selectedConnectionId))
  const terminal = run === undefined ? undefined : terminalOf(run)
  const transaction = selectActiveForTab(transactionList, sqlTab?.id)
  const txError = transactionErrorForTab(transactionList, sqlTab?.id)
  const manual = sqlTab !== undefined && manualTabs[sqlTab.id] === true
  const statements = statementsOf(run)
  const duration = terminal !== undefined ? statements.reduce((sum, statement) => sum + (statement.durationMs ?? 0), 0) : undefined
  const rows = runResults.reduce((sum, result) => sum + result.rows.length, 0)
  const expected = runResults.reduce((sum, result) => sum + result.info.rowCount, 0)
  const stateLabel = run === undefined ? undefined : STATE_LABEL[run.state] ?? run.state
  const lease = terminal?.leaseDisposition
  return (
    <div className="dc-statusbar" role="status" aria-live="polite" data-dc-statusbar="">
      <span data-dc-status-connection="">{connection === undefined ? '未选择连接' : `${connection.name} · ${connectionAddress(connection, drivers)}`}</span>
      {transaction !== undefined && <span data-dc-status-tx="">事务：{transaction.statementCount} 条语句{transaction.busy ? ' · busy' : ''}</span>}
      {transaction === undefined && manual && sqlTab !== undefined && <span className="dc-muted" data-dc-status-tx="manual">手动提交</span>}
      {txError?.error !== undefined && <span className="dc-error" data-dc-status-tx-error="" title={txError.error.message}>事务错误：{txError.error.message}</span>}
      {stateLabel !== undefined && <span data-dc-run-state={run?.state}>{stateLabel}</span>}
      {duration !== undefined && duration > 0 && <span className="dc-muted" data-dc-status-duration="">耗时 {formatDuration(duration)}</span>}
      {run !== undefined && <span className="dc-muted" data-dc-status-rows="">已取回 {rows} 行{expected > rows ? ` / 首轮 ${expected} 行` : ''}</span>}
      {runResults.some((result) => result.info.truncated.length > 0) && <span className="dc-warn">结果已截断</span>}
      {lease !== undefined && lease !== 'released' && <span className="dc-warn" title="Host 事件中的 leaseDisposition">租约：{lease}</span>}
    </div>
  )
}
