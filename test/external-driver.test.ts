import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createTestKernel } from './helpers/kernel.ts'
import { DriverCatalog } from '../packages/data-center/src/host/catalog.ts'
import { createFeatureRegistry } from '../packages/data-center/src/host/features/index.ts'
import { createFakeDriver } from './helpers/fake-driver.ts'

/**
 * 外置驱动注册表（预留 D，Host 侧）：一个 node-pack 目录（`package.json` + 入口模块导出 `contribution`）
 * 经 `loadExternalDriver` 导入、按与内置驱动相同的规则校验并注册；`listDrivers` 带来源；
 * `unloadExternalDriver` 反注册并驱逐其会话。信任确认是 Client 的步骤，这里只验证 Host 的加载与校验。
 */
const FAKE_DRIVER_URL = pathToFileURL(join(import.meta.dirname, 'helpers', 'fake-driver.ts')).href

interface PackOptions { readonly name?: string; readonly id?: string; readonly entry?: string; readonly body?: string; readonly pkg?: Record<string, unknown>; readonly noPackageJson?: boolean }

/** Writes a node-pack directory and returns its absolute path. The default entry re-exports the fake driver under a new id. */
function writePack(root: string, options: PackOptions = {}): string {
  // One directory per pack: Node caches a module URL (including a failed evaluation), so two packs
  // must never share an entry path.
  const pack = join(root, options.name ?? 'pack')
  mkdirSync(pack, { recursive: true })
  const id = options.id ?? 'external-fake'
  if (options.noPackageJson !== true) {
    writeFileSync(join(pack, 'package.json'), JSON.stringify({ name: 'external-fake', version: '1.0.0', type: 'module', main: 'index.js', ...options.pkg }))
  }
  const body = options.body ?? [
    `import { createFakeDriver } from ${JSON.stringify(FAKE_DRIVER_URL)}`,
    "const base = createFakeDriver('ext-db')",
    `export const contribution = { ...base.contribution, manifest: { ...base.contribution.manifest, id: ${JSON.stringify(id)}, label: { zh: '外置驱动', en: 'External driver' } } }`,
  ].join('\n')
  writeFileSync(join(pack, options.entry ?? 'index.js'), `${body}\n`)
  return pack
}

