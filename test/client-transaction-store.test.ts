import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseClientError } from '../packages/data-center/src/client/generated-api.ts'
import { createTransactionStore, filterBeginOptions, isolationLabel, transactionLimitsOf } from '../packages/data-center/src/client/store/transactionStore.ts'
import type { TransactionEvent, TransactionView } from '../packages/data-center/src/shared/types.ts'

const txEvent = (seq: number): TransactionEvent => ({
  seq, at: seq, traceId: 'tr_test_trace_0001', type: 'tx/state', transactionId: 'tx_1' as never, state: 'active', action: 'begin',
})

const view = (overrides: Partial<TransactionView> = {}): TransactionView => ({
  id: 'tx_1' as never, owner: { kind: 'tab', id: 't1' }, generationId: 'gen_1', traceId: 'tr_test_trace_0001',
  target: { connectionId: 'c1', connectionRevision: 1, driverId: 'fake', productId: 'fake', driverVersion: '1.0.0', namespace: ['main'], access: 'read-write' },
  state: 'active', inTransaction: true, statementCount: 1, aborted: false, savepoints: [], busy: false, createdAt: 1, lastUsedAt: 1, idleExpiresAt: 2,
  ...overrides,
})

function within<T>(promise: Promise<T>, ms: number, controller: AbortController, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { controller.abort(); reject(new Error(`timed out waiting for ${label}`)) }, ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error) },
    )
  })
}

