import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { JdbcDriverConfig, JdbcDriverInput, JdbcJarRef, JavaSettings } from '../packages/data-center/src/shared/types.ts'
import { JDBC_TICKET_TTL_MS, jdbcPackDigest } from '../packages/data-center/src/host/application/jdbc-drivers.ts'
import type { JdbcProvider } from '@dsh-data-center/driver-sdk/wire'
import { validateExternalSource } from '../packages/data-center/src/host/catalog.ts'
import { createTestKernel, type TestKernel } from './helpers/kernel.ts'
import { createFakeDriver } from './helpers/fake-driver.ts'
import { MemoryStorageDomain } from './helpers/memory-storage.ts'

/**
 * JDBC 设置（Host 侧）：没有 driver-jdbc 时视图照常渲染但什么都不能做；接入 provider 后
 * `inspectJdbcDriver` 只读识别并签发一次性 ticket，`saveJdbcDriver` 凭 ticket 持久化并注册为
 * `source.kind === 'jdbc'` 的外置驱动，`unloadJdbcDriver` 反注册并删除配置，`setJavaSettings`
 * 持久化 Java 设置，重启后 `replay()` 重新注册、jar 变化的驱动标为需要重新确认。
 */
const OWNER = { kind: 'user', id: 'owner' } as const
const OTHER = { kind: 'user', id: 'other' } as const
const JAVA: JavaSettings = { mode: 'auto', maxHeapMb: 512, idleMinutes: 5 }
const ID = 'jdbc-fake-family-9-9-9'

const digestOf = (path: string): string => createHash('sha256').update(path).digest('hex')
const refOf = (path: string): JdbcJarRef => ({ path, digest: digestOf(path), size: 1024, name: path.split(/[\\/]/).pop() ?? path })

function fakeProvider(options: { readonly digestOf?: (path: string) => string; readonly javaOk?: boolean } = {}): JdbcProvider & { testLoads: JdbcDriverConfig[]; javaChanges: JavaSettings[] } {
  const testLoads: JdbcDriverConfig[] = []
  const javaChanges: JavaSettings[] = []
  const jars = (paths: readonly string[]): JdbcJarRef[] => paths.map((path) => ({ ...refOf(path), digest: (options.digestOf ?? digestOf)(path) }))
  return {
    testLoads, javaChanges,
    families: [{
      id: 'fake-family', label: { zh: '测试库', en: 'Fake DB' }, builtIn: true, presetId: 'generic',
      badge: { code: 'FK', color: '#123456' }, urlTemplate: 'jdbc:fake://{host}:{port}/{database}', defaultPort: 1234,
      driverClasses: ['fake.Driver'], propertyAllowlist: ['schema'], propertyDefaults: { schema: 'main' },
    }],
    compatModes: [{ id: 'generic', label: 'Generic', hint: 'JDBC only', urlTemplate: '', propertyAllowlist: [], propertyDefaults: {} }],
    async inspectJars(paths, presetId) {
      const refs = jars(paths)
      return { jars: refs, digest: jdbcPackDigest(refs), candidate: { driverClass: 'fake.Driver', driverVersion: '9.9.9', title: 'fake-jdbc', classes: ['fake.Driver', 'fake.LegacyDriver'] } }
    },
    async javaRuntime(settings) {
      return options.javaOk === false
        ? { source: 'none', ok: false, problem: 'not-found' }
        : { source: settings.mode === 'manual' ? 'setting' : 'common-dir', javaHome: 'C:\\jdk-17', version: '17.0.13', vendor: 'Fake', ok: true }
    },
    async testLoad(config) { testLoads.push(config); return { ok: true, url: 'jdbc:fake://localhost:1234/x' } },
    createContribution(config) {
      const fake = createFakeDriver('fake-product')
      return { manifest: { ...fake.contribution.manifest, id: config.id as never, version: config.driverVersion }, load: fake.contribution.load }
    },
    jvms: () => [],
    async javaChanged(settings) { javaChanges.push(settings) },
  }
}

