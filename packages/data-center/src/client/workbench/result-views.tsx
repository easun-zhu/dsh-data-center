/**
 * Built-in result view contributions: result tables, command-tag cards for statements without a
 * result set, execution plans and the run's statement overview. The result pane only knows the
 * registry (it lists items, resolves a tab id back to its contribution and delegates
 * close/render); each contribution decides what it can show for the active run and how to draw it.
 *
 * Statement facts (command tag, affected / changed rows, OUT parameters, server messages) come
 * from `statement-facts.ts`: the terminal summaries once the run settled, else the
 * `statement/completed` events already in the log. Server messages show inline (`DiagnosticsCard`)
 * where the statement shows its result, like errors — there is no separate message log.
 */
import { useState, type ReactNode } from 'react'
import type { CellValue, Diagnostic } from '@dsh-data-center/driver-sdk/wire'
import { displayValue } from '@dsh-data-center/driver-sdk/cells'
import { t } from '../i18n.ts'
import { DiagnosticsCard, DiagnosticsLines } from './DiagnosticsCard.tsx'
import { formatDuration } from './helpers.ts'
import { PlanTreeTable } from './PlanTreeTable.tsx'
import { useWorkbench } from './bridge.ts'
import { planQuoteText } from './helpers.ts'
import { mergeDiagnostics, outParamText, type StatementFact, statementCountOf, statementFacts, type StatementFactsSource, statusFactsOf, resultTabLabel, showsStatementOverview } from './statement-facts.ts'
import { ResultGrid } from './ResultGrid.tsx'
import { StatementErrorCell } from './ErrorCard.tsx'
import { type ResultViewContribution, type ResultViewContext, type ResultViewItem } from './resultViewRegistry.ts'
import type { PlanView, ResultView } from './view-model.ts'
import type { PlanGate } from './target-binding.ts'

function truncatedWarn(info: { readonly truncated: readonly string[] }): ReactNode {
  return info.truncated.length > 0 ? <span className="dc-warn" title={t('结果达到预算上限')}> ⚠</span> : null
}

/** The context seen through `statement-facts.ts`: terminal summaries, else the run's event log. */
function factsSource(ctx: ResultViewContext): StatementFactsSource {
  return { statements: ctx.statements, log: ctx.run?.log, settled: ctx.terminal !== undefined }
}

/* --------------------------- shared summary pieces --------------------------- */

/** The messages of the result's statement plus the ones raised while its pages were fetched. */
function resultDiagnostics(view: ResultView, fact: StatementFact | undefined): readonly Diagnostic[] | undefined {
  return mergeDiagnostics(fact?.diagnostics, view.diagnostics)
}

function AffectedFacts({ fact }: { readonly fact: StatementFact }): ReactNode {
  return (
    <>
      {fact.affectedRows !== undefined && <span className="dc-muted" data-dc-affected="">{t('影响 {rows} 行', { rows: fact.affectedRows })}</span>}
      {fact.changedRows !== undefined && <span className="dc-muted" data-dc-changed="">{t('实际变更 {rows} 行', { rows: fact.changedRows })}</span>}
    </>
  )
}

function OutParams({ outParams, compact }: { readonly outParams: Readonly<Record<string, CellValue>> | undefined; readonly compact: boolean }): ReactNode | null {
  if (outParams === undefined) return null
  const entries = Object.entries(outParams)
  if (entries.length === 0) return null
  if (compact) {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }} data-dc-out-params="">
        <span className="dc-muted">{t('OUT 参数')}</span>
        {entries.map(([name, value]) => <span key={name} className="dc-pill dc-mono" title={`${name} = ${displayValue(value)}`}>{name} = {outParamText(value)}</span>)}
      </span>
    )
  }
  return (
    <div data-dc-out-params="">
      <div className="dc-muted" style={{ marginBottom: 4 }}>{t('OUT 参数')}</div>
      <table className="dc-table"><thead><tr><th className="dc-th">{t('参数')}</th><th className="dc-th">{t('值')}</th></tr></thead>
        <tbody>{entries.map(([name, value]) => <tr key={name}><td className="dc-td dc-mono">{name}</td><td className="dc-td dc-mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{displayValue(value)}</td></tr>)}</tbody>
      </table>
    </div>
  )
}

/** One line above a result grid: the statement's command tag, row counts and OUT parameters (its messages follow as a card). */
function ResultSummary({ fact }: { readonly fact: StatementFact | undefined }): ReactNode {
  if (fact === undefined || (fact.commandTag === undefined && fact.affectedRows === undefined && fact.outParams === undefined)) return null
  return (
    <div className="dc-grid-toolbar" data-dc-result-summary="">
      {fact.commandTag !== undefined && <span className="dc-mono" data-dc-summary-tag="">{fact.commandTag}</span>}
      <AffectedFacts fact={fact} />
      <OutParams outParams={fact.outParams} compact />
      <span style={{ flex: 1 }} />
      {fact.durationMs !== undefined && <span className="dc-muted">{formatDuration(fact.durationMs)}</span>}
    </div>
  )
}

/** The tab body of a statement without a result set: the server's command tag as a card. */
function StatementCard({ fact }: { readonly fact: StatementFact }): ReactNode {
  return (
    <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 10, display: 'flex', flexDirection: 'column', gap: 8 }} data-dc-status-card="" data-dc-statement={fact.index}>
      <div className="dc-box" style={{ padding: '8px 12px', display: 'flex', alignItems: 'baseline', gap: 14, flexWrap: 'wrap' }}>
        <span className="dc-mono" style={{ fontSize: '1.05em', fontWeight: 600 }} data-dc-status-tag="">{fact.commandTag ?? t('语句 {index}', { index: fact.index + 1 })}</span>
        <AffectedFacts fact={fact} />
        {fact.durationMs !== undefined && <span className="dc-muted">{formatDuration(fact.durationMs)}</span>}
      </div>
      <DiagnosticsCard diagnostics={fact.diagnostics} />
      <OutParams outParams={fact.outParams} compact={false} />
      {fact.sql !== undefined && (
        <details data-dc-status-sql=""><summary className="dc-muted">{t('SQL')}</summary><pre className="dc-ddl">{fact.sql}</pre></details>
      )}
    </div>
  )
}

