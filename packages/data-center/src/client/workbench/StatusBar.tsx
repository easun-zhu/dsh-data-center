/** Bottom status bar, same order as the original: connection · transaction · run · rows · release note. */
import type { ReactNode } from 'react'
import { t } from '../i18n.ts'
import { useStoreSelector } from '../store/react.ts'
import { selectActiveDetail, selectActiveSqlTab } from '../store/editorStore.ts'
import { selectActiveForTab } from '../store/transactionStore.ts'
import { sameArray } from '../store/react.ts'
import { useWorkbench } from './bridge.ts'
import { connectionAddress, formatDuration, transactionErrorForTab } from './helpers.ts'
import { statementsOf, terminalOf } from '../store/runStore.ts'
import { isRunLive } from './view-model.ts'
import { ErrorCard } from './ErrorCard.tsx'
import { LiveDuration } from './live-duration.tsx'

function stateLabelOf(state: string): string {
  switch (state) {
    case 'completed': return t('已完成')
    case 'failed': return t('失败')
    case 'cancelled': return t('已取消')
    case 'queued': return t('排队中')
    case 'stopping': return t('正在停止…')
    case 'running': return t('执行中')
    default: return state
  }
}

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
  const busy = useStoreSelector(runs.store, (state) => (sqlTab === undefined ? false : state.busy[sqlTab.id] === true))
  const busyStartedAt = useStoreSelector(runs.store, (state) => (sqlTab === undefined ? undefined : state.busySince[sqlTab.id]))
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
  const stateLabel = run === undefined ? (busy ? t('执行中') : undefined) : stateLabelOf(run.state)
  const liveStartedAt = run === undefined ? (busy ? busyStartedAt : undefined) : isRunLive(run) ? run.startedAt ?? busyStartedAt : undefined
  const lease = terminal?.leaseDisposition
  return (
    <div className="dc-statusbar" role="status" aria-live="polite" data-dc-statusbar="">
      <span data-dc-status-connection="">{connection === undefined ? t('未选择连接') : `${connection.name} · ${connectionAddress(connection, drivers)}`}</span>
      {transaction !== undefined && <span data-dc-status-tx="">{t('事务：{count} 条语句', { count: transaction.statementCount })}{transaction.busy ? ' · busy' : ''}</span>}
      {transaction === undefined && manual && sqlTab !== undefined && <span className="dc-muted" data-dc-status-tx="manual">{t('手动提交')}</span>}
      {txError?.error !== undefined && (
        <span data-dc-status-tx-error="" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
          <span className="dc-muted">{t('事务错误：')}</span>
          <ErrorCard error={txError.error} compact />
        </span>
      )}
      {stateLabel !== undefined && <span data-dc-run-state={run?.state}>{stateLabel}</span>}
      {liveStartedAt !== undefined && <span className="dc-muted" data-dc-run-elapsed="">{t('耗时')} <LiveDuration startedAt={liveStartedAt} /></span>}
      {duration !== undefined && duration > 0 && <span className="dc-muted" data-dc-status-duration="">{t('耗时 {duration}', { duration: formatDuration(duration) })}</span>}
      {run !== undefined && <span className="dc-muted" data-dc-status-rows="">{expected > rows ? t('已取回 {rows} 行 / 首轮 {expected} 行', { rows, expected }) : t('已取回 {rows} 行', { rows })}</span>}
      {runResults.some((result) => result.info.truncated.length > 0) && <span className="dc-warn">{t('结果已截断')}</span>}
      {lease !== undefined && lease !== 'released' && <span className="dc-warn" title={t('Host 事件中的 leaseDisposition')}>{t('租约：{lease}', { lease })}</span>}
    </div>
  )
}
