/**
 * Virtualised data grid (design §4 "虚拟滚动网格"). Rows have a fixed height and columns get a width
 * measured once from a sample of the result, so the layout does not jump while scrolling; only the
 * visible window plus an overscan is in the DOM, which keeps a 1000 × 50 result cheap to render and
 * leaves room for larger pages later. Cells are single-line with an ellipsis and carry their full text
 * in `title`; NULL renders dimmed. No dependencies: the window is computed from the scroll position.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { columnWidths, ROW_HEIGHT, visibleRange, type GridColumn } from './layout.ts'

const OVERSCAN = 8

export interface VirtualTableProps {
  readonly columns: readonly GridColumn[]
  readonly rows: readonly (readonly unknown[])[]
  readonly header: string
  /** The text of one cell as the grid shows it; width measurement and `title` use the same text. */
  readonly cellText: (cell: unknown) => string
  readonly isNull?: (cell: unknown) => boolean
}

const head = { position: 'sticky', top: 0, zIndex: 1, background: 'var(--dsw-alias-bg-base)', textAlign: 'left', padding: '0 10px', height: ROW_HEIGHT, borderBottom: '1px solid var(--dsw-alias-border-l3)', whiteSpace: 'nowrap', fontWeight: 600, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', boxSizing: 'border-box', overflow: 'hidden', textOverflow: 'ellipsis' } as const
const body = { padding: '0 10px', height: ROW_HEIGHT, borderBottom: '1px solid var(--dsw-alias-border-l1)', whiteSpace: 'pre', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', overflow: 'hidden', textOverflow: 'ellipsis', boxSizing: 'border-box' } as const

export function VirtualTable(props: VirtualTableProps): ReactNode {
  const { columns, rows, header, cellText, isNull = (cell) => cell === null } = props
  const container = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewport, setViewport] = useState(600)
  const widths = useMemo(() => columnWidths(columns, rows, cellText, header), [columns, rows, cellText, header])
  const total = rows.length

  useEffect(() => {
    const element = container.current
    if (element === undefined || element === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => { setViewport(element.clientHeight) })
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [])

  const [first, last] = visibleRange(scrollTop, viewport, total, OVERSCAN)
  const visible = rows.slice(first, last)
  const spacer = (rowCount: number): ReactNode => (rowCount <= 0 ? null : (
    <tr style={{ height: rowCount * ROW_HEIGHT }} aria-hidden="true"><td colSpan={columns.length + 1} style={{ padding: 0, border: 'none' }} /></tr>
  ))

  return (
    <div ref={container} onScroll={(event) => { setScrollTop(event.currentTarget.scrollTop) }} style={{ overflow: 'auto', flex: 1, minHeight: 0 }} data-dc-grid-virtual="">
      <table style={{ borderCollapse: 'separate', borderSpacing: 0, fontSize: 12, tableLayout: 'fixed', width: widths.reduce((sum, width) => sum + width, 0) }}>
        <colgroup>{widths.map((width, index) => <col key={index} style={{ width }} />)}</colgroup>
        <thead>
          <tr>
            <th style={{ ...head, color: 'var(--dsw-alias-label-tertiary)', fontWeight: 400 }}>{header}</th>
            {columns.map((column, index) => (
              <th key={`${column.name}-${index}`} style={head} title={column.type ?? column.name} data-dc-column={column.name}>
                {column.name}
                {column.type !== undefined && <span style={{ color: 'var(--dsw-alias-label-tertiary)', fontWeight: 400, marginLeft: 6 }}>{column.type}</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {spacer(first)}
          {visible.map((row, offset) => {
            const rowIndex = first + offset
            return (
              <tr key={rowIndex} data-dc-row={rowIndex}>
                <th style={{ ...head, position: 'static', color: 'var(--dsw-alias-label-tertiary)', fontWeight: 400 }}>{rowIndex + 1}</th>
                {row.map((cell, cellIndex) => {
                  const text = cellText(cell)
                  const null_ = isNull(cell)
                  return (
                    <td key={cellIndex} style={{ ...body, ...(null_ ? { color: 'var(--dsw-alias-label-tertiary)' } : {}) }} title={text} data-dc-null={null_ ? '' : undefined}>
                      {text}
                    </td>
                  )
                })}
              </tr>
            )
          })}
          {spacer(total - last)}
        </tbody>
      </table>
    </div>
  )
}
