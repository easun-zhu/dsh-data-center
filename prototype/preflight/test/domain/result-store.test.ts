import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError } from '../../src/host/domain/errors.ts'
import { ResultStore, type ResultRow } from '../../src/host/domain/result-store.ts'

const errorCode = (code: string) => (error: unknown) => error instanceof DomainError && error.code === code
const bytesOf = (row: ResultRow) => Buffer.byteLength(JSON.stringify(row), 'utf8')

test('R4: rows are served only from the Host buffer; paging never adds rows or calls a driver', () => {
  const store = new ResultStore({ maxRowsPerResult: 10 })
  const id = store.createResult([{ name: 'id', type: 'bigint' }])
  assert.equal(store.append(id, [[1], [2], [3]]).accepted, 3)
  const first = store.page(id, undefined, 2)
  assert.deepEqual(first.rows, [[1], [2]])
  assert.equal(first.nextCursor, '2')
  const before = store.stats().totalBytes
  const second = store.page(id, first.nextCursor, 2)
  assert.deepEqual(second.rows, [[3]])
  assert.equal(second.nextCursor, null)
  assert.equal(store.stats().totalBytes, before)
  assert.throws(() => store.page(id, 'not-a-cursor'), errorCode('database/invalid-request'))
  assert.throws(() => store.page(id, undefined, 11), errorCode('database/invalid-request'))
})

test('R4: reaching the row budget stops retention and later rows cannot grow memory', () => {
  const store = new ResultStore({ maxRowsPerResult: 3 })
  const id = store.createResult([{ name: 'n', type: 'integer' }])
  const first = store.append(id, [[1], [2]])
  assert.equal(first.accepted, 2)
  assert.equal(first.stop, false)
  const second = store.append(id, [[3], [4], [5]])
  assert.deepEqual({ ...second }, { accepted: 1, stop: true, truncated: true, reason: 'rows' })
  const buffered = store.stats()
  const again = store.append(id, [[6], [7]])
  assert.equal(again.accepted, 0)
  assert.equal(again.stop, true)
  assert.equal(again.truncated, true)
  assert.equal(store.stats().totalBytes, buffered.totalBytes)
  assert.equal(store.description(id).bufferedRows, 3)
  assert.equal(store.page(id, undefined, 3).rows.length, 3)
  assert.equal(store.page(id, undefined, 3).truncated, true)
})

test('R4: a row over the per-result byte budget is not partially stored and truncates the result', () => {
  const row: ResultRow = ['a'.repeat(32)]
  const store = new ResultStore({ maxRowsPerResult: 100, maxBytesPerResult: bytesOf(row) * 2 })
  const id = store.createResult([])
  const outcome = store.append(id, [row, row, row])
  assert.equal(outcome.accepted, 2)
  assert.equal(outcome.truncated, true)
  assert.equal(outcome.reason, 'result-bytes')
  assert.equal(store.description(id).bufferedRows, 2)
  assert.ok(store.description(id).bufferedBytes <= bytesOf(row) * 2)
  assert.equal(store.page(id, undefined, 100).truncated, true)
})

test('R4: the total memory budget holds across concurrent results and is released on release', () => {
  const row: ResultRow = ['1234567890']
  const bytes = bytesOf(row)
  const store = new ResultStore({ maxTotalBytes: bytes, maxBytesPerResult: bytes * 10, maxRowsPerResult: 10 })
  const first = store.createResult([])
  const second = store.createResult([])
  assert.equal(store.append(first, [row]).accepted, 1)
  const overBudget = store.append(second, [row])
  assert.equal(overBudget.accepted, 0)
  assert.equal(overBudget.truncated, true)
  assert.equal(overBudget.reason, 'total-bytes')
  assert.equal(store.stats().totalBytes, bytes)
  assert.ok(store.stats().totalBytes <= store.stats().maxTotalBytes)

  store.release(first)
  assert.equal(store.stats().totalBytes, 0)
  assert.throws(() => store.append(first, [row]), errorCode('database/result-expired'))
  const third = store.createResult([])
  assert.equal(store.append(third, [row]).accepted, 1)
})

test('R4: expiry frees the bounded buffer and stale cursors fail; stored rows are snapshots', () => {
  const clock = { now: 1_000 }
  const store = new ResultStore({ now: () => clock.now, ttlMs: 100 })
  const id = store.createResult([])
  const input: ResultRow = ['original']
  store.append(id, [input])
  ;(input as string[])[0] = 'mutated'
  assert.deepEqual(store.page(id).rows, [['original']])

  clock.now += 99
  assert.deepEqual(store.page(id).rows, [['original']])
  clock.now += 1
  assert.throws(() => store.page(id), errorCode('database/result-expired'))
  assert.equal(store.stats().results, 0)
  assert.equal(store.stats().totalBytes, 0)
})
