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
  const latest = results.tabs[results.tabs.length - 1]
  const run = latest === undefined ? undefined : results.runs[latest.runId]
  const state = run?.state ?? (results.running ? 'running' : undefined)
  // The transaction of the active SQL tab (M3): what the toolbar's 提交 / 回滚 act on.
  const activeTab = editor.tabs.find((tab) => tab.id === editor.activeId)
  const tx = activeTab?.kind === 'sql' ? transactions.byTab[activeTab.id] : undefined
  const segments: ReactNode[] = []
  segments.push(<span key="connection" data-dc-status-connection="">{selected === undefined ? t('connections.noneSelected') : `${selected.name} · ${connectionTarget(selected)}`}</span>)
  if (tx !== undefined) segments.push(<span key="tx" data-dc-status-tx="">{t('tx.status.active', { n: tx.statements })}</span>)
  else if (activeTab?.kind === 'sql' && transactions.manual[activeTab.id] === true) segments.push(<span key="tx" style={ui.muted} data-dc-status-tx="manual">{t('tx.status.manual')}</span>)
  if (transactions.error !== null) segments.push(<span key="txerror" style={ui.error} title={errorText(transactions.error)} data-dc-tx-error="">{t('tx.status.error')}: {errorText(transactions.error)}</span>)
  if (state !== undefined) segments.push(<span key="state" data-dc-run-state="">{t(`status.${state}`)}</span>)
  if (run?.status?.durationMs !== undefined) segments.push(<span key="duration" style={ui.muted}>{t('results.duration', { ms: run.status.durationMs })}</span>)
  if (latest !== undefined) segments.push(<span key="rows" style={ui.muted}>{t('results.rows', { n: latest.rows.length, total: latest.bufferedRows })}</span>)
  if (latest?.truncated) segments.push(<span key="truncated" style={ui.error}>{t('results.truncated')}</span>)
  if (run?.status?.release !== undefined && run.status.release !== 'released') segments.push(<span key="release" style={ui.error}>{t(`results.release.${run.status.release}`)}</span>)
  return (
    <div style={{ ...ui.header, borderTop: '1px solid var(--dsw-alias-border-l3)', fontSize: 12, fontWeight: 400, gap: 14, padding: '3px 10px' }} data-dc-statusbar="">
      {segments}
    </div>
  )
}
