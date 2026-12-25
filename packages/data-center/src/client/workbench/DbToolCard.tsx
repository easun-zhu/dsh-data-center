/** Database-specific AI tool cards registered in DSH's `tool.call.toolview` slot. */
import { useState, type ReactNode } from 'react'
import type { ConnectionColor } from '../../shared/types.ts'
import type { ToolCardDiagnostic, ToolCardStatement } from '../../shared/tool-presentation.ts'
import { t } from '../i18n.ts'
import { useUiLocaleRevision } from '../i18n-react.ts'
import { dbExplainCardModel, dbRunCardModel, statementOutParams, statementRowFacts, type DbExplainCardModel, type DbCardModel, type ToolViewBlockLike } from './tool-card-model.ts'
import { EnvTag } from './ui.tsx'
import { PlanTreeTable } from './PlanTreeTable.tsx'

export interface ToolViewOwnerProps {
  readonly toolName: string
  readonly callId?: string
  readonly phase: ToolViewBlockLike['phase']
  readonly block: ToolViewBlockLike['block']
}

function colorOf(value: string | undefined): ConnectionColor {
  return value === 'business' || value === 'success' || value === 'warn' || value === 'error' ? value : 'neutral'
}

function statusText(status: string): string {
  switch (status) {
    case 'completed': return t('完成')
    case 'failed': return t('失败')
    case 'skipped': return t('已跳过')
    case 'running': return t('执行中')
    case 'pending': return t('等待中')
    default: return status
  }
}

/** The trailing fact of a statement line: the row facts when the server reported any, the status word otherwise; then the duration. */
function statementFactsText(statement: ToolCardStatement): string {
  const facts = statementRowFacts(statement)
  const head = facts.length === 0 ? statusText(statement.status) : facts.join(' · ')
  return statement.durationMs === undefined ? head : `${head} · ${statement.durationMs} ms`
}

function Disclosure({ toolName, model, children }: { readonly toolName: string; readonly model: DbCardModel | DbExplainCardModel; readonly children: ReactNode }): ReactNode {
  const [override, setOverride] = useState<boolean>()
  const open = override ?? (model.state !== 'ok')
  const toggle = (): void => setOverride(!open)
  return (
    <div data-dc-tool-card={toolName} className="dc-panel dc-card" style={{ margin: '2px 0' }}>
      <div
        role="button" tabIndex={0} aria-expanded={open}
        style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 8px', cursor: 'pointer', background: 'var(--dsw-alias-bg-base)', minWidth: 0 }}
        onClick={toggle}
        onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle() } }}
        data-dc-tool-card-head=""
      >
        <span className="dc-mono" style={{ fontWeight: 600 }}>{toolName}</span>
        {model.environment !== undefined && <EnvTag environment={model.environment} color={colorOf(model.environmentColor)} />}
        <span className={model.state === 'error' ? 'dc-error' : 'dc-muted'} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }} data-dc-tool-card-summary="">{model.summary}</span>
        {'decision' in model && model.decision === 'ask' && <span className="dc-pill">{t('已确认')}</span>}
        <span className="dc-muted" style={{ marginLeft: 'auto', flex: 'none' }}>{open ? '▾' : '▸'}</span>
      </div>
      {open && <div style={{ padding: '4px 8px 6px', display: 'flex', flexDirection: 'column', gap: 5, borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)', minWidth: 0 }} data-dc-tool-card-body="">{children}</div>}
    </div>
  )
}

/** A statement's server messages (notices, warnings) behind one collapsible "输出消息（N）" toggle; open by default when one is a warning. */
function StatementDiagnostics({ diagnostics }: { readonly diagnostics: readonly ToolCardDiagnostic[] }): ReactNode {
  const [override, setOverride] = useState<boolean>()
  const open = override ?? diagnostics.some((item) => item.level === 'warning')
  return (
    <div style={{ paddingLeft: 18, minWidth: 0 }} data-dc-tool-diagnostics="">
      <button type="button" className="dc-btn dc-btn-ghost" style={{ height: 22, padding: '0 4px' }} aria-expanded={open} onClick={() => setOverride(!open)} data-dc-tool-diagnostics-toggle="">
        {t('输出消息（{count}）', { count: diagnostics.length })} <span aria-hidden="true">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 160, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }} data-dc-tool-diagnostics-list="">
          {diagnostics.map((item, index) => (
            <div key={index} className={item.level === 'warning' ? 'dc-warn' : 'dc-muted'} data-dc-tool-diagnostic={item.level}>[{item.level}] {item.message}</div>
          ))}
        </div>
      )}
    </div>
  )
}

