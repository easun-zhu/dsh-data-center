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
  // A catalogEpoch change is learned through an explicit refresh (statement settled / connection refreshed).
  const refreshed = store.ensureSnapshot(target, { refresh: true })
  await flush()
  await refreshed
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

test('reading an already loaded target reuses the cached snapshot without notifying subscribers', async () => {
  const { store, flush, counts } = harness()
  const first = store.namespaces(target)
  await flush()
  await first
  const snapshot = store.snapshotOf(target)
  assert.ok(snapshot !== undefined)
  assert.equal(counts().snapshotCalls, 1)
  assert.equal(counts().namespaceCalls, 1)

  let updates = 0
  const unsubscribe = store.store.store.subscribe(() => { updates += 1 })
  assert.equal(await store.ensureSnapshot(target), snapshot, 'a plain ensure keeps the snapshot object identity')
  assert.equal(await store.ensureSnapshot(target), snapshot)
  assert.deepEqual(await store.namespaces(target), ['main', 'analytics'])
  unsubscribe()

  assert.equal(counts().snapshotCalls, 1, 'catalog reads must not refetch the snapshot')
  assert.equal(counts().namespaceCalls, 1, 'the cached namespace list is reused')
  assert.equal(updates, 0, 'a cached read must not flip snapshotLoading and re-render the toolbar')
  assert.equal(store.snapshotLoading(target), false)
})

test('an explicit refresh fetches a fresh snapshot and re-keys the catalog cache for a new epoch', async () => {
  const { store, flush, counts, bumpEpoch } = harness()
  const first = store.namespaces(target)
  await flush()
  await first
  assert.equal(counts().snapshotCalls, 1)

  bumpEpoch()
  const refreshing = store.ensureSnapshot(target, { refresh: true })
  assert.equal(store.snapshotLoading(target), true, 'a refresh may show its loading state once')
  await flush()
  const snapshot = await refreshing
  assert.equal(counts().snapshotCalls, 2)
  assert.equal(snapshot.catalogEpoch, 2)
  assert.equal(store.snapshotOf(target), snapshot)
  assert.equal(store.snapshotLoading(target), false)

  const listed = store.namespaces(target)
  await flush()
  assert.deepEqual(await listed, ['main', 'analytics'])
  assert.equal(counts().snapshotCalls, 2, 'the list call after the refresh reads the refreshed snapshot')
  assert.equal(counts().namespaceCalls, 2, 'a new catalogEpoch misses the old namespace entry')
})

test('objects() passes a kind filter to the Host and keeps filtered and unfiltered lists of one namespace apart', async () => {
  const requests: unknown[] = []
  const api = {
    getTargetSnapshot: async () => snapshot(1),
    listNamespaces: async () => ({ items: ['main'] }),
    listObjects: async (request: unknown) => { requests.push(request); return { items: [] } },
    describeObject: async () => { throw new Error('unused') },
  }
  const store = createCatalogStore({ api: api as never })
  await store.objects(target, 'main')
  await store.objects(target, 'main', ['table', 'view'])
  await store.objects(target, 'main', ['view', 'table'])
  await store.objects(target, 'main')
  assert.deepEqual(requests, [
    { target, namespace: ['main'], limit: 5000 },
    { target, namespace: ['main'], limit: 5000, kinds: ['table', 'view'] },
  ], 'the same set of kinds in another order reads the cached entry; an unfiltered list is another entry')
  assert.equal(Object.keys(store.store.get().entries).filter((key) => key.includes('|objects|')).length, 2)
})

test('completion chooses the driver-reported default namespace instead of the first alphabetical namespace', async () => {
  const requests: unknown[] = []
  const api = {
    getTargetSnapshot: async () => snapshot(1),
    listNamespaces: async () => ({ items: ['ANALYTICS', 'GAPS'], defaultNamespace: 'GAPS' }),
    listObjects: async (request: unknown) => {
      requests.push(request)
      return { items: [{ name: 'USERS', kind: 'table', schema: 'GAPS' }] }
    },
    describeObject: async () => ({ object: { columns: [{ name: 'ID' }, { name: 'ORDER_ID' }] } }),
  }
  const store = createCatalogStore({ api: api as never })
  const result = await store.completion(target)
  assert.equal(await store.defaultNamespace(target), 'GAPS')
  assert.equal(result.defaultSchema, 'GAPS')
  assert.deepEqual(result.namespace, { USERS: [] }, 'table-name completion loads names without describing any table')
  assert.equal(result.truncated, false)
  assert.deepEqual(requests, [{ target, namespace: ['GAPS'], limit: 10_000, kinds: ['table', 'view', 'materialized-view', 'sequence', 'trigger'] }])
})