async function waitUntil(predicate: () => boolean, label: string, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const unused = async (): Promise<never> => { throw new Error('unexpected call') }

test('transaction watch heals an initial afterSeq=0 resync from details.minSeq and receives events', async () => {
  const controller = new AbortController()
  const watched: number[] = []
  let listCalls = 0
  let arrived!: () => void
  const delivered = new Promise<void>((resolve) => { arrived = resolve })
  const api = {
    beginTransaction: unused, commitTransaction: unused, rollbackTransaction: unused,
    listTransactions: async () => { listCalls += 1; return [] },
    watchTransactions: (afterSeq: number, signal: AbortSignal) => {
      watched.push(afterSeq)
      return (async function* (): AsyncGenerator<TransactionEvent> {
        if (afterSeq === 0) throw new DatabaseClientError('database/events-resync-required', 'Some transaction events were evicted.', { minSeq: 7 })
        if (afterSeq === 6) {
          yield txEvent(7)
          arrived()
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      })()
    },
  }
  const store = createTransactionStore({ api: api as never, ui: { notify: () => undefined }, onError: () => undefined })
  const watching = store.watch(controller.signal)
  try {
    await within(delivered, 2_000, controller, 'an event after the resync')
    await waitUntil(() => listCalls >= 2, 'both reloads')
    assert.deepEqual(watched.slice(0, 2), [0, 6], 'the retry resumes at minSeq - 1 instead of 0')
    assert.equal(watched.slice(1).includes(0), false, 'the evicted cursor is never retried')
  } finally {
    controller.abort()
    await watching
  }
})

test('transaction watch reads minSeq from a wrapped cause and resumes without a retry delay', async () => {
  const controller = new AbortController()
  const watched: number[] = []
  let arrived!: () => void
  const delivered = new Promise<void>((resolve) => { arrived = resolve })
  const api = {
    beginTransaction: unused, commitTransaction: unused, rollbackTransaction: unused,
    listTransactions: async () => [],
    watchTransactions: (afterSeq: number, signal: AbortSignal) => {
      watched.push(afterSeq)
      return (async function* (): AsyncGenerator<TransactionEvent> {
        if (afterSeq === 0) {
          throw new Error('stream wrapper', {
            cause: new DatabaseClientError('database/events-resync-required', 'Some transaction events were evicted.', { minSeq: 4 }),
          })
        }
        if (afterSeq === 3) {
          yield txEvent(4)
          arrived()
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      })()
    },
  }
  const store = createTransactionStore({ api: api as never, ui: { notify: () => undefined }, onError: () => undefined })
  const started = Date.now()
  const watching = store.watch(controller.signal)
  try {
    await within(delivered, 2_000, controller, 'an event after the wrapped resync')
    assert.deepEqual(watched.slice(0, 2), [0, 3])
    assert.ok(Date.now() - started < 800, 'resuming with minSeq does not wait for the 1s backoff')
  } finally {
    controller.abort()
    await watching
  }
})

test('transaction watch backs off when a resync error has no usable minSeq', async () => {
  const controller = new AbortController()
  const watched: number[] = []
  let firstAttempt = 0
  let secondAttempt = 0
  const api = {
    beginTransaction: unused, commitTransaction: unused, rollbackTransaction: unused,
    listTransactions: async () => [],
    watchTransactions: (afterSeq: number, signal: AbortSignal) => {
      watched.push(afterSeq)
      const attempt = watched.length
      if (attempt === 1) firstAttempt = Date.now()
      if (attempt === 2) secondAttempt = Date.now()
      return (async function* (): AsyncGenerator<TransactionEvent> {
        if (attempt === 1) throw new DatabaseClientError('database/events-resync-required', 'Some transaction events were evicted.', {})
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      })()
    },
  }
  const store = createTransactionStore({ api: api as never, ui: { notify: () => undefined }, onError: () => undefined })
  const watching = store.watch(controller.signal)
  try {
    await waitUntil(() => watched.length >= 2, 'the backed-off retry', 3_000)
    assert.ok(secondAttempt - firstAttempt >= 800, `the retry was delayed (${secondAttempt - firstAttempt}ms)`)
  } finally {
    controller.abort()
    await watching
  }
})

test('commit reports a server-side ROLLBACK outcome; savepoint and rollbackTo adopt the view the Host answers', async () => {
  const calls: unknown[] = []
  const notifications: string[] = []
  let listed: TransactionView[] = [view()]
  const api = {
    beginTransaction: async (req: unknown) => { calls.push(['begin', req]); return view() },
    savepointTransaction: async (req: unknown) => { calls.push(['savepoint', req]); listed = [view({ savepoints: ['sp1'] })]; return listed[0]! },
    rollbackToSavepoint: async (req: unknown) => { calls.push(['rollbackTo', req]); listed = [view({ savepoints: [], aborted: false })]; return listed[0]! },
    commitTransaction: async (ref: unknown) => { calls.push(['commit', ref]); listed = []; return view({ state: 'disposed', inTransaction: false, outcome: 'ROLLBACK' }) },
    rollbackTransaction: async (ref: unknown) => { calls.push(['rollback', ref]); listed = []; return view({ state: 'disposed', inTransaction: false }) },
    listTransactions: async () => listed,
    watchTransactions: unused,
  }
  const store = createTransactionStore({ api: api as never, ui: { notify: (message: string) => { notifications.push(message) } }, onError: () => undefined })
  await store.reload()
  assert.equal(store.activeForTab('t1')?.aborted, false)

  assert.equal(await store.savepoint('t1', '1 bad'), false, 'an invalid name is refused before any call')
  assert.deepEqual(calls, [])
  assert.equal(notifications.at(-1), '保存点名称只能包含字母、数字和下划线，且以字母或下划线开头。')

  assert.equal(await store.savepoint('t1', 'sp1'), true)
  assert.deepEqual(calls.at(-1), ['savepoint', { target: { connectionId: 'c1', namespace: ['main'] }, transactionId: 'tx_1', name: 'sp1' }])
  assert.deepEqual(store.activeForTab('t1')?.savepoints, ['sp1'])
  assert.equal(notifications.at(-1), '保存点已建立：sp1')

  assert.equal(await store.rollbackTo('t1', 'sp1'), true)
  assert.deepEqual(calls.at(-1), ['rollbackTo', { target: { connectionId: 'c1', namespace: ['main'] }, transactionId: 'tx_1', name: 'sp1' }])
  assert.deepEqual(store.activeForTab('t1')?.savepoints, [])
  assert.equal(notifications.at(-1), '已回滚到保存点：sp1')

  assert.equal(await store.commit('t1'), true)
  assert.deepEqual(calls.at(-1), ['commit', { transactionId: 'tx_1' }])
  assert.equal(notifications.at(-1), '提交实际被服务器回滚：事务中有语句失败。', 'the server outcome decides the message, not the request')
  assert.equal(store.activeForTab('t1'), undefined)
  assert.equal(await store.commit('t1'), false, 'nothing to settle')
})

test('ensureManualTransaction forwards isolation and read-only to beginTransaction', async () => {
  const calls: unknown[] = []
  const api = {
    beginTransaction: async (req: unknown) => { calls.push(req); return view({ isolation: 'serializable' as const, readOnly: true }) },
    savepointTransaction: unused, commitTransaction: unused, rollbackTransaction: unused, listTransactions: async () => [], watchTransactions: unused,
  }
  const store = createTransactionStore({ api: api as never, ui: { notify: () => undefined }, onError: () => undefined })
  const target = { connectionId: 'c1', namespace: ['main'] }
  assert.equal(await store.ensureManualTransaction('t1', target, 'tab.sql'), undefined, 'not in manual mode')
  store.toggleManual('t1')
  const opened = await store.ensureManualTransaction('t1', target, 'tab.sql', { isolation: 'read-committed', readOnly: true })
  assert.deepEqual(calls, [{ target, label: 'tab.sql', isolation: 'read-committed', readOnly: true }])
  assert.equal(opened?.isolation, 'serializable', 'the view is whatever the Host answered')
  assert.equal(opened?.readOnly, true)
  assert.equal(await store.ensureManualTransaction('t1', target, 'tab.sql'), opened, 'an open transaction is reused')
  assert.equal(calls.length, 1)
})

test('per-tab begin options are remembered for the next manual BEGIN and dropped with the tab', () => {
  const api = { beginTransaction: unused, savepointTransaction: unused, commitTransaction: unused, rollbackTransaction: unused, listTransactions: async () => [], watchTransactions: unused }
  const store = createTransactionStore({ api: api as never, ui: { notify: () => undefined }, onError: () => undefined })
  assert.equal(store.beginOptionsFor('t1'), undefined)
  store.setBeginOptions('t1', { isolation: 'serializable' })
  store.setBeginOptions('t1', { readOnly: true })
  assert.deepEqual(store.beginOptionsFor('t1'), { isolation: 'serializable', readOnly: true }, 'each patch only replaces the field it names')
  store.setBeginOptions('t1', { isolation: undefined })
  assert.deepEqual(store.beginOptionsFor('t1'), { readOnly: true })
  const before = store.store.get()
  store.setBeginOptions('t1', { readOnly: true })
  assert.equal(store.store.get(), before, 'an unchanged option does not notify')
  store.setBeginOptions('t1', { readOnly: undefined })
  assert.equal(store.beginOptionsFor('t1'), undefined, 'cleared fields mean "server default" again')
  store.setBeginOptions('t1', { isolation: 'snapshot' })
  store.forgetTab('t1')
  assert.equal(store.beginOptionsFor('t1'), undefined)
})

test('transaction limits are read from the supported feature only, and isolation levels have labels', () => {
  assert.equal(transactionLimitsOf(undefined), undefined)
  assert.equal(transactionLimitsOf({ state: 'unavailable', reason: 'unsupported' }), undefined)
  assert.equal(transactionLimitsOf({ state: 'supported' }), undefined, 'no limits declared')
  assert.equal(transactionLimitsOf({ state: 'supported', limits: { isolations: ['read-committed'], savepoints: 'yes', readOnlyBegin: false } }), undefined, 'a malformed shape is ignored')
  assert.deepEqual(
    transactionLimitsOf({ state: 'supported', limits: { isolations: ['read-committed', 'repeatable-read', 'bogus'], savepoints: true, readOnlyBegin: true } }),
    { isolations: ['read-committed', 'repeatable-read'], savepoints: true, readOnlyBegin: true },
  )
  assert.equal(isolationLabel('read-committed'), '读已提交')
  assert.equal(isolationLabel('serializable'), '串行化')
  assert.equal(isolationLabel('custom-level'), 'custom-level')
})

test('the transaction journal announces an aborted block once and every implicit commit', async () => {
  const controller = new AbortController()
  const notifications: string[] = []
  let arrived!: () => void
  const delivered = new Promise<void>((resolve) => { arrived = resolve })
  const aborted = (seq: number, flag: boolean): TransactionEvent => ({ ...txEvent(seq), action: 'aborted', aborted: flag })
  const api = {
    beginTransaction: unused, savepointTransaction: unused, commitTransaction: unused, rollbackTransaction: unused,
    listTransactions: async () => [],
    watchTransactions: (_afterSeq: number, signal: AbortSignal) => (async function* (): AsyncGenerator<TransactionEvent> {
      yield aborted(1, true)
      yield { ...txEvent(2), action: 'savepoint', savepoint: 'sp1' }
      yield aborted(3, true)
      yield { ...txEvent(4), action: 'implicit-commit' }
      yield { ...txEvent(5), action: 'implicit-commit' }
      arrived()
      await new Promise<void>((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener('abort', () => { resolve() }, { once: true }) })
    })(),
  }
  const store = createTransactionStore({ api: api as never, ui: { notify: (message: string) => { notifications.push(message) } }, onError: () => undefined })
  const watching = store.watch(controller.signal)
  try {
    await within(delivered, 2_000, controller, 'the journal events')
    assert.deepEqual(notifications, [
      '事务中有语句失败：事务已中止，后续语句会被拒绝，提交将实际回滚。',
      '这条语句隐式提交了事务（例如 DDL）；事务已结束，下一条语句在事务外运行。',
      '这条语句隐式提交了事务（例如 DDL）；事务已结束，下一条语句在事务外运行。',
    ])
  } finally {
    controller.abort()
    await watching
  }
})

test('an aborted block that recovers through ROLLBACK TO notifies again when it aborts a second time', async () => {
  const controller = new AbortController()
  const notifications: string[] = []
  let delivered!: () => void
  const done = new Promise<void>((resolve) => { delivered = resolve })
  const aborted = (seq: number, flag: boolean): TransactionEvent => ({ ...txEvent(seq), action: 'aborted', aborted: flag })
  const api = {
    beginTransaction: unused, savepointTransaction: unused, commitTransaction: unused, rollbackTransaction: unused,
    listTransactions: async () => [],
    watchTransactions: (_afterSeq: number, signal: AbortSignal) => (async function* (): AsyncGenerator<TransactionEvent> {
      yield aborted(1, true)
      yield aborted(2, false)
      yield aborted(3, true)
      delivered()
      await new Promise<void>((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true }) })
    })(),
  }
  const store = createTransactionStore({ api: api as never, ui: { notify: (message: string) => { notifications.push(message) } }, onError: () => undefined })
  const watching = store.watch(controller.signal)
  try {
    await within(done, 2_000, controller, 'recovered then re-aborted events')
    assert.equal(notifications.filter((message) => message.startsWith('事务中有语句失败')).length, 2)
  } finally {
    controller.abort()
    await watching
  }
})

test('BEGIN options are filtered against the rebound target limits', () => {
  const limits = transactionLimitsOf({ state: 'supported', limits: { isolations: ['read-committed'], savepoints: true, readOnlyBegin: true } })
  assert.deepEqual(filterBeginOptions({ isolation: 'read-committed', readOnly: true }, limits), { isolation: 'read-committed', readOnly: true })
  assert.deepEqual(filterBeginOptions({ isolation: 'serializable', readOnly: true }, limits), { readOnly: true }, 'an unsupported isolation is dropped, the supported read-only survives')
  assert.equal(filterBeginOptions({ isolation: 'serializable', readOnly: true }, transactionLimitsOf({ state: 'supported', limits: { isolations: ['read-committed'], savepoints: true, readOnlyBegin: false } })), undefined)
  assert.equal(filterBeginOptions(undefined, limits), undefined)
})
