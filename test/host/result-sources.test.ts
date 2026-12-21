/**
 * ResultSources (M4 round 14, 续取): the registry that keeps a run's cursors with their connection.
 * Fetches go through the bounded store; a spent, cut, broken or idle source closes and, as the last of
 * its run, gives the connection back; the client's release drops rows and source together.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError, type ResultRow } from '../../src/shared/index.ts'
import { ResultStore } from '../../src/host/domain/result-store.ts'
import { ResultSources } from '../../src/host/domain/result-sources.ts'
import { cut } from '../helpers/fakes.ts'

function setup(options: { maxRows?: number; now?: () => number } = {}) {
  let now = 1_000
  const results = new ResultStore({ maxRowsPerResult: 1_000_000, maxBytesPerResult: 64 * 1024 * 1024, now: () => now })
  const sources = new ResultSources({ results, now: () => now, idleMs: 1_000 })
  const releases: string[] = []
  /** A result of `first` rows already in the store, its source registered under run-1. */
  const register = (first: number[], batches: number[][], kind: 'cursor' | 'offset' = 'cursor'): string => {
    const source = cut([['n', 'LONGLONG']], first.map((n) => [String(n)]), batches.map((batch) => batch.map((n) => [String(n)])), kind)
    if (source.outcome.kind !== 'rows') throw new Error('cut() must be a rows outcome')
    const resultId = results.createResult(source.outcome.columns, { maxRows: options.maxRows ?? 1_000_000 })
    results.append(resultId, [...(source.outcome.rows as readonly ResultRow[])])
    sources.attach({ runId: 'run-1', resultId, statementIndex: 0, cursor: source.outcome.cursor! })
    return resultId
  }
  const hold = (): boolean => sources.hold('run-1', async (completion) => { releases.push(completion); return 'released' })
  return { results, sources, releases, register, hold, tick: (ms: number) => { now += ms } }
}

test('sources: fetchMore appends through the store and reports progress; the spent source closes itself', async () => {
  const { results, sources, register } = setup()
  const resultId = register([1], [[2, 3], [4]])
  assert.equal(sources.hasMore(resultId), true)
  assert.equal(sources.continuation(resultId), 'cursor')
  assert.deepEqual(await sources.fetchMore(resultId, 2), { appended: 2, bufferedRows: 3, hasMore: true, truncated: false })
  assert.equal(results.description(resultId).bufferedRows, 3)
  assert.deepEqual(await sources.fetchMore(resultId, 2), { appended: 1, bufferedRows: 4, hasMore: false, truncated: false })
  assert.equal(sources.hasMore(resultId), false)
  // A spent source is not an error: nothing more to append, nothing more to fetch.
  assert.deepEqual(await sources.fetchMore(resultId, 2), { appended: 0, bufferedRows: 4, hasMore: false, truncated: false })
})

test('sources: a batch the store cuts ends the source with truncated and the reason; the rows past the budget are not kept', async () => {
  const { results, sources, register } = setup({ maxRows: 3 })
  const resultId = register([1], [[2, 3, 4, 5]])
  const progress = await sources.fetchMore(resultId, 10)
  assert.equal(progress.appended, 2, 'rows 2 and 3 fit; 4 and 5 are past the budget')
  assert.equal(progress.truncated, true)
  assert.equal(progress.truncationReason, 'rows')
  assert.equal(progress.hasMore, false)
  assert.equal(results.description(resultId).bufferedRows, 3)
})

test('sources: the held connection goes back once the last source of the run closes; release drops rows too', async () => {
  const { results, sources, releases, register, hold } = setup()
  const a = register([1], [[2]])
  const b = register([10], [[20]])
  assert.equal(hold(), true)
  await sources.release(a)
  assert.deepEqual(releases, [], 'another source of the run is still open')
  assert.throws(() => results.description(a), (error: unknown) => error instanceof DomainError && error.code === 'database/result-expired', 'the rows went with the source')
  assert.equal(sources.hasMore(b), true)
  assert.deepEqual(await sources.fetchMore(b, 1), { appended: 1, bufferedRows: 2, hasMore: false, truncated: false })
  assert.deepEqual(releases, ['clean'])
  assert.equal(sources.openCount(), 0)
})

test('sources: a run without open sources cannot hold — the runner releases as usual', async () => {
  const { sources, releases, register, hold } = setup()
  const resultId = register([1], [[2]])
  await sources.release(resultId)
  assert.equal(hold(), false)
  assert.deepEqual(releases, [])
})

test('sources: an idle source is closed by the sweep and the connection goes back', async () => {
  const { sources, releases, register, hold, tick } = setup()
  const resultId = register([1], [[2]])
  assert.equal(hold(), true)
  tick(999)
  assert.equal(await sources.sweepIdle(), 0)
  tick(2)
  assert.equal(await sources.sweepIdle(), 1)
  assert.equal(sources.hasMore(resultId), false)
  assert.deepEqual(releases, ['clean'])
})

test('sources: fetchAll yields one event per batch until the source ends, and stops on an aborted signal', async () => {
  const { sources, register } = setup()
  const resultId = register([1], [[2, 3], [4, 5], [6]])
  const events = []
  for await (const event of sources.fetchAll(resultId, 2)) events.push(event)
  assert.deepEqual(events.map((event) => [event.bufferedRows, event.hasMore]), [[3, true], [5, true], [6, false]])
  assert.ok(events.every((event) => event.type === 'result/appended' && event.resultId === resultId && event.runId === 'run-1'))

  const other = register([100], [[101, 102], [103, 104], [105]])
  const controller = new AbortController()
  controller.abort('user')
  const stopped = []
  for await (const event of sources.fetchAll(other, 2, controller.signal)) stopped.push(event)
  assert.deepEqual(stopped, [], 'an aborted signal fetches nothing')
  assert.equal(sources.hasMore(other), true, 'the source stays usable for the next fetch')
})

test('sources: a broken source closes itself and its error is the answer; an unknown result is a closed source', async () => {
  const results = new ResultStore({ maxRowsPerResult: 1_000_000 })
  const sources = new ResultSources({ results })
  let closed = 0
  const resultId = results.createResult([{ name: 'n', type: 'INT' }])
  sources.attach({
    runId: 'run-1', resultId, statementIndex: 0, cursor: {
      kind: 'offset', fetch: async () => { throw new DomainError('database/connection-lost', 'gone', {}) }, close: async () => { closed += 1 },
    },
  })
  await assert.rejects(sources.fetchMore(resultId, 10), (error: unknown) => error instanceof DomainError && error.code === 'database/connection-lost')
  assert.equal(closed, 1)
  assert.equal(sources.hasMore(resultId), false)
  // A cancelled batch is not a broken source: the client stopped asking, the cursor is still good.
  const second = results.createResult([{ name: 'n', type: 'INT' }])
  sources.attach({
    runId: 'run-1', resultId: second, statementIndex: 0, cursor: {
      kind: 'cursor', fetch: async () => { throw new DomainError('database/cancelled', 'stopped', {}) }, close: async () => { closed += 1 },
    },
  })
  await assert.rejects(sources.fetchMore(second, 10), (error: unknown) => error instanceof DomainError && error.code === 'database/cancelled')
  assert.equal(sources.hasMore(second), true)
  assert.equal(closed, 1)
})
