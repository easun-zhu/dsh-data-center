import test from 'node:test'
import assert from 'node:assert/strict'
import { driverId, productId } from '@dsh-data-center/driver-sdk/wire'
import { DriverCatalog } from '../packages/data-center/src/host/catalog.ts'
import { createFeatureRegistry } from '../packages/data-center/src/host/features/index.ts'
import { createFakeDriver } from './helpers/fake-driver.ts'

/**
 * 阶段 F 的反向验证：一个核心从未听说过的 DriverPack（新的 driver id / 产品 id）只经
 * `DriverCatalog.register` 注入，就能被目录枚举、加载、连接、执行并卸载——核心、通用 UI 与存储
 * schema 都不需要改动。它复用了协议一致的 SDK 驱动实现，因此证明的是「扩展点」而不是某个数据库。
 */
test('阶段 F：a brand-new third-party DriverPack works through DriverCatalog.register alone', async () => {
  const base = createFakeDriver('proto-db')
  const manifest = { ...base.contribution.manifest, id: driverId('proto-driver'), label: { zh: '原型驱动', en: 'Proto driver' } }
  const contribution = { manifest, load: async () => base.contribution.load('proto-db') }
  const catalog = new DriverCatalog(createFeatureRegistry())
  const unregister = await catalog.register(contribution)
  try {
    assert.ok(catalog.list().packs.some((pack) => pack.id === 'proto-driver'), 'the catalog lists the new driver without a core edit')
    const loaded = await catalog.load('proto-driver', 'proto-db')
    const signal = new AbortController().signal
    const session = await loaded.runtime.connect({
      connectionId: 'proto', revision: 1, driverId: driverId('proto-driver'), productId: productId('proto-db'),
      options: {}, secrets: {}, namespace: [], access: 'read-write',
      timeouts: { connectMs: 1000, statementMs: 1000 }, signal,
    })
    try {
      const probe = await session.probe(signal)
      assert.equal(typeof probe.serverVersion, 'string')
      const outcome = await session.execute({ sql: 'SELECT ONE', maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal })
      const first = outcome.results[0]!
      assert.equal(first.kind === 'rows' ? first.rows.length : 0, 1)
      assert.equal(first.kind === 'rows' ? first.columns.length : 0, 1)
    } finally { await session.close() }
  } finally { await unregister() }
  assert.equal(catalog.list().packs.some((pack) => pack.id === 'proto-driver'), false, 'unregister removes it again')
})
