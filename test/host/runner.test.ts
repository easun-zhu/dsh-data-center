/**
 * RunRunner: the one execution loop. Event order, bounded accounting, cancellation, timeout, stop-on-error
 * and the release rules that keep a transaction from leaking back into the pool.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError } from '../../src/shared/index.ts'
import type { RunEvent } from '../../src/shared/index.ts'
import { RunRunner, type LeasedDbConnection } from '../../src/host/domain/runner.ts'
import { ResultStore } from '../../src/host/domain/result-store.ts'
import { ResultSources } from '../../src/host/domain/result-sources.ts'
import { analyzeSql } from '../../src/host/domain/sql-risk.ts'
import { FakeConnection, collect, cut, rows, status } from '../helpers/fakes.ts'

function leased(connection: FakeConnection, releases: { completion: string; outcome: string }[]): LeasedDbConnection {
  return {
    connection,
    begin: connection.tx.begin, commit: connection.tx.commit, rollback: connection.tx.rollback, inTransaction: connection.tx.inTransaction,
  }
}

async function run(connection: FakeConnection, sql: string, options: { maxRows?: number; stopOnError?: boolean; timeoutMs?: number; signal?: AbortSignal; release?: string } = {}) {
  const results = new ResultStore()
  const runner = new RunRunner({ results })
  const releases: { completion: string; outcome: string }[] = []
  const statements = analyzeSql(sql, 'mysql', { stringEscapes: 'backslash' })
  const events = await collect(runner.run({
    runId: 'run-1', connectionId: 'c1', leased: leased(connection, releases), statements,
    maxRows: options.maxRows ?? 1000, stopOnError: options.stopOnError ?? true, timeoutMs: options.timeoutMs ?? 10_000,
    signal: options.signal ?? new AbortController().signal,
    release: async (completion) => {
      const outcome = connection.tx.inTransaction() ? 'rolled-back' : (completion === 'unknown' ? 'destroyed' : options.release ?? 'released')
      releases.push({ completion, outcome })
      if (outcome === 'rolled-back') await connection.tx.rollback()
      return outcome as 'released' | 'rolled-back' | 'destroyed'
    },
  }))
  return { events, results, releases }
}

test('runner: statements run in order as their exact slices and the documented event sequence is emitted', async () => {
  const connection = new FakeConnection([rows([['n', 'LONGLONG']], [['1'], ['2']]), status(3)])
  const { events, results } = await run(connection, "SELECT n FROM t WHERE name = 'a;b';  UPDATE t SET x = 1;")
  assert.deepEqual(connection.executed, ["SELECT n FROM t WHERE name = 'a;b'", 'UPDATE t SET x = 1'])
  assert.deepEqual(events.map((event: RunEvent) => event.type), [
    'run/started', 'statement/started', 'result/created', 'statement/completed', 'statement/started', 'statement/completed', 'run/completed',
  ])
  const completed = events.at(-1)!
  assert.equal(completed.type, 'run/completed')
  if (completed.type !== 'run/completed') return
  assert.equal(completed.status.state, 'completed')
  assert.equal(completed.release, undefined)
  assert.equal(completed.status.statements[0].rows, 2)
  assert.equal(completed.status.statements[1].affectedRows, 3)
  const created = events[2]
  assert.equal(created.type, 'result/created')
  if (created.type !== 'result/created') return
  assert.equal(results.description(created.resultId).bufferedRows, 2)
})

test('runner: rows stop at maxRows, the result is marked truncated, and nothing beyond the cap is stored', async () => {
  const data = Array.from({ length: 1500 }, (_, index) => [String(index)] as (string)[])
  const connection = new FakeConnection([rows([['n', 'LONGLONG']], data)])
  const { events, results } = await run(connection, 'SELECT n FROM big', { maxRows: 1000 })
  const created = events.find((event) => event.type === 'result/created')
  if (created?.type !== 'result/created') throw new Error('no result/created')
  const description = results.description(created.resultId)
  assert.equal(description.bufferedRows, 1000)
  assert.equal(description.truncated, true)
  assert.equal(description.truncationReason, 'rows')
  const completed = events.at(-1)!
  if (completed.type !== 'run/completed') throw new Error('not completed')
  assert.equal(completed.status.statements[0].truncated, true)
  assert.equal(completed.status.statements[0].rows, 1000)
})

test('runner: cancel interrupts the running statement, reports run/cancelled, and the connection is destroyed (state unknown)', async () => {
  const connection = new FakeConnection([rows([['n', 'LONGLONG']], [['1']])])
  const cancelled = connection.hangUntilCancelled()
  const controller = new AbortController()
  const promise = run(connection, 'SELECT 1; SELECT SLEEP(10)', { signal: controller.signal })
  await new Promise((resolve) => setTimeout(resolve, 10))
  controller.abort('user')
  await cancelled
  const { events, releases } = await promise
  assert.equal(connection.cancelCalls, 1)
  assert.equal(events.at(-1)?.type, 'run/cancelled')
  assert.ok(releases.some((entry) => entry.completion === 'unknown' && entry.outcome === 'destroyed'), JSON.stringify(releases))
  const failed = events.find((event) => event.type === 'statement/failed')
  if (failed?.type !== 'statement/failed') throw new Error('no statement/failed')
  assert.equal(failed.error.code, 'database/cancelled')
})

test('runner: stopOnError stops after the first failure, the rest are skipped, and the run fails with that error', async () => {
  const connection = new FakeConnection([new DomainError('database/driver', 'Unknown column', { code: 'ER_BAD_FIELD_ERROR' }), rows([['n', 'LONGLONG']], [['1']])])
  const { events } = await run(connection, 'SELECT nope FROM t; SELECT 1', { stopOnError: true })
  assert.equal(connection.executed.length, 1)
  const final = events.at(-1)!
  assert.equal(final.type, 'run/failed')
  if (final.type !== 'run/failed') return
  assert.equal(final.error.code, 'database/driver')
  assert.equal(final.status.state, 'failed')
  assert.deepEqual(final.status.statements.map((statement) => statement.status), ['error', 'skipped'])
})

test('runner: with stopOnError off every statement runs and failures are reported per statement', async () => {
  const connection = new FakeConnection([new DomainError('database/driver', 'boom', {}), status(1)])
  const { events } = await run(connection, 'SELECT 1; SELECT 2', { stopOnError: false })
  assert.equal(connection.executed.length, 2)
  const final = events.at(-1)!
  assert.equal(final.type, 'run/completed')
  assert.deepEqual(final.status.statements.map((statement) => statement.status), ['error', 'done'])
})

test('runner: a timeout stops the run with database/timeout and cancels the statement', async () => {
  const connection = new FakeConnection()
  const cancelled = connection.hangUntilCancelled()
  const { events } = await run(connection, 'SELECT SLEEP(10)', { timeoutMs: 15 })
  await cancelled
  const final = events.at(-1)!
  assert.equal(final.type, 'run/failed')
  if (final.type !== 'run/failed') return
  assert.equal(final.error.code, 'database/timeout')
  assert.equal(connection.cancelCalls, 1)
})

test('runner: a script that leaves a transaction open is rolled back before the connection is released', async () => {
  const connection = new FakeConnection([status(0), rows([['n', 'LONGLONG']], [['1']])])
  const { events, releases } = await run(connection, 'BEGIN; SELECT 1')
  const final = events.at(-1)!
  assert.equal(final.type, 'run/completed')
  assert.equal(connection.begins, 0, 'the driver handled BEGIN natively')
  assert.ok(releases.some((entry) => entry.outcome === 'rolled-back'), JSON.stringify(releases))
  assert.equal(connection.rollbacks, 1)
})

test('runner: an abort before the first statement cancels the run without touching the driver', async () => {
  const connection = new FakeConnection()
  const controller = new AbortController()
  controller.abort('user')
  const { events } = await run(connection, 'SELECT 1', { signal: controller.signal })
  assert.equal(connection.executed.length, 0)
  assert.equal(events.at(-1)?.type, 'run/cancelled')
})

/** A run over a registry, so a cut source continues; the release records what the runner decided. */
async function runWithSources(connection: FakeConnection, sql: string, budget?: { maxRows: number; maxBytes: number }) {
  const results = new ResultStore({ maxRowsPerResult: 1_000_000, maxBytesPerResult: 64 * 1024 * 1024 })
  const sources = new ResultSources({ results })
  const runner = new RunRunner({ results, sources })
  const releases: string[] = []
  const events = await collect(runner.run({
    runId: 'run-1', connectionId: 'c1', leased: leased(connection, []), statements: analyzeSql(sql, 'mysql', { stringEscapes: 'backslash' }),
    maxRows: 1, budget: budget ?? { maxRows: 1_000_000, maxBytes: 64 * 1024 * 1024 }, stopOnError: true, timeoutMs: 10_000, signal: new AbortController().signal,
    release: async (completion) => { releases.push(completion); return 'released' },
  }))
  return { events, results, sources, releases }
}

