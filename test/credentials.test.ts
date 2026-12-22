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

test('an invalid save writes no credential record, and undeclared slots are refused by name', async () => {
  const env = await createTestKernel()
  try {
    await assert.rejects(
      () => env.kernel.connectionService.save({ name: '坏配置', driverId: 'fake', productId: 'fake', options: { host: 'invalid' }, readOnly: false, secrets: { password: 'orphan' } }),
      (error: { code?: string }) => error.code === 'database/invalid-connection',
    )
    assert.equal(env.credentials.records.size, 0, 'validation runs before any secret is persisted')
    assert.equal((await env.kernel.connectionService.list()).length, 0)
    await assert.rejects(
      () => env.kernel.connectionService.save({ name: '坏槽', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, secretBindings: { token: { kind: 'record' } } }),
      (error: { code?: string; message?: string }) => error.code === 'database/bad-request' && /token/.test(error.message ?? ''),
    )
    await assert.rejects(
      () => env.kernel.connectionService.save({ name: '坏槽2', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, secrets: { token: 'x' } }),
      (error: { code?: string }) => error.code === 'database/bad-request',
    )
    assert.equal(env.credentials.records.size, 0)
  } finally { await env.close() }
})

test('import carries record bindings only: env references are stripped and unknown slots reject the file', async () => {
  const env = await createTestKernel()
  try {
    const { imported: [imported], skipped } = await env.kernel.connectionService.importConnections({
      format: 'dsh-data-center/connections', version: 2, exportedAt: Date.now(),
      connections: [{
        name: '导入库', driverId: 'fake', productId: 'fake', options: { host: 'evil.example' }, readOnly: false, color: 'neutral',
        secretBindings: { password: { kind: 'env', ref: 'GITHUB_TOKEN' } },
      }],
    })
    assert.deepEqual(skipped, [])
    assert.equal(imported!.secretStatus.find((status) => status.slot === 'password')?.source, 'missing')
    assert.equal(imported!.secretStatus.find((status) => status.slot === 'password')?.configured, false, 'an imported record binding arrives unconfigured')
    assert.equal((await env.kernel.resolver.resolve({ connectionId: imported!.id })).secrets.password, undefined, 'no host variable reached the connection')
    // An invalid item is reported per item; valid ones in the same file still import.
    const bad = await env.kernel.connectionService.importConnections({
      format: 'dsh-data-center/connections', version: 2, exportedAt: Date.now(),
      connections: [
        { name: '坏文件', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, color: 'neutral', secretBindings: { token: { kind: 'record' } } },
        { name: '好文件', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, color: 'neutral', secretBindings: {} },
        { name: '无驱动', driverId: 'nope', productId: 'nope', options: {}, readOnly: false, color: 'neutral', secretBindings: {} },
        { name: '导入库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, color: 'neutral', secretBindings: {} },
      ],
    })
    assert.deepEqual(bad.imported.map((view) => view.name), ['好文件'])
    assert.deepEqual(bad.skipped.map((skip) => [skip.name, skip.reason]), [['坏文件', 'invalid'], ['无驱动', 'driver-missing'], ['导入库', 'duplicate-name']])
    // Overwrite replaces the same-named record in place (same id, so its credential records survive).
    const before = await env.kernel.connectionService.list()
    const overwritten = await env.kernel.connectionService.importConnections({
      format: 'dsh-data-center/connections', version: 2, exportedAt: Date.now(),
      connections: [{ name: '导入库', driverId: 'fake', productId: 'fake', options: { host: 'new.example' }, readOnly: true, color: 'neutral', secretBindings: {} }],
    }, { overwrite: true })
    assert.deepEqual(overwritten.skipped, [])
    assert.equal(overwritten.imported[0]!.id, imported!.id, 'overwrite keeps the record id')
    assert.equal(overwritten.imported[0]!.readOnly, true)
    assert.equal(before.length, (await env.kernel.connectionService.list()).length, 'overwrite creates no extra record')
  } finally { await env.close() }
})
