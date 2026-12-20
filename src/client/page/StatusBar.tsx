/** Status bar: connection · transaction · run outcome · rows · truncation · release note. */
import type { ReactNode } from 'react'
import { connectionTarget } from '../../shared/index.ts'
import { errorText, useStore } from '../stores/index.ts'
import { ui, type Translate } from '../views/index.ts'
import { useWorkbench } from './context.tsx'

export function StatusBar(props: { readonly t: Translate }): ReactNode {
  const { t } = props
  const workbench = useWorkbench()
  const connections = useStore(workbench.connections)
  const results = useStore(workbench.results)
  const editor = useStore(workbench.editor)
  const transactions = useStore(workbench.transactions)
  const selected = connections.items.find((item) => item.id === connections.selectedId)
  // The active tab, not the newest one: switching to an older result must show its numbers (review P1-16).
  const latest = results.tabs.find((tab) => tab.key === results.activeKey) ?? results.tabs[results.tabs.length - 1]
  const run = latest === undefined ? undefined : results.runs[latest.runId]
  const state = run?.state ?? (results.running ? 'running' : undefined)
  // The transaction of the active SQL tab (M3): what the toolbar's 提交 / 回滚 act on.
  const activeTab = editor.tabs.find((tab) => tab.id === editor.activeId)
  const tx = activeTab?.kind === 'sql' ? transactions.byTab[activeTab.id] : undefined
  const segments: ReactNode[] = []
  segments.push(<span key="connection" data-dc-status-connection="">{selected === undefined ? t('connections.noneSelected') : `${selected.name} · ${connectionTarget(selected)}`}</span>)
  if (tx !== undefined) segments.push(<span key="tx" data-dc-status-tx="">{t('tx.status.active', { n: tx.statements })}</span>)
  else if (activeTab?.kind === 'sql' && transactions.manual[activeTab.id] === true) segments.push(<span key="tx" className="dc-muted" data-dc-status-tx="manual">{t('tx.status.manual')}</span>)
  if (transactions.error !== null) segments.push(<span key="txerror" className="dc-error" title={errorText(transactions.error)} data-dc-tx-error="">{t('tx.status.error')}: {errorText(transactions.error)}</span>)
  if (state !== undefined) segments.push(<span key="state" data-dc-run-state="">{t(`status.${state}`)}</span>)
  if (run?.status?.durationMs !== undefined) segments.push(<span key="duration" className="dc-muted">{t('results.duration', { ms: run.status.durationMs })}</span>)
  if (latest !== undefined) segments.push(<span key="rows" className="dc-muted">{t('results.rows', { n: latest.rows.length, total: latest.bufferedRows })}</span>)
  if (latest?.truncated) segments.push(<span key="truncated" className="dc-warn">{t('results.truncated')}</span>)
  if (run?.status?.release !== undefined && run.status.release !== 'released') segments.push(<span key="release" className="dc-error">{t(`results.release.${run.status.release}`)}</span>)
  return (
    // A live region (M4 round 9): a run's outcome, a failed commit or a dropped connection is announced without moving focus.
    <div className="dc-statusbar" role="status" aria-live="polite" data-dc-statusbar="">
      {segments}
    </div>
  )
}