async function inspectAndSave(env: TestKernel, provider: JdbcProvider, input: Partial<JdbcDriverInput> = {}, owner = OWNER) {
  const candidate = await env.kernel.jdbc.inspect({ jars: ['C:\\drivers\\a.jar', 'C:\\drivers\\b.jar'], presetId: 'generic' }, owner)
  const built: JdbcDriverInput = {
    familyId: 'fake-family', presetId: 'generic', driverClass: candidate.driverClass, driverVersion: candidate.driverVersion, driverTitle: candidate.driverTitle,
    jars: candidate.jars, urlTemplate: 'jdbc:fake://{host}:{port}/{database}', defaultPort: 1234, properties: { schema: 'main' }, jvmOptions: [],
    ...input,
  }
  return { candidate, built, view: await env.kernel.jdbc.save({ input: built, ticket: candidate.ticket }, owner) }
}

test('without the driver-jdbc bundle the JDBC view renders empty and every Java-bound action is refused', async () => {
  const env = await createTestKernel()
  try {
    const view = await env.kernel.jdbc.settings()
    assert.equal(view.providerInstalled, false)
    assert.deepEqual(view.families, [])
    assert.deepEqual(view.drivers, [])
    assert.deepEqual(view.java, { source: 'none', ok: false, problem: 'not-found' })
    await assert.rejects(() => env.kernel.jdbc.inspect({ jars: ['C:\\a.jar'], presetId: 'generic' }, OWNER), (error: { code?: string }) => error.code === 'database/unsupported')
    await assert.rejects(() => env.kernel.jdbc.save({ input: { familyId: 'x', presetId: 'generic', driverClass: 'a.B', driverVersion: '1', driverTitle: 't', jars: [refOf('C:\\a.jar')], urlTemplate: 'jdbc:x://', properties: {}, jvmOptions: [] }, ticket: 'none' }, OWNER), (error: { code?: string }) => error.code === 'database/unsupported')
    // The Java settings are plain configuration: they persist even before the bundle exists.
    const next = await env.kernel.jdbc.setJavaSettings({ settings: { mode: 'manual', javaHome: 'D:\\jdk-21', maxHeapMb: 1024, idleMinutes: 1 } })
    assert.deepEqual(next.javaSettings, { mode: 'manual', javaHome: 'D:\\jdk-21', maxHeapMb: 1024, idleMinutes: 1 })
    assert.deepEqual(env.kernel.jdbcRepo.current().java, { mode: 'manual', javaHome: 'D:\\jdk-21', maxHeapMb: 1024, idleMinutes: 1 })
    await assert.rejects(() => env.kernel.jdbc.setJavaSettings({ settings: { ...JAVA, maxHeapMb: 4 } as JavaSettings }), /maxHeapMb|128/)
  } finally { await env.close() }
})

