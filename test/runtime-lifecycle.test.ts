import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestKernel } from './helpers/kernel.ts'
import { DEFAULT_RUNTIME_CONFIG } from '../packages/data-center/src/host/config.ts'

async function withConnection(env: Awaited<ReturnType<typeof createTestKernel>>) {
  return env.kernel.connectionService.save({
    name: '测试连接', driverId: 'fake', productId: 'fake', options: {}, readOnly: false,
  })
}

test('watchRun early return cancels through the supervisor and releases the session', async () => {
  const env = await createTestKernel({ behavior: { slowMs: 10_000 } })
  try {
    const saved = await withConnection(env)
    const run = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT SLOW' }, { kind: 'user', id: 'u' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const stream = env.kernel.query.watch(run.runId, 0, new AbortController().signal)[Symbol.asyncIterator]()
    const first = await stream.next()
    assert.equal(first.done, false)
    await stream.return?.()
    const terminal = await env.kernel.supervisor.waitForTerminal(run.runId)
    assert.equal(terminal.state, 'cancelled')
    assert.equal(terminal.terminal?.leaseDisposition, 'released')
    const session = env.driver.runtime.opened.at(-1)!
    assert.equal(session.closed, true)
    assert.ok(session.cancelCalls >= 1)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('cancellation that the driver ignores becomes terminal only after the grace destroys the session', async () => {
  const env = await createTestKernel({
    behavior: { ignoreCancel: true, slowMs: 80 },
    config: { ...DEFAULT_RUNTIME_CONFIG, query: { ...DEFAULT_RUNTIME_CONFIG.query, cancelGraceMs: 25, statementTimeoutMs: 10_000, runTimeoutMs: 20_000 } },
  })
  try {
    const saved = await withConnection(env)
    const run = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SLOW' }, { kind: 'user', id: 'u' })
    await new Promise((resolve) => setTimeout(resolve, 15))
    assert.equal(env.kernel.supervisor.cancel(run.runId, 'user').accepted, true)
    assert.equal(env.kernel.supervisor.status(run.runId).run.state, 'stopping')
    const terminal = await env.kernel.supervisor.waitForTerminal(run.runId)
    assert.equal(terminal.state, 'cancelled')
    assert.equal(terminal.terminal?.leaseDisposition, 'destroyed')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('statement timeout is distinct from user cancellation and is terminal once', async () => {
  const env = await createTestKernel({
    behavior: { slowMs: 5000 },
    config: { ...DEFAULT_RUNTIME_CONFIG, query: { ...DEFAULT_RUNTIME_CONFIG.query, statementTimeoutMs: 25, cancelGraceMs: 2000 } },
  })
  try {
    const saved = await withConnection(env)
    const run = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT SLOW' }, { kind: 'user', id: 'u' })
    const terminal = await env.kernel.supervisor.waitForTerminal(run.runId)
    assert.equal(terminal.state, 'failed')
    assert.equal(terminal.terminal?.error?.code, 'database/timeout')
    const status = env.kernel.supervisor.status(run.runId, 0)
    assert.equal(status.events.filter((event) => event.type === 'run/terminal').length, 1)
    assert.equal(status.run.state, 'failed')
  } finally { await env.close() }
})

test('invalidating a connection fails the active generation and never leaks a session', async () => {
  const env = await createTestKernel({ behavior: { slowMs: 5000 } })
  try {
    const saved = await withConnection(env)
    const run = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT SLOW' }, { kind: 'user', id: 'u' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const invalidation = env.kernel.invalidateConnection(saved.id, 'connection-changed')
    const terminal = await env.kernel.supervisor.waitForTerminal(run.runId)
    assert.equal(terminal.state, 'failed')
    assert.equal(terminal.terminal?.error?.code, 'database/target-stale')
    await invalidation
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('invalidating a generation while its driver is still opening cannot strand the drain barrier', async () => {
  const env = await createTestKernel({
    behavior: { connectHangs: true },
    config: {
      connections: { ...DEFAULT_RUNTIME_CONFIG.connections, connectTimeoutMs: 5_000, closeTimeoutMs: 20 },
    },
  })
  try {
    const saved = await withConnection(env)
    const definition = await env.kernel.resolver.resolve({ connectionId: saved.id })
    const opening = env.kernel.sessionRuntime.acquire(definition, 'ephemeral-run', { kind: 'user', id: 'draining-open' })
    const rejected = assert.rejects(opening, (error: { code?: string }) => error.code === 'database/target-stale')
    const deadline = Date.now() + 500
    while (env.kernel.sessionRuntime.metrics().openingSessions === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(env.kernel.sessionRuntime.metrics().openingSessions, 1, 'the lease is recorded before connect settles')

    const started = Date.now()
    await Promise.race([
      env.kernel.sessionRuntime.beginInvalidateConnection(saved.id, 'target-invalidated'),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('generation drain stayed blocked')), 500)),
    ])
    await rejected
    assert.ok(Date.now() - started < 500, 'removing the aborted opening lease wakes the drain immediately')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    assert.equal(env.kernel.sessionRuntime.metrics().generations.length, 0)
  } finally { await env.close() }
})

test('transaction permits are FIFO mutexes; commit is refused while busy', async () => {
  const env = await createTestKernel()
  try {
    const saved = await withConnection(env)
    const def = await env.kernel.resolver.resolve({ connectionId: saved.id })
    const view = await env.kernel.transactionsManager.begin(def, { kind: 'tab', id: 'fifo' })
    const order: string[] = []
    const a = await env.kernel.transactionsManager.checkout(view.id)
    const bPromise = env.kernel.transactionsManager.checkout(view.id).then((permit) => { order.push('b'); return permit })
    const cPromise = env.kernel.transactionsManager.checkout(view.id).then((permit) => { order.push('c'); return permit })
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.deepEqual(order, [])
    await assert.rejects(() => env.kernel.transactionsManager.commit(view.id), (error: { code?: string }) => error.code === 'database/tx-busy')
    a.finish()
    const b = await bPromise
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.deepEqual(order, ['b'])
    b.finish()
    const c = await cPromise
    assert.deepEqual(order, ['b', 'c'])
    c.finish()
    const committed = await env.kernel.transactionsManager.commit(view.id)
    assert.equal(committed.state, 'disposed')
    await assert.rejects(() => env.kernel.transactionsManager.commit(view.id), (error: { code?: string }) => error.code === 'database/not-found')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('concurrent begins by one owner isolate targets: a different namespace conflicts instead of sharing a transaction', async () => {
  const env = await createTestKernel()
  try {
    const saved = await withConnection(env)
    const owner = { kind: 'agent', id: 'planner', sessionId: 'session-1' } as const
    const firstDefinition = await env.kernel.resolver.resolve({ connectionId: saved.id, namespace: ['alpha'] })
    const secondDefinition = await env.kernel.resolver.resolve({ connectionId: saved.id, namespace: ['beta'] })
    const first = env.kernel.transactionsManager.begin(firstDefinition, owner)
    const second = env.kernel.transactionsManager.begin(secondDefinition, owner)
    await assert.rejects(second, (error: { code?: string }) => error.code === 'database/tx-busy')
    const opened = await first
    assert.deepEqual(opened.target.namespace, ['alpha'])
    assert.equal(env.kernel.transactionsManager.list().length, 1)
    assert.equal((await env.kernel.transactionsManager.commit(opened.id)).state, 'disposed')
  } finally { await env.close() }
})

test('a run inside a managed transaction uses the pinned session and updates statement count', async () => {
  const env = await createTestKernel()
  try {
    const saved = await withConnection(env)
    const tx = await env.kernel.transactions.begin({ connectionId: saved.id }, { kind: 'user', id: 'u' })
    const run = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'INSERT INTO t VALUES (1)', transactionId: tx.id }, { kind: 'user', id: 'u' })
    const terminal = await env.kernel.supervisor.waitForTerminal(run.runId)
    assert.equal(terminal.state, 'completed')
    assert.equal(env.kernel.transactionsManager.get(tx.id)?.statementCount, 1)
    assert.equal(env.kernel.transactionsManager.get(tx.id)?.state, 'active')
    const committed = await env.kernel.transactions.commit(tx.id)
    assert.equal(committed.state, 'disposed')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})
