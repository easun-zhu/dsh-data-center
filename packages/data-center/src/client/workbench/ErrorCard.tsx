/**
 * The one error card: headline (`[code] message`), the driver's classification as a pill (a
 * `data` refusal and a `constraint` violation look the same — the server rejected the value),
 * the vendor code and SQLSTATE (never dropped, also after an edit), the server's structured
 * facts (constraint, table / column, statement position) and its hint. `compact` renders the
 * same facts inline for a table cell.
 */
import type { ReactNode } from 'react'
import type { RunFailure } from '../../shared/types.ts'
import { t } from '../i18n.ts'
import { errorCodesText, errorFactLines, errorFactsOf, errorHeadline, errorHint, errorKindClass, errorKindLabel, type ErrorSource } from './error-facts.ts'
import { cx } from './ui.tsx'

export function ErrorCard({ error, compact = false, className, testId }: { readonly error: ErrorSource | undefined | null; readonly compact?: boolean; readonly className?: string; readonly testId?: string }): ReactNode {
  const facts = errorFactsOf(error)
  if (facts === undefined) return null
  const headline = errorHeadline(facts)
  const codes = errorCodesText(facts)
  const lines = errorFactLines(facts)
  const hint = errorHint(facts)
  const kindClass = errorKindClass(facts.kind)
  const kindPill = facts.kind === undefined ? null : (
    <span className={cx('dc-pill', kindClass === 'data' && 'dc-error', kindClass === 'session' && 'dc-warn')} data-dc-error-kind={facts.kind} title={facts.kind}>{errorKindLabel(facts.kind)}</span>
  )
  if (compact) {
    return (
      <span className={cx('dc-error', className)} style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }} data-dc-error-card="compact" data-dc-error-code={facts.code} data-dc-error-kind={facts.kind} {...(testId === undefined ? {} : { [testId]: '' })}>
        {kindPill} {headline}{codes !== '' && <span className="dc-muted">{codes}</span>}
        {lines.length > 0 && <span className="dc-muted"> · {lines.join(' · ')}</span>}
        {hint !== undefined && <span className="dc-warn"> · {t('提示：{hint}', { hint })}</span>}
      </span>
    )
  }
  return (
    <div className={cx('dc-error', className)} role="alert" style={{ padding: '4px 10px', flex: 'none', display: 'flex', flexDirection: 'column', gap: 2 }} data-dc-error-card="" data-dc-error-code={facts.code} data-dc-error-kind={facts.kind} {...(testId === undefined ? {} : { [testId]: '' })}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        {kindPill}
        <span style={{ minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{headline}<span className="dc-muted">{codes}</span></span>
      </div>
      {(lines.length > 0 || hint !== undefined) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, paddingLeft: 2 }} data-dc-error-facts="">
          {lines.map((line) => <span key={line} className="dc-muted">{line}</span>)}
          {hint !== undefined && <span className="dc-warn" data-dc-error-hint="">{t('提示：{hint}', { hint })}</span>}
        </div>
      )}
    </div>
  )
}

/** The statement overview's error cell: the failure of one statement, compact. */
export function StatementErrorCell({ failure }: { readonly failure: RunFailure | undefined }): ReactNode {
  const facts = errorFactsOf(failure)
  if (facts === undefined) return null
  return <ErrorCard error={failure} compact />
}
