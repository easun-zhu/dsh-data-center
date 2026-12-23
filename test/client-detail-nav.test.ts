import test from 'node:test'
import assert from 'node:assert/strict'
import { detailNavLayoutKey, parseDetailNav, serializeDetailNav, type DetailNav } from '../packages/data-center/src/client/workbench/helpers.ts'

test('detail nav layout is keyed per connection and round-trips namespace, section, object and sub tab', () => {
  const nav: DetailNav = {
    namespace: 'sales', section: 'tables',
    object: { kind: 'table', name: 'orders', schema: 'sales' }, objectSection: 'indexes',
  }
  assert.equal(detailNavLayoutKey('conn-a'), 'detail.nav.conn-a')
  assert.notEqual(detailNavLayoutKey('conn-a'), detailNavLayoutKey('conn-b'))
  assert.equal(serializeDetailNav(nav), JSON.stringify(nav))
  assert.deepEqual(parseDetailNav(serializeDetailNav(nav)), nav)
})

test('detail nav parse keeps list sections, a nameless namespace and an object without a schema', () => {
  assert.deepEqual(parseDetailNav(JSON.stringify({ namespace: '', section: 'routines' })), { namespace: '', section: 'routines' })
  assert.deepEqual(parseDetailNav(JSON.stringify({ namespace: 'main', section: 'sessions', objectSection: 'data' })), { namespace: 'main', section: 'sessions', objectSection: 'data' })
  assert.deepEqual(parseDetailNav(JSON.stringify({ namespace: 'main', section: 'tables', object: { kind: 'view', name: 'active_users', schema: '' } })), { namespace: 'main', section: 'tables', object: { kind: 'view', name: 'active_users' } })
})

test('detail nav parse ignores missing, malformed or malformed-shape persisted values', () => {
  assert.equal(parseDetailNav(undefined), undefined)
  assert.equal(parseDetailNav(''), undefined)
  assert.equal(parseDetailNav('not json'), undefined)
  assert.equal(parseDetailNav('null'), undefined)
  assert.equal(parseDetailNav(JSON.stringify({ section: 'tables' })), undefined)
  assert.deepEqual(parseDetailNav(JSON.stringify({ namespace: 'main', section: 'bogus', object: { kind: 'table', name: '' }, objectSection: 4 })), { namespace: 'main', section: 'tables' })
})
