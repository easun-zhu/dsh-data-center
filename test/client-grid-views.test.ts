/**
 * Frozen (pinned) result-grid columns: the layout of sticky offsets and the per-result view cache
 * that remembers the freeze boundary together with sort / filters / hidden columns / widths.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { computePinLayout, GridViewCache, ROW_NUMBER_WIDTH } from '../packages/data-center/src/client/workbench/grid-views.ts'

const view = (pinnedThrough?: string) => ({ sort: [], filters: [], hidden: [], widths: {}, ...(pinnedThrough === undefined ? {} : { pinnedThrough }) })

test('pin layout freezes the boundary and every visible column left of it behind the row-number column', () => {
  const columns = [{ name: 'id' }, { name: 'name' }, { name: 'amount' }, { name: 'note' }]
  const widthOf = (name: string): number => ({ id: 80, name: 200, amount: 120, note: 300 })[name]!
  assert.deepEqual(computePinLayout(columns, widthOf, undefined), { frozen: new Set(), leftOf: new Map(), boundary: undefined, width: 0 })
  const pin = computePinLayout(columns, widthOf, 'amount')
  assert.deepEqual([...pin.frozen], ['id', 'name', 'amount'], 'columns right of the boundary keep scrolling')
  assert.deepEqual([...pin.leftOf], [['id', ROW_NUMBER_WIDTH], ['name', ROW_NUMBER_WIDTH + 80], ['amount', ROW_NUMBER_WIDTH + 280]])
  assert.equal(pin.boundary, 'amount')
  assert.equal(pin.width, ROW_NUMBER_WIDTH + 400, 'the frozen width is what the keyboard focus has to scroll past')
})

test('pin layout follows hidden columns and lifts the freeze when the boundary itself is hidden', () => {
  const widthOf = (name: string): number => name.length * 10
  assert.equal(computePinLayout([{ name: 'id' }, { name: 'amount' }], widthOf, 'amount').leftOf.get('amount'), ROW_NUMBER_WIDTH + 20, 'a hidden column left of the boundary just closes the gap')
  assert.deepEqual(computePinLayout([{ name: 'id' }], widthOf, 'amount'), { frozen: new Set(), leftOf: new Map(), boundary: undefined, width: 0 })
})

test('grid view cache keeps the freeze boundary with the rest of the view and evicts the least recently used entry', () => {
  const cache = new GridViewCache(2)
  cache.set('a', view('amount'))
  cache.set('b', view())
  assert.equal(cache.get('a')?.pinnedThrough, 'amount')
  cache.set('c', view())
  assert.equal(cache.size, 2)
  assert.equal(cache.get('b'), undefined, 'reading a made b the least recently used entry')
  assert.equal(cache.get('a')?.pinnedThrough, 'amount')
  assert.equal(cache.retainOnly(['c']), 1)
  assert.equal(cache.get('a'), undefined)
})
