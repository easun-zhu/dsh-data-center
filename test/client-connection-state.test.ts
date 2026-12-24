import test from 'node:test'
import assert from 'node:assert/strict'
import { catalogProblemOf } from '../packages/data-center/src/client/workbench/helpers.ts'
import { createCatalogStore } from '../packages/data-center/src/client/store/catalogStore.ts'
import type { ConnectionView } from '../packages/data-center/src/shared/types.ts'

const connection = (id: string): ConnectionView => ({
  id: id as ConnectionView['id'], name: `连接 ${id}`, driverId: 'drv', productId: 'prod', options: {}, secretStatus: [], readOnly: false, color: 'neutral',
  revision: 1, createdAt: 0, updatedAt: 0, driverInstalled: true,
})
const EMPTY_DRIVERS = { apiVersion: 3 as const, packs: [] }

test('catalogProblemOf: a snapshot error is a warning only while the connection is connected, and invalidate() forgets it', async () => {
  const a = connection('a')
  const b = connection('b')
  const api = {
    getTargetSnapshot: async (target: { connectionId: string }) => {
      throw Object.assign(new Error('stale'), { code: 'database/target-stale', connectionId: target.connectionId })
    },
    listNamespaces: async () => ({ items: [] }), listObjects: async () => ({ items: [] }), describeObject: async () => { throw new Error('unused') },
  }
  const catalog = createCatalogStore({ api: api as never })
  const targetA = { connectionId: 'a', expectedRevision: 1 }
  await assert.rejects(catalog.ensureSnapshot(targetA))
  const sessions = { a: { connectionId: 'a' as ConnectionView['id'], state: 'connected' as const, generationId: 'g1', connectedAt: 1, lastUsedAt: 1, expiresAt: 9, busy: false } }
  const connected = { sessions, connecting: {}, errors: {} }
  assert.equal(catalogProblemOf(a, connected, catalog.store.get().snapshotErrors, EMPTY_DRIVERS)?.code, 'database/target-stale')
  assert.equal(catalogProblemOf(b, connected, catalog.store.get().snapshotErrors, EMPTY_DRIVERS), undefined, 'per connection')
  // Not connected (no session): the dial state decides alone; the catalog error is not shown as a connection problem.
  assert.equal(catalogProblemOf(a, { sessions: {}, connecting: {}, errors: {} }, catalog.store.get().snapshotErrors, EMPTY_DRIVERS), undefined)
  // invalidate() forgets the connection's snapshot errors (and only those) while cached snapshots stay.
  assert.equal(catalog.snapshotErrorOf(targetA)?.code, 'database/target-stale')
  catalog.invalidate('a')
  assert.equal(catalog.snapshotErrorOf(targetA), undefined)
  assert.equal(catalogProblemOf(a, connected, catalog.store.get().snapshotErrors, EMPTY_DRIVERS), undefined)
})