function RunCardBody({ model }: { readonly model: DbCardModel }): ReactNode {
  return (
    <>
      {model.statements.map((statement) => (
        <div key={statement.index} style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
          <div data-dc-tool-card-statement={statement.index} style={{ display: 'flex', alignItems: 'baseline', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
            <span className="dc-muted">{statement.index + 1}.</span>
            <code className="dc-mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', flex: '1 1 140px', minWidth: 0 }}>{statement.sql}</code>
            {statement.categories.map((category) => <span key={category} className="dc-pill">{category}</span>)}
            {statement.commandTag !== undefined && <span className="dc-mono dc-muted" style={{ whiteSpace: 'nowrap' }} data-dc-tool-statement-tag="">{statement.commandTag}</span>}
            <span className={statement.status === 'failed' ? 'dc-error' : 'dc-muted'} style={{ whiteSpace: 'nowrap' }} data-dc-tool-statement-facts="">
              {statementFactsText(statement)}
            </span>
          </div>
          {statement.outParams !== undefined && statementOutParams(statement).length > 0 && (
            <div className="dc-muted dc-mono" style={{ paddingLeft: 18, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }} data-dc-tool-out-params="">{t('OUT：{params}', { params: statementOutParams(statement).join(' · ') })}</div>
          )}
          {statement.diagnostics !== undefined && statement.diagnostics.length > 0 && <StatementDiagnostics diagnostics={statement.diagnostics} />}
        </div>
      ))}
      {model.error !== undefined && <div className="dc-error" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }} data-dc-tool-card-error="">{model.error}</div>}
      {model.results.map((result, index) => (
        <div key={index} className="dc-box" data-dc-tool-card-result={index} style={{ display: 'flex', flexDirection: 'column', maxHeight: 280, overflow: 'auto' }}>
          <table className="dc-table dc-mono" style={{ width: 'max-content', minWidth: '100%' }}>
            <thead><tr>{result.columns.map((column, columnIndex) => <th key={`${column.name}-${columnIndex}`} className="dc-th" title={column.type}>{column.name}<span className="dc-muted" style={{ marginLeft: 4, fontWeight: 400 }}>{column.type}</span></th>)}</tr></thead>
            <tbody>{result.rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, cellIndex) => <td key={cellIndex} className="dc-td" style={{ maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={cell}>{cell}</td>)}</tr>)}</tbody>
          </table>
          <div className="dc-muted" style={{ padding: '2px 8px', borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l1)', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <span>{t('{count} 行', { count: result.rowCount })}</span>
            {result.rows.length < result.rowCount && <span>{t('卡片仅展示前 {count} 行', { count: result.rows.length })}</span>}
            {result.truncated && <span className="dc-error">{t('原始结果已截断')}</span>}
            {result.hasMore === true && <span>{t('还有更多批次')}</span>}
          </div>
        </div>
      ))}
    </>
  )
}

export function DbRunToolCard(props: ToolViewOwnerProps): ReactNode {
  useUiLocaleRevision()
  const tool = props.toolName === 'db_execute' ? 'db_execute' : 'db_read'
  const model = dbRunCardModel(tool, { phase: props.phase, block: props.block })
  return <Disclosure toolName={tool} model={model}><RunCardBody model={model} /></Disclosure>
}

export function DbExplainToolCard(props: ToolViewOwnerProps): ReactNode {
  useUiLocaleRevision()
  const model = dbExplainCardModel({ phase: props.phase, block: props.block })
  return (
    <Disclosure toolName="db_explain" model={model}>
      {model.sql !== '' && <code className="dc-mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{model.sql}</code>}
      {model.error !== undefined && <div className="dc-error" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{model.error}</div>}
      {model.meta?.tree !== undefined && <div style={{ maxHeight: 280, overflow: 'auto' }}><PlanTreeTable tree={model.meta.tree} analyze={model.meta.analyze} /></div>}
      {model.meta !== undefined && model.meta.tree === undefined && <div className="dc-muted">{t('该驱动只返回了文本计划；展开后仍可在原结果中查看。')}</div>}
      {model.meta?.tables !== undefined && model.meta.tables.length > 0 && model.meta.tree === undefined && (
        <div className="dc-muted">{t('涉及：{tables}', { tables: model.meta.tables.join(t('、')) })}</div>
      )}
    </Disclosure>
  )
}
