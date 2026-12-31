import test from 'node:test'
import assert from 'node:assert/strict'
import type { RunEvent, RunSnapshot, RunState, RunStatusView, TargetSnapshot } from '../packages/data-center/src/shared/types.ts'
import { DatabaseClientError } from '../packages/data-center/src/client/generated-api.ts'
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
const terminal = (runId: string, resultIds: readonly string[]): RunEvent => ({ type: 'run/terminal', seq: 2, runId: runId as never, at: 0, traceId: 'tr_test_trace_0001', state: 'completed', leaseDisposition: 'released', resultIds: resultIds as never, statements: [] })
const terminalAt = (seq: number, resultIds: readonly string[] = []): RunEvent => ({ type: 'run/terminal', seq, runId: 'run-1' as never, at: 0, traceId: 'tr_test_trace_0001', state: 'completed', leaseDisposition: 'released', resultIds: resultIds as never, statements: [] })

function harness(options: { snapshot?: TargetSnapshot } = {}) {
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
      yield { type: 'result/created', seq: 1, runId: 'run-1' as never, at: 0, traceId: 'tr_test_trace_0001', index: 0, resultId: 'r1' as never } satisfies RunEvent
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
    snapshotOf: () => options.snapshot,
    results,
    transactions: { ensureManualTransaction: async () => undefined, beginOptionsFor: () => undefined },
    runOptions: () => ({}),
    ui: { notify: (message: string) => { notices.push(message) }, dismissNotice: () => undefined, setOverlay: () => undefined },
  })
  return { runs, results, api, signals, pageGate, started, notices }
}

test('a completed run stays locked while its first result pages load, and closing during that wait cannot clear a newer controller', async () => {
  const { runs, signals, pageGate, started } = harness()
  await runs.execute(tab.id, 'all')
  await settle()
  assert.deepEqual(started, ['run-1'])
  // Run 1 reached its terminal event but is still loading its result page (the gate is closed).
  assert.equal(runs.runOf(tab.id)?.state, 'completed')
  assert.equal(runs.isBusy(tab.id), true)
  assert.equal(signals.get('run-1')?.aborted, false)
  // A completed terminal is not enough: the control stays locked until those first pages arrive.
  await runs.execute(tab.id, 'all')
  await settle()
  assert.deepEqual(started, ['run-1'], 'a second click is ignored while result pages are still loading')
  // Closing the tab aborts the still-loading run and releases its lock so the same tab can start
  // fresh. The older stream's finally must not delete the newer run's controller or its lock.
  runs.dropTab(tab.id)
  assert.equal(runs.isBusy(tab.id), false)
  assert.equal(signals.get('run-1')?.aborted, true)
  await runs.execute(tab.id, 'all')
  await settle()
  assert.deepEqual(started, ['run-1', 'run-2'])
  assert.equal(runs.runOf(tab.id)?.runId, 'run-2')
  assert.equal(runs.isBusy(tab.id), true)
  // Now the first stream's page arrives and its finally runs; it must leave run 2 alone.
  pageGate.resolve()
  await settle()
  assert.equal(signals.get('run-2')?.aborted, false)
  assert.equal(runs.isBusy(tab.id), true)
  runs.dropTab(tab.id)
  assert.equal(signals.get('run-2')?.aborted, true)
  assert.equal(runs.isBusy(tab.id), false)
  assert.equal(runs.runOf(tab.id), undefined)
})

test('executeAndWait resolves with the settled run only after its first result pages finish loading', async () => {
  const { runs, pageGate } = harness()
  let settled = false
  const pending = runs.executeAndWait(tab.id, 'all').then((run) => { settled = true; return run })
  await settle()
  assert.equal(settled, false, 'the terminal event alone is not completion of the edit refresh')
  assert.equal(runs.runOf(tab.id)?.state, 'completed')
  assert.equal(runs.isBusy(tab.id), true)
  assert.equal(runs.runOf(tab.id)?.startedAt !== undefined, true, 'the live timer has a client wall-clock start')
  pageGate.resolve()
  const run = await pending
  assert.equal(settled, true)
  assert.equal(run?.state, 'completed')
  assert.equal(runs.isBusy(tab.id), false)
})

