/** Layout maths of the data grid, pure so it can be tested without a DOM. */

/** Grid cells render one step under the terminal size (styles.css `.dc-grid-table`): 13 px default → 12 px. */
export const DEFAULT_GRID_FONT_SIZE = 12
/** Monospace at 12 px is about 7.4 px per character; the ratio (0.617 em) holds at every size. */
const EM_PER_CHAR = 7.4 / 12
const MIN_COLUMN_WIDTH = 56
const MAX_COLUMN_WIDTH = 480
const SAMPLE_HEAD = 200
const SAMPLE_TAIL = 50
/** Cells beyond this many characters get an ellipsis (full text stays in `title`), so widths stop growing here. */
const LONGEST_COUNTED = 64

export interface GridColumn {
  readonly name: string
  /** Shown next to the name in the header (driver type). */
  readonly type?: string
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/** Row height for a cell font size in px: the size plus 12 (12 → 24, the fixed height of M1–M3; styles.css writes the same calc). */
export function rowHeightOf(fontSizePx: number): number {
  return fontSizePx + 12
}

/** The rows a window shows for a scroll position: overscan rows on both sides, never past the ends. */
export function visibleRange(scrollTop: number, viewportHeight: number, total: number, overscan = 8, rowHeight = rowHeightOf(DEFAULT_GRID_FONT_SIZE)): readonly [first: number, last: number] {
  const first = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan)
  const last = Math.min(total, Math.ceil((scrollTop + Math.max(0, viewportHeight)) / rowHeight) + overscan)
  return [first, Math.max(first, last)]
}

/** Widths from the header and a sample of rows (head and tail), in characters converted to pixels at the grid font size. */
export function columnWidths(columns: readonly GridColumn[], rows: readonly (readonly unknown[])[], cellText: (cell: unknown) => string, header: string, fontSizePx = DEFAULT_GRID_FONT_SIZE): number[] {
  const charWidth = fontSizePx * EM_PER_CHAR
  const sample = rows.length <= SAMPLE_HEAD + SAMPLE_TAIL ? rows : [...rows.slice(0, SAMPLE_HEAD), ...rows.slice(rows.length - SAMPLE_TAIL)]
  const widths = columns.map((column, index) => {
    let longest = Math.max(column.name.length, Math.round((column.type?.length ?? 0) * 0.9))
    for (const row of sample) {
      const length = cellText(row[index]).length
      if (length > longest) longest = length
      if (longest >= LONGEST_COUNTED) break
    }
    return clamp(Math.ceil(longest * charWidth) + 22, MIN_COLUMN_WIDTH, MAX_COLUMN_WIDTH)
  })
  const rowNumber = clamp(Math.ceil(header.length * charWidth) + 16, 36, 80)
  return [rowNumber, ...widths]
}
