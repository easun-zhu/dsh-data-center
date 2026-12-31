import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_RUNTIME_CONFIG } from '../packages/data-center/src/host/config.ts'
import { createTestKernel } from './helpers/kernel.ts'

test('explicit connect keeps one warm browse lease, metadata reuses it, and idle expiry releases it', async () => {
  const env = await createTestKernel({ config: { ...DEFAULT_RUNTIME_CONFIG, browse: { idleMs: 50, maxPinned: 4 } } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '热连接', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id, expectedRevision: saved.revision }
    const view = await env.kernel.connectionSessions.connect(saved.id, saved.revision)
    assert.equal(view.state, 'connected')
    assert.equal(view.connectionId, saved.id)
    assert.equal(view.busy, false)
    assert.equal(env.kernel.connectionSessions.list().length, 1)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 1)

    const namespaces = await env.kernel.catalogService.listNamespaces({ target })
    assert.deepEqual(namespaces.items, ['main'])
    assert.equal(namespaces.defaultNamespace, 'main', 'the driver default marker survives the Host catalog response')
    const openedAfterCapabilityProbe = env.driver.runtime.opened.length
    // Capabilities are cached now, so listObjects must run on the pinned lease and open no new session.
    const objects = await env.kernel.catalogService.listObjects({ target, namespace: ['main'] })
    assert.equal(objects.items.length, 1)
    assert.equal(env.driver.runtime.opened.length, openedAfterCapabilityProbe)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 1)

    await env.kernel.sweep(Date.now() + 1_000)
    assert.equal(env.kernel.connectionSessions.list().length, 0)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    // An idle release is not a connection revision/generation change: reconnect succeeds immediately.
    const again = await env.kernel.connectionSessions.connect(saved.id, saved.revision)
    assert.equal(again.state, 'connected')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 1)
  } finally { await env.close() }
})

test('a driver session invalidated without an operation is retired by the sweeper and announced as disconnected', async () => {
  const env = await createTestKernel({ config: { ...DEFAULT_RUNTIME_CONFIG, browse: { idleMs: 600_000, maxPinned: 4 } } })
  try {
    const saved = await env.kernel.connectionService.save({ name: 'JVM 退出', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    await env.kernel.connectionSessions.connect(saved.id, saved.revision)
    const pinned = env.driver.runtime.opened.at(-1)!
    const afterConnect = env.kernel.terminalProcessor.status(0).nextSeq

    // Simulates a JDBC JVM exit: the driver session knows it is gone before any statement runs.
    pinned.closed = true
    await env.kernel.sweep()

    assert.equal(env.kernel.connectionSessions.list().length, 0, 'the stale warm pin is no longer reported as connected')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0, 'the invalidated lease is destroyed')
    const invalidations = env.kernel.terminalProcessor.status(afterConnect - 1).events
      .filter((event) => event.kind === 'connection' && event.id === saved.id)
    assert.equal(invalidations.length, 1, 'clients are told to refresh the connection session list')

    // Once retired, reconnecting opens a fresh driver session instead of reusing the dead pin.
    const beforeReconnect = env.driver.runtime.opened.length
    const reconnected = await env.kernel.connectionSessions.connect(saved.id, saved.revision)
    assert.equal(reconnected.state, 'connected')
    assert.equal(env.driver.runtime.opened.length, beforeReconnect + 1)
    assert.equal(env.driver.runtime.opened.at(-1)?.closed, false)
  } finally { await env.close() }
})

test('connect replaces a dead warm session in the same gesture and SQL runs without a throwaway first failure', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '瞬时恢复', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    await env.kernel.connectionSessions.connect(saved.id, saved.revision)
    const dead = env.driver.runtime.opened.at(-1)!
    dead.closed = true

    // No sweeper tick: the connect gesture itself notices the dead physical session and dials anew.
    const beforeConnect = env.driver.runtime.opened.length
    const connected = await env.kernel.connectionSessions.connect(saved.id, saved.revision)
    assert.equal(connected.state, 'connected')
    assert.equal(env.driver.runtime.opened.length, beforeConnect + 1)
    assert.notEqual(env.driver.runtime.opened.at(-1), dead)

    const run = await env.kernel.query.startRun({
      target: { connectionId: saved.id, expectedRevision: saved.revision }, sql: 'SELECT ONE',
    }, { kind: 'user', id: 'u' })
    const terminal = await env.kernel.supervisor.waitForTerminal(run.runId)
    assert.equal(terminal.state, 'completed', 'the first SQL execution succeeds against a fresh JDBC session')
  } finally { await env.close() }
})

