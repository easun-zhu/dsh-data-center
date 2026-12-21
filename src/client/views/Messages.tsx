/** Messages: the run's statement list — category, status, timing, errors — and the overall outcome. */
import type { ReactNode } from 'react'
import { ui } from './styles.ts'
import type { ResultViewProps } from './registry.ts'

export function Messages({ tab, run, t }: ResultViewProps): ReactNode {
  if (run === undefined) return <div className="dc-muted" style={{ padding: 12 }}>{t('results.noRun')}</div>
  const status = run.status
  return (
    <div style={{ ...ui.scroll, padding: '6px 10px', display: 'flex', flexDirection: 'column', gap: 4 }} data-dc-messages="">
      <div style={ui.row}>
        <span>{t('results.runState', { state: run.state })}</span>
        {status?.durationMs !== undefined && <span className="dc-muted">{t('results.duration', { ms: status.durationMs })}</span>}
        {status?.release !== undefined && status.release !== 'released' && <span className="dc-error">{t(`results.release.${status.release}`)}</span>}
      </div>
      {run.statements.map((statement) => (
        <div key={statement.index} style={{ display: 'grid', gridTemplateColumns: '22px 60px 1fr auto', gap: 8, alignItems: 'baseline', padding: '3px 0', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)' }}>
          <span className="dc-muted">#{statement.index + 1}</span>
          <span className="dc-sm" style={styleOf(statement.status)}>{t(`results.statement.${statement.status}`)}</span>
          <span className="dc-mono" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{statement.rawSql || run.status?.statements[statement.index]?.rawSql || ''}</span>
          <span className="dc-muted">
            {statement.durationMs !== undefined ? t('results.duration', { ms: statement.durationMs }) : ''}
            {statement.rows !== undefined ? ` · ${t('results.rowsShort', { n: statement.rows })}` : ''}
            {statement.affectedRows !== undefined ? ` · ${t('results.affected', { n: statement.affectedRows })}` : ''}
            {statement.truncated ? ` · ${t('results.truncated')}` : ''}
          </span>
          {statement.error && <span className="dc-error" style={{ gridColumn: '2 / -1' }}>[{statement.error.code}] {statement.error.message}</span>}
        </div>
      ))}
      {/* role=alert (review P1-10): a run that failed before any result existed is announced, not just drawn. */}
      {run.error && <div className="dc-error" role="alert">[{run.error.code}] {run.error.message}</div>}
    </div>
  )
}

function styleOf(status: string): { color: string } {
  if (status === 'error') return { color: 'var(--dsw-alias-state-error-primary)' }
  if (status === 'done') return { color: 'var(--dsw-alias-state-success-primary)' }
  if (status === 'running') return { color: 'var(--dsw-alias-state-business-primary)' }
  return { color: 'var(--dsw-alias-label-tertiary)' }
}