test('runner: a cut source continues — the report says hasMore/continuation, the connection is held until the source closes, then released clean', async () => {
  const source = cut([['n', 'LONGLONG']], [['1']], [[['2']], [['3']]])
  const connection = new FakeConnection([source.outcome])
  const { events, sources, releases } = await runWithSources(connection, 'SELECT n FROM t')
  const completed = events.find((event) => event.type === 'statement/completed')
  if (completed?.type !== 'statement/completed') throw new Error('no statement/completed')
  assert.equal(completed.hasMore, true)
  assert.equal(completed.continuation, 'cursor')
  assert.equal(completed.truncated, undefined, 'a cut that continues is not a truncation')
  assert.equal(connection.calls[0]?.options.maxRows, 1, 'the fetch size reached the driver')
  assert.deepEqual(releases, [], 'the connection is held while the source is open')
  const resultId = completed.resultId!
  assert.equal(sources.hasMore(resultId), true)
  assert.deepEqual(await sources.fetchMore(resultId, 1), { appended: 1, bufferedRows: 2, hasMore: true, truncated: false })
  assert.deepEqual(releases, [], 'still open: one batch left')
  assert.deepEqual(await sources.fetchMore(resultId, 1), { appended: 1, bufferedRows: 3, hasMore: false, truncated: false })
  assert.equal(source.state.closed, 1, 'the spent source closed')
  assert.deepEqual(releases, ['clean'], 'the last source gone, the connection goes back')
  assert.equal(sources.hasMore(resultId), false)
})

