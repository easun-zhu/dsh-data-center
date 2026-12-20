/**
 * Plan view (design §4 结果 tabs → 计划, M3 计划树): the Domain's compact tree of one EXPLAIN outcome —
 * operation, table, access path, estimated rows and cost in plan order — the tables it touches, and the
 * server's own plan text on demand. Reads the plan tab the results store filled from the toolbar's EXPLAIN.
 */
import { useState, type ReactNode } from 'react'
import { errorText } from '../stores/index.ts'
import { indentOf, prettyPlan } from './planFormat.ts'
import { ui } from './styles.ts'
import { insertQuoteInto, planQuoteText, quoteTargetOf } from './sendToAi.ts'
import type { ResultViewProps } from './registry.ts'

const td = { padding: '2px 8px', whiteSpace: 'nowrap', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)', verticalAlign: 'top' as const }

export function PlanView({ tab, t, workbench, run }: ResultViewProps): ReactNode {
  const [showRaw, setShowRaw] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const plan = tab.plan
  if (plan === undefined) {
    if (tab.loadingMore) return <div className="dc-muted" style={{ padding: 12 }} data-dc-plan-loading="">{t('status.loading')}</div>
    return <div className="dc-error" style={{ padding: 12 }} data-dc-plan-error="">{tab.error ? errorText(tab.error) : t('results.noRun')}</div>
  }
  const summary = plan.summary
  /** ⤴ 让 AI 分析 (M4 round 4, D32): the compact tree and the server's plan text become a quote in the bound conversation's draft. */
  const quotePlan = (): void => {
    const tree = (summary?.nodes ?? []).map((node) => `${'  '.repeat(node.depth)}${node.operation}${node.table === undefined ? '' : ` on ${node.table}`}${node.rows === undefined ? '' : ` (rows=${node.rows})`}`)
    const target = quoteTargetOf(workbench.ai, run?.connectionId ?? null)
    const quoted = target !== undefined && insertQuoteInto(workbench.aiSessions?.services, target, planQuoteText(tree, prettyPlan(plan.format, plan.plan)))
    setNotice(quoted ? t('ai.sent') : t('ai.sendFailed'))
    if (quoted) workbench.ai.setCollapsed(false)
  }
  return (
    <div className="dc-panel" style={{ flex: 1 }} data-dc-plan="">
      <div style={{ padding: '4px 10px', display: 'flex', alignItems: 'center', gap: 8, flex: 'none', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)' }}>
        <span className="dc-pill" data-dc-plan-mode={plan.analyze ? 'analyze' : 'estimated'}>
          {plan.analyze ? 'EXPLAIN ANALYZE' : 'EXPLAIN'}
        </span>
        <code className="dc-mono" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={plan.sql}>{plan.sql}</code>
        <span className="dc-muted">{t('results.duration', { ms: plan.durationMs })}</span>
        <button type="button" className="dc-btn" onClick={quotePlan} title={t('plan.analyzeWithAiHint')} data-dc-plan-send-ai="">{t('plan.analyzeWithAi')}</button>
        <button type="button" className="dc-btn" onClick={() => setShowRaw((current) => !current)} data-dc-plan-toggle-raw="">{showRaw ? t('plan.showTree') : t('plan.showRaw')}</button>
      </div>
      {notice !== null && <div className="dc-muted" style={{ padding: '2px 10px', flex: 'none' }} role="status" data-dc-plan-send-ai-notice="">{notice}</div>}
      <div style={ui.scroll}>
        {showRaw ? (
          <pre className="dc-pre" data-dc-plan-raw="">{prettyPlan(plan.format, plan.plan)}</pre>
        ) : summary === undefined ? (
          <pre className="dc-pre" style={{ whiteSpace: 'pre-wrap' }} data-dc-plan-raw="">{plan.plan}</pre>
        ) : (
          <>
            <table className="dc-table" data-dc-plan-tree="">
              <thead><tr><th className="dc-th">{t('plan.node.operation')}</th><th className="dc-th">{t('plan.node.table')}</th><th className="dc-th">{t('plan.node.index')}</th><th className="dc-th" style={{ textAlign: 'right' }}>{t('plan.node.rows')}</th><th className="dc-th" style={{ textAlign: 'right' }}>{t('plan.node.cost')}</th></tr></thead>
              <tbody>
                {summary.nodes.map((node, index) => (
                  <tr key={index} data-dc-plan-depth={node.depth}>
                    <td className="dc-mono" style={{ ...td, whiteSpace: 'pre' }}>{indentOf(node.depth)}{node.operation}</td>
                    <td className="dc-mono" style={{ ...td }}>{node.table ?? ''}</td>
                    <td className="dc-mono" style={{ ...td, color: 'var(--dsw-alias-label-secondary)' }}>{node.index ?? ''}</td>
                    <td style={{ ...td, textAlign: 'right' }}>{node.rows === undefined ? '' : `≈${node.rows}`}</td>
                    <td style={{ ...td, textAlign: 'right', color: 'var(--dsw-alias-label-secondary)' }}>{node.cost ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {summary.tables.length > 0 && (
              <div style={{ ...ui.row, flexWrap: 'wrap', padding: '4px 10px', gap: 6 }} data-dc-plan-tables="">
                <span className="dc-muted">{t('plan.tables')}</span>
                {summary.tables.map((table) => (
                  <span key={table.name} className="dc-pill dc-mono" title={t('plan.tableHint', { rows: table.rows ?? 0, index: table.index ?? '-' })}>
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
