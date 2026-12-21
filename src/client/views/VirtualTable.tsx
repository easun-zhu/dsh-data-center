/**
 * Virtualised data grid (design §4 "虚拟滚动网格"). Rows have a fixed height and columns get a width
 * measured once from a sample of the result, so the layout does not jump while scrolling; only the
 * visible window plus an overscan is in the DOM, which keeps a 1000 × 50 result cheap to render and
 * leaves room for larger pages later. Cells are single-line with an ellipsis and carry their full text
 * in `title`; NULL renders dimmed. No dependencies: the window is computed from the scroll position.
 *
 * The font follows DSH's terminal size (M4 round 1, D24): a zero-size probe (`.dc-grid-font-probe`, 1em
 * tall) is read through ResizeObserver, and the row height, the visible window and the column widths all
 * derive from that one number, so Ctrl + / − in Desktop never leaves the spacers and the rows out of step.
 *
 * The view (M4 round 3, D25) is the caller's: rows arrive already filtered and sorted with their own row
 * numbers, headers show the sort arrows and take clicks, a handle on each header's right edge resizes the
 * column (double-click restores the measured width), and the caller supplies the context-menu triggers.
 *
 * Keyboard (M4 round 9, D34): `role="grid"` with one roving tab stop — the focused cell. Arrow keys move it
 * (PageUp / PageDown by a window), Home / End go to the row's first / last cell, Ctrl+Home / Ctrl+End to the
 * grid's corners, Enter opens the value viewer when the caller offers one, Ctrl+C copies the focused cell.
 * A stop outside the rendered window is reached by scrolling it into the window first.
 */
