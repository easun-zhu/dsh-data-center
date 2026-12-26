/**
 * A statement's server messages, inline where the statement shows its result: the same rank as the
 * error card, for everything the server said without failing the statement (PostgreSQL NOTICE /
 * WARNING, MySQL `SHOW WARNINGS` rows, PL/SQL compiler warnings). One row per message — level,
 * vendor code and SQLSTATE, text; warnings stand out, a long list folds behind "显示全部 N 条".
 * Nothing here is state of its own: the messages live on the run (statement summary) or on the
 * result view (continuation pages) and this only renders them.
 */
import { useState, type ReactNode } from 'react'
import type { Diagnostic } from '@dsh-data-center/driver-sdk/wire'
import { t } from '../i18n.ts'
import { diagnosticCodeText, diagnosticLevelLabel, diagnosticText, INLINE_DIAGNOSTICS_LIMIT, type DiagnosticMessage } from './statement-facts.ts'
import { copyText } from './ui.tsx'

export function DiagnosticsCard({ diagnostics }: { readonly diagnostics: readonly DiagnosticMessage[] | undefined }): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  if (diagnostics === undefined || diagnostics.length === 0) return null
  const warnings = diagnostics.filter((item) => item.level === 'warning').length
  const foldable = diagnostics.length > INLINE_DIAGNOSTICS_LIMIT
  const shown = foldable && !expanded ? diagnostics.slice(0, INLINE_DIAGNOSTICS_LIMIT) : diagnostics
  const copy = async (): Promise<void> => {
    if (!(await copyText(diagnostics.map(diagnosticText).join('\n')))) return
    setCopied(true)
    setTimeout(() => setCopied((current) => !current), 1500)
  }
  return (
    <div className="dc-box" style={{ padding: '4px 8px', flex: 'none', display: 'flex', flexDirection: 'column', gap: 3 }}
      data-dc-diagnostics="" data-dc-diagnostics-count={diagnostics.length} data-dc-diagnostics-warnings={warnings}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span className={warnings > 0 ? 'dc-warn' : 'dc-muted'} data-dc-diagnostics-head="">{warnings > 0 ? `⚠ ${String(warnings)} · ` : ''}{t('{count} 条服务器消息', { count: diagnostics.length })}</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => void copy()} data-dc-diagnostics-copy="">{copied ? t('已复制') : t('复制')}</button>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, ...(expanded ? { maxHeight: 320, overflow: 'auto' } : {}) }} data-dc-diagnostics-list="">
        {shown.map((item, index) => {
          const code = diagnosticCodeText(item)
          const warning = item.level === 'warning'
          return (
            <div key={index} className={warning ? 'dc-warn' : 'dc-muted'} data-dc-diagnostic={item.level}
              style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 }}>
              <span style={{ whiteSpace: 'nowrap', flex: 'none' }} title={diagnosticLevelLabel(item.level)}>{warning ? '⚠ ' : ''}{diagnosticLevelLabel(item.level)}</span>
              {code !== '' && <span className="dc-mono" style={{ whiteSpace: 'nowrap', flex: 'none', userSelect: 'text' }}>{code}</span>}
              <span className="dc-diagnostic-text" style={{ minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }} title={item.message}>{item.message}</span>
            </div>
          )
        })}
      </div>
      {foldable && (
        <button type="button" className="dc-btn dc-btn-ghost" style={{ alignSelf: 'flex-start', padding: '0 6px' }} aria-expanded={expanded} onClick={() => setExpanded(!expanded)} data-dc-diagnostics-toggle="">
          {expanded ? t('收起') : t('显示全部 {count} 条', { count: diagnostics.length })}
        </button>
      )}
    </div>
  )
}

/** One statement's messages as the overview's compact cell: `LEVEL: message` per line, warnings in the amber tint. */
export function DiagnosticsLines({ diagnostics }: { readonly diagnostics: readonly Pick<Diagnostic, 'level' | 'message'>[] }): ReactNode {
  return (
    <>
      {diagnostics.map((item, index) => (
        <div key={index} className={item.level === 'warning' ? 'dc-warn' : 'dc-muted'} data-dc-diagnostic={item.level} style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          {item.level === 'warning' ? '⚠ ' : ''}{diagnosticLevelLabel(item.level)}: {item.message}
        </div>
      ))}
    </>
  )
}
