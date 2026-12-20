/** Grid view (M4 round 3, D25): sorting, filtering, hidden columns and widths over fetched rows — pure functions. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { toTsv } from '../../src/client/exporters/index.ts'
import {
  applyView, compareCells, directionOf, EMPTY_VIEW, isCustomized, isNullish, isNumericColumn, matchesFilter, removeFilter, setFilter, setHidden, setSort, setWidth, sortRank, toggleSort,
  type FilterOperator, type GridView, type SortDirection,
} from '../../src/client/grid/index.ts'
import type { ResultColumn, ResultRow } from '../../src/shared/index.ts'

const COLUMNS: readonly ResultColumn[] = [
  { name: 'id', type: 'INT' },
  { name: 'amount', type: 'DECIMAL(10,2)' },
  { name: 'name', type: 'VARCHAR(50)' },
]
const ROWS: readonly ResultRow[] = [
  [3, '10.5', 'Charlie'],
  [1, null, 'alpha'],
  [2, '9', 'Bravo'],
  [5, 'abc', 'File10'],
  [4, '100', 'file2'],
]

test('grid view: without a view every row and column is shown in the server\'s order', () => {
  const applied = applyView(COLUMNS, ROWS, EMPTY_VIEW)
  assert.deepEqual(applied.indexes, [0, 1, 2, 3, 4])
  assert.deepEqual(applied.columnIndexes, [0, 1, 2])
  assert.equal(applied.rows[3], ROWS[3], 'rows are the tab\'s own objects')
  assert.equal(isCustomized(EMPTY_VIEW), false)
})

test('grid view: numeric columns compare by value with NULL last in both directions, and the sort is stable', () => {
  assert.equal(isNumericColumn(COLUMNS[1]!), true)
  assert.equal(isNumericColumn(COLUMNS[2]!), false)
  const asc = applyView(COLUMNS, ROWS, { ...EMPTY_VIEW, sort: [{ column: 'amount', direction: 'asc' }] })
  // 9 < 10.5 < 100, then the two NULLs (NaN text counts as NULL) in their original order.
  assert.deepEqual(asc.indexes, [2, 0, 4, 1, 3])
  const desc = applyView(COLUMNS, ROWS, { ...EMPTY_VIEW, sort: [{ column: 'amount', direction: 'desc' }] })
  assert.deepEqual(desc.indexes, [4, 0, 2, 1, 3], 'descending keeps NULL last')
  assert.equal(isNullish('abc', true), true)
  assert.equal(isNullish('abc', false), false)
  assert.ok(compareCells(2, 10, true) < 0)
  assert.ok(compareCells(10, 2, true) > 0)
  assert.equal(compareCells('B', 'a', false), 1, 'text is case-insensitive')
  assert.equal(compareCells('file2', 'file10', false), -1, 'numbers inside text compare naturally')
})

test('grid view: header clicks cycle asc 鈫?desc 鈫?none, Shift adds a key, later keys break ties and show a rank', () => {
  let view: GridView = EMPTY_VIEW
  view = toggleSort(view, 'name', false)
  assert.deepEqual(view.sort, [{ column: 'name', direction: 'asc' }])
  view = toggleSort(view, 'name', false)
  assert.equal(directionOf(view, 'name'), 'desc')
  view = toggleSort(view, 'id', true)
  assert.deepEqual(view.sort, [{ column: 'name', direction: 'desc' }, { column: 'id', direction: 'asc' }], 'Shift keeps the other keys')
  view = toggleSort(view, 'id', true)
  view = toggleSort(view, 'id', true)
  assert.deepEqual(view.sort, [{ column: 'name', direction: 'desc' }], 'a third click removes the key')
  assert.equal(sortRank(view, 'name'), 1)
  assert.equal(sortRank(view, 'id'), 0)
  view = toggleSort(view, 'id', false)
  assert.deepEqual(view.sort, [{ column: 'id', direction: 'asc' }], 'a plain click replaces the keys')
  view = setSort(EMPTY_VIEW, 'amount', 'desc')
  view = setSort(view, 'id', 'asc')
  assert.deepEqual(view.sort, [{ column: 'amount', direction: 'desc' }, { column: 'id', direction: 'asc' }])
  const both = applyView(COLUMNS, ROWS, view)
  assert.deepEqual(both.indexes, [4, 0, 2, 1, 3], 'amount descending puts the two NULL rows last, and id breaks their tie (1 before 5)')
  const tie = applyView(COLUMNS, [ ['x', 1], ['y', 1], ['z', 1] ], { ...EMPTY_VIEW, sort: [{ column: 'id', direction: 'desc' }] })
  assert.deepEqual(tie.indexes, [0, 1, 2], 'equal keys keep the original order (stable)')
  assert.equal(isCustomized(view), true)
})

test('grid view: every filter operator, NULL matching only "is empty", AND across rules, one comparison per cell', () => {
  type Cell = ResultRow[number]
  const cases: readonly [FilterOperator, string, Cell, boolean][] = [
    ['contains', 'AR', 'Charlie', true], ['notContains', 'ar', 'Charlie', false], ['equals', 'charlie', 'Charlie', true], ['notEquals', 'x', 'Charlie', true],
    ['startsWith', 'ch', 'Charlie', true], ['endsWith', 'IE', 'Charlie', true], ['isEmpty', '', '', true], ['notEmpty', '', '', false],
    ['eq', '9', '9', true], ['ne', '9', '10', true], ['lt', '10', '9.5', true], ['le', '10', '10', true], ['gt', '10', '10.5', true], ['ge', '10', '10', true],
    ['eq', '10', 'abc', false], ['contains', 'a', null, false], ['eq', '10', null, false], ['notEmpty', '', null, false],
  ]
  for (const [op, value, cell, expected] of cases) assert.equal(matchesFilter(cell, { column: 'amount', op, value }), expected, `${op} ${value} ${String(cell)}`)
  assert.equal(matchesFilter(null, { column: 'amount', op: 'isEmpty', value: '' }), true, 'NULL is empty')
  let view = setFilter(EMPTY_VIEW, { column: 'name', op: 'contains', value: 'a' })
  view = setFilter(view, { column: 'amount', op: 'notEmpty', value: '' })
  const applied = applyView(COLUMNS, ROWS, view)
  assert.deepEqual(applied.indexes, [0, 2], 'Charlie and Bravo have an "a" and a non-empty amount; file2 has no "a"')
  view = setFilter(view, { column: 'name', op: 'equals', value: 'alpha' })
  assert.deepEqual(view.filters.map((rule) => rule.op), ['notEmpty', 'equals'], 'a second rule on a column replaces the first')
  view = removeFilter(view, 'amount')
  assert.deepEqual(applyView(COLUMNS, ROWS, view).indexes, [1])
  const unknown = applyView(COLUMNS, ROWS, { ...EMPTY_VIEW, filters: [{ column: 'gone', op: 'contains', value: 'x' }] })
  assert.deepEqual(unknown.indexes, [], 'a filter on a missing column matches nothing')
  // Operation count instead of a wall clock: one rule compares each cell of its column exactly once.
  let comparisons = 0
  const counted = Array.from({ length: 1000 }, (_, index) => [{ toString: () => { comparisons++; return `row${index}` } }, index, 'x'])
  const filtered = applyView(COLUMNS, counted as unknown as ResultRow[], { ...EMPTY_VIEW, filters: [{ column: 'id', op: 'contains', value: 'row1' }] })
  assert.equal(comparisons, 1000, 'each cell is touched once')
  assert.ok(filtered.indexes.length > 0)
})

test('grid view: hidden columns leave the rows alone and keep the sort / filters on them', () => {
  let view = setHidden(EMPTY_VIEW, 'amount', true)
  view = setHidden(view, 'name', true)
  view = { ...view, sort: [{ column: 'name', direction: 'desc' }], filters: [{ column: 'amount', op: 'notEmpty', value: '' }] }
  const applied = applyView(COLUMNS, ROWS, view)
  assert.deepEqual(applied.columns.map((column) => column.name), ['id'])
  assert.deepEqual(applied.columnIndexes, [0])
  assert.deepEqual(applied.indexes, [3, 4, 0, 2], 'sorted by the hidden name (File10 after file2 in descending natural order), filtered by the hidden amount (the NULL row is out)')
  view = setHidden(view, 'amount', false)
  assert.deepEqual(view.hidden, ['name'])
})

test('grid view: widths are clamped and a null width restores the measured one', () => {
  const view = setWidth(setWidth(EMPTY_VIEW, 'id', 5000), 'name', 3)
  assert.deepEqual(view.widths, { id: 960, name: 56 })
  assert.deepEqual(setWidth(view, 'id', null).widths, { name: 56 })
  assert.deepEqual(view.widths, { id: 960, name: 56 }, 'views are immutable snapshots')
  assert.equal(isCustomized(setWidth(EMPTY_VIEW, 'id', 100)), false, 'a width alone does not change what an export writes')
})

test('grid view: TSV for the clipboard keeps the block rectangular', () => {
  const text = toTsv([{ name: 'a\tb', type: 'INT' }, { name: 'c', type: 'TEXT' }], [[1, 'x\ny'], [null, 'z']])
  assert.equal(text, 'a b\tc\n1\tx y\n\tz\n')
})
