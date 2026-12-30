import test from 'node:test'
import assert from 'node:assert/strict'
import {
  moveConnectionByOffset, moveConnectionOrder, orderConnections, parseConnectionOrder, serializeConnectionOrder,
} from '../packages/data-center/src/client/workbench/connection-order.ts'

interface Item { readonly id: string; readonly name: string }
const items: readonly Item[] = [
  { id: 'alpha', name: 'Alpha' },
  { id: 'beta', name: 'Beta' },
  { id: 'gamma', name: 'Gamma' },
]

test('connection order parser tolerates missing or malformed layout values and drops invalid entries', () => {
  assert.deepEqual(parseConnectionOrder(undefined), [])
  assert.deepEqual(parseConnectionOrder(''), [])
  assert.deepEqual(parseConnectionOrder('not-json'), [])
  assert.deepEqual(parseConnectionOrder('{"id":"alpha"}'), [])
  assert.deepEqual(parseConnectionOrder('["gamma", 3, "", "alpha", "gamma", null]'), ['gamma', 'alpha'])
})

test('saved connection order wins, removed ids are ignored and new connections append in Host order', () => {
  const raw = serializeConnectionOrder(['gamma', 'deleted', 'alpha'])
  assert.equal(raw, '["gamma","deleted","alpha"]')
  assert.deepEqual(orderConnections(items, raw).map((item) => item.id), ['gamma', 'alpha', 'beta'])
  assert.equal(orderConnections(items, undefined), items, 'no saved order keeps the original array')
  assert.equal(orderConnections(items, '["alpha","beta","gamma"]'), items, 'a no-op stored order keeps identity')
})

test('drag placement moves relative to the target and adjacent repeated placements are stable', () => {
  const ids = ['alpha', 'beta', 'gamma', 'delta']
  assert.deepEqual(moveConnectionOrder(ids, 'alpha', 'gamma', true), ['beta', 'gamma', 'alpha', 'delta'])
  assert.deepEqual(moveConnectionOrder(ids, 'gamma', 'alpha', false), ['gamma', 'alpha', 'beta', 'delta'])
  assert.equal(moveConnectionOrder(ids, 'alpha', 'alpha', true), ids)
  assert.equal(moveConnectionOrder(ids, 'missing', 'alpha', true), ids)
  assert.equal(moveConnectionOrder(ids, 'alpha', 'missing', true), ids)
  assert.equal(moveConnectionOrder(ids, 'beta', 'alpha', true), ids, 'already directly below the target')
  assert.equal(moveConnectionOrder(ids, 'alpha', 'beta', false), ids, 'already directly above the target')
})

test('keyboard offset moves one full-list slot and stays put at the edges', () => {
  const ids = ['alpha', 'beta', 'gamma']
  assert.deepEqual(moveConnectionByOffset(ids, 'beta', -1), ['beta', 'alpha', 'gamma'])
  assert.deepEqual(moveConnectionByOffset(ids, 'beta', 1), ['alpha', 'gamma', 'beta'])
  assert.equal(moveConnectionByOffset(ids, 'alpha', -1), ids)
  assert.equal(moveConnectionByOffset(ids, 'gamma', 1), ids)
  assert.equal(moveConnectionByOffset(ids, 'missing', 1), ids)
})
