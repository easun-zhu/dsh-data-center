/** Layout maths of the data grid, pure so it can be tested without a DOM. */

export const ROW_HEIGHT = 24
/** Monospace 12px: about 7.2px per character; padding and the type label need a little more. */
const CHAR_WIDTH = 7.4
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

/** The rows a window shows for a scroll position: overscan rows on both sides, never past the ends. */
export function visibleRange(scrollTop: number, viewportHeight: number, total: number, overscan = 8): readonly [first: number, last: number] {
  const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - overscan)
  const last = Math.min(total, Math.ceil((scrollTop + Math.max(0, viewportHeight)) / ROW_HEIGHT) + overscan)
  return [first, Math.max(first, last)]
}

/** Widths from the header and a sample of rows (head and tail), in characters converted to pixels. */
export function columnWidths(columns: readonly GridColumn[], rows: readonly (readonly unknown[])[], cellText: (cell: unknown) => string, header: string): number[] {
  const sample = rows.length <= SAMPLE_HEAD + SAMPLE_TAIL ? rows : [...rows.slice(0, SAMPLE_HEAD), ...rows.slice(rows.length - SAMPLE_TAIL)]
  const widths = columns.map((column, index) => {
    let longest = Math.max(column.name.length, Math.round((column.type?.length ?? 0) * 0.9))
    for (const row of sample) {
      const length = cellText(row[index]).length
      if (length > longest) longest = length
      if (longest >= LONGEST_COUNTED) break
    }
    return clamp(Math.ceil(longest * CHAR_WIDTH) + 22, MIN_COLUMN_WIDTH, MAX_COLUMN_WIDTH)
  })
  const rowNumber = clamp(Math.ceil(header.length * CHAR_WIDTH) + 16, 36, 80)
  return [rowNumber, ...widths]
}