test('execute current and execute all share a synchronous lock from the first click through result loading', async () => {
  const { runs, api, pageGate } = harness()
  const startGate = deferred<void>()
  let starts = 0
  const control = api as unknown as {
    startRun: () => Promise<{ runId: string; state: 'running' }>
  }
  control.startRun = async () => {
    starts += 1
    await startGate.promise
    return { runId: `run-${String(starts)}` as never, state: 'running' }
  }

  const first = runs.execute(tab.id, 'current')
  // Even before startRun resolves, the second scope is refused: one tab can never start two runs.
  const second = runs.execute(tab.id, 'all')
  assert.equal(runs.isBusy(tab.id), true)
  await settle()
  assert.equal(starts, 1)
  await second
  startGate.resolve()
  await first
  await settle()
  assert.equal(starts, 1)
  assert.equal(runs.runOf(tab.id)?.state, 'completed')
  assert.equal(runs.isBusy(tab.id), true, 'the terminal event alone does not release the button')

  await runs.execute(tab.id, 'current')
  assert.equal(starts, 1, 'repeat clicks during first-page loading are ignored')
  pageGate.resolve()
  await waitFor(() => !runs.isBusy(tab.id), 'the execute lock to release after result loading')
  assert.equal(runs.runOf(tab.id)?.state, 'completed')
})

test('a rejected start releases the execute lock so the next click can retry', async () => {
  const { runs, api, pageGate } = harness()
  let starts = 0
  const control = api as unknown as {
    startRun: () => Promise<{ runId: string; state: 'running' }>
  }
  control.startRun = async () => {
    starts += 1
    if (starts === 1) throw new Error('start rejected')
    return { runId: 'run-1' as never, state: 'running' }
  }
  await runs.execute(tab.id, 'current')
  assert.equal(starts, 1)
  assert.equal(runs.isBusy(tab.id), false)
  assert.match(runs.store.get().errors[tab.id]?.message ?? '', /start rejected/)

  pageGate.resolve()
  await runs.execute(tab.id, 'all')
  await settle()
  assert.equal(starts, 2)
  await waitFor(() => !runs.isBusy(tab.id), 'the retry to finish')
  assert.equal(runs.runOf(tab.id)?.state, 'completed')
})

