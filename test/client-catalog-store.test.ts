import test from 'node:test'
import assert from 'node:assert/strict'
import { catalogKey, createCatalogStore, selectNamespaces } from '../packages/data-center/src/client/store/catalogStore.ts'
import type { TargetSnapshot } from '../packages/data-center/src/shared/types.ts'

const snapshot = (epoch: number, generation = 'g1'): TargetSnapshot => ({
  scope: { connectionId: 'a', connectionRevision: 2, driverId: 'drv', productId: 'prod', driverVersion: '1', namespace: [], access: 'read-write' },
  generationId: generation, connectionName: 'a', capabilities: { driverId: 'drv', productId: 'prod', driverVersion: '1', serverVersion: '1', features: {} } as TargetSnapshot['capabilities'],
  catalogEpoch: epoch,
})
const target = { connectionId: 'a', expectedRevision: 2 }

function harness() {
  let epoch = 1
  let generation = 'g1'
  let namespaceCalls = 0
  let snapshotCalls = 0
  const gates: (() => void)[] = []
  const api = {
    getTargetSnapshot: async () => { snapshotCalls += 1; return snapshot(epoch, generation) },
    listNamespaces: async () => { namespaceCalls += 1; await new Promise<void>((resolve) => { gates.push(resolve) }); return { items: ['main', 'analytics'] } },
    listObjects: async () => ({ items: [] }),
    describeObject: async () => { throw new Error('unused') },
  }
  const store = createCatalogStore({ api: api as never })
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))
  // One tick lets the snapshot resolve and the list call register its gate; then release and let the callers continue.
  const flush = async (): Promise<void> => { await tick(); for (const gate of gates.splice(0)) gate(); await tick() }
  return { store, flush, bumpEpoch: () => { epoch += 1 }, reconnect: () => { generation = `g${epoch}` }, counts: () => ({ namespaceCalls, snapshotCalls }) }
}

test('concurrent callers share one in-flight namespace request and later callers read the cache', async () => {
  const { store, flush, counts } = harness()
  const first = store.namespaces(target)
  const second = store.namespaces(target)
  assert.equal(counts().namespaceCalls, 0, 'the snapshot is fetched before any list call')
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(counts().namespaceCalls, 1)
  await flush()
  assert.deepEqual(await first, ['main', 'analytics'])
  assert.deepEqual(await second, ['main', 'analytics'])
  assert.equal(counts().namespaceCalls, 1)
  const key = catalogKey(snapshot(1), 'namespaces', '')
  assert.equal(selectNamespaces(store.store.get().entries[key]).length, 2)
  assert.deepEqual(await store.namespaces(target), ['main', 'analytics'])
  assert.equal(counts().namespaceCalls, 1)
})

test('a catalogEpoch change drops the connection entries and refetches; invalidate() drops them on demand', async () => {
  const { store, flush, bumpEpoch, counts } = harness()
  const first = store.namespaces(target)
  await flush()
  await first
  const before = store.store.get().entries
  assert.equal(Object.keys(before).length, 1)
  bumpEpoch()
  const second = store.namespaces(target)
  await flush()
  await second
  assert.equal(counts().namespaceCalls, 2)
  const after = store.store.get().entries
  assert.equal(Object.keys(after).length, 1)
  assert.equal(Object.keys(after)[0], 'a|g1|2|namespaces|', 'entries are re-keyed by the new epoch')
  store.invalidate('a')
  assert.equal(Object.keys(store.store.get().entries).length, 0)
  assert.equal(Object.keys(store.store.get().snapshots).length, 1, 'invalidate() keeps the snapshot (only entries are dropped)')
})

test('a snapshot failure is reported per target and does not poison the cache', async () => {
  let fail = true
  const api = {
    getTargetSnapshot: async () => { if (fail) throw Object.assign(new Error('stale'), { code: 'database/target-stale' }); return snapshot(1) },
    listNamespaces: async () => ({ items: ['main'] }),
    listObjects: async () => ({ items: [] }),
    describeObject: async () => { throw new Error('unused') },
  }
  const store = createCatalogStore({ api: api as never })
  await assert.rejects(store.namespaces(target))
  assert.equal(store.snapshotErrorOf(target)?.code, 'database/target-stale')
  assert.equal(store.snapshotLoading(target), false)
  fail = false
  assert.deepEqual(await store.namespaces(target), ['main'])
  assert.equal(store.snapshotErrorOf(target), undefined)
})
