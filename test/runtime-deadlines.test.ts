import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_RUNTIME_CONFIG, type RuntimeConfig } from '../packages/data-center/src/host/config.ts'
import { createTestKernel } from './helpers/kernel.ts'

const fastRuntime: RuntimeConfig = {
  ...DEFAULT_RUNTIME_CONFIG,
  connections: { ...DEFAULT_RUNTIME_CONFIG.connections, closeTimeoutMs: 20 },
  query: { ...DEFAULT_RUNTIME_CONFIG.query, statementTimeoutMs: 30, cancelGraceMs: 15, runTimeoutMs: 500 },
}

for (const [action, behavior] of [
  ['rollback', { rollbackHangs: true }],
  ['commit', { commitHangs: true }],
] as const) {
  test(`${action} that ignores its signal is bounded, destroys the session and releases capacity`, async () => {
    const env = await createTestKernel({ behavior, config: fastRuntime })
    try {
      const saved = await env.kernel.connectionService.save({ name: `悬挂${action}`, driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
      const tx = await env.kernel.transactions.begin({ connectionId: saved.id }, { kind: 'user', id: 'deadline' })
      const started = Date.now()
      const view = action === 'rollback'
        ? await env.kernel.transactions.rollback(tx.id)
        : await env.kernel.transactions.commit(tx.id)
      assert.equal(view.state, 'lost')
      assert.ok(Date.now() - started < 500, 'the caller returns on the runtime deadline, not when the driver eventually settles')
      assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0, 'the physical session is destroyed and its slot is released')
      const session = env.driver.runtime.opened.at(-1)!
      assert.equal(action === 'rollback' ? session.rollbackCalls : session.commitCalls, 1)
    } finally { await env.close() }
  })
}

test('cursor.close that ignores the runtime is bounded by the cancel grace and destroys its lease', async () => {
  const env = await createTestKernel({ behavior: { cursorCloseHangs: true, rows: 5 }, config: fastRuntime })
  try {
    const saved = await env.kernel.connectionService.save({ name: '游标关闭', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const definition = await env.kernel.resolver.resolve({ connectionId: saved.id })
    const lease = await env.kernel.sessionRuntime.acquire(definition, 'ephemeral-run', { kind: 'user', id: 'deadline' })
    const outcome = await env.kernel.sessionRuntime.execute(lease, {
      sql: 'SELECT MANY', maxRows: 1, fetchSize: 1, offset: 0, continuable: true, signal: new AbortController().signal,
    })
    assert.equal(outcome.results[0]!.kind === 'rows' && outcome.results[0]!.hasMore, true)
    const started = Date.now()
    await assert.rejects(() => env.kernel.sessionRuntime.closeContinuation(lease), (error: { code?: string }) => error.code === 'database/timeout')
    assert.ok(Date.now() - started < 500)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    assert.equal(env.kernel.sessionRuntime.isBroken(lease), true)
  } finally { await env.close() }
})
