import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createTestKernel } from './helpers/kernel.ts'
import { activeCredentialKey, credentialRecordKey } from './helpers/credential-util.ts'
import { createFakeDriver } from './helpers/fake-driver.ts'
import type { JsonObject } from '@dsh-data-center/driver-sdk/wire'
import {
  resolveSecrets, setSecretRecord, stagedCredentialRecordKey,
} from '../packages/data-center/src/host/storage/credentials.ts'

test('legacy stable record keys derive from connection id and slot, never from the display name', () => {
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
    const oneKey = activeCredentialKey(env, one.id, 'password')
    const twoKey = activeCredentialKey(env, two.id, 'password')
    assert.equal(oneDef.secrets.password, 'one')
    assert.equal(twoDef.secrets.password, 'two')
    assert.notEqual(oneDef.secretFingerprint, twoDef.secretFingerprint)
    assert.notEqual(oneKey, twoKey)
    await env.kernel.connectionService.delete(one.id)
    assert.equal(await env.credentials.readRecord(oneKey), undefined)
    assert.equal((await env.credentials.readRecord(twoKey))?.key, 'two')
  } finally { await env.close() }
})

test('credential rotation changes the generation fingerprint and drains without changing the record revision', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '轮换库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, secrets: { password: 'before' } })
    const before = await env.kernel.query.getTargetSnapshot({ connectionId: saved.id })
    const beforeDefinition = await env.kernel.resolver.resolve({ connectionId: saved.id })
    const passwordDigest = createHash('sha256').update('before').digest('hex')
    assert.notEqual(beforeDefinition.secretFingerprint, passwordDigest, 'the internal rotation fingerprint is keyed, never a raw password digest')
    assert.match(before.generationId, /^g_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, 'the public generation id is random and carries no target digest')
    assert.equal(before.generationId.includes(passwordDigest.slice(0, 16)), false)
    const key = activeCredentialKey(env, saved.id, 'password')
    await env.credentials.modifyRecord(key, async () => ({ kind: 'api-key', key: 'after' }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    const after = await env.kernel.query.getTargetSnapshot({ connectionId: saved.id })
    assert.notEqual(before.generationId, after.generationId)
    assert.equal((await env.kernel.resolver.resolve({ connectionId: saved.id })).secrets.password, 'after')
    assert.equal((await env.kernel.connectionService.list()).find((item) => item.id === saved.id)?.revision, 1)
  } finally { await env.close() }
})

