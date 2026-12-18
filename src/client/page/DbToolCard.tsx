/**
 * The `tool.call.toolview` entries for `db_read`, `db_execute` and `db_explain` (design §10 "toolview
 * 表格"): a compact card with the statement list, each statement's status, and the row sets as a real
 * grid — the full statement list sits on the card right above DSH's one-line approval card (D9).
 * Reads only the owner props DSH hands every tool view plus the durable `meta` the Host attached.
 */
import type { ReactNode } from 'react'
import { VirtualTable } from '../grid/index.ts'
import { ui, type Translate } from '../views/index.ts'
import { dbExplainCardModel, dbRunCardModel, type ToolViewBlockLike } from './dbToolModel.ts'

export interface ToolViewOwnerProps {
  readonly t: Translate
  readonly report: (message: string) => void
  readonly toolName: string
  readonly callId: string
  readonly phase: ToolViewBlockLike['phase']
  readonly block: ToolViewBlockLike['block']
  /** Stable hook: each invocation owns its open state (DSH's `UseDisclosure`). */
  readonly useDisclosure?: () => { readonly expanded: boolean; readonly setExpanded: (open: boolean) => void; readonly toggle: () => void }
}

const pill = { fontSize: 11, padding: '0 6px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l3)', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' } as const

function cellText(value: unknown): string {
  if (value === null) return 'NULL'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return String(value)
}

function statusText(t: Translate, status: string | undefined): string {
  switch (status) {
    case 'done': return t('results.statement.done')
    case 'error': return t('results.statement.error')
    case 'skipped': return t('results.statement.skipped')
    case 'running': return t('results.statement.running')
    default: return status === undefined ? '' : t('results.statement.pending')
  }
}

export function DbRunToolCard(props: ToolViewOwnerProps): ReactNode {
  const { t, toolName, useDisclosure } = props
  const disclosure = useDisclosure?.()
  const model = dbRunCardModel(toolName === 'db_execute' ? 'db_execute' : 'db_read', props)
  const open = disclosure === undefined ? model.state !== 'ok' || model.statements.length > 0 : disclosure.expanded
  return (
    <div data-dc-tool-card={toolName} style={{ ...ui.panel, fontSize: 12, border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 6, margin: '6px 0', overflow: 'hidden' }}>
      <div
        role="button" tabIndex={0} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 8px', cursor: disclosure === undefined ? 'default' : 'pointer', background: 'var(--dsw-alias-bg-base)' }}
        onClick={() => disclosure?.toggle()} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') disclosure?.toggle() }}
        data-dc-tool-card-head=""
      >
        <span style={{ fontWeight: 600, ...ui.monospace }}>{toolName}</span>
        <span style={{ ...(model.state === 'error' ? ui.error : ui.muted), overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} data-dc-tool-card-summary="">{model.summary}</span>
        {model.decision === 'ask' && <span style={pill}>{t('ai.card.confirmed')}</span>}
        <span style={{ ...ui.muted, marginLeft: 'auto' }}>{open ? '▾' : '▸'}</span>
      </div>
      {open && (
        <div style={{ padding: '4px 8px 6px', display: 'flex', flexDirection: 'column', gap: 4, borderTop: '1px solid var(--dsw-alias-border-l1)' }} data-dc-tool-card-body="">
          {model.statements.map((statement) => (
            <div key={statement.index} style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}>
              <span style={ui.muted}>{statement.index + 1}.</span>
              <code style={{ ...ui.monospace, whiteSpace: 'pre-wrap', flex: 1, minWidth: 0 }}>{statement.sql}</code>
              {statement.categories.map((category) => <span key={category} style={pill}>{category}</span>)}
              {(statement.status !== undefined || statement.affectedRows !== undefined) && (
                <span style={{ ...(statement.status === 'error' ? ui.error : ui.muted), whiteSpace: 'nowrap' }}>
                  {statement.affectedRows !== undefined ? t('results.affected', { n: statement.affectedRows }) : statusText(t, statement.status)}
                  {statement.durationMs !== undefined ? ` · ${t('results.duration', { ms: statement.durationMs })}` : ''}
                </span>
              )}
            </div>
          ))}
          {model.error !== undefined && <div style={{ ...ui.error, whiteSpace: 'pre-wrap' }} data-dc-tool-card-error="">{model.error}</div>}
          {model.results.map((result, index) => (
            <div key={index} style={{ display: 'flex', flexDirection: 'column', height: Math.min(320, 48 + result.rows.length * 24), border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 4 }}>
              <VirtualTable columns={result.columns} rows={result.rows} header="#" cellText={cellText} />
              <div style={{ ...ui.muted, padding: '2px 8px', borderTop: '1px solid var(--dsw-alias-border-l1)', display: 'flex', gap: 8 }}>
                <span>{t('results.rowsShort', { n: result.rowCount })}</span>
                {result.truncated && <span style={ui.error}>{t('ai.card.truncated')}</span>}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function DbExplainToolCard(props: ToolViewOwnerProps): ReactNode {
  const { t, useDisclosure } = props
  const disclosure = useDisclosure?.()
  const model = dbExplainCardModel(props)
  const open = disclosure === undefined ? model.state !== 'pending' : disclosure.expanded
  return (
    <div data-dc-tool-card="db_explain" style={{ ...ui.panel, fontSize: 12, border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 6, margin: '6px 0', overflow: 'hidden' }}>
      <div
        role="button" tabIndex={0} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 8px', cursor: disclosure === undefined ? 'default' : 'pointer', background: 'var(--dsw-alias-bg-base)' }}
        onClick={() => disclosure?.toggle()} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') disclosure?.toggle() }}
      >
        <span style={{ fontWeight: 600, ...ui.monospace }}>db_explain</span>
        <span style={{ ...(model.state === 'error' ? ui.error : ui.muted), overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{model.summary}</span>
        <span style={{ ...ui.muted, marginLeft: 'auto' }}>{open ? '▾' : '▸'}</span>
      </div>
      {open && (
        <div style={{ padding: '4px 8px 6px', display: 'flex', flexDirection: 'column', gap: 4, borderTop: '1px solid var(--dsw-alias-border-l1)' }}>
          <code style={{ ...ui.monospace, whiteSpace: 'pre-wrap' }}>{model.sql}</code>
          {model.error !== undefined && <div style={{ ...ui.error, whiteSpace: 'pre-wrap' }}>{model.error}</div>}
          {model.meta?.summary !== undefined && (
            <div style={{ ...ui.muted }}>
              {model.meta.summary.nodes.slice(0, 40).map((node, index) => (
                <div key={index} style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={node.operation}>
                  {'·'.repeat(Math.min(node.depth, 8))}{node.depth === 0 ? '' : ' '}{node.operation}{node.table === undefined ? '' : ` · ${node.table}`}{node.index === undefined ? '' : ` · ${node.index}`}{node.rows === undefined ? '' : ` · ≈${node.rows}`}{node.cost === undefined ? '' : ` · ${node.cost}`}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
