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
    const listed = await env.kernel.sessionAdmin.listServerSessions({ target })
    assert.deepEqual(listed.items.map((session) => session.id), [1, 42])
    assert.equal(listed.items[0]?.self, true)
    assert.equal(listed.items[1]?.statement, 'SELECT * FROM items')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)

    await assert.rejects(() => env.kernel.sessionAdmin.killServerSession({ target, sessionId: 1 }), (error: unknown) => {
      const candidate = error as { code?: string; message?: string }
      return candidate.code === 'database/permission-denied' && /cannot end itself/.test(candidate.message ?? '')
    })
    assert.deepEqual(env.driver.runtime.killedSessionIds, [])

    await env.kernel.sessionAdmin.killServerSession({ target, sessionId: 42 })
    assert.deepEqual(env.driver.runtime.killedSessionIds, [42])
    await env.kernel.sessionAdmin.killServerSession({ target, sessionId: '42' })
    assert.deepEqual(env.driver.runtime.killedSessionIds, [42, '42'])
    await env.kernel.sessionAdmin.killServerSession({ target, sessionId: 7, mode: 'cancel' })
    assert.deepEqual(env.driver.runtime.opened.flatMap((session) => session.killedModes), ['terminate', 'terminate', 'cancel'], 'the default mode is terminate; cancel stops only the statement')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally {
    await env.close()
  }
})

test('a kill mode the product does not declare in session.kill limits is feature-unavailable before any session opens', async () => {
  const env = await createTestKernel({ behavior: { killModes: ['terminate'] } })
  try {
    const saved = await env.kernel.connectionService.save({
      name: '仅断开', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, secrets: {},
    })
    const target = { connectionId: saved.id, expectedRevision: saved.revision }
    await assert.rejects(() => env.kernel.sessionAdmin.killServerSession({ target, sessionId: 42, mode: 'cancel' }), (error: unknown) => {
      const failure = error as { code?: string; message?: string; details?: { featureId?: string; reason?: string } }
      return failure.code === 'database/feature-unavailable' && failure.details?.featureId === 'session.kill' && failure.details.reason === 'unsupported'
        && /cannot cancel the running statement/.test(failure.message ?? '')
    })
    assert.equal(env.driver.runtime.opened.some((session) => session.killed.length > 0 || session.killedModes.length > 0), false,
      'the refusal comes from the manifest limits: no session is asked to kill anything (the capability probe may still have opened one)')
    await env.kernel.sessionAdmin.killServerSession({ target, sessionId: 42 })
    assert.deepEqual(env.driver.runtime.killedSessionIds, [42])
  } finally {
    await env.close()
  }
})