test('completion loads thousands of tables, sequences and triggers without describing columns and reports transport truncation', async () => {
  const tables = Array.from({ length: 2_500 }, (_, index) => ({ name: `TABLE_${String(index + 1).padStart(4, '0')}`, kind: 'table' as const, schema: 'APP' }))
  const objects = [...tables, { name: 'ORDER_SEQ', kind: 'sequence' as const, schema: 'APP' }, { name: 'ORDER_AUDIT_TRG', kind: 'trigger' as const, schema: 'APP' }]
  const requests: unknown[] = []
  let truncated = false
  const described: string[] = []
  const api = {
    getTargetSnapshot: async () => snapshot(1),
    listNamespaces: async () => ({ items: ['APP'], defaultNamespace: 'APP' }),
    listObjects: async (request: { readonly namespace?: readonly string[] }) => {
      requests.push(request)
      return { items: request.namespace?.[0] === 'APP' ? objects : [], ...(truncated ? { truncated: true } : {}) }
    },
    describeObject: async (request: { readonly object: { readonly name: string } }) => {
      described.push(request.object.name)
      return { object: { columns: [{ name: 'ID' }] } }
    },
  }
  const store = createCatalogStore({ api: api as never })
  const loaded = await store.completion(target)
  assert.equal(Object.keys(loaded.namespace).length, 2_502)
  assert.deepEqual(loaded.namespace.TABLE_0001, [], 'the first table keeps columns lazy too')
  assert.deepEqual(loaded.namespace.TABLE_2500, [], 'every table keeps only its name until a qualifier requests columns')
  assert.deepEqual(loaded.namespace.ORDER_SEQ, [])
  assert.deepEqual(loaded.namespace.ORDER_AUDIT_TRG, [])
  assert.equal(loaded.truncated, false)
  assert.deepEqual(requests, [{ target, namespace: ['APP'], limit: 10_000, kinds: ['table', 'view', 'materialized-view', 'sequence', 'trigger'] }])
  assert.equal(described.length, 0, 'loading table names must not describe any table')

  truncated = true
  const otherTarget = { connectionId: 'a', expectedRevision: 2, namespace: ['APP'] }
  const next = await store.completion(otherTarget)
  assert.equal(next.truncated, true, 'an API-level truncation above 10,000 is retained as a visible fact')
})

test('completion includes sequences and triggers from only the selected Schema', async () => {
  let namespaceRequests = 0
  const objectRequests: unknown[] = []
  const api = {
    getTargetSnapshot: async () => snapshot(1),
    listNamespaces: async () => { namespaceRequests += 1; return { items: ['APP', 'OTHER'], defaultNamespace: 'OTHER' } },
    listObjects: async (request: { readonly namespace?: readonly string[] }) => {
      objectRequests.push(request)
      return {
        items: request.namespace?.[0] === 'SELECTED'
          ? [{ name: 'SELECTED_TABLE', kind: 'table', schema: 'SELECTED' }, { name: 'SELECTED_SEQ', kind: 'sequence', schema: 'SELECTED' }, { name: 'SELECTED_TRG', kind: 'trigger', schema: 'SELECTED' }]
          : [{ name: 'WRONG_SCHEMA_OBJECT', kind: 'table', schema: 'OTHER' }],
      }
    },
    describeObject: async () => { throw new Error('completion must not describe objects eagerly') },
  }
  const store = createCatalogStore({ api: api as never })
  const selected = { connectionId: 'a', expectedRevision: 2, namespace: ['SELECTED'] }
  const result = await store.completion(selected)
  assert.equal(namespaceRequests, 0, 'an explicit SQL target Schema does not fall back to the connection default')
  assert.deepEqual(Object.keys(result.namespace), ['SELECTED_TABLE', 'SELECTED_SEQ', 'SELECTED_TRG'])
  assert.deepEqual(objectRequests, [{
    target: selected, namespace: ['SELECTED'], limit: 10_000,
    kinds: ['table', 'view', 'materialized-view', 'sequence', 'trigger'],
  }])
})
