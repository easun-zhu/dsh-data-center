/**
 * Object search and execution history on the browser side (M4 round 6, D28 / D29): the browse store's
 * search (short text clears, stale answers dropped, `maybeMore` at the limit, hits completing), the
 * history store (newest first, key cursor, remove / clear / switch), the detail-request relay, and the
 * pure helpers of the two panels.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { HistoryEntry, ObjectHit } from '../../src/shared/index.ts'
import type { DatabaseApi } from '../../src/client/remote/index.ts'
import { createBrowseStore, createDetailRequestStore, createHistoryStore, HISTORY_PAGE, sqlNamespaceOf } from '../../src/client/stores/index.ts'
import { filterTables, firstLineOf, groupHits, TABLES_VIRTUAL_THRESHOLD } from '../../src/client/page/searchModel.ts'

const ok = <T>(value: T) => ({ ok: true as const, value })

function api(hits: readonly ObjectHit[] = [], history: HistoryEntry[] = []): DatabaseApi & { searches: string[]; historyCalls: unknown[][]; saved: boolean[] } {
  const fake = {
    searches: [] as string[],
    historyCalls: [] as unknown[][],
    saved: [] as boolean[],
    async searchObjects(_id: string, req: { text: string }) { fake.searches.push(req.text); return ok(hits) },
    async listHistory(connectionId: string | null, limit: number, before: string | null) {
      fake.historyCalls.push([connectionId, limit, before])
      // The Host's contract (domain/history.ts): newest first, strictly older than `before`, at most `limit`.
      return ok(history.filter((entry) => (connectionId === null || entry.connectionId === connectionId) && (before === null || entry.key < before)).slice(0, limit))
    },
    async deleteHistory() { return ok(undefined) },
    async clearHistory() { return ok(undefined) },
    async historyOptions() { return ok({ enabled: true }) },
    async saveHistoryOptions(options: { enabled: boolean }) { fake.saved.push(options.enabled); return ok(undefined) },
  }
  return fake as unknown as DatabaseApi & typeof fake
}

const HIT: ObjectHit = { database: 'app', name: 'orders', kind: 'table' }

test('browse: a search under two characters clears; the text is sent trimmed; a stale answer is dropped; exactly the limit may mean more (D28)', async () => {
  const fake = api([HIT])
  const store = createBrowseStore(fake)
  await store.searchObjects('c1', ' o ')
  assert.equal(store.getSnapshot().c1?.search, null, 'one character is no search')
  assert.deepEqual(fake.searches, [])
  await store.searchObjects('c1', '  ord ')
  assert.deepEqual(fake.searches, ['ord'])
  assert.deepEqual(store.getSnapshot().c1?.search, { text: 'ord', hits: [HIT], loading: false, error: null, maybeMore: false })
  // A slow answer for an older text never lands over the newer one.
  let release: (value: unknown) => void = () => undefined
  fake.searchObjects = ((id: string, req: { text: string }) => {
    fake.searches.push(req.text)
    if (req.text === 'slow') return new Promise<ReturnType<typeof ok<readonly ObjectHit[]>>>((resolve) => { release = (value) => { resolve(value as ReturnType<typeof ok<readonly ObjectHit[]>>) } })
    return Promise.resolve(ok([{ database: 'app', name: 'fast', kind: 'view' }]))
  }) as DatabaseApi['searchObjects']
  const slow = store.searchObjects('c1', 'slow')
  await store.searchObjects('c1', 'fast')
  release(ok([HIT]))
  await slow
  assert.equal(store.getSnapshot().c1?.search?.text, 'fast')
  assert.deepEqual(store.getSnapshot().c1?.search?.hits.map((hit) => hit.name), ['fast'])
  // A failure lands as the search's error, with the hits cleared.
  fake.searchObjects = (async () => ({ ok: false, error: { code: 'database/unsupported', message: 'no facet', details: {} } })) as DatabaseApi['searchObjects']
  await store.searchObjects('c1', 'boom')
  assert.equal(store.getSnapshot().c1?.search?.error?.code, 'database/unsupported')
  assert.deepEqual(store.getSnapshot().c1?.search?.hits, [])
  // 200 hits = "there may be more".
  const many = Array.from({ length: 200 }, (_, index): ObjectHit => ({ database: 'app', name: `t${index}`, kind: 'table' }))
  fake.searchObjects = (async () => ok(many)) as DatabaseApi['searchObjects']
  await store.searchObjects('c1', 'tt')
  assert.equal(store.getSnapshot().c1?.search?.maybeMore, true)
  store.clearSearch('c1')
  assert.equal(store.getSnapshot().c1?.search, null)
  assert.equal(store.getSnapshot().c1?.databases, null, 'clearing the search leaves the rest of the cache')
})

test('browse: search hits complete like listed tables (D28) without hiding listed ones', () => {
  const base = {
    tables: { app: [{ name: 'customers', kind: 'table' as const }] },
    descriptions: { 'app\u0000\u0000orders': { columns: [{ name: 'id' }, { name: 'amount' }] } },
    search: { text: 'ord', loading: false, error: null, maybeMore: false, hits: [HIT, { database: 'app', schema: 'public', name: 'v_orders', kind: 'view' as const }, { database: 'app', name: 'calc', kind: 'function' as const }] },
  }
  const namespace = sqlNamespaceOf(base as never)
  assert.deepEqual(Object.keys(namespace.app ?? {}).sort(), ['customers', 'orders', 'public.v_orders'], 'routines are not completion targets')
  assert.deepEqual(namespace.app?.orders, ['id', 'amount'], 'a found table completes with its columns once described')
  assert.deepEqual(namespace.app?.customers, [])
})

test('object search helpers: hits group by database in arrival order; the history row shows the first non-blank line; the table list filters by words AND', () => {
  assert.deepEqual(groupHits([{ database: 'b', name: 'x', kind: 'table' }, { database: 'a', name: 'y', kind: 'view' }, { database: 'b', name: 'z', kind: 'function' }]).map((group) => [group.database, group.hits.length]), [['b', 2], ['a', 1]])
  assert.equal(firstLineOf('\n\n  SELECT 1\nFROM t'), 'SELECT 1')
  assert.equal(firstLineOf('x'.repeat(200)), `${'x'.repeat(159)}…`)
  assert.equal(firstLineOf('   '), '')
  const tables = [
    { name: 'orders', kind: 'table' as const, schema: 'public', comment: 'Customer ORDERS', engine: 'InnoDB' },
    { name: 'order_items', kind: 'table' as const, schema: 'public' },
    { name: 'v_orders', kind: 'view' as const, schema: 'sales' },
    { name: 'users', kind: 'table' as const, schema: 'auth', comment: 'app users' },
  ]
  assert.equal(filterTables(tables, ''), tables, 'an empty query hands back the same array')
  assert.deepEqual(filterTables(tables, 'order').map((table) => table.name), ['orders', 'order_items', 'v_orders'])
  assert.deepEqual(filterTables(tables, 'ORDERS view').map((table) => table.name), ['v_orders'], 'words AND across fields, case-insensitive')
  assert.deepEqual(filterTables(tables, 'public innodb').map((table) => table.name), ['orders'])
  assert.deepEqual(filterTables(tables, 'nothing'), [])
  assert.equal(TABLES_VIRTUAL_THRESHOLD, 300)
})

const entry = (key: string, at: number, connectionId = 'c1'): HistoryEntry => ({ key, at, connectionId, database: 'app', sql: `SELECT '${key}'`, state: 'completed', durationMs: 1, truncated: false })

test('history: the first page is newest first with the key as cursor; "more" appends until a short page; remove / clear / switch talk to the Host (D29)', async () => {
  const rows = Array.from({ length: 120 }, (_, index) => entry(`${String(1000 - index).padStart(13, '0')}-0000`, 1000 - index))
  const fake = api([], rows)
  const store = createHistoryStore(fake)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(store.getSnapshot().options, { enabled: true }, 'the switch was read at start')
  await store.load(null)
  assert.deepEqual(fake.historyCalls, [[null, HISTORY_PAGE, null]])
  assert.equal(store.getSnapshot().entries.length, HISTORY_PAGE)
  assert.equal(store.getSnapshot().exhausted, false)
  await store.more()
  assert.deepEqual(fake.historyCalls[1], [null, HISTORY_PAGE, rows[HISTORY_PAGE - 1]!.key], 'the cursor is the oldest key held')
  assert.equal(store.getSnapshot().entries.length, 120)
  assert.equal(store.getSnapshot().exhausted, true, 'a short page ends the list')
  await store.more()
  assert.equal(fake.historyCalls.length, 2, 'nothing more to ask')
  // Filter by connection.
  await store.load('c2')
  assert.equal(store.getSnapshot().entries.length, 0, 'no rows for another connection')
  await store.load('c1')
  assert.equal(store.getSnapshot().entries.length, 100)
  // Remove keeps the order; clear empties; the switch round-trips and reports a failure.
  await store.remove(rows[0]!.key)
  assert.equal(store.getSnapshot().entries[0]?.key, rows[1]!.key)
  await store.clear()
  assert.deepEqual(store.getSnapshot().entries, [])
  assert.equal(store.getSnapshot().exhausted, true)
  await store.setEnabled(false)
  assert.deepEqual(fake.saved, [false])
  assert.deepEqual(store.getSnapshot().options, { enabled: false })
  fake.saveHistoryOptions = (async () => ({ ok: false, error: { code: 'database/internal', message: 'disk', details: {} } })) as DatabaseApi['saveHistoryOptions']
  await store.setEnabled(true)
  assert.deepEqual(store.getSnapshot().options, { enabled: false }, 'a failed save restores the previous switch')
  assert.equal(store.getSnapshot().error?.message, 'disk')
})

test('history: a failed load is the state\'s error, and a null switch before the Host answered means on', async () => {
  const fake = api()
  fake.listHistory = (async () => ({ ok: false, error: { code: 'database/internal', message: 'nope', details: {} } })) as DatabaseApi['listHistory']
  fake.historyOptions = (async () => ({ ok: false, error: { code: 'database/internal', message: 'nope', details: {} } })) as DatabaseApi['historyOptions']
  const store = createHistoryStore(fake)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(store.getSnapshot().options, null)
  await store.load(null)
  assert.equal(store.getSnapshot().error?.code, 'database/internal')
  assert.equal(store.getSnapshot().loading, false)
})

test('detail requests: one pending at a time, consumed by the detail that applies it', () => {
  const store = createDetailRequestStore()
  assert.equal(store.consume(), null)
  store.request({ connectionId: 'c1', database: 'app', table: { name: 'orders', kind: 'table' }, section: 'columns' })
  store.request({ connectionId: 'c1', database: 'app', table: { name: 'orders', kind: 'table' }, section: 'data' })
  assert.deepEqual(store.consume(), { connectionId: 'c1', database: 'app', table: { name: 'orders', kind: 'table' }, section: 'data' }, 'the second request replaced the first')
  assert.equal(store.getSnapshot().pending, null)
  assert.equal(store.consume(), null)
})