test('inspect reads the JARs through the provider and issues a ticket bound to their digests and the driver class', async () => {
  const env = await createTestKernel()
  try {
    const provider = fakeProvider()
    env.kernel.jdbc.attach(provider)
    const view = await env.kernel.jdbc.settings()
    assert.equal(view.providerInstalled, true)
    assert.equal(view.families[0]?.id, 'fake-family')
    assert.equal(view.java.ok, true)

    const inspectedAt = env.kernel.environment.clock.now()
    const candidate = await env.kernel.jdbc.inspect({ jars: ['C:\\drivers\\a.jar', 'C:\\drivers\\b.jar', 'C:\\drivers\\a.jar'], presetId: 'generic' }, OWNER)
    assert.deepEqual(candidate.jars.map((jar) => jar.path), ['C:\\drivers\\a.jar', 'C:\\drivers\\b.jar'], 'duplicate paths collapse')
    assert.equal(candidate.digest, jdbcPackDigest(candidate.jars))
    assert.equal(candidate.driverClass, 'fake.Driver')
    assert.deepEqual(candidate.classes, ['fake.Driver', 'fake.LegacyDriver'])
    assert.ok(candidate.expiresAt >= inspectedAt + JDBC_TICKET_TTL_MS && candidate.expiresAt <= env.kernel.environment.clock.now() + JDBC_TICKET_TTL_MS, 'the ticket lives for the TTL')
    await assert.rejects(() => env.kernel.jdbc.inspect({ jars: ['   '], presetId: 'generic' }, OWNER), (error: { code?: string }) => error.code === 'database/bad-request')

    // The test load presents the ticket without consuming it; a mismatched driver class is refused.
    const input: JdbcDriverInput = { familyId: 'fake-family', presetId: 'generic', driverClass: 'fake.Driver', driverVersion: '9.9.9', driverTitle: 'fake-jdbc', jars: candidate.jars, urlTemplate: 'jdbc:fake://{host}:{port}/{database}', properties: {}, jvmOptions: [] }
    assert.deepEqual(await env.kernel.jdbc.testLoad({ input, ticket: candidate.ticket }, OWNER), { ok: true, url: 'jdbc:fake://localhost:1234/x' })
    assert.equal(provider.testLoads.length, 1)
    await assert.rejects(() => env.kernel.jdbc.testLoad({ input: { ...input, driverClass: 'fake.LegacyDriver' }, ticket: candidate.ticket }, OWNER), (error: { code?: string }) => error.code === 'database/approval-stale')
    await assert.rejects(() => env.kernel.jdbc.testLoad({ input, ticket: candidate.ticket }, OTHER), (error: { code?: string }) => error.code === 'database/permission-denied')
    // Other JARs than the inspected ones never pass; a save consumes the ticket before it validates anything else.
    await assert.rejects(() => env.kernel.jdbc.save({ input: { ...input, jars: [refOf('C:\\drivers\\other.jar')] }, ticket: candidate.ticket }, OWNER), (error: { code?: string }) => error.code === 'database/approval-stale')
    await assert.rejects(() => env.kernel.jdbc.save({ input, ticket: candidate.ticket }, OWNER), (error: { code?: string }) => error.code === 'database/approval-required')
    // A save by another owner is refused and burns the ticket just the same.
    const fresh = await env.kernel.jdbc.inspect({ jars: ['C:\\drivers\\a.jar', 'C:\\drivers\\b.jar'], presetId: 'generic' }, OWNER)
    await assert.rejects(() => env.kernel.jdbc.save({ input: { ...input, jars: fresh.jars }, ticket: fresh.ticket }, OTHER), (error: { code?: string }) => error.code === 'database/permission-denied')
    await assert.rejects(() => env.kernel.jdbc.save({ input: { ...input, jars: fresh.jars }, ticket: fresh.ticket }, OWNER), (error: { code?: string }) => error.code === 'database/approval-required')
  } finally { await env.close() }
})

test('save persists the configuration, registers a jdbc pack and consumes the ticket once', async () => {
  const env = await createTestKernel()
  try {
    const provider = fakeProvider()
    env.kernel.jdbc.attach(provider)
    const { candidate, built, view } = await inspectAndSave(env, provider)
    const id = ID
    assert.equal(view.drivers.length, 1)
    assert.equal(view.drivers[0]?.id, id)
    assert.equal(view.drivers[0]?.status, 'ready')
    assert.deepEqual(view.drivers[0]?.jars, candidate.jars)
    assert.equal(env.kernel.jdbcRepo.current().jdbc.length, 1)
    const pack = env.kernel.connectionService.catalogView().packs.find((entry) => entry.id === id)
    assert.ok(pack, 'the JDBC driver is an ordinary pack in the catalog')
    assert.deepEqual(pack.source, { kind: 'jdbc', jars: candidate.jars, digest: candidate.digest, driverClass: 'fake.Driver' })
    assert.equal(pack.products[0]?.manifest.id, 'fake-product')
    assert.equal(env.catalog.sourceOf(id)?.kind, 'jdbc')
    // A ticket is one-time: the same save again is refused, with a fresh one it re-registers (edit).
    await assert.rejects(() => env.kernel.jdbc.save({ input: built, ticket: candidate.ticket }, OWNER), (error: { code?: string }) => error.code === 'database/approval-required')
    const again = await inspectAndSave(env, provider, { id, jvmOptions: ['-Duser.timezone=UTC'] })
    assert.equal(again.view.drivers[0]?.jvmOptions.join(), '-Duser.timezone=UTC')
    assert.equal(env.kernel.jdbcRepo.current().jdbc.length, 1, 'a re-save replaces the configuration')
    assert.equal(env.kernel.connectionService.catalogView().packs.filter((entry) => entry.id === id).length, 1)
    // A JDBC pack is not a node-pack: the external registry refuses to unload it.
    await assert.rejects(() => env.kernel.connectionService.unloadExternalDriver(id), (error: { code?: string }) => error.code === 'database/not-found')
    // The provider is told about the Java settings change.
    await env.kernel.jdbc.setJavaSettings({ settings: { ...JAVA, idleMinutes: 9 } })
    assert.deepEqual(provider.javaChanges.map((settings) => settings.idleMinutes), [9])
    // Unload: the pack leaves the catalog, the configuration is forgotten.
    const unloaded = await env.kernel.jdbc.unload(id)
    assert.deepEqual(unloaded.drivers, [])
    assert.equal(env.catalog.hasRegisteredDriver(id), false)
    assert.deepEqual(env.kernel.jdbcRepo.current().jdbc, [])
    await assert.rejects(() => env.kernel.jdbc.unload(id), (error: { code?: string }) => error.code === 'database/not-found')
    await assert.rejects(() => env.kernel.jdbc.unload('fake'), (error: { code?: string }) => error.code === 'database/not-found')
  } finally { await env.close() }
})