test('closing a tab while startRun is in flight cancels the orphan and does not publish a stale run', async () => {
  const { runs, api } = harness()
  const startGate = deferred<void>()
  const cancelled: string[] = []
  let startCalls = 0
  const control = api as unknown as {
    startRun: () => Promise<{ runId: string; state: 'running' }>
    cancelRun: (runId: string) => Promise<{ accepted: boolean; state: 'cancelled' }>
  }
  control.startRun = async () => {
    startCalls += 1
    await startGate.promise
    return { runId: 'run-orphan' as never, state: 'running' }
  }
  control.cancelRun = async (runId) => {
    cancelled.push(runId)
    return { accepted: true, state: 'cancelled' }
  }

  const pending = runs.execute(tab.id, 'all')
  assert.equal(runs.isBusy(tab.id), true)
  await settle()
  assert.equal(startCalls, 1, 'startRun is now in flight')
  runs.dropTab(tab.id)
  assert.equal(runs.isBusy(tab.id), false)
  startGate.resolve()
  await pending
  await settle()
  assert.deepEqual(cancelled, ['run-orphan'])
  assert.equal(runs.runOf(tab.id), undefined)
  assert.equal(runs.isBusy(tab.id), false)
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

const snapshot = (state: RunState, resultIds: readonly string[] = []): RunSnapshot => ({
  runId: 'run-1' as never, state, target: resultInfo.scope, generationId: 'g1', traceId: 'tr_test_trace_0001', createdAt: 0,
  resultIds: resultIds as never, statements: [], owner: { kind: 'user', id: 'u' },
})

const statusView = (state: RunState, minSeq: number, resyncRequired: boolean): RunStatusView => ({
  run: snapshot(state), events: [], minSeq, nextSeq: minSeq + 2, resyncRequired,
})

async function waitFor(predicate: () => boolean, label: string, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function resyncHarness(parts: {
  readonly watchRun: (afterSeq: number, signal: AbortSignal) => AsyncIterable<RunEvent>
  readonly runStatus: (afterSeq: number) => Promise<RunStatusView>
}) {
  const watchCalls: number[] = []
  const watchSignals: AbortSignal[] = []
  const statusCalls: number[] = []
  const api = {
    startRun: async () => ({ runId: 'run-1' as never, state: 'running' as const }),
    watchRun: (_runId: string, afterSeq: number, signal: AbortSignal) => {
      watchCalls.push(afterSeq)
      watchSignals.push(signal)
      return parts.watchRun(afterSeq, signal)
    },
    runStatus: (_runId: string, afterSeq: number) => {
      statusCalls.push(afterSeq)
      return parts.runStatus(afterSeq)
    },
    cancelRun: async () => ({ accepted: true, state: 'running' as const }),
    explain: async () => { throw new Error('unused') },
    resultPage: async () => { throw new Error('unused') },
    fetchMore: async () => { throw new Error('unused') },
    releaseResult: async () => undefined,
    releaseRunResults: async () => undefined,
  }
  const results = createResultStore({ api: api as never, fetchSize: () => undefined })
  const runs = createRunStore({
    api: api as never,
    editor: { tabOf: () => tab, selectionOf: () => ({ from: 0, to: 0 }), openSqlInTab: () => tab.id },
    drivers: () => EMPTY_DRIVERS,
    connections: () => [connection],
    connect: async () => true,
    snapshotOf: () => undefined,
    results,
    transactions: { ensureManualTransaction: async () => undefined, beginOptionsFor: () => undefined },
    runOptions: () => ({}),
    ui: { notify: () => undefined, dismissNotice: () => undefined, setOverlay: () => undefined },
  })
  return { runs, watchCalls, watchSignals, statusCalls }
}

test('run watch heals an initial afterSeq=0 resync from details.minSeq and keeps following to terminal', async () => {
  const env = resyncHarness({
    watchRun: (afterSeq) => (async function* (): AsyncGenerator<RunEvent> {
      if (afterSeq === 0) throw new DatabaseClientError('database/events-resync-required', 'Some run events were evicted.', { minSeq: 5 })
      if (afterSeq === 4) {
      yield { type: 'statement/completed', seq: 5, runId: 'run-1' as never, at: 0, traceId: 'tr_test_trace_0001', index: 0, status: 'completed', rowCount: 1, hasMore: false, truncated: [] }
        yield terminalAt(6)
        return
      }
      throw new Error(`unexpected afterSeq ${afterSeq}`)
    })(),
    runStatus: async () => statusView('running', 5, true),
  })
  await env.runs.execute(tab.id, 'all')
  await waitFor(() => env.watchCalls.length >= 2 && env.runs.runOf(tab.id)?.state === 'completed', 'the run to complete after the resync')
  assert.deepEqual(env.watchCalls, [0, 4], 'the resynced watch resumes at minSeq - 1')
  assert.ok(env.watchSignals[0] !== undefined && env.watchSignals[0] === env.watchSignals[1], 'the retry stays on the same cancellation signal')
  assert.equal(env.runs.runOf(tab.id)?.terminal?.seq, 6)
  assert.equal(env.runs.runOf(tab.id)?.terminal?.state, 'completed')
  assert.equal(env.runs.store.get().errors[tab.id], undefined)
})

test('a terminal-less watch end that is resync-required resumes from status.minSeq - 1', async () => {
  const env = resyncHarness({
    watchRun: (afterSeq) => (async function* (): AsyncGenerator<RunEvent> {
      if (afterSeq === 0) {
      yield { type: 'run/started', seq: 1, runId: 'run-1' as never, at: 0, traceId: 'tr_test_trace_0001', generationId: 'g1' }
        return
      }
      if (afterSeq === 4) {
        yield terminalAt(6)
        return
      }
      throw new Error(`unexpected afterSeq ${afterSeq}`)
    })(),
    runStatus: async (afterSeq) => afterSeq === 1 ? statusView('running', 5, true) : statusView('completed', 5, false),
  })
  await env.runs.execute(tab.id, 'all')
  await waitFor(() => env.watchCalls.length >= 2 && env.runs.runOf(tab.id)?.state === 'completed', 'the run to complete after the status resync')
  assert.deepEqual(env.watchCalls, [0, 4])
  assert.equal(env.runs.runOf(tab.id)?.terminal?.seq, 6)
  assert.equal(env.runs.store.get().errors[tab.id], undefined)
})

test('a resync without a usable minSeq stops instead of retrying the same cursor forever', async () => {
  const env = resyncHarness({
    watchRun: () => (async function* (): AsyncGenerator<RunEvent> {
      throw new DatabaseClientError('database/events-resync-required', 'Some run events were evicted.')
    })(),
    runStatus: async () => statusView('running', 1, false),
  })
  await env.runs.execute(tab.id, 'all')
  await waitFor(() => env.watchCalls.length >= 1, 'the first watch attempt')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(env.watchCalls, [0], 'without minSeq the consumer stops after reconciling')
  assert.equal(env.runs.runOf(tab.id)?.state, 'running')
})

test('a resync whose minSeq does not advance the cursor is not retried in a loop', async () => {
  const env = resyncHarness({
    watchRun: () => (async function* (): AsyncGenerator<RunEvent> {
      throw new DatabaseClientError('database/events-resync-required', 'Some run events were evicted.', { minSeq: 5 })
    })(),
    runStatus: async () => statusView('running', 5, true),
  })
  await env.runs.execute(tab.id, 'all')
  await waitFor(() => env.watchCalls.length >= 2, 'the resumed watch attempt')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(env.watchCalls, [0, 4], 'a cursor that does not advance stops the retry loop')
})

test('a MySQL target with no database is refused before startRun instead of reaching the driver ER_NO_DB_ERROR', async () => {
  let started = 0
  const mysqlDrivers = {
    apiVersion: 3,
    packs: [{
      id: 'drv', version: '1',
      products: [{ manifest: { id: 'prod', label: 'prod', namespaces: [{ key: 'database', label: '数据库', required: true }], fields: [], secretSlots: [], authoring: {}, features: {} } }],
    }],
  }
  const results = createResultStore({ api: {} as never, fetchSize: () => undefined })
  const runs = createRunStore({
    api: { startRun: async () => { started += 1; return { runId: 'run-1' as never, state: 'running' as const } } } as never,
    editor: { tabOf: () => tab, selectionOf: () => ({ from: 0, to: 0 }), openSqlInTab: () => tab.id },
    drivers: () => mysqlDrivers as never,
    connections: () => [connection],
    connect: async () => true,
    snapshotOf: () => undefined,
    results,
    transactions: { ensureManualTransaction: async () => undefined, beginOptionsFor: () => undefined } as never,
    runOptions: () => ({}),
    ui: { notify: () => undefined, dismissNotice: () => undefined, setOverlay: () => undefined },
  })
  await runs.execute(tab.id, 'all')
  assert.equal(started, 0, 'the run never reaches the Host without a database')
  assert.match(runs.store.get().errors[tab.id]?.message ?? '', /请先选择数据库/)
  assert.equal(runs.runOf(tab.id), undefined)
})

test('explain defaults to the estimated plan, supports an explicit actual plan, stores it per tab and clearPlan drops only the plan', async () => {
  const snapshot = {
    scope: { connectionId: 'a', connectionRevision: 2, driverId: 'drv', productId: 'prod', driverVersion: '1', namespace: [], access: 'read-write' },
    generationId: 'g1', connectionName: 'a', catalogEpoch: 1,
    capabilities: { driverId: 'drv', productId: 'prod', driverVersion: '1', serverVersion: '1', features: { 'query.execute': { state: 'supported' }, 'planner.estimated': { state: 'supported' }, 'planner.analyze': { state: 'supported' } } },
  } as unknown as TargetSnapshot
  const { runs, api, notices, pageGate } = harness({ snapshot })
  const explained: boolean[] = []
  const explainOf = api as { explain: (request: { analyze: boolean }) => Promise<never> }
  explainOf.explain = async (request) => {
    explained.push(request.analyze)
    return { text: `PLAN ${explained.length}`, analyze: request.analyze, scope: snapshot.scope, generationId: 'g1' } as never
  }
  await runs.execute(tab.id, 'all')
  await settle()
  pageGate.resolve()
  await waitFor(() => !runs.isBusy(tab.id), 'the run to finish loading its results')
  assert.ok(runs.runOf(tab.id) !== undefined, 'a finished run stays on the tab')

  await runs.explain(tab.id)
  assert.equal(runs.store.get().plans[tab.id]?.text, 'PLAN 1', 'the plan is stored for the tab that asked for it')
  assert.equal(runs.store.get().plans[tab.id]?.analyze, false, 'the toolbar default does not execute the statement')
  assert.ok(runs.runOf(tab.id) !== undefined, 'asking for a plan keeps the run')
  assert.deepEqual(explained, [false], 'the default request is the estimated plan')
  await runs.explain(tab.id)
  assert.equal(runs.store.get().plans[tab.id]?.text, 'PLAN 2', 'a newer explain replaces the previous plan')
  await runs.explain(tab.id, true)
  assert.equal(runs.store.get().plans[tab.id]?.text, 'PLAN 3')
  assert.equal(runs.store.get().plans[tab.id]?.analyze, true, 'the explicit actual request stores its mode')
  assert.deepEqual(explained, [false, false, true])

  runs.clearPlan(tab.id)
  assert.equal(runs.store.get().plans[tab.id], undefined, 'closing the plan tab drops the plan')
  assert.ok(runs.runOf(tab.id) !== undefined, 'closing the plan tab keeps the run and its results')
  runs.clearPlan(tab.id)
  assert.deepEqual(notices, [])

  // Without a capability probe the click is refused up front (never an error raised on the Host).
  const blind = harness()
  ;(blind.api as { explain: (request: { analyze: boolean }) => Promise<never> }).explain = async () => { throw new Error('explain must not reach the Host') }
  await blind.runs.explain(tab.id)
  assert.equal(blind.runs.store.get().plans[tab.id], undefined)
  assert.equal(blind.runs.store.get().errors[tab.id]?.code, 'client/gated')

  // A driver with estimated plans only can still open the default plan; actual-plan requests are
  // refused before reaching the Host instead of failing on click.
  const estimatedOnly = harness({ snapshot: { ...snapshot, capabilities: { ...snapshot.capabilities, features: { 'query.execute': { state: 'supported' }, 'planner.estimated': { state: 'supported' }, 'planner.analyze': { state: 'unavailable', reason: 'unsupported' } } } } as unknown as TargetSnapshot })
  ;(estimatedOnly.api as { explain: (request: { analyze: boolean }) => Promise<never> }).explain = async (request) => {
    assert.equal(request.analyze, false)
    return { text: 'ESTIMATED', analyze: false, scope: snapshot.scope, generationId: 'g1' } as never
  }
  await estimatedOnly.runs.explain(tab.id)
  assert.equal(estimatedOnly.runs.store.get().plans[tab.id]?.text, 'ESTIMATED')
  assert.equal(estimatedOnly.runs.store.get().plans[tab.id]?.analyze, false)
  ;(estimatedOnly.api as { explain: (request: { analyze: boolean }) => Promise<never> }).explain = async () => { throw new Error('actual plan must not reach the Host') }
  await estimatedOnly.runs.explain(tab.id, true)
  assert.equal(estimatedOnly.runs.store.get().plans[tab.id]?.text, 'ESTIMATED', 'the refused actual request keeps the estimated plan')
  assert.equal(estimatedOnly.runs.store.get().errors[tab.id]?.code, 'client/gated')
})
