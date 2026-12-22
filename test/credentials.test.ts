import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestKernel } from './helpers/kernel.ts'
import { credentialRecordKey } from './helpers/credential-util.ts'
import { createFakeDriver } from './helpers/fake-driver.ts'
import type { SecretBinding } from '../packages/data-center/src/shared/types.ts'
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

function multiSlotImport(secretBindings: Readonly<Record<string, SecretBinding>>, driverId = 'fake-multi', productId = 'multi') {
  return {
    format: 'dsh-data-center/connections' as const, version: 2 as const, exportedAt: Date.now(),
    connections: [{ name: '多槽连接', driverId, productId, options: {}, readOnly: false, color: 'neutral' as const, secretBindings }],
  }
}

test('overwrite import merges onto stored bindings: env refs and omitted record credentials survive', async () => {
  const env = await createTestKernel()
  const previousEnv = process.env.DC_TEST_IMPORT_ENV
  const previousHostToken = process.env.HOST_TOKEN
  try {
    // The test kernel's credential adapter resolves env references from the launch environment.
    process.env.DC_TEST_IMPORT_ENV = 'from-env'
    process.env.HOST_TOKEN = 'host-secret'
    const saved = await seedMultiSlotConnection(env)
    const initial = await env.kernel.connectionService.exportConnections()
    assert.deepEqual(initial.connections.find((item) => item.name === '多槽连接')?.secretBindings, {
      password: { kind: 'record' }, apiToken: { kind: 'env', ref: 'DC_TEST_IMPORT_ENV' },
    }, 'precondition: the connection owns a record credential and an env binding')
    // The file lists neither the stored record credential nor the stored env ref; its own env ref is hostile input.
    const first = await env.kernel.connectionService.importConnections(
      multiSlotImport({ apiToken: { kind: 'env', ref: 'HOST_TOKEN' } }), { overwrite: true },
    )
    assert.deepEqual(first.skipped, [])
    const firstView = first.imported[0]!
    assert.equal(firstView.id, saved.id, 'overwrite keeps the record id so credential keys still match')
    assert.deepEqual(firstView.secretStatus, [
      { slot: 'password', configured: true, source: 'record', writable: true },
      { slot: 'apiToken', configured: true, source: 'env', writable: false },
    ])
    const firstDefinition = await env.kernel.resolver.resolve({ connectionId: saved.id })
    assert.equal(firstDefinition.secrets.password, 'kept-password', 'the omitted record binding kept its credential')
    assert.equal(firstDefinition.secrets.apiToken, 'from-env', 'the stored env ref survived and the file env ref was ignored')
    assert.equal((await env.credentials.readRecord(credentialRecordKey(saved.id, 'password')))?.key, 'kept-password', 'no orphaned credential record')
    const firstExport = await env.kernel.connectionService.exportConnections()
    assert.deepEqual(firstExport.connections.find((item) => item.name === '多槽连接')?.secretBindings, {
      password: { kind: 'record' }, apiToken: { kind: 'env', ref: 'DC_TEST_IMPORT_ENV' },
    })

    // A file that repeats only the record binding still keeps the env binding it omitted.
    const second = await env.kernel.connectionService.importConnections(
      multiSlotImport({ password: { kind: 'record' } }), { overwrite: true },
    )
    assert.deepEqual(second.skipped, [])
    assert.equal(second.imported[0]!.secretStatus.find((status) => status.slot === 'apiToken')?.source, 'env')
    assert.equal(second.imported[0]!.secretStatus.find((status) => status.slot === 'password')?.configured, true)
    assert.equal((await env.credentials.readRecord(credentialRecordKey(saved.id, 'password')))?.key, 'kept-password')

    // The non-overwrite path stays as before: same-name files are skipped rather than merged.
    const duplicate = await env.kernel.connectionService.importConnections(multiSlotImport({}))
    assert.deepEqual(duplicate.imported, [])
    assert.deepEqual(duplicate.skipped.map((skip) => [skip.name, skip.reason]), [['多槽连接', 'duplicate-name']])
  } finally {
    if (previousEnv === undefined) delete process.env.DC_TEST_IMPORT_ENV; else process.env.DC_TEST_IMPORT_ENV = previousEnv
    if (previousHostToken === undefined) delete process.env.HOST_TOKEN; else process.env.HOST_TOKEN = previousHostToken
    await env.close()
  }
})

test('overwrite after switching product drops bindings the target manifest no longer declares', async () => {
  const env = await createTestKernel()
  try {
    const saved = await seedMultiSlotConnection(env)
    const switched = await env.kernel.connectionService.importConnections(
      multiSlotImport({ apiToken: { kind: 'env', ref: 'HOST_TOKEN' } }, 'fake', 'fake'), { overwrite: true },
    )
    assert.deepEqual(switched.skipped, [], 'the undeclared leftover slot must not fail save validation')
    assert.equal(switched.imported.length, 1)
    assert.equal(switched.imported[0]!.id, saved.id)
    assert.equal(switched.imported[0]!.driverId, 'fake')
    assert.equal(switched.imported[0]!.secretStatus.find((status) => status.slot === 'password')?.configured, true)
    const exported = await env.kernel.connectionService.exportConnections()
    const bindings = exported.connections.find((item) => item.name === '多槽连接')?.secretBindings
    assert.deepEqual(bindings, { password: { kind: 'record' } }, 'the kept record binding is filtered to the target manifest slots')
    const definition = await env.kernel.resolver.resolve({ connectionId: saved.id })
    assert.equal(definition.secrets.password, 'kept-password')
    assert.equal('apiToken' in definition.secrets, false)
  } finally { await env.close() }
})