/* -------------------------------- contributions ------------------------------- */

const resultTable: ResultViewContribution = {
  kind: 'result',
  order: 10,
  items: (ctx) => {
    const multi = statementCount(ctx) > 1
    return ctx.results.map((item): ResultViewItem => {
      const empty = item.info.columns.length === 0
      const text = resultTabLabel(ctx.statements, ctx.results, item.info.statementIndex, item.info.resultIndex)
      return {
        kind: 'result', key: item.info.resultId, dataKind: empty ? 'messages' : 'data',
        orderKey: item.info.statementIndex,
        label: <span data-dc-result-kind={empty ? 'messages' : 'data'} data-dc-result-index={item.info.resultIndex} data-dc-statement-index={item.info.statementIndex}>{text}{truncatedWarn(item.info)}</span>,
        closeLabel: t('关闭结果 {index}', { index: item.info.resultIndex + 1 }),
        title: ctx.statements.find((candidate) => candidate.index === item.info.statementIndex)?.sql ?? (multi ? t('语句 {statement}', { statement: item.info.statementIndex + 1 }) : undefined),
      }
    })
  },
  render: (item, ctx) => {
    const view = ctx.results.find((candidate) => candidate.info.resultId === item.key)
    if (view === undefined) return null
    const fact = statementFacts(factsSource(ctx)).find((candidate) => candidate.index === view.info.statementIndex)
    return (
      <div key={view.info.resultId} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <ResultSummary fact={fact} />
        <DiagnosticsCard diagnostics={resultDiagnostics(view, fact)} />
        <ResultGrid result={view.info} rows={view.rows} error={view.error} busy={ctx.running} fetching={ctx.fetching[item.key] === true} tabKey={ctx.tabId} statementSql={fact?.sql ?? ctx.sqlText}
          onFetchMore={() => ctx.actions.fetchMore(item.key)} onFetchAll={() => ctx.actions.fetchAll(item.key)} />
      </div>
    )
  },
}

function statementCount(ctx: ResultViewContext): number {
  return statementCountOf(ctx.statements, ctx.results)
}

/** Statements that returned no result set (DML, DDL, `CALL` with only OUT parameters): one card per statement. */
const statusCards: ResultViewContribution = {
  kind: 'status',
  order: 15,
  items: (ctx) => statusFactsOf(factsSource(ctx), ctx.results).map((fact): ResultViewItem => ({
    kind: 'status', key: String(fact.index), dataKind: 'status', orderKey: fact.index,
    label: <span data-dc-result-kind="status" data-dc-statement-index={fact.index} className="dc-mono">{fact.commandTag ?? t('语句 {index}', { index: fact.index + 1 })}</span>,
    closeLabel: t('关闭语句 {index} 的结果', { index: fact.index + 1 }),
    title: fact.sql,
  })),
  render: (item, ctx) => {
    const fact = statementFacts(factsSource(ctx)).find((candidate) => candidate.index === Number(item.key))
    return fact === undefined ? null : <StatementCard key={item.key} fact={fact} />
  },
}

