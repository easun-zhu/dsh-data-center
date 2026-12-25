import test from 'node:test'
import assert from 'node:assert/strict'
import type { ProductManifest } from '@dsh-data-center/driver-sdk/wire'
import { DIAGNOSTICS_POLL_MS, createDiagnosticsPoller, diagnosticsRows, sortedCounters } from '../packages/data-center/src/client/workbench/diagnostics.ts'
import type { DiagnosticsView } from '../packages/data-center/src/shared/types.ts'

/** Only `id` and `label` are read by `diagnosticsRows`; the rest of the manifest is irrelevant here. */
const product = (id: string, label: Readonly<Record<string, string>>): { readonly manifest: ProductManifest } =>
  ({ manifest: { id, label } as unknown as ProductManifest })

const view: DiagnosticsView = {
  metrics: {
    at: 1_700_000_000_000, openSessions: 3, busySessions: 1, idleSessions: 1, zombieSessions: 1,
    activeRuns: 2, queuedRuns: 4, resultSources: 5, activeTransactions: 6, taskQueue: 7,
    generations: [
      { id: 'g-2', connectionId: 'conn-b', state: 'active', leases: 1 },
      { id: 'g-1', connectionId: 'conn-a', state: 'draining', leases: 0 },
    ],
    counters: { results: 9, started: 10, failed: 1, Forced: 2, 'a.b/c': 3 },
  },
  config: { limits: {}, ranges: {}, settings: { values: {}, source: 'config' }, source: 'config' },
  drivers: {
    apiVersion: 3,
    packs: [
      { id: 'postgres', version: '1.2.3', label: { zh: 'PostgreSQL 驱动', en: 'PostgreSQL driver' }, products: [product('pg', { zh: 'PostgreSQL', en: 'PostgreSQL' }), product('pg-legacy', {})] },
      { id: 'mysql', version: '8.0.0', label: {}, products: [] },
    ],
  },
  version: '2.0.0-test',
}

test('diagnosticsRows flattens the gauges in display order: 会话 → 运行 → 资源, plain-digit values', () => {
  const rows = diagnosticsRows(view)
  assert.equal(rows.sampledAt, 1_700_000_000_000)
  assert.equal(rows.version, '2.0.0-test')
  assert.deepEqual(rows.metrics.map((row) => row.key), [
    'openSessions', 'busySessions', 'idleSessions', 'zombieSessions',
    'activeRuns', 'queuedRuns',
    'resultSources', 'activeTransactions', 'taskQueue', 'generations',
  ])
  assert.deepEqual(rows.metrics.map((row) => row.group), ['会话', '会话', '会话', '会话', '运行', '运行', '资源', '资源', '资源', '资源'])
  assert.deepEqual(rows.metrics.map((row) => row.value), ['3', '1', '1', '1', '2', '4', '5', '6', '7', '2'], 'generation 数 is the list length')
  assert.deepEqual(rows.metrics[0], { key: 'openSessions', group: '会话', label: '打开的会话', value: '3' })
  assert.deepEqual(rows.metrics[3], { key: 'zombieSessions', group: '会话', label: '僵尸会话', value: '1' })
})

test('diagnosticsRows keeps generations in Host order and copies id / connection / state / leases', () => {
  const rows = diagnosticsRows(view)
  assert.deepEqual(rows.generations, [
    { id: 'g-2', connectionId: 'conn-b', state: 'active', leases: 1 },
    { id: 'g-1', connectionId: 'conn-a', state: 'draining', leases: 0 },
  ])
  assert.deepEqual(diagnosticsRows({ ...view, metrics: { ...view.metrics, generations: [] } }).generations, [])
})