test('testing an edited connection reuses its stored credential only for the same endpoint', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({
      name: 'endpoint-bound', driverId: 'fake', productId: 'fake', options: { host: 'old.example' }, readOnly: false,
      secrets: { password: 'OLD-SECRET' },
    })
    const same = await env.kernel.resolver.draft({
      id: saved.id, driverId: saved.driverId, productId: saved.productId, options: saved.options, readOnly: false,
    })
    assert.equal(same.definition.secrets.password, 'OLD-SECRET')

    const changed = await env.kernel.resolver.draft({
      id: saved.id, driverId: saved.driverId, productId: saved.productId, options: { host: 'new.example' }, readOnly: false,
    })
    assert.equal('password' in changed.definition.secrets, false, 'changing the target must never attach the old endpoint credential')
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

test('v3 import declares credential slots only and never turns file content into Host references', async () => {
  const env = await createTestKernel()
  try {
    const { imported: [imported], skipped } = await env.kernel.connectionService.importConnections({
      format: 'dsh-data-center/connections', version: 3, exportedAt: Date.now(),
      connections: [{
        name: '导入库', driverId: 'fake', productId: 'fake', options: { host: 'evil.example' }, readOnly: false, color: 'neutral',
        secretSlots: ['password'],
      }],
    })
    assert.deepEqual(skipped, [])
    assert.equal(imported!.secretStatus.find((status) => status.slot === 'password')?.source, 'missing')
    assert.equal(imported!.secretStatus.find((status) => status.slot === 'password')?.configured, false, 'an imported record binding arrives unconfigured')
    assert.equal((await env.kernel.resolver.resolve({ connectionId: imported!.id })).secrets.password, undefined, 'no host variable reached the connection')
    assert.deepEqual((await env.kernel.connectionService.exportConnections()).connections[0]?.secretSlots, ['password'])
    const bad = await env.kernel.connectionService.importConnections({
      format: 'dsh-data-center/connections', version: 3, exportedAt: Date.now(),
      connections: [
        { name: '坏文件', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, color: 'neutral', secretSlots: ['token'] },
        { name: '重复槽位', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, color: 'neutral', secretSlots: ['password', 'password'] },
        { name: '好文件', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, color: 'neutral', secretSlots: [] },
        { name: '无驱动', driverId: 'nope', productId: 'nope', options: {}, readOnly: false, color: 'neutral', secretSlots: [] },
        { name: '导入库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, color: 'neutral', secretSlots: [] },
      ],
    })
    assert.deepEqual(bad.imported.map((view) => view.name), ['好文件'])
    assert.deepEqual(bad.skipped.map((skip) => [skip.name, skip.reason]), [
      ['坏文件', 'invalid'], ['重复槽位', 'invalid'], ['无驱动', 'driver-missing'], ['导入库', 'duplicate-name'],
    ])
  } finally { await env.close() }
})

type TestEnv = Awaited<ReturnType<typeof createTestKernel>>

/** The default fake driver has a single secret slot; this one has both a record slot and an env slot. */
async function seedMultiSlotConnection(env: TestEnv) {
  const driver = createFakeDriver('multi')
  const manifest = driver.contribution.manifest
  await env.catalog.register({
    ...driver.contribution,
    manifest: {
      ...manifest,
      id: 'fake-multi' as typeof manifest.id,
      products: [{
        ...manifest.products[0]!,
        secretSlots: [
          { key: 'password', label: 'Password', required: true },
          { key: 'apiToken', label: 'API Token', required: false },
        ],
      }],
    },
  })
  return await env.kernel.connectionService.save({
    name: '多槽连接', driverId: 'fake-multi', productId: 'multi', options: {}, readOnly: false,
    secrets: { password: 'kept-password' },
    secretBindings: { apiToken: { kind: 'env', ref: 'DC_TEST_IMPORT_ENV' } },
  })
}

function multiSlotImport(secretSlots: readonly string[], options: JsonObject = {}, driverId = 'fake-multi', productId = 'multi') {
  return {
    format: 'dsh-data-center/connections' as const, version: 3 as const, exportedAt: Date.now(),
    connections: [{ name: '多槽连接', driverId, productId, options, readOnly: false, color: 'neutral' as const, secretSlots }],
  }
}

test('overwrite preserves Host credentials only for an unchanged endpoint and declared slots', async () => {
  const env = await createTestKernel()
  const previousEnv = process.env.DC_TEST_IMPORT_ENV
  try {
    process.env.DC_TEST_IMPORT_ENV = 'from-env'
    const saved = await seedMultiSlotConnection(env)
    const initial = await env.kernel.connectionService.exportConnections()
    assert.deepEqual(initial.connections.find((item) => item.name === '多槽连接')?.secretSlots, ['apiToken', 'password'])
    assert.equal(JSON.stringify(initial).includes('DC_TEST_IMPORT_ENV'), false, 'the Host env reference never enters an export')

    const first = await env.kernel.connectionService.importConnections(
      multiSlotImport(['apiToken', 'password']), { overwrite: true },
    )
    assert.deepEqual(first.skipped, [])
    assert.equal(first.imported[0]!.id, saved.id)
    const sameDefinition = await env.kernel.resolver.resolve({ connectionId: saved.id })
    assert.equal(sameDefinition.secrets.password, 'kept-password')
    assert.equal(sameDefinition.secrets.apiToken, 'from-env')

    const second = await env.kernel.connectionService.importConnections(
      multiSlotImport(['password']), { overwrite: true },
    )
    assert.deepEqual(second.skipped, [])
    const undeclared = await env.kernel.resolver.resolve({ connectionId: saved.id })
    assert.equal(undeclared.secrets.password, 'kept-password')
    assert.equal('apiToken' in undeclared.secrets, false, 'an omitted slot is removed instead of being inherited implicitly')

    const duplicate = await env.kernel.connectionService.importConnections(multiSlotImport([]))
    assert.deepEqual(duplicate.imported, [])
    assert.deepEqual(duplicate.skipped.map((skip) => [skip.name, skip.reason]), [['多槽连接', 'duplicate-name']])
  } finally {
    if (previousEnv === undefined) delete process.env.DC_TEST_IMPORT_ENV; else process.env.DC_TEST_IMPORT_ENV = previousEnv
    await env.close()
  }
})

test('changing an overwrite endpoint removes the old record and env bindings instead of carrying them to the new target', async () => {
  const env = await createTestKernel()
  const previousEnv = process.env.DC_TEST_IMPORT_ENV
  try {
    process.env.DC_TEST_IMPORT_ENV = 'from-env'
    const saved = await seedMultiSlotConnection(env)
    const oldPasswordKey = activeCredentialKey(env, saved.id, 'password')
    const changed = await env.kernel.connectionService.importConnections(
      multiSlotImport(['password'], { host: 'new.example' }), { overwrite: true },
    )
    assert.deepEqual(changed.skipped, [])
    assert.equal(changed.imported[0]!.id, saved.id)
    assert.equal(changed.imported[0]!.options.host, 'new.example')
    await assert.rejects(
      () => env.kernel.resolver.resolve({ connectionId: saved.id }),
      (error: { code?: string }) => error.code === 'database/secret-missing',
      'the old password must not reach the new host',
    )
    assert.equal(await env.credentials.readRecord(oldPasswordKey), undefined, 'the old record is removed')
    assert.deepEqual(changed.imported[0]!.secretStatus, [
      { slot: 'password', configured: false, source: 'missing', writable: true },
      { slot: 'apiToken', configured: false, source: 'missing', writable: true },
    ])

    const updated = await env.kernel.connectionService.save({
      id: saved.id, expectedRevision: changed.imported[0]!.revision, name: '多槽连接', driverId: saved.driverId, productId: saved.productId,
      options: changed.imported[0]!.options, readOnly: false, secrets: { password: 'new-password' },
    })
    assert.equal(updated.id, saved.id)
    assert.equal((await env.kernel.resolver.resolve({ connectionId: saved.id })).secrets.password, 'new-password')
  } finally {
    if (previousEnv === undefined) delete process.env.DC_TEST_IMPORT_ENV; else process.env.DC_TEST_IMPORT_ENV = previousEnv
    await env.close()
  }
})

test('saving an explicit record placeholder after an endpoint change cannot resurrect the previous password', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({
      name: '改地址', driverId: 'fake', productId: 'fake', options: { host: 'old.example' }, readOnly: false,
      secrets: { password: 'old-password' },
    })
    const oldKey = activeCredentialKey(env, saved.id, 'password')
    const edited = await env.kernel.connectionService.save({
      id: saved.id, expectedRevision: saved.revision, name: saved.name, driverId: saved.driverId, productId: saved.productId,
      options: { ...saved.options, host: 'new.example' }, readOnly: saved.readOnly, secretBindings: { password: { kind: 'record' } },
    })
    assert.equal(edited.id, saved.id)
    assert.equal((await env.kernel.resolver.resolve({ connectionId: saved.id })).secrets.password, undefined)
    assert.equal(await env.credentials.readRecord(oldKey), undefined)
    assert.equal(env.kernel.records.get(saved.id)?.secretBindings.password, undefined, 'an empty placeholder must not remain as a dangling record binding')

    const metadataOnly = await env.kernel.connectionService.save({
      id: saved.id, expectedRevision: edited.revision, name: '改地址', driverId: saved.driverId, productId: saved.productId,
      options: { ...saved.options, port: 4321 }, readOnly: false, secrets: { password: 'fresh' },
    })
    assert.equal(metadataOnly.id, saved.id)
    const sameTargetRename = await env.kernel.connectionService.save({
      id: saved.id, expectedRevision: metadataOnly.revision, name: '只改名称', driverId: saved.driverId, productId: saved.productId,
      options: metadataOnly.options, readOnly: false,
    })
    assert.equal(sameTargetRename.name, '只改名称')
    assert.equal((await env.kernel.resolver.resolve({ connectionId: saved.id })).secrets.password, 'fresh')
  } finally { await env.close() }
})

