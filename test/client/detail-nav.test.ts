/**
 * The detail navigation store (review P1-2): where each connection's detail was left is store state, so
 * the tab switch that unmounts the detail cannot lose it. The invariants live in the store and are pinned
 * here — a 库 pick closes whatever was open and takes the table filter with it, a target lands 「←」 on its
 * own list, a table opened from the list starts on its default section, a search hit lands exactly where
 * it points, and only a deleted connection's position is dropped.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createDetailNavStore, EMPTY_NAV } from '../../src/client/stores/index.ts'

const table = (name: string, schema?: string) => ({ kind: 'table' as const, name, ...(schema === undefined ? {} : { schema }) })
const routine = (name: string) => ({ kind: 'routine' as const, name, routineKind: 'procedure' as const })

test('detail nav: a connection without an entry reads as the default and stays unwritten until it is navigated', () => {
  const store = createDetailNavStore()
  assert.equal(store.getSnapshot().c1, undefined)
  store.closeTarget('c1')
  store.setTableFilter('c1', '')
  assert.equal(store.getSnapshot().c1, undefined, 'a change that changes nothing writes nothing')
  store.setSection('c1', 'sessions')
  assert.deepEqual(store.getSnapshot().c1, { ...EMPTY_NAV, section: 'sessions' })
})

test('detail nav: picking a 库 closes the open detail and takes the table filter with it', () => {
  const store = createDetailNavStore()
  store.pickDatabase('c1', 'app')
  store.setTableFilter('c1', 'ord')
  store.openTable('c1', table('orders'))
  store.setTableSection('c1', 'indexes')
  assert.deepEqual(store.getSnapshot().c1, { database: 'app', section: 'tables', target: table('orders'), tableSection: 'indexes', tableFilter: 'ord' })
  store.pickDatabase('c1', 'other')
  assert.deepEqual(store.getSnapshot().c1, { ...EMPTY_NAV, database: 'other' }, 'the new 库\'s table list: nothing open, no filter')
  store.setTableFilter('c1', 'x')
  store.pickDatabase('c1', 'other')
  assert.equal(store.getSnapshot().c1?.tableFilter, 'x', 'picking the same 库 again keeps its filter')
})

test('detail nav: a target replaces the lists and 「←」 lands on the list it came from', () => {
  const store = createDetailNavStore()
  store.pickDatabase('c1', 'app')
  store.setSection('c1', 'routines')
  store.openRoutine('c1', routine('calc'))
  assert.deepEqual(store.getSnapshot().c1, { database: 'app', section: 'routines', target: routine('calc'), tableSection: undefined, tableFilter: '' })
  store.closeTarget('c1')
  assert.equal(store.getSnapshot().c1?.section, 'routines')
  store.openTable('c1', table('orders', 'sales'))
  assert.deepEqual(store.getSnapshot().c1, { database: 'app', section: 'tables', target: { kind: 'table', name: 'orders', schema: 'sales' }, tableSection: undefined, tableFilter: '' })
  store.setTableSection('c1', 'ddl')
  store.openTable('c1', table('items'))
  assert.equal(store.getSnapshot().c1?.tableSection, undefined, 'a table opened from the list starts on its default section, whatever the previous one showed')
  assert.deepEqual(store.getSnapshot().c1?.target, table('items'), 'one target at a time: the new table replaces the old one')
  store.closeTarget('c1')
  assert.equal(store.getSnapshot().c1?.target, null)
  assert.equal(store.getSnapshot().c1?.section, 'tables')
})

test('detail nav: a search hit lands exactly where it points, whether or not the tab is mounted', () => {
  const store = createDetailNavStore()
  store.pickDatabase('c1', 'app')
  store.setTableFilter('c1', 'ord')
  store.openTable('c1', table('orders'))
  store.showObject('c1', { database: 'reporting', schema: 'public', name: 'daily', kind: 'view' }, 'data')
  assert.deepEqual(store.getSnapshot().c1, { database: 'reporting', section: 'tables', target: { kind: 'table', name: 'daily', schema: 'public' }, tableSection: 'data', tableFilter: '' })
  store.showObject('c1', { database: 'reporting', name: 'refresh', kind: 'procedure' }, 'columns')
  assert.deepEqual(store.getSnapshot().c1, { database: 'reporting', section: 'routines', target: routine('refresh'), tableSection: undefined, tableFilter: '' }, 'a routine hit replaces the open table; its 「←」 is the routines list')
  assert.equal(store.getSnapshot().c2, undefined, 'other connections are not touched')
})

test('detail nav: forgetting a connection drops its position only; an unknown one leaves the state alone', () => {
  const store = createDetailNavStore()
  store.pickDatabase('c1', 'app')
  store.pickDatabase('c2', 'other')
  const before = store.getSnapshot()
  store.forget('c0')
  assert.equal(store.getSnapshot(), before)
  store.forget('c1')
  assert.deepEqual(Object.keys(store.getSnapshot()), ['c2'])
  assert.equal(store.getSnapshot().c2?.database, 'other')
})

test('detail nav: connections are independent and a no-op write does not notify', () => {
  const store = createDetailNavStore()
  let notified = 0
  store.subscribe(() => { notified += 1 })
  store.pickDatabase('c1', 'app')
  store.pickDatabase('c2', 'other')
  store.openTable('c1', table('orders'))
  assert.equal(notified, 3)
  store.setSection('c1', 'tables')
  store.setTableFilter('c2', '')
  store.closeTarget('c2')
  assert.equal(notified, 3, 'nothing changed, nobody told')
  assert.deepEqual(store.getSnapshot().c1, { database: 'app', section: 'tables', target: table('orders'), tableSection: undefined, tableFilter: '' })
  assert.deepEqual(store.getSnapshot().c2, { ...EMPTY_NAV, database: 'other' })
})