import { useEffect, useMemo, useRef, useState, type HTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from 'react'
import { columnWidths, DEFAULT_GRID_FONT_SIZE, rowHeightOf, visibleRange, type GridColumn } from '../grid/index.ts'
import { gridFocusStep, type GridFocus } from './keyboard.ts'
import type { SortDirection, SortKey } from '../grid/index.ts'

const OVERSCAN = 8

export interface VirtualTableProps {
  readonly columns: readonly GridColumn[]
  readonly rows: readonly (readonly unknown[])[]
  readonly header: string
  /** The text of one cell as the grid shows it; width measurement and `title` use the same text. */
  readonly cellText: (cell: unknown) => string
  readonly isNull?: (cell: unknown) => boolean
  /** The numbers the row column shows (the tab's own indexes after a sort); `index + 1` when absent. */
  readonly rowNumbers?: readonly number[]
  /** The view's sort keys: arrows, ranks and `aria-sort` on the headers. */
  readonly sort?: readonly SortKey[]
  /** Header click; `additive` is Shift-click (append to the current keys instead of replacing them). */
  readonly onSort?: (column: string, additive: boolean) => void
  /** User widths in px per column; the measured widths fill the rest. `null` restores the measured width. */
  readonly widths?: Readonly<Record<string, number>>
  readonly onResize?: (column: string, width: number | null) => void
  /** Extra props for a column header (the context-menu trigger). */
  readonly headerProps?: (column: GridColumn) => HTMLAttributes<HTMLElement>
  /** Extra props for a row (the context-menu trigger), keyed by the number the row column shows. */
  readonly rowProps?: (rowNumber: number) => HTMLAttributes<HTMLElement>
  /** Appended to every header's tooltip: how to sort, resize and fit. */
  readonly headerHint?: string
  /** The grid's accessible name ("结果", "表数据"); without it the first header cell names it. */
  readonly label?: string
  /** Enter on the focused cell (the value viewer, M4 round 7); `rowIndex` is the index into `rows`. */
  readonly onViewValue?: (rowIndex: number, columnIndex: number) => void
  /** Ctrl+C on the focused cell; the default writes the cell text to the clipboard. */
  readonly onCopyCell?: (text: string) => void
  /** Double-click on a data cell (the value viewer, M4 round 7); colIndex indexes columns. */
  readonly onCellDoubleClick?: (rowIndex: number, colIndex: number) => void
  /** Extra props for a data cell (its own context-menu trigger, M4 round 7). */
  readonly cellProps?: (rowIndex: number, colIndex: number, column: GridColumn) => HTMLAttributes<HTMLElement>
  /** The viewport came within one screen of the last row (M4 round 14): the grid asks for the next batch. */
  readonly onEndReached?: () => void
  /** A row under the data — the 续取 affordance with the row count; absent, nothing. */
  readonly footer?: ReactNode
}

/** The rendered cell font size in px (the probe is 1em tall); 12 until measured, the default the maths assumes. */
function useGridFontSize(): { readonly size: number; readonly probe: RefObject<HTMLSpanElement | null> } {
  const probe = useRef<HTMLSpanElement>(null)
  const [size, setSize] = useState(DEFAULT_GRID_FONT_SIZE)
  useEffect(() => {
    const element = probe.current
    if (element === undefined || element === null) return
    const read = (): void => { const px = element.getBoundingClientRect().height; if (px > 0) setSize(px) }
    read()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(read)
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [])
  return { size, probe }
}

const ARIA_SORT: Record<SortDirection | 'none', 'ascending' | 'descending' | 'none'> = { asc: 'ascending', desc: 'descending', none: 'none' }

export function VirtualTable(props: VirtualTableProps): ReactNode {
  const { columns, rows, header, cellText, isNull = (cell) => cell === null, rowNumbers, sort = [], onSort, widths: userWidths, onResize, headerProps, rowProps, headerHint, label, onViewValue, onCopyCell, onCellDoubleClick, cellProps, onEndReached, footer } = props
  const container = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewport, setViewport] = useState(600)
  const { size: fontSize, probe } = useGridFontSize()
  const rowHeight = rowHeightOf(fontSize)
  const measured = useMemo(() => columnWidths(columns, rows, cellText, header, fontSize), [columns, rows, cellText, header, fontSize])
  const widths = useMemo(() => [measured[0]!, ...columns.map((column, index) => userWidths?.[column.name] ?? measured[index + 1]!)], [measured, columns, userWidths])
  const total = rows.length
  /** A drag that moved swallows the click the mouse-up would otherwise deliver to the header (no sort toggle). */
  const swallowedClick = useRef(false)
  /** The roving tab stop (M4 round 9): the focused cell, the first row's header until the user moves. */
  const [focus, setFocus] = useState<GridFocus>({ row: 0, col: 0 })
  /** A stop the user moved to outside the rendered window: scrolled into view here, focused after render. */
  const pendingFocus = useRef<GridFocus | null>(null)

  useEffect(() => {
    const element = container.current
    if (element === undefined || element === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => { setViewport(element.clientHeight) })
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [])

  // Keep the stop inside a shrunken result (a filter, a re-run) and focus a stop that just scrolled into view.
  useEffect(() => {
    if (total === 0 || columns.length === 0) return
    if (focus.row >= total || focus.col >= columns.length) setFocus({ row: Math.min(focus.row, total - 1), col: Math.min(focus.col, columns.length - 1) })
  }, [total, columns.length, focus])
  useEffect(() => {
    const target = pendingFocus.current
    if (target === null) return
    const element = container.current?.querySelector(`[data-dc-row-index="${target.row}"] > [data-dc-col-index="${target.col}"]`) as HTMLElement | null
    if (element === null) return
    pendingFocus.current = null
    element.focus({ preventScroll: true })
  })

  const [first, last] = visibleRange(scrollTop, viewport, total, OVERSCAN, rowHeight)
  const visible = rows.slice(first, last)
  const spacer = (rowCount: number): ReactNode => (rowCount <= 0 ? null : (
    <tr style={{ height: rowCount * rowHeight }} aria-hidden="true"><td colSpan={columns.length + 1} style={{ padding: 0, border: 'none' }} /></tr>
  ))

  /** Brings `row` into the rendered window (and the viewport) when a roaming key moved past it. */
  const reveal = (row: number): void => {
    const element = container.current
    if (element === null) return
    const top = row * rowHeight
    const bottom = top + rowHeight
    if (top < element.scrollTop) element.scrollTop = top
    else if (bottom > element.scrollTop + element.clientHeight) element.scrollTop = bottom - element.clientHeight
  }

  const tableKeyDown = (event: ReactKeyboardEvent<HTMLTableElement>): void => {
    if (event.nativeEvent.isComposing || total === 0 || columns.length === 0) return
    const target = event.target as HTMLElement
    const cell = target.closest<HTMLElement>('[data-dc-col-index]')
    if (cell === null) return
    const rowNumber = Number(cell.parentElement?.getAttribute('data-dc-row-index'))
    if (!Number.isInteger(rowNumber)) return
    const current: GridFocus = { row: rowNumber, col: Number(cell.getAttribute('data-dc-col-index')) }
    if (event.key === 'c' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      const value = rows[current.row]?.[current.col - 1]
      if (value === undefined) return
      event.preventDefault()
      if (onCopyCell !== undefined) onCopyCell(cellText(value))
      else void navigator.clipboard?.writeText(cellText(value)).catch(() => undefined)
      return
    }
    if (event.key === 'Enter' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      if (onViewValue === undefined || current.col === 0) return
      event.preventDefault()
      onViewValue(current.row, current.col - 1)
      return
    }
    const next = gridFocusStep(event.key, current, total, columns.length + 1, Math.max(1, Math.floor(viewport / rowHeight) - 1), event)
    if (next === null) return
    event.preventDefault()
    setFocus(next)
    // The stop is focused where it already renders; one past the rendered window waits for the scroll.
    const rendered = next.row >= first && next.row < last
    reveal(next.row)
    if (rendered) (container.current?.querySelector(`[data-dc-row-index="${next.row}"] > [data-dc-col-index="${next.col}"]`) as HTMLElement | null)?.focus({ preventScroll: true })
    else pendingFocus.current = next
  }

  const startResize = (event: ReactMouseEvent<HTMLElement>, column: string, startWidth: number): void => {
    if (onResize === undefined) return
    event.preventDefault()
    event.stopPropagation()
    const startX = event.clientX
    let moved = false
    const move = (e: MouseEvent): void => {
      const delta = e.clientX - startX
      if (!moved && Math.abs(delta) < 3) return
      moved = true
      onResize(column, startWidth + delta)
    }
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      if (moved) swallowedClick.current = true
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const clickHeader = (event: ReactMouseEvent<HTMLElement>, column: string): void => {
    if (swallowedClick.current) { swallowedClick.current = false; return }
    onSort?.(column, event.shiftKey)
  }

  return (
    <div ref={container} onScroll={(event) => {
      const element = event.currentTarget
      setScrollTop(element.scrollTop)
      if (onEndReached !== undefined && element.scrollTop + element.clientHeight >= element.scrollHeight - element.clientHeight) onEndReached()
    }} style={{ overflow: 'auto', flex: 1, minHeight: 0 }} data-dc-grid-virtual="">
      <span ref={probe} className="dc-grid-font-probe" aria-hidden="true" />
      <table className="dc-grid-table" role="grid" aria-rowcount={total + 1} aria-colcount={columns.length + 1} aria-label={label ?? header}
        onKeyDown={tableKeyDown} style={{ width: widths.reduce((sum, width) => sum + width, 0) }}>
        <colgroup>{widths.map((width, index) => <col key={index} style={{ width }} />)}</colgroup>
        <thead>
          <tr role="row" aria-rowindex={1}>
            <th className="dc-grid-th dc-grid-muted" role="columnheader" aria-colindex={1} scope="col">{header}</th>
            {columns.map((column, index) => {
              const position = sort.findIndex((key) => key.column === column.name)
              const direction: SortDirection | 'none' = position >= 0 ? sort[position]!.direction : 'none'
              return (
                <th key={`${column.name}-${index}`} className="dc-grid-th" role="columnheader" aria-colindex={index + 2} scope="col" title={headerHint === undefined ? column.type ?? column.name : `${column.type ?? column.name}\n${headerHint}`} data-dc-column={column.name}
                  aria-sort={ARIA_SORT[direction]} data-dc-sort={direction} data-dc-sort-rank={position >= 1 ? position + 1 : undefined}
                  onClick={(event) => { clickHeader(event, column.name) }} {...headerProps?.(column)}>
                  <span className="dc-grid-sort" aria-hidden="true">{direction === 'asc' ? '▲' : direction === 'desc' ? '▼' : ''}{position >= 1 ? position + 1 : ''}</span>
                  {column.name}
                  {column.type !== undefined && <span className="dc-grid-muted" style={{ marginLeft: 6 }}>{column.type}</span>}
                  {onResize !== undefined && (
                    <span className="dc-grid-resizer" title="" aria-hidden="true" data-dc-resizer={column.name}
                      onMouseDown={(event) => { startResize(event, column.name, widths[index + 1]!) }} onDoubleClick={() => { onResize(column.name, null) }} />
                  )}
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody>
          {spacer(first)}
          {visible.map((row, offset) => {
            const rowIndex = first + offset
            const rowNumber = rowNumbers?.[rowIndex] ?? rowIndex
            return (
              <tr key={rowIndex} role="row" aria-rowindex={rowIndex + 2} data-dc-row-index={rowIndex} data-dc-row={rowNumber} {...rowProps?.(rowNumber)}>
                <th className="dc-grid-th dc-grid-muted" role="rowheader" aria-colindex={1} scope="row" data-dc-col-index={0}
                  tabIndex={focus.row === rowIndex && focus.col === 0 ? 0 : -1} style={{ position: 'static' }}
                  onFocus={() => { setFocus({ row: rowIndex, col: 0 }) }}>{rowNumber + 1}</th>
                {row.map((cell, cellIndex) => {
                  const text = cellText(cell)
                  const null_ = isNull(cell)
                  const col = cellIndex + 1
                  return (
                    <td key={cellIndex} className="dc-grid-td" role="gridcell" aria-colindex={col + 1} tabIndex={focus.row === rowIndex && focus.col === col ? 0 : -1}
                      data-dc-col-index={col} title={text} data-dc-null={null_ ? '' : undefined}
                      onDoubleClick={() => { onCellDoubleClick?.(rowIndex, cellIndex) }} {...cellProps?.(rowIndex, cellIndex, columns[cellIndex]!)}
                      onFocus={() => { setFocus({ row: rowIndex, col }) }}>
                      {text}
                    </td>
                  )
                })}
              </tr>
            )
          })}
          {spacer(total - last)}
          {footer !== undefined && <tr className="dc-grid-footer" data-dc-grid-footer=""><td colSpan={columns.length + 1} style={{ padding: 0 }}>{footer}</td></tr>}
        </tbody>
      </table>
    </div>
  )
}
