/**
 * Built-in result view contributions: result tables, execution plans and the run's statement
 * messages. The result pane only knows the registry (it lists items, resolves a tab id back to its
 * contribution and delegates close/render); each contribution decides what it can show for the
 * active run and how to draw it.
 */
import { useState, type ReactNode } from 'react'
import { t } from '../i18n.ts'
import { formatDuration } from './helpers.ts'
import { PlanTreeTable } from './PlanTreeTable.tsx'
import { useWorkbench } from './bridge.ts'
import { planQuoteText } from './helpers.ts'
import { ResultGrid } from './ResultGrid.tsx'
import { type ResultViewContribution, type ResultViewContext, type ResultViewItem } from './resultViewRegistry.ts'
import type { PlanView } from './view-model.ts'

function truncatedWarn(info: { readonly truncated: readonly string[] }): ReactNode {
  return info.truncated.length > 0 ? <span className="dc-warn" title={t('结果达到预算上限')}> ⚠</span> : null
}

const resultTable: ResultViewContribution = {
  kind: 'result',
  order: 10,
  items: (ctx) => ctx.results.map((item, index): ResultViewItem => ({
    kind: 'result', key: item.info.resultId, dataKind: item.info.columns.length === 0 ? 'messages' : 'data',
    label: <span data-dc-result-kind={item.info.columns.length === 0 ? 'messages' : 'data'}>{item.info.columns.length === 0 ? t('消息') : t('结果 {index}', { index: index + 1 })}{truncatedWarn(item.info)}</span>,
    closeLabel: t('关闭结果 {index}', { index: index + 1 }),
    title: ctx.statements.find((statement) => statement.index === item.info.statementIndex)?.sql,
  })),
  render: (item, ctx) => {
    const view = ctx.results.find((candidate) => candidate.info.resultId === item.key)
    if (view === undefined) return null
    return (
      <ResultGrid key={view.info.resultId} result={view.info} rows={view.rows} error={view.error} busy={ctx.running} fetching={ctx.fetching[item.key] === true} tabKey={ctx.tabId}
        onFetchMore={() => ctx.actions.fetchMore(item.key)} onFetchAll={() => ctx.actions.fetchAll(item.key)} />
    )
  },
  // Closing a result tab is the only per-result release: it frees the Host cursor/buffer instead of
  // merely hiding the tab (idle sources and expired results are reclaimed by the Host on their own).
  close: (item, ctx) => ctx.actions.release(item.key),
}

function PlanViewPanel({ plan, tabId }: { readonly plan: PlanView; readonly tabId: string }): ReactNode {
  const { ai, stores } = useWorkbench()
  const analyzeWithAi = (): void => {
    const tab = stores.editor.tabOf(tabId)
    ai.quoteText(tabId, planQuoteText(tab?.text ?? '', plan.tree, plan.text), t('执行计划已放入 AI 对话草稿（尚未发送）。'))
  }
  const [showRaw, setShowRaw] = useState(false)
  return (
    <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 10 }} data-dc-plan-view="">
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6, flexWrap: 'wrap' }}>
        <strong>{t('实际执行计划')}</strong><span className="dc-muted">{t('生成于 {time}', { time: new Date(plan.at).toLocaleTimeString() })}</span>
        {plan.tree !== undefined && <button type="button" className="dc-btn" onClick={() => setShowRaw((value) => !value)} data-dc-plan-toggle-raw="">{showRaw ? t('查看计划树') : t('查看原始计划')}</button>}
        <button type="button" className="dc-btn" onClick={analyzeWithAi} title={t('把 SQL 与这份执行计划作为引用放进这个连接绑定的 AI 对话草稿，不自动发送')} data-dc-plan-ask-ai="">{t('让 AI 分析')}</button>
      </div>
      {plan.summary !== undefined && <pre className="dc-ddl">{plan.summary}</pre>}
      {plan.tree !== undefined && !showRaw
        ? <PlanTreeTable tree={plan.tree} analyze />
        : <pre className="dc-ddl" style={{ flex: 1 }} data-dc-plan-text="">{plan.text}</pre>}
      {plan.tree === undefined && <div className="dc-muted" style={{ marginTop: 6 }} data-dc-plan-fallback="">{t('此驱动返回了文本计划，未提供可归一化的算子节点；已显示服务器原文。')}</div>}
      {plan.raw !== undefined && <details style={{ marginTop: 8 }} data-dc-plan-raw=""><summary className="dc-muted">{t('原始执行计划数据')}</summary><pre className="dc-ddl">{JSON.stringify(plan.raw, null, 2)}</pre></details>}
    </div>
  )
}