test('metadata browse transparently replaces a warm session that died without a sweeper tick', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '元数据瞬时恢复', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id, expectedRevision: saved.revision }
    await env.kernel.connectionSessions.connect(saved.id, saved.revision)
    env.driver.runtime.opened.at(-1)!.closed = true

    const namespaces = await env.kernel.catalogService.listNamespaces({ target })
    assert.deepEqual(namespaces.items, ['main'], 'the first metadata request does not fail on the stale warm session')
    assert.equal(env.kernel.connectionSessions.list().length, 0, 'the dead pin was removed and the read used a fresh lease')
  } finally { await env.close() }
})

test('explicit disconnect settles the warm lease and active transactions, then allows a fresh connect', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '可断开连接', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id, expectedRevision: saved.revision }
    await env.kernel.connectionSessions.connect(saved.id, saved.revision)
    await env.kernel.transactions.begin(target, { kind: 'tab', id: 't1' })
    assert.equal(env.kernel.transactionsManager.activeCount(), 1)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 2)

    await env.kernel.disconnectConnection(saved.id)
    assert.equal(env.kernel.connectionSessions.list().length, 0)
    assert.equal(env.kernel.transactionsManager.activeCount(), 0)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    assert.equal(env.kernel.sessionRuntime.metrics().generations.every((generation) => generation.state !== 'closed'), true)
    // Disconnect does not delete or revoke the saved connection.
    assert.notEqual(env.kernel.records.get(saved.id), undefined)
    const reconnected = await env.kernel.connectionSessions.connect(saved.id, saved.revision)
    assert.equal(reconnected.state, 'connected')
    await env.kernel.disconnectConnection(saved.id)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('connection definition changes invalidate a pin, and the retained-session cap evicts the least recently used idle pin', async () => {
  const env = await createTestKernel({ config: { ...DEFAULT_RUNTIME_CONFIG, browse: { idleMs: 600_000, maxPinned: 1 } } })
  try {
    const first = await env.kernel.connectionService.save({ name: '第一个', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const second = await env.kernel.connectionService.save({ name: '第二个', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    await env.kernel.connectionSessions.connect(first.id, first.revision)
    await env.kernel.connectionSessions.connect(second.id, second.revision)
    assert.deepEqual(env.kernel.connectionSessions.list().map((view) => view.connectionId), [second.id])
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 1)
    const saved = await env.kernel.connectionService.save({ id: second.id, expectedRevision: second.revision, name: '第二个（已改）', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    assert.equal(env.kernel.connectionSessions.list().length, 0)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    const view = await env.kernel.connectionSessions.connect(saved.id, saved.revision)
    assert.equal(view.state, 'connected')
  } finally { await env.close() }
})

test('concurrent connect gestures share one dial and one warm lease', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '并发连接', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const before = env.driver.runtime.opened.length
    const [left, right] = await Promise.all([
      env.kernel.connectionSessions.connect(saved.id, saved.revision),
      env.kernel.connectionSessions.connect(saved.id, saved.revision),
    ])
    assert.equal(left.generationId, right.generationId)
    assert.equal(env.driver.runtime.opened.length - before, 1)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 1)
  } finally { await env.close() }
})

test('explicit disconnect cancels the connection’s dedicated run lease and leaves no query running', async () => {
  const env = await createTestKernel({ behavior: { slowMs: 5_000 } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '断开取消', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    await env.kernel.connectionSessions.connect(saved.id, saved.revision)
    const run = await env.kernel.query.startRun({ target: { connectionId: saved.id, expectedRevision: saved.revision }, sql: 'SELECT SLOW' }, { kind: 'user', id: 'u' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 2)
    await env.kernel.disconnectConnection(saved.id)
    const terminal = await env.kernel.supervisor.waitForTerminal(run.runId)
    assert.equal(terminal.state, 'cancelled')
    assert.equal(env.kernel.connectionSessions.list().length, 0)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    assert.equal(env.driver.runtime.opened.filter((session) => !session.closed).length, 0)
  } finally { await env.close() }
})