test('a node-pack loads from an absolute directory, is listed with its source, serves connections, and unloading evicts its sessions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-dc-pack-'))
  const pack = writePack(root)
  const env = await createTestKernel()
  try {
    const before = await env.kernel.connectionService.loadExternalDriver(pack)
    const listed = before.packs.find((pack) => pack.id === 'external-fake')
    assert.deepEqual(listed?.source, { kind: 'node-pack', path: pack }, 'the catalog view names where the pack came from')
    assert.equal(before.packs.find((pack) => pack.id === 'fake')?.source, undefined, 'a built-in pack carries no source')
    assert.deepEqual(env.catalog.sourceOf('external-fake'), { kind: 'node-pack', path: pack })
    assert.equal(env.catalog.sourceOf('fake'), undefined)

    const saved = await env.kernel.connectionService.save({ name: '外置库', driverId: 'external-fake', productId: 'ext-db', options: {}, readOnly: false })
    assert.equal((await env.kernel.connectionService.list()).find((view) => view.id === saved.id)?.driverInstalled, true)
    const run = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT ONE' }, { kind: 'user', id: 'u' })
    assert.equal((await env.kernel.supervisor.waitForTerminal(run.runId)).state, 'completed', 'the imported pack runs like a built-in one')
    await env.kernel.connectionSessions.connect(saved.id, saved.revision)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 1)

    const after = await env.kernel.connectionService.unloadExternalDriver('external-fake')
    assert.equal(after.packs.some((pack) => pack.id === 'external-fake'), false)
    assert.equal(env.kernel.connectionSessions.list().length, 0, 'the warm session of the pack is evicted with it')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    assert.equal((await env.kernel.connectionService.list()).find((view) => view.id === saved.id)?.driverInstalled, false, 'the record survives; the UI learns the driver is gone')
    await assert.rejects(() => env.kernel.connectionService.unloadExternalDriver('external-fake'), (error: { code?: string }) => error.code === 'database/not-found')
  } finally {
    await env.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a default export is accepted as the contribution as well as the named export', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-dc-pack-'))
  const pack = writePack(root, { name: 'default-pack', id: 'external-default', body: [
    `import { createFakeDriver } from ${JSON.stringify(FAKE_DRIVER_URL)}`,
    "const base = createFakeDriver('ext-db')",
    "export default { ...base.contribution, manifest: { ...base.contribution.manifest, id: 'external-default' } }",
  ].join('\n') })
  const env = await createTestKernel()
  try {
    const view = await env.kernel.connectionService.loadExternalDriver(pack)
    assert.equal(view.packs.some((pack) => pack.id === 'external-default'), true)
  } finally {
    await env.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('every failure before the manifest is driver-load-failed with the path in details; the manifest itself keeps the register rules', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-dc-pack-'))
  const env = await createTestKernel()
  const loadFailed = (error: unknown): boolean => {
    const failure = error as { code?: string; details?: { path?: string } }
    return failure.code === 'database/driver-load-failed' && typeof failure.details?.path === 'string'
  }
  try {
    await assert.rejects(() => env.kernel.connectionService.loadExternalDriver('relative/pack'), loadFailed)
    await assert.rejects(() => env.kernel.connectionService.loadExternalDriver(join(root, 'missing')), loadFailed)
    const noManifest = writePack(root, { name: 'no-manifest', noPackageJson: true })
    await assert.rejects(() => env.kernel.connectionService.loadExternalDriver(noManifest), loadFailed)
    mkdirSync(join(root, 'broken-json'))
    writeFileSync(join(root, 'broken-json', 'package.json'), '{ not json')
    await assert.rejects(() => env.kernel.connectionService.loadExternalDriver(join(root, 'broken-json')), loadFailed)
    const noEntry = writePack(root, { name: 'no-entry', pkg: { main: undefined } })
    await assert.rejects(() => env.kernel.connectionService.loadExternalDriver(noEntry), /names no entry module/)
    const escaping = writePack(root, { name: 'escaping', pkg: { main: '../outside.js' } })
    await assert.rejects(() => env.kernel.connectionService.loadExternalDriver(escaping), /names no entry module/, 'an entry outside the pack directory is refused')
    const throws = writePack(root, { name: 'throws', body: "throw new Error('boom at import')" })
    await assert.rejects(() => env.kernel.connectionService.loadExternalDriver(throws), (error: { message?: string }) => loadFailed(error) && /boom at import/.test(error.message ?? ''))
    const silent = writePack(root, { name: 'silent', body: 'export const other = 1' })
    await assert.rejects(() => env.kernel.connectionService.loadExternalDriver(silent), /does not export "contribution"/)
    assert.equal(env.catalog.list().packs.length, 1, 'nothing was registered by a failed load')

    // A pack that reaches the registry is judged exactly like a built-in one.
    const oldApi = writePack(root, { name: 'old-api', id: 'external-old', body: [
      `import { createFakeDriver } from ${JSON.stringify(FAKE_DRIVER_URL)}`,
      "const base = createFakeDriver('ext-db')",
      "export const contribution = { ...base.contribution, manifest: { ...base.contribution.manifest, apiVersion: 2, id: 'external-old' } }",
    ].join('\n') })
    await assert.rejects(() => env.kernel.connectionService.loadExternalDriver(oldApi), (error: { code?: string }) => error.code === 'database/driver-api-incompatible')
    const twice = writePack(root, { name: 'twice', id: 'external-twice' })
    await env.kernel.connectionService.loadExternalDriver(twice)
    await assert.rejects(() => env.kernel.connectionService.loadExternalDriver(twice), (error: { code?: string }) => error.code === 'database/already-exists')
    await assert.rejects(() => env.kernel.connectionService.unloadExternalDriver('fake'), (error: { code?: string }) => error.code === 'database/not-found', 'a built-in pack is not unloaded through the external registry')
  } finally {
    await env.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('DriverCatalog.registerExternal applies the register validation and records the source', async () => {
  const catalog = new DriverCatalog(createFeatureRegistry())
  const base = createFakeDriver('ext-db')
  await assert.rejects(() => catalog.registerExternal(base.contribution, { kind: 'jdbc', path: 'x' } as never), (error: { code?: string }) => error.code === 'database/bad-request')
  await assert.rejects(() => catalog.registerExternal({ ...base.contribution, load: undefined } as never, { kind: 'node-pack', path: '/p' }), (error: { code?: string }) => error.code === 'database/driver-manifest-invalid')
  const unregister = await catalog.registerExternal({ ...base.contribution, manifest: { ...base.contribution.manifest, id: 'pack' as never } }, { kind: 'node-pack', path: '/p' })
  assert.deepEqual(catalog.list().packs.find((pack) => pack.id === 'pack')?.source, { kind: 'node-pack', path: '/p' })
  await unregister()
  assert.equal(catalog.list().packs.length, 0)
})
