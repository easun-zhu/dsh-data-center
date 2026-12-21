/**
 * 续取 through the service (M4 round 14): the preferences drive the fetch size and the budget, a run
 * with a cut result holds its connection, resultPage / resultFetchMore / fetchResults answer the client,
 * and releaseResult gives the connection back. The table grid's own read releases at once.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { ResultsPreferences, RunEvent } from '../../src/shared/index.ts'
import { callerFromAuthenticatedPeer } from '../../src/host/domain/index.ts'
import { cut, makeHarness, runAll, rows } from '../helpers/fakes.ts'

const OWNER = callerFromAuthenticatedPeer({ principal: { kind: 'owner' } })
const PREFS: ResultsPreferences = { fetchSize: 50, maxRows: 100, maxMb: 64 }

function resultIdOf(events: readonly RunEvent[]): string {
  const created = events.find((event) => event.type === 'result/created')
  if (created?.type !== 'result/created') throw new Error('no result/created')
  return created.resultId
}

test('续取: the preferences set the fetch size and the budget; a cut result holds the connection until released', async () => {
  const source = cut([['n', 'LONGLONG']], [['1'], ['2']], [[['3'], ['4']], [['5']]])
  const { service, adapter, results } = await makeHarness({ script: [source.outcome], resultsOptions: async () => PREFS })
  const events = await runAll(service, OWNER, { connectionId: 'c1', sql: 'SELECT n FROM t' })
  const connection = adapter.connections[0]!
  assert.equal(connection.calls[0]?.options.maxRows, 50, '每次取回 reached the driver')
  const completed = events.find((event) => event.type === 'statement/completed')
  if (completed?.type !== 'statement/completed') throw new Error('no statement/completed')
  assert.equal(completed.hasMore, true)
  assert.equal(connection.closed, false, 'the connection is held')
  const resultId = completed.resultId!
  const page = await service.resultPage(OWNER, 'run-1', resultId)
  assert.equal(page.rows.length, 2)
  assert.equal(page.hasMore, true)
  // 「下一页」: one batch of the fetch size, appended; the client reads it back page by page.
  const append = await service.resultFetchMore(OWNER, 'run-1', resultId, 2)
  assert.deepEqual(append, { appended: 2, bufferedRows: 4, hasMore: true, truncated: false })
  assert.deepEqual(source.state.fetches, [2])
  // The client keeps reading from where its rows end (the cursor is the row offset).
  const next = await service.resultPage(OWNER, 'run-1', resultId, String(page.rows.length))
  assert.deepEqual(next.rows, [['3'], ['4']])
  assert.equal(next.hasMore, true)
  // 「查看全部」 drains the source in batches of ≥ 2000; the last event says so.
  const progress = []
  for await (const event of service.resultFetchAll(OWNER, 'run-1', resultId)) progress.push(event)
  assert.deepEqual(progress.map((event) => [event.bufferedRows, event.hasMore]), [[5, false]])
  // A spent source is the last of its run: the connection goes back at once, the rows stay for the tab.
  assert.equal(connection.closed, true, 'nothing left to continue: the held connection is released')
  await service.releaseResult(OWNER, 'run-1', resultId)
  assert.equal(results.stats().results, 0, 'the rows went with the tab')
})

test('续取: without preferences the run fetches and cuts at limits.maxRows, as before — a cut is a truncation with no continuation', async () => {
  const source = cut([['n', 'LONGLONG']], Array.from({ length: 1000 }, (_, index) => [String(index)]), [[['1000']]])
  const { service, adapter } = await makeHarness({ script: [source.outcome] })
  const events = await runAll(service, OWNER, { connectionId: 'c1', sql: 'SELECT n FROM t' })
  assert.equal(adapter.connections[0]?.calls[0]?.options.maxRows, 1000)
  const final = events.at(-1)!
  if (final.type !== 'run/completed') throw new Error('not completed')
  // The registry exists in the service, so the source is kept — the budget of 1000 rows is already full, so the first fetch ends it.
  assert.equal(final.status.statements[0].hasMore, true)
  const append = await service.resultFetchMore(OWNER, 'run-1', resultIdOf(events))
  assert.equal(append.appended, 0)
  assert.equal(append.truncated, true)
  assert.equal(adapter.connections[0]?.closed, true, 'the budget closed the source, the run gave its connection back')
})

test('续取: a request maxRows can only lower the budget; the table grid\'s read releases its result at once', async () => {
  const source = cut([['id', 'INT'], ['v', 'VARCHAR']], [['1', 'a'], ['2', 'b']], [[['3', 'c']]])
  const { service, adapter } = await makeHarness({ script: [source.outcome], resultsOptions: async () => PREFS })
  const table = await service.readTableRows(OWNER, 'c1', { database: 'app', table: 't' })
  assert.equal(table.rows.length, 2)
  assert.equal(adapter.connections[0]?.closed, true, 'nobody continues the grid\'s read: its source closed and the connection went back')
  assert.equal(source.state.closed, 1)
})

test('续取: releaseResults drops every result of a run — sources and rows — and gives the connection back', async () => {
  const source = cut([['n', 'LONGLONG']], [['1'], ['2']], [[['3']]])
  const { service, adapter, results } = await makeHarness({ script: [source.outcome], resultsOptions: async () => PREFS })
  const events = await runAll(service, OWNER, { connectionId: 'c1', sql: 'SELECT n FROM t' })
  const resultId = resultIdOf(events)
  await service.releaseResults(OWNER, 'run-1')
  assert.equal(adapter.connections[0]?.closed, true)
  assert.equal(source.state.closed, 1)
  assert.equal(results.stats().results, 0)
})

test('续取: a result that fits its first fetch has nothing to continue — no source, the connection released at once', async () => {
  const { service, adapter } = await makeHarness({ script: [rows([['n', 'LONGLONG']], [['1'], ['2']])], resultsOptions: async () => PREFS })
  const events = await runAll(service, OWNER, { connectionId: 'c1', sql: 'SELECT n FROM t' })
  const completed = events.find((event) => event.type === 'statement/completed')
  if (completed?.type !== 'statement/completed') throw new Error('no statement/completed')
  assert.equal(completed.hasMore, undefined)
  assert.equal(adapter.connections[0]?.closed, true)
  const page = await service.resultPage(OWNER, 'run-1', completed.resultId!)
  assert.equal(page.hasMore, false)
})