test('counters are sorted by key in code-unit order so the table is stable across polls', () => {
  const rows = diagnosticsRows(view)
  assert.deepEqual(rows.counters.map((row) => row.key), ['Forced', 'a.b/c', 'failed', 'results', 'started'])
  assert.deepEqual(rows.counters.map((row) => row.value), ['2', '3', '1', '9', '10'])
  assert.deepEqual(rows.counters[0], { key: 'Forced', group: '计数器', label: 'Forced', value: '2' })
  assert.deepEqual(sortedCounters({}), [])
  assert.deepEqual(sortedCounters({ b: 1, a: 2, '10': 3, '9': 4 }).map((row) => row.key), ['10', '9', 'a', 'b'], 'keys compare as strings')
  assert.deepEqual(diagnosticsRows({ ...view, metrics: { ...view.metrics, counters: {} } }).counters, [])
})

test('driver rows list id, version, the zh label (falling back to the id) and the joined product labels (falling back to product ids)', () => {
  assert.deepEqual(diagnosticsRows(view).drivers, [
    { id: 'postgres', version: '1.2.3', label: 'PostgreSQL 驱动', products: 'PostgreSQL、pg-legacy' },
    { id: 'mysql', version: '8.0.0', label: 'mysql', products: '' },
  ])
  assert.deepEqual(diagnosticsRows({ ...view, drivers: { apiVersion: 3, packs: [] } }).drivers, [])
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (cause: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
/** Lets every pending microtask of the poller settle; `setImmediate` is never mocked below. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

test('poller drops the response of a poll that lands after stop(), and keeps the last snapshot when a later poll fails', async () => {
  const pending: Array<ReturnType<typeof deferred<DiagnosticsView>>> = []
  const poller = createDiagnosticsPoller({ diagnostics: () => { const d = deferred<DiagnosticsView>(); pending.push(d); return d.promise } }, 1_000)
  assert.equal(poller.polling(), false)
  assert.deepEqual(poller.store.get(), { view: undefined, error: undefined, loading: false })

  poller.start()
  assert.equal(pending.length, 1, 'start() fetches immediately')
  assert.equal(poller.polling(), true)
  assert.equal(poller.store.get().loading, true, 'the first fetch shows as loading')
  poller.start()
  assert.equal(pending.length, 1, 'start() is idempotent')

  poller.stop()
  assert.equal(poller.polling(), false)
  assert.equal(poller.store.get().loading, false, 'stop() clears the loading flag of the poll it dropped')
  pending[0].resolve(view)
  await settle()
  assert.equal(poller.store.get().view, undefined, 'a late response after stop() is discarded')

  poller.start()
  assert.equal(pending.length, 2)
  pending[1].resolve(view)
  await settle()
  assert.deepEqual(poller.store.get(), { view, error: undefined, loading: false })

  const refreshing = poller.refresh()
  assert.equal(pending.length, 3, 'refresh() fetches immediately')
  assert.equal(poller.store.get().loading, true, 'a manual refresh shows as loading')
  pending[2].reject(new Error('boom'))
  await refreshing
  assert.equal(poller.store.get().view, view, 'the last snapshot survives a failed poll')
  assert.deepEqual(poller.store.get().error, { code: 'client/error', message: 'boom', details: undefined })
  assert.equal(poller.store.get().loading, false)
  poller.stop()
})

test('poller polls on the default 5 s period while started and stops cleanly', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  assert.equal(DIAGNOSTICS_POLL_MS, 5_000)
  let calls = 0
  const poller = createDiagnosticsPoller({ diagnostics: async () => { calls += 1; return view } })
  poller.start()
  await settle()
  assert.equal(calls, 1)
  assert.equal(poller.store.get().view, view)
  t.mock.timers.tick(DIAGNOSTICS_POLL_MS - 1)
  await settle()
  assert.equal(calls, 1, 'nothing before the period elapses')
  t.mock.timers.tick(1)
  await settle()
  assert.equal(calls, 2)
  assert.equal(poller.store.get().loading, false, 'interval polls do not flash the loading flag')
  poller.stop()
  t.mock.timers.tick(DIAGNOSTICS_POLL_MS * 3)
  await settle()
  assert.equal(calls, 2, 'stop() clears the interval')
})
