import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestKernel } from './helpers/kernel.ts'

test('kernel: save connection, probe capabilities, run multi-batch result and release the lease', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({
      name: '本地测试', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, secrets: { password: 's3cret' },
    })
    assert.equal(saved.revision, 1)
    assert.equal(saved.secretStatus[0]?.configured, true)
    assert.equal(saved.driverInstalled, true)

    const snapshot = await env.kernel.query.getTargetSnapshot({ connectionId: saved.id, expectedRevision: 1 })
    assert.equal(snapshot.scope.access, 'read-write')
    assert.equal(snapshot.capabilities.features['query.execute']?.state, 'supported')
    assert.equal(env.driver.runtime.opened.length, 1, 'capabilities probe opens a dedicated lease')

    const started = await env.kernel.query.startRun({
      target: { connectionId: saved.id, expectedRevision: 1 }, sql: 'SELECT MANY', maxRows: 10, fetchSize: 3,
    }, { kind: 'user', id: 'tester' })
    const terminal = await env.kernel.supervisor.waitForTerminal(started.runId)
    assert.equal(terminal.state, 'completed')
    assert.equal(terminal.terminal?.leaseDisposition, 'held-for-result-feed')
    const resultId = terminal.resultIds[0]!
    let info = env.kernel.resultStore.info(resultId)
    assert.equal(info.rowCount, 3)
    assert.equal(info.hasMore, true)
    assert.equal(info.sourceClosed, false)
    assert.equal(env.kernel.sources.activeCount(), 1)

    const more = await env.kernel.query.fetchMore({ resultId, count: 3 })
    assert.equal(more.rows.length, 3)
    assert.equal(more.result.rowCount, 6)
    assert.equal(more.result.hasMore, true)
    const last = await env.kernel.query.fetchMore({ resultId, count: 10 })
    assert.equal(last.rows.length, 4)
    assert.equal(last.result.rowCount, 10)
    assert.equal(last.result.hasMore, false)
    assert.equal(last.result.sourceClosed, true)
    assert.equal(env.kernel.sources.activeCount(), 0)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)

    const history = env.kernel.preferences.listHistory({ limit: 10 })
    assert.equal(history.items.length, 1)
    assert.equal(history.items[0]?.outcome, 'completed')
  } finally {
    await env.close()
  }
})
