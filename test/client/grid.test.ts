/** Grid layout maths (pure): column widths from a sample, and the visible window for a scroll position. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { columnWidths, DEFAULT_GRID_FONT_SIZE, rowHeightOf, visibleRange } from '../../src/client/grid/layout.ts'

const ROW_HEIGHT = rowHeightOf(DEFAULT_GRID_FONT_SIZE)

test('grid: column widths follow the longest sampled cell, stay within bounds, and never count past the ellipsis', () => {
  const text = (cell: unknown): string => (cell === null ? 'NULL' : String(cell))
  const rows = [
    ['id', 'x'],
    ['a-very-long-value-'.repeat(6), 7],
    ...Array.from({ length: 400 }, (_, index) => [`r${index}`, index] as const),
  ]
  const widths = columnWidths([{ name: 'id', type: 'INT' }, { name: 'v' }], rows, text, '#')
  assert.equal(widths.length, 3)
  assert.equal(widths[0], Math.min(80, Math.max(36, Math.ceil('#'.length * 7.4) + 16)))
  assert.equal(widths[1], 480, 'a long cell is capped and the rest is an ellipsis')
  assert.ok(widths[2]! >= 56, 'a short column still gets the minimum width')
  assert.deepEqual(columnWidths([{ name: 'q' }], [], text, 'row'), [Math.ceil('row'.length * 7.4) + 16, Math.max(56, Math.ceil(1 * 7.4) + 22)])
})

test('grid: the visible window covers the viewport plus overscan and is clamped to the result', () => {
  assert.deepEqual(visibleRange(0, 600, 1000), [0, 33], '25 rows fill 600px, 8 more overscan below')
  assert.deepEqual(visibleRange(ROW_HEIGHT * 500, 600, 1000), [492, 533])
  assert.deepEqual(visibleRange(ROW_HEIGHT * 990, 600, 1000), [982, 1000], 'near the end the window stops at the last row')
  assert.deepEqual(visibleRange(0, 600, 3), [0, 3])
  assert.deepEqual(visibleRange(0, 0, 10), [0, 8], 'an unmeasured viewport still shows the first rows')
})

test('grid: the row height and the column widths follow the measured font size (DSH Ctrl + / −)', () => {
  assert.equal(rowHeightOf(12), 24, 'the default grid size keeps the M1–M3 row height')
  assert.equal(rowHeightOf(15), 27)
  // Terminal size 16 → cells 15 px, rows 27 px: the window is computed with that height, not the default 24.
  assert.deepEqual(visibleRange(rowHeightOf(15) * 500, 600, 1000, 8, rowHeightOf(15)), [492, 531])
  assert.deepEqual(visibleRange(rowHeightOf(15) * 500, 600, 1000), [554, 596], 'without the height the maths assumes 24 px rows: the window would start 62 rows late')
  const text = (cell: unknown): string => (cell === null ? 'NULL' : String(cell))
  const cell = ['x'.repeat(40)]
  const small = columnWidths([{ name: 'id', type: 'INT' }], [cell], text, '#', 12)
  const large = columnWidths([{ name: 'id', type: 'INT' }], [cell], text, '#', 16)
  assert.equal(small[0], 36)
  assert.ok(large[1]! > small[1]!, `a 40-character cell is wider at 16 px (${large[1]}) than at 12 px (${small[1]})`)
  assert.ok(Math.abs(large[1]! / small[1]! - 16 / 12) < 0.05, 'the width scales with the font size')
})
