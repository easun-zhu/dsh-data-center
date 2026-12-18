/** Status bar: connection · run outcome · rows · truncation · release note. */
import type { ReactNode } from 'react'
import { useStore } from '../stores/index.ts'
import { ui, type Translate } from '../views/index.ts'
import { useWorkbench } from './context.tsx'

export function StatusBar(props: { readonly t: Translate }): ReactNode {
  const { t } = props
  const workbench = useWorkbench()
  const connections = useStore(workbench.connections)
  const results = useStore(workbench.results)
  const selected = connections.items.find((item) => item.id === connections.selectedId)
  const latest = results.tabs[results.tabs.length - 1]
  const run = latest === undefined ? undefined : results.runs[latest.runId]
  const state = run?.state ?? (results.running ? 'running' : undefined)
  const segments: ReactNode[] = []
  segments.push(<span key="connection" data-dc-status-connection="">{selected === undefined ? t('connections.noneSelected') : `${selected.name} · ${selected.host}:${selected.port}`}</span>)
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