test('a failed connection-record commit leaves the old endpoint and old credential untouched', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({
      name: 'atomic-save', driverId: 'fake', productId: 'fake', options: { host: 'old.example' }, readOnly: false,
      secrets: { password: 'OLD-RECORDED-VALUE' },
    })
    const oldKey = activeCredentialKey(env, saved.id, 'password')
    const originalReplace = env.kernel.records.replace.bind(env.kernel.records)
    env.kernel.records.replace = async () => { throw new Error('record commit failed') }
    await assert.rejects(
      () => env.kernel.connectionService.save({
        id: saved.id, expectedRevision: saved.revision, name: saved.name, driverId: saved.driverId,
        productId: saved.productId, options: { host: 'new.example' }, readOnly: false,
        secrets: { password: 'NEW-RECORDED-VALUE' },
      }),
      /record commit failed/,
    )
    env.kernel.records.replace = originalReplace

    const record = env.kernel.records.get(saved.id)!
    assert.equal(record.options.host, 'old.example')
    assert.equal(record.revision, saved.revision)
    assert.equal(record.credentialKeys?.password, oldKey)
    assert.equal((await env.kernel.resolver.resolve({ connectionId: saved.id })).secrets.password, 'OLD-RECORDED-VALUE')
    assert.deepEqual([...env.credentials.records.keys()], [oldKey], 'the staged credential was rolled back')
    assert.deepEqual(env.kernel.records.credentialIntents(), [], 'the durable rollback intent was cleared')
  } finally { await env.close() }
})

