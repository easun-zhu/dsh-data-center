import test from 'node:test'
import assert from 'node:assert/strict'
import type { RunEvent } from '../packages/data-center/src/shared/types.ts'
import { createResultStore } from '../packages/data-center/src/client/store/resultStore.ts'
import { createRunStore } from '../packages/data-center/src/client/store/runStore.ts'
import { EMPTY_DRIVERS } from '../packages/data-center/src/client/store/connectionsStore.ts'
import type { EditorTabRecord } from '../packages/data-center/src/shared/types.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}
const settle = async (rounds = 8): Promise<void> => { for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setTimeout(resolve, 0)) }

const tab: EditorTabRecord = { id: 'tab-1', title: 'SQL 1', text: 'SELECT 1', targetRef: { connectionId: 'a', expectedRevision: 2 }, createdAt: 0 }
const connection = { id: 'a' as never, name: 'a', driverId: 'drv', productId: 'prod', options: {}, secretStatus: [], readOnly: false, color: 'neutral' as const, revision: 2, createdAt: 0, updatedAt: 0, driverInstalled: true }
const resultInfo = { resultId: 'r1' as never, runId: 'run-1' as never, statementIndex: 0, columns: [], scope: { connectionId: 'a', connectionRevision: 2, driverId: 'drv', productId: 'prod', driverVersion: '1', namespace: [], access: 'read-write' as const }, generationId: 'g1', rowCount: 1, byteCount: 0, hasMore: false, sourceClosed: true, sourceState: 'closed' as const, truncated: [], createdAt: 0, expiresAt: 9, activeFetch: false }
const terminal = (runId: string, resultIds: readonly string[]): RunEvent => ({ type: 'run/terminal', seq: 2, runId: runId as never, at: 0, state: 'completed', leaseDisposition: 'released', resultIds: resultIds as never, statements: [] })

function harness() {
  const signals = new Map<string, AbortSignal>()
  const pageGate = deferred<void>()
  const started: string[] = []
  let runCount = 0
  const api = {
    startRun: async () => { runCount += 1; const runId = `run-${runCount}`; started.push(runId); return { runId: runId as never, state: 'running' as const } },
    watchRun: (runId: string, _after: number, signal: AbortSignal) => {
      signals.set(runId, signal)
      return (async function* () {
        if (runId === 'run-1') {
          yield { type: 'result/created', seq: 1, runId: 'run-1' as never, at: 0, index: 0, resultId: 'r1' as never } satisfies RunEvent
          yield terminal('run-1', ['r1'])
          return
        }
        // Later runs stream nothing until they are aborted (a long-running query).
        await new Promise<void>((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener('abort', () => { resolve() }, { once: true }) })
      })()
    },
    runStatus: async () => { throw new Error('unused') },
    cancelRun: async () => { throw new Error('unused') },
    explain: async () => { throw new Error('unused') },
    resultPage: async () => { await pageGate.promise; return { result: resultInfo, rows: [[{ kind: 'null' }]], offset: 0 } },
    fetchMore: async () => { throw new Error('unused') },
    releaseResult: async () => undefined,
    releaseRunResults: async () => undefined,
  }
  const results = createResultStore({ api: api as never, fetchSize: () => undefined })
  const notices: string[] = []
  const runs = createRunStore({
    api: api as never,
    editor: { tabOf: () => tab, selectionOf: () => ({ from: 0, to: 0 }), openSqlInTab: () => tab.id },
    drivers: () => EMPTY_DRIVERS,
    connections: () => [connection],
    connect: async () => true,
    snapshotOf: () => undefined,
    results,
    transactions: { ensureManualTransaction: async () => undefined },
    runOptions: () => ({}),
    ui: { notify: (message: string) => { notices.push(message) }, dismissNotice: () => undefined, setOverlay: () => undefined },
  })
  return { runs, results, api, signals, pageGate, started, notices }
}

test("an older stream's finally does not delete the newer run's controller: closing the tab still aborts the live stream", async () => {
  const { runs, signals, pageGate, started } = harness()
  await runs.execute(tab.id, 'all')
  await settle()
  assert.deepEqual(started, ['run-1'])
  // Run 1 reached its terminal event but is still loading its result page (the gate is closed).
  assert.equal(runs.runOf(tab.id)?.state, 'completed')
  assert.equal(signals.get('run-1')?.aborted, false)
  // The tab is no longer live, so a second run may start while the first stream is still finishing.
  await runs.execute(tab.id, 'all')
  await settle()
  assert.deepEqual(started, ['run-1', 'run-2'])
  assert.equal(runs.runOf(tab.id)?.runId, 'run-2')
  // Now the first stream's page arrives and its finally runs; it must leave run 2's controller alone.
  pageGate.resolve()
  await settle()
  assert.equal(signals.get('run-2')?.aborted, false)
  runs.dropTab(tab.id)
  assert.equal(signals.get('run-2')?.aborted, true)
  assert.equal(runs.runOf(tab.id), undefined)
})

test('a page for a previous run is dropped: fetchMore carries the run token and releaseRun evicts the result', async () => {
  const { results, api, pageGate } = harness()
  pageGate.resolve()
  await results.loadRun('run-9', ['r1'])
  assert.equal(results.resultOf('r1')?.rows.length, 1)
  results.releaseRun('run-9')
  assert.equal(results.resultOf('r1'), undefined)
  // A fetchMore for the released run neither calls the Host nor writes anything.
  let fetches = 0
  const counting = createResultStore({ api: { ...api, fetchMore: async () => { fetches += 1; return { result: { ...resultInfo, hasMore: false }, rows: [[{ kind: 'text', value: 'late' }]], offset: 1 } } } as never, fetchSize: () => undefined })
  await counting.loadRun('run-9', ['r1'])
  const gate = deferred<void>()
  const slow = createResultStore({ api: { ...api, fetchMore: async () => { await gate.promise; return { result: { ...resultInfo, hasMore: false }, rows: [[{ kind: 'text', value: 'late' }]], offset: 1 } } } as never, fetchSize: () => undefined })
  await slow.loadRun('run-9', ['r1'])
  const inFlight = slow.fetchMore('run-9', 'r1')
  assert.equal(slow.isFetching('r1'), true)
  slow.releaseRun('run-9')
  gate.resolve()
  await inFlight
  assert.equal(slow.resultOf('r1'), undefined)
  assert.equal(slow.isFetching('r1'), false)
  counting.releaseRun('run-9')
  await counting.fetchMore('run-9', 'r1')
  assert.equal(fetches, 0)
})
