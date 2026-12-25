import test from 'node:test'
import assert from 'node:assert/strict'
import type { CatalogFacet } from '@dsh-data-center/driver-sdk/runtime'
import type { ObjectInfo } from '@dsh-data-center/driver-sdk/wire'
import { createTestKernel } from './helpers/kernel.ts'

test('Host catalog filters kinds before limit, keys the cache by limit, and driver invalidation clears it', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '目录过滤', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id }
    let objects: ObjectInfo[] = [{ name: 't', kind: 'table' }, { name: 'v1', kind: 'view' }, { name: 'v2', kind: 'view' }]
    const originalConnect = env.driver.runtime.connect.bind(env.driver.runtime)
    env.driver.runtime.connect = async (request) => {
      const session = await originalConnect(request)
      const catalog = session.facets.catalog as CatalogFacet | undefined
      if (catalog !== undefined) {
        // Faulty facet: ignores the kinds and limit options and returns everything.
        catalog.objects = async () => [...objects]
        catalog.search = async () => [...objects]
      }
      return session
    }

    const one = await env.kernel.catalogService.listObjects({ target, namespace: ['main'], kinds: ['view'], limit: 1 })
    assert.deepEqual(one.items.map((item) => item.name), ['v1'], 'other kinds are filtered before the limit is applied')
    assert.equal(one.truncated, true)
    const two = await env.kernel.catalogService.listObjects({ target, namespace: ['main'], kinds: ['view'], limit: 2 })
    assert.deepEqual(two.items.map((item) => item.name), ['v1', 'v2'], 'the cached limit=1 page is not reused for a larger limit')
    assert.equal(two.truncated, undefined)

    const hits = await env.kernel.catalogService.searchObjects({ target, text: 'name', kinds: ['view'], limit: 1 })
    assert.deepEqual(hits.items.map((item) => item.name), ['v1'])
    assert.equal(hits.maybeMore, true, 'maybeMore is computed on the filtered result')

    objects = [...objects, { name: 'v3', kind: 'view' }]
    env.kernel.catalogService.invalidateDriver('fake')
    const refreshed = await env.kernel.catalogService.listObjects({ target, namespace: ['main'], limit: 10 })
    assert.deepEqual(refreshed.items.map((item) => item.name), ['t', 'v1', 'v2', 'v3'], 'driver invalidation clears namespace/object cache entries')
  } finally {
    await env.close()
  }
})
