import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestKernel } from './helpers/kernel.ts'

test('v2 session administration: list server sessions, refuse self-kill, kill another session and release the lease', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({
      name: '会话测试', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, secrets: {},
    })
    const target = { connectionId: saved.id, expectedRevision: saved.revision }
    const listed = await env.kernel.catalogService.listServerSessions({ target })
    assert.deepEqual(listed.items.map((session) => session.id), [1, 42])
    assert.equal(listed.items[0]?.self, true)
    assert.equal(listed.items[1]?.statement, 'SELECT * FROM items')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)

    await assert.rejects(() => env.kernel.catalogService.killServerSession({ target, sessionId: 1 }), (error: unknown) => {
      const candidate = error as { code?: string; message?: string }
      return candidate.code === 'database/permission-denied' && /cannot end itself/.test(candidate.message ?? '')
    })
    assert.deepEqual(env.driver.runtime.killedSessionIds, [])

    await env.kernel.catalogService.killServerSession({ target, sessionId: 42 })
    assert.deepEqual(env.driver.runtime.killedSessionIds, [42])
    await env.kernel.catalogService.killServerSession({ target, sessionId: '42' })
    assert.deepEqual(env.driver.runtime.killedSessionIds, [42, '42'])
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally {
    await env.close()
  }
})