function PlanViewPanel({ plan, tabId, actualPlanGate, onExplain }: {
  readonly plan: PlanView
  readonly tabId: string
  readonly actualPlanGate: PlanGate
  readonly onExplain: () => Promise<void>
}): ReactNode {
  const { ai, stores } = useWorkbench()
  const analyzeWithAi = (): void => {
    const tab = stores.editor.tabOf(tabId)
    ai.quoteText(tabId, planQuoteText(tab?.text ?? '', plan.analyze, plan.tree, plan.text), t('执行计划已放入 AI 对话草稿（尚未发送）。'))
  }
  const [showRaw, setShowRaw] = useState(false)
  const [requestingActual, setRequestingActual] = useState(false)
  const requestActual = (): void => {
    if (requestingActual || actualPlanGate.disabled !== undefined) return
    setRequestingActual(true)
    void onExplain().catch(() => undefined).finally(() => setRequestingActual(false))
  }
  return (
    <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: 10 }} data-dc-plan-view="">
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6, flexWrap: 'wrap' }}>
        <strong>{plan.analyze ? t('实际执行计划') : t('估计执行计划')}</strong><span className="dc-muted">{t('生成于 {time}', { time: new Date(plan.at).toLocaleTimeString() })}</span>
        {!plan.analyze && (
          <button type="button" className="dc-btn" onClick={requestActual} disabled={requestingActual || actualPlanGate.disabled !== undefined}
            title={requestingActual ? t('正在获取实际执行计划…') : actualPlanGate.title} data-dc-plan-analyze="">{t('查看实际执行计划')}</button>
        )}
        {plan.tree !== undefined && <button type="button" className="dc-btn" onClick={() => setShowRaw((value) => !value)} data-dc-plan-toggle-raw="">{showRaw ? t('查看计划树') : t('查看原始计划')}</button>}
        <button type="button" className="dc-btn" onClick={analyzeWithAi} title={t('把 SQL 与这份执行计划作为引用放进这个连接绑定的 AI 对话草稿，不自动发送')} data-dc-plan-ask-ai="">{t('让 AI 分析')}</button>
      </div>
      {plan.summary !== undefined && <pre className="dc-ddl">{plan.summary}</pre>}
      {plan.tree !== undefined && !showRaw
        ? <PlanTreeTable tree={plan.tree} analyze={plan.analyze} />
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
  render: (_item, ctx) => (ctx.plan === undefined ? null : <PlanViewPanel key={ctx.plan.at} plan={ctx.plan} tabId={ctx.tabId} actualPlanGate={ctx.actualPlanGate} onExplain={() => ctx.actions.explain(true)} />),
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
      <table className="dc-table"><thead><tr><th className="dc-th">#</th><th className="dc-th">{t('状态')}</th><th className="dc-th">{t('语句')}</th><th className="dc-th">{t('命令标签')}</th><th className="dc-th">{t('行数')}</th><th className="dc-th">{t('OUT 参数 / 消息')}</th><th className="dc-th">{t('耗时')}</th><th className="dc-th">{t('错误')}</th></tr></thead><tbody>
        {statements.map((statement) => {
          const resultInfo = results.find((item) => item.info.statementIndex === statement.index)?.info
          const error = statement.error
          const out = statement.outParams === undefined ? [] : Object.entries(statement.outParams)
          const diagnostics = statement.diagnostics ?? []
          return <tr key={statement.index}>
            <td className="dc-td">{statement.index + 1}</td><td className={statement.status === 'failed' ? 'dc-error dc-td' : 'dc-td'}>{statementStatusLabel(statement.status)}</td>
            <td className="dc-td dc-mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', minWidth: 220 }}><code>{statement.sql}</code></td>
            <td className="dc-td dc-mono">{statement.commandTag ?? '—'}{statement.affectedRows !== undefined ? <span className="dc-muted" style={{ marginLeft: 6 }}>{t('影响 {rows} 行', { rows: statement.affectedRows })}</span> : null}{statement.changedRows !== undefined ? <span className="dc-muted" style={{ marginLeft: 6 }}>{t('实际变更 {rows} 行', { rows: statement.changedRows })}</span> : null}</td>
            <td className="dc-td">{statement.rowCount !== undefined ? t('{count}{truncated}', { count: statement.rowCount, truncated: resultInfo?.truncated.length ? t('（已截断：{reasons}）', { reasons: resultInfo.truncated.join(' / ') }) : '' }) : '—'}</td>
            <td className="dc-td dc-mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {out.map(([name, value]) => <div key={name}>{name} = {outParamText(value)}</div>)}
              <DiagnosticsLines diagnostics={diagnostics} />
              {out.length === 0 && diagnostics.length === 0 ? '—' : null}
            </td>
            <td className="dc-td dc-muted">{formatDuration(statement.durationMs)}</td>
            <td className="dc-td" style={{ whiteSpace: 'pre-wrap' }}><StatementErrorCell failure={error} /></td>
          </tr>
        })}
      </tbody></table>
      {statements.length === 0 && <div className="dc-muted">{t('这条运行没有返回结果集。')}</div>}
    </div>
  )
}

/** The statement overview (see `showsStatementOverview`). */
const messages: ResultViewContribution = {
  kind: 'messages',
  order: 30,
  items: (ctx) => (showsStatementOverview(factsSource(ctx), ctx.results)
    ? [{ kind: 'messages' as const, key: '', dataKind: 'messages', label: <span data-dc-result-kind="messages">{t('消息')}</span>, closeLabel: t('关闭消息') }]
    : []),
  render: (_item, ctx) => <MessagesPanel ctx={ctx} />,
}

export const builtinResultViews: readonly ResultViewContribution[] = [resultTable, statusCards, planView, messages]

export function registerBuiltinResultViews(registry: { register(contribution: ResultViewContribution): () => void }): () => void {
  const disposers = builtinResultViews.map((contribution) => registry.register(contribution))
  return () => { for (const dispose of disposers) dispose() }
}
