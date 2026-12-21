import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestKernel } from './helpers/kernel.ts'
import { credentialRecordKey } from './helpers/credential-util.ts'
import { resolveSecrets } from '../packages/data-center/src/host/storage/credentials.ts'

test('record keys are derived from stable connection id and slot, never from the display name', () => {
  const a = credentialRecordKey('c0a1', 'password')
  assert.equal(a, credentialRecordKey('c0a1', 'password'))
  assert.notEqual(a, credentialRecordKey('c0a2', 'password'))
  assert.notEqual(a, credentialRecordKey('c0a1', 'token'))
  assert.match(a, /^dsh-data-center\/c[a-f0-9]+-password$/)
})

test('two Chinese / similar connection names cannot share credentials', async () => {
  const env = await createTestKernel()
  try {
    const one = await env.kernel.connectionService.save({ name: '生产数据库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, secrets: { password: 'one' } })
    const two = await env.kernel.connectionService.save({ name: 'Production_数据库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, secrets: { password: 'two' } })
    const oneDef = await env.kernel.resolver.resolve({ connectionId: one.id })
    const twoDef = await env.kernel.resolver.resolve({ connectionId: two.id })
    assert.equal(oneDef.secrets.password, 'one')
    assert.equal(twoDef.secrets.password, 'two')
    assert.notEqual(oneDef.secretFingerprint, twoDef.secretFingerprint)
    await env.kernel.connectionService.delete(one.id)
    assert.equal(await env.credentials.readRecord(credentialRecordKey(one.id, 'password')), undefined)
    assert.equal((await env.credentials.readRecord(credentialRecordKey(two.id, 'password')))?.key, 'two')
  } finally { await env.close() }
})

test('credential rotation changes the generation fingerprint and drains without changing the record revision', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '轮换库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, secrets: { password: 'before' } })
    const before = await env.kernel.query.getTargetSnapshot({ connectionId: saved.id })
    await env.credentials.modifyRecord(credentialRecordKey(saved.id, 'password'), async () => ({ kind: 'api-key', key: 'after' }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    const after = await env.kernel.query.getTargetSnapshot({ connectionId: saved.id })
    assert.notEqual(before.generationId, after.generationId)
    assert.equal((await env.kernel.resolver.resolve({ connectionId: saved.id })).secrets.password, 'after')
    assert.equal((await env.kernel.connectionService.list()).find((item) => item.id === saved.id)?.revision, 1)
  } finally { await env.close() }
})

test('missing required secrets fail closed and never fall back to a name-derived env ref', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '缺密码', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const def = await env.kernel.resolver.resolve({ connectionId: saved.id })
    assert.equal(def.secrets.password, undefined)
    // fake's password slot is optional; resolveSecrets directly enforces required slots.
    await assert.rejects(() => resolveSecrets(env.credentials, { id: saved.id, secretBindings: { password: { kind: 'env', ref: '__DC_TEST_MISSING__' } } }, [{ key: 'password', required: true }]), (error: { code?: string }) => error.code === 'database/secret-missing')
  } finally { await env.close() }
})
