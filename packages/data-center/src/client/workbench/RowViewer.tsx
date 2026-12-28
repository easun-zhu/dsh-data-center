/** Read-only current-row viewer: field name, value and column description in one table. */
import type { ReactNode } from 'react'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { displayValue } from '@dsh-data-center/driver-sdk/cells'
import { t } from '../i18n.ts'
import { clipText, columnDescription, truncatedNotice } from './cell-display.ts'
import { cx, Modal } from './ui.tsx'

/** A single cell stays bounded in the modal; the grid's value viewer remains available for oversized values. */
export const ROW_VIEW_VALUE_LIMIT = 32_768

const wrapCell = { verticalAlign: 'top', whiteSpace: 'normal', overflowWrap: 'anywhere' } as const

export function RowViewer({ columns, row, rowIndex, onClose }: {
  readonly columns: readonly ColumnMetadata[]
  readonly row: readonly CellValue[]
  readonly rowIndex: number
  readonly onClose: () => void
}): ReactNode {
  const title = t('查看当前行：第 {row} 行', { row: rowIndex + 1 })
  return (
    <Modal title={title} onClose={onClose} width={1080} testId="row-viewer">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }} data-dc-row-viewer="">
        <div
          className="dc-box"
          style={{
            maxHeight: 'max(160px, min(72vh, calc(100vh - 180px)))',
            overflow: 'auto',
            overscrollBehavior: 'contain',
            scrollbarGutter: 'stable',
          }}
          data-dc-row-viewer-scroll=""
        >
          <table className="dc-table" style={{ width: '100%', tableLayout: 'fixed' }} data-dc-row-viewer-table="">
            <colgroup>
              <col style={{ width: '24%' }} />
              <col style={{ width: '44%' }} />
              <col style={{ width: '32%' }} />
            </colgroup>
            <thead>
              <tr>
                <th className="dc-th">{t('字段名')}</th>
                <th className="dc-th">{t('值')}</th>
                <th className="dc-th">{t('描述')}</th>
              </tr>
            </thead>
            <tbody>
              {columns.map((column, index) => {
                const cell = row[index] ?? { kind: 'null' as const }
                const raw = displayValue(cell)
                const shown = clipText(raw, ROW_VIEW_VALUE_LIMIT)
                const truncated = truncatedNotice(cell)
                const description = columnDescription(column)
                return (
                  <tr key={`${String(column.ordinal)}-${column.name}-${String(index)}`} data-dc-row-viewer-field={column.name}>
                    <td className="dc-td dc-mono" style={{ ...wrapCell, fontWeight: 600 }}>
                      {column.name}
                    </td>
                    <td className={cx('dc-td dc-mono', cell.kind === 'null' && 'dc-muted')} style={wrapCell} data-dc-row-viewer-value="">
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{raw === '' ? "''" : shown.text}</span>
                        {truncated !== undefined && <span className="dc-warn">{truncated}</span>}
                        {shown.clipped && (
                          <span className="dc-muted">
                            {t('仅显示前 {shown} / {total} 字符；可双击原单元格打开值查看器。', { shown: Math.min(raw.length, ROW_VIEW_VALUE_LIMIT), total: raw.length })}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="dc-td" style={wrapCell}>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }} data-dc-row-viewer-description="">
                        {description.comment !== undefined && <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{description.comment}</span>}
                        <span className="dc-muted" style={{ overflowWrap: 'anywhere' }}>{description.facts.join(' · ')}</span>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button type="button" className="dc-btn" onClick={onClose} data-dc-row-viewer-close="">{t('关闭')}</button>
        </div>
      </div>
    </Modal>
  )
}