test('a saved driver survives a restart: replay re-registers it, and changed JARs leave it needs-confirm', async () => {
  const storage = new MemoryStorageDomain()
  const first = await createTestKernel({ storage })
  const provider = fakeProvider()
  first.kernel.jdbc.attach(provider)
  await inspectAndSave(first, provider)
  await first.close()

  // The same storage, a fresh kernel: no provider yet, so the saved driver is only a configuration.
  const second = await createTestKernel({ storage })
  try {
    const before = await second.kernel.jdbc.settings()
    assert.equal(before.providerInstalled, false)
    assert.equal(before.drivers[0]?.status, 'unavailable')
    second.kernel.jdbc.attach(fakeProvider())
    await second.kernel.jdbc.replay()
    assert.equal((await second.kernel.jdbc.settings()).drivers[0]?.status, 'ready')
    assert.equal(second.catalog.sourceOf(ID)?.kind, 'jdbc')
    await second.kernel.jdbc.replay()
    assert.equal(second.kernel.connectionService.catalogView().packs.filter((pack) => pack.id === ID).length, 1, 'replay is idempotent')
  } finally { await second.close() }
  // Restart again with JARs whose bytes changed: the driver stays unregistered and asks for re-confirmation.
  const third = await createTestKernel({ storage })
  try {
    third.kernel.jdbc.attach(fakeProvider({ digestOf: (path) => digestOf(`${path}#changed`) }))
    await third.kernel.jdbc.replay()
    const stale = await third.kernel.jdbc.settings()
    assert.equal(stale.drivers[0]?.status, 'needs-confirm')
    assert.equal(third.catalog.hasRegisteredDriver(ID), false)
    assert.equal(third.kernel.jdbcRepo.current().jdbc.length, 1, 'the configuration is kept for the re-confirmation')
  } finally { await third.close() }
})

test('the catalog refuses a malformed jdbc source and accepts a well-formed one', () => {
  const jar = refOf('C:\\a.jar')
  const good = validateExternalSource({ kind: 'jdbc', jars: [jar], digest: jdbcPackDigest([jar]), driverClass: 'a.B' })
  assert.equal(good.kind, 'jdbc')
  assert.throws(() => validateExternalSource({ kind: 'jdbc', jars: [], digest: 'f'.repeat(64), driverClass: 'a.B' }), /source/)
  assert.throws(() => validateExternalSource({ kind: 'jdbc', jars: [{ ...jar, digest: 'nope' }], digest: 'f'.repeat(64), driverClass: 'a.B' }), /source/)
  assert.throws(() => validateExternalSource({ kind: 'jdbc', jars: [jar], digest: 'f'.repeat(64), driverClass: '' }), /source/)
  assert.throws(() => validateExternalSource({ kind: 'nope' } as never), /source/)
  const node = validateExternalSource({ kind: 'node-pack', path: 'C:\\pack', digest: 'f'.repeat(64) })
  assert.equal(node.kind, 'node-pack')
})