test('runner: a source that meets the budget ends there — the progress says truncated with the reason, and the connection goes back', async () => {
  const source = cut([['n', 'LONGLONG']], [['1']], [[['2']], [['3']]])
  const connection = new FakeConnection([source.outcome])
  const { events, sources, releases } = await runWithSources(connection, 'SELECT n FROM t', { maxRows: 2, maxBytes: 1024 * 1024 })
  const completed = events.find((event) => event.type === 'statement/completed')
  if (completed?.type !== 'statement/completed') throw new Error('no statement/completed')
  assert.equal(completed.hasMore, true, 'the first batch fits the budget, so the source stays open')
  assert.deepEqual(await sources.fetchMore(completed.resultId!, 10), { appended: 1, bufferedRows: 2, hasMore: false, truncated: true, truncationReason: 'rows' })
  assert.equal(source.state.closed, 1)
  assert.deepEqual(releases, ['clean'])
})

test('runner: without a registry the cut is final — the cursor closes at once and the report says truncated', async () => {
  const source = cut([['n', 'LONGLONG']], [['1']], [[['2']]])
  const connection = new FakeConnection([source.outcome])
  const { events } = await run(connection, 'SELECT n FROM t', { maxRows: 1 })
  const final = events.at(-1)!
  if (final.type !== 'run/completed') throw new Error('not completed')
  assert.equal(final.status.statements[0].truncated, true)
  assert.equal(final.status.statements[0].hasMore, undefined)
  assert.equal(source.state.closed, 1)
})
