/**
 * Data grid (design §4 结果 tabs → 虚拟滚动网格): the table itself is virtualised in client/grid; this
 * view adds the empty state and the footer (row count, truncation, paging).
 */
import type { ReactNode } from 'react'
import { VirtualTable } from '../grid/index.ts'
import { ui } from './styles.ts'
import type { ResultViewProps } from './registry.ts'

function cellText(value: unknown): string {
  if (value === null) return 'NULL'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return String(value)
}

export function DataGrid({ tab, t }: ResultViewProps): ReactNode {
  if (tab.columns.length === 0 && tab.rows.length === 0 && !tab.loadingMore) {
    return <div style={{ ...ui.muted, padding: 12 }}>{t('results.emptyRows')}</div>
  }
  return (
    <div style={{ ...ui.panel, flex: 1 }} data-dc-grid="">
      <VirtualTable columns={tab.columns} rows={tab.rows} header={t('results.rowNumber')} cellText={cellText} />
      <div style={{ padding: '6px 10px', display: 'flex', gap: 12, alignItems: 'center', flex: 'none' }}>
        {t('results.rows', { n: tab.rows.length, total: tab.bufferedRows })}
        {tab.truncated && <span style={ui.error} title={tab.truncationReason}>{t('results.truncated')}</span>}
        {tab.nextCursor !== null && <span style={ui.muted}>{t('results.moreAvailable')}</span>}
        {tab.loadingMore && <span style={ui.muted}>{t('results.loading')}</span>}
        {tab.error && <span style={ui.error}>{tab.error.message}</span>}
      </div>
    </div>
  )
}
