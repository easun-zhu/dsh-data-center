/**
 * Plan view (design §4 结果 tabs → 计划, M3 计划树): the Domain's compact tree of one EXPLAIN outcome —
 * operation, table, access path, estimated rows and cost in plan order — the tables it touches, and the
 * server's own plan text on demand. Reads the plan tab the results store filled from the toolbar's EXPLAIN.
 */
import { useState, type ReactNode } from 'react'
import { errorText } from '../stores/index.ts'
import { indentOf, prettyPlan } from './planFormat.ts'
import { ui } from './styles.ts'
import type { ResultViewProps } from './registry.ts'

const th = { textAlign: 'left', padding: '2px 8px', fontWeight: 500, fontSize: 12, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap', borderBottom: '1px solid var(--dsw-alias-border-l3)', position: 'sticky', top: 0, background: 'var(--dsw-alias-bg-base)' } as const
const td = { padding: '2px 8px', whiteSpace: 'nowrap', borderBottom: '1px solid var(--dsw-alias-border-l1)', verticalAlign: 'top' as const }

export function PlanView({ tab, t }: ResultViewProps): ReactNode {
  const [showRaw, setShowRaw] = useState(false)
  const plan = tab.plan
  if (plan === undefined) {
    if (tab.loadingMore) return <div style={{ ...ui.muted, padding: 12 }} data-dc-plan-loading="">{t('status.loading')}</div>
    return <div style={{ ...ui.error, padding: 12 }} data-dc-plan-error="">{tab.error ? errorText(tab.error) : t('results.noRun')}</div>
  }
  const summary = plan.summary
  return (
    <div style={{ ...ui.panel, flex: 1 }} data-dc-plan="">
      <div style={{ padding: '4px 10px', display: 'flex', alignItems: 'center', gap: 8, flex: 'none', borderBottom: '1px solid var(--dsw-alias-border-l1)' }}>
        <span style={{ fontSize: 11, padding: '0 6px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l3)', color: 'var(--dsw-alias-label-secondary)' }} data-dc-plan-mode={plan.analyze ? 'analyze' : 'estimated'}>
          {plan.analyze ? 'EXPLAIN ANALYZE' : 'EXPLAIN'}
        </span>
        <code style={{ ...ui.monospace, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={plan.sql}>{plan.sql}</code>
        <span style={ui.muted}>{t('results.duration', { ms: plan.durationMs })}</span>
        <button type="button" style={ui.button} onClick={() => setShowRaw((current) => !current)} data-dc-plan-toggle-raw="">{showRaw ? t('plan.showTree') : t('plan.showRaw')}</button>
      </div>
      <div style={ui.scroll}>
        {showRaw ? (
          <pre style={{ margin: 0, padding: '6px 10px', fontSize: 12, whiteSpace: 'pre' }} data-dc-plan-raw="">{prettyPlan(plan.format, plan.plan)}</pre>
        ) : summary === undefined ? (
          <pre style={{ margin: 0, padding: '6px 10px', fontSize: 12, whiteSpace: 'pre-wrap' }} data-dc-plan-raw="">{plan.plan}</pre>
        ) : (
          <>
            <table style={{ borderCollapse: 'collapse', fontSize: 12, width: '100%' }} data-dc-plan-tree="">
              <thead><tr><th style={th}>{t('plan.node.operation')}</th><th style={th}>{t('plan.node.table')}</th><th style={th}>{t('plan.node.index')}</th><th style={{ ...th, textAlign: 'right' }}>{t('plan.node.rows')}</th><th style={{ ...th, textAlign: 'right' }}>{t('plan.node.cost')}</th></tr></thead>
              <tbody>
                {summary.nodes.map((node, index) => (
                  <tr key={index} data-dc-plan-depth={node.depth}>
                    <td style={{ ...td, ...ui.monospace, whiteSpace: 'pre' }}>{indentOf(node.depth)}{node.operation}</td>
                    <td style={{ ...td, ...ui.monospace }}>{node.table ?? ''}</td>
                    <td style={{ ...td, ...ui.monospace, color: 'var(--dsw-alias-label-secondary)' }}>{node.index ?? ''}</td>
                    <td style={{ ...td, textAlign: 'right' }}>{node.rows === undefined ? '' : `≈${node.rows}`}</td>
                    <td style={{ ...td, textAlign: 'right', color: 'var(--dsw-alias-label-secondary)' }}>{node.cost ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {summary.tables.length > 0 && (
              <div style={{ ...ui.row, flexWrap: 'wrap', padding: '4px 10px', gap: 6 }} data-dc-plan-tables="">
                <span style={ui.muted}>{t('plan.tables')}</span>
                {summary.tables.map((table) => (
                  <span key={table.name} style={{ fontSize: 11, padding: '0 6px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l3)', ...ui.monospace }} title={t('plan.tableHint', { rows: table.rows ?? 0, index: table.index ?? '-' })}>
                    {table.name}{table.rows === undefined ? '' : ` · ≈${table.rows}`}{table.index === undefined ? '' : ` · ${table.index}`}
                  </span>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