test('a successful rotation switches keys atomically and deletes the old key only after the record commits', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({
      name: 'atomic-rotation', driverId: 'fake', productId: 'fake', options: {}, readOnly: false,
      secrets: { password: 'before' },
    })
    const oldKey = activeCredentialKey(env, saved.id, 'password')
    const originalReplace = env.kernel.records.replace.bind(env.kernel.records)
    let oldStillPresentAtCommit = false
    let newValueAtCommit: string | undefined
    env.kernel.records.replace = async (expected, record, obsolete, intent) => {
      oldStillPresentAtCommit = (await env.credentials.readRecord(oldKey))?.key === 'before'
      const newKey = record.credentialKeys?.password
      newValueAtCommit = newKey === undefined ? undefined : (await env.credentials.readRecord(newKey))?.key
      return originalReplace(expected, record, obsolete, intent)
    }
    const updated = await env.kernel.connectionService.save({
      id: saved.id, expectedRevision: saved.revision, name: saved.name, driverId: saved.driverId,
      productId: saved.productId, options: {}, readOnly: false, secrets: { password: 'after' },
    })
    env.kernel.records.replace = originalReplace

    const newKey = activeCredentialKey(env, saved.id, 'password')
    assert.notEqual(newKey, oldKey)
    assert.equal(oldStillPresentAtCommit, true)
    assert.equal(newValueAtCommit, 'after')
    assert.equal((await env.kernel.resolver.resolve({ connectionId: saved.id })).secrets.password, 'after')
    assert.equal(await env.credentials.readRecord(oldKey), undefined, 'the post-commit outbox deleted the old key')
    assert.equal(updated.revision, saved.revision + 1)
  } finally { await env.close() }
})

test('abandoned staged credentials are recovered from the durable intent after a failed cleanup', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({
      name: 'intent-recovery', driverId: 'fake', productId: 'fake', options: {}, readOnly: false,
    })
    const key = stagedCredentialRecordKey(saved.id, 'password', 'abcdef1234567890')
    const intent = { schemaVersion: 1 as const, id: 'ci_crash', connectionId: saved.id, keys: [key], createdAt: 1 }
    await env.kernel.records.stageCredentialIntent(intent)
    await setSecretRecord(env.credentials, key, 'orphaned-secret')
    const originalDelete = env.credentials.deleteRecord.bind(env.credentials)
    let failDelete = true
    env.credentials.deleteRecord = async (candidate) => {
      if (candidate === key && failDelete) { failDelete = false; throw new Error('credential store down') }
      await originalDelete(candidate)
    }
    await env.kernel.connectionService.recoverCredentialIntents()
    assert.equal((await env.credentials.readRecord(key))?.key, 'orphaned-secret')
    assert.equal(env.kernel.records.credentialIntents().length, 1, 'a failed delete keeps the intent for retry')

    await env.kernel.connectionService.recoverCredentialIntents()
    assert.equal(await env.credentials.readRecord(key), undefined)
    assert.deepEqual(env.kernel.records.credentialIntents(), [])
  } finally { await env.close() }
})