const planView: ResultViewContribution = {
  kind: 'plan',
  order: 20,
  items: (ctx) => (ctx.plan === undefined ? [] : [{
    kind: 'plan' as const, key: String(ctx.plan.at), dataKind: 'plan',
    label: <span data-dc-result-kind="plan" className="dc-tab-plan">{t('执行计划')}</span>, closeLabel: t('关闭执行计划'),
  }]),
  render: (_item, ctx) => (ctx.plan === undefined ? null : <PlanViewPanel key={ctx.plan.at} plan={ctx.plan} tabId={ctx.tabId} />),
  close: (_item, ctx) => ctx.actions.clearPlan(),
}

function runStateLabel(state: string): string {
  switch (state) {
    case 'completed': return t('完成')
    case 'cancelled': return t('已取消')
    case 'failed': return t('失败')
    default: return state
  }
}

function statementStatusLabel(status: string): string {
  switch (status) {
    case 'completed': return t('完成')
    case 'failed': return t('失败')
    case 'skipped': return t('已跳过')
    case 'running': return t('执行中')
    case 'pending': return t('等待中')
    default: return status
  }
}

function leaseLabel(lease: string): string {
  return lease === 'released' ? t('已释放') : lease === 'rolled-back' ? t('已回滚') : lease === 'held-for-result-feed' ? t('保留给结果续取') : t('已销毁')
}

function MessagesPanel({ ctx }: { readonly ctx: ResultViewContext }): ReactNode {
  const { run, terminal, statements, results } = ctx
  return (
    <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 10 }} data-dc-messages="">
      <div className="dc-muted" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 6 }} data-dc-messages-summary="">
        <span>{t('运行状态：{state}', { state: run === undefined ? '—' : runStateLabel(run.state) })}</span>
        {terminal !== undefined && <span>{t('租约处置：{lease}', { lease: leaseLabel(terminal.leaseDisposition) })}</span>}
        <span>{t('语句 {count} 条 · 合计 {duration}', { count: statements.length, duration: formatDuration(statements.reduce((sum, statement) => sum + (statement.durationMs ?? 0), 0)) })}</span>
      </div>
      <table className="dc-table"><thead><tr><th className="dc-th">#</th><th className="dc-th">{t('状态')}</th><th className="dc-th">{t('语句')}</th><th className="dc-th">{t('影响行数')}</th><th className="dc-th">{t('行数')}</th><th className="dc-th">{t('耗时')}</th><th className="dc-th">{t('错误')}</th></tr></thead><tbody>
        {statements.map((statement) => {
          const resultInfo = results.find((item) => item.info.statementIndex === statement.index)?.info
          const error = statement.error
          return <tr key={statement.index}>
            <td className="dc-td">{statement.index + 1}</td><td className={statement.status === 'failed' ? 'dc-error dc-td' : 'dc-td'}>{statementStatusLabel(statement.status)}</td>
            <td className="dc-td dc-mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', minWidth: 220 }}><code>{statement.sql}</code></td>
            <td className="dc-td">{statement.affectedRows ?? '—'}</td>
            <td className="dc-td">{statement.rowCount !== undefined ? t('{count}{truncated}', { count: statement.rowCount, truncated: resultInfo?.truncated.length ? t('（已截断：{reasons}）', { reasons: resultInfo.truncated.join(' / ') }) : '' }) : '—'}</td>
            <td className="dc-td dc-muted">{formatDuration(statement.durationMs)}</td>
            <td className="dc-td dc-error" style={{ whiteSpace: 'pre-wrap' }}>{error === undefined ? '' : `[${error.code}] ${error.message}${error.driverCode === undefined ? '' : ` (${error.driverCode})`}${error.sqlState === undefined ? '' : ` [${error.sqlState}]`}`}</td>
          </tr>
        })}
      </tbody></table>
      {statements.length === 0 && <div className="dc-muted">{t('这条运行没有返回结果集。')}</div>}
    </div>
  )
}

/** Shown when a run produced no result sets but has statements (DDL / DML without RETURNING). */
const messages: ResultViewContribution = {
  kind: 'messages',
  order: 30,
  items: (ctx) => (ctx.results.length === 0 && ctx.statements.some((statement) => statement.resultId === undefined)
    ? [{ kind: 'messages' as const, key: '', dataKind: 'messages', label: <span data-dc-result-kind="messages">{t('消息')}</span>, closeLabel: t('关闭消息') }]
    : []),
  render: (_item, ctx) => <MessagesPanel ctx={ctx} />,
}

export const builtinResultViews: readonly ResultViewContribution[] = [resultTable, planView, messages]

export function registerBuiltinResultViews(registry: { register(contribution: ResultViewContribution): () => void }): () => void {
  const disposers = builtinResultViews.map((contribution) => registry.register(contribution))
  return () => { for (const dispose of disposers) dispose() }
}
