/** Grid layout maths (pure): column widths from a sample, and the visible window for a scroll position. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { columnWidths, ROW_HEIGHT, visibleRange } from '../../src/client/grid/layout.ts'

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
