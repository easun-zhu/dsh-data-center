import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestKernel } from './helpers/kernel.ts'
import { catalogObjectsRequestSchema, catalogRoutinesSchema, catalogSearchRequestSchema } from '../packages/data-center/src/shared/schemas/catalog.ts'

/**
 * v3 catalog depth on the Host: the `kinds` filter of `listObjects` / `searchObjects` reaches the
 * facet (and keys the list cache), routine kinds come from the SDK (`package`, `package-body`), and
 * describing a non-table object (a sequence has no columns) is an ordinary answer.
 */
test('listObjects passes kinds to the facet, keys its cache per filter and refuses kinds outside the SDK vocabulary', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '目录过滤', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id }
    const everything = await env.kernel.catalogService.listObjects({ target, namespace: ['main'] })
    assert.equal(everything.items[0]?.kind, 'table', 'no filter lists every kind')
    const views = await env.kernel.catalogService.listObjects({ target, namespace: ['main'], kinds: ['view'] })
    assert.equal(views.items[0]?.kind, 'view', 'the filter is the facet\'s `options.kinds`')
    assert.equal(everything.items[0]?.kind, 'table', 'the cached unfiltered list is a different entry')
    const both = await env.kernel.catalogService.listObjects({ target, namespace: ['main'], kinds: ['view', 'table'] })
    assert.equal(both.items[0]?.kind, 'view', 'a filter naming several kinds still filters on the facet side')
    await assert.rejects(
      () => env.kernel.catalogService.listObjects({ target, namespace: ['main'], kinds: ['spaceship'] as never }),
      (error: { code?: string; details?: { kinds?: string[] } }) => error.code === 'database/bad-request' && error.details?.kinds?.[0] === 'spaceship',
    )
    assert.equal(catalogObjectsRequestSchema.safeParse({ target, kinds: ['sequence', 'trigger'] }).success, true)
    assert.equal(catalogObjectsRequestSchema.safeParse({ target, kinds: ['trigger', 'nope'] }).success, false, 'the RPC boundary refuses unknown kinds before the service')
    assert.equal(catalogObjectsRequestSchema.safeParse({ target, kinds: [] }).success, false, 'an empty filter is not a filter')

    const hits = await env.kernel.catalogService.searchObjects({ target, text: 'items', kinds: ['view'] })
    assert.equal(hits.items[0]?.kind, 'view', 'search honours the same filter')
    assert.equal(catalogSearchRequestSchema.safeParse({ target, text: 'it', kinds: ['package'] }).success, true)
    await assert.rejects(() => env.kernel.catalogService.searchObjects({ target, text: 'items', kinds: ['nope'] as never }), (error: { code?: string }) => error.code === 'database/bad-request')
  } finally { await env.close() }
})

test('routine kinds follow the SDK vocabulary (procedure, function, package, package-body) with the optional body flag', () => {
  const items = [
    { namespace: ['app'], name: 'add', kind: 'function', signature: '(p NUMBER)' },
    { namespace: ['app'], name: 'pkg', kind: 'package', hasBody: true },
    { namespace: ['app'], name: 'pkg', kind: 'package-body' },
  ]
  assert.equal(catalogRoutinesSchema.safeParse({ items }).success, true)
  assert.equal(catalogRoutinesSchema.safeParse({ items: [{ namespace: [], name: 'trg', kind: 'trigger' }] }).success, false, 'a trigger is an object, not a routine')
})

test('describe answers for a non-table object (a sequence: no columns, no identity) without touching the table-edit rules', async () => {
  const env = await createTestKernel({
    behavior: { describe: { kind: 'sequence', columns: [], indexes: [], foreignKeys: [], rowIdentity: { columns: [], kind: 'none' }, checkConstraints: [], triggers: [] } },
  })
  try {
    const saved = await env.kernel.connectionService.save({ name: '序列', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const described = await env.kernel.catalogService.describeObject({ target: { connectionId: saved.id }, object: { namespace: ['main'], name: 'orders_seq', kind: 'sequence' } })
    assert.equal(described.object.kind, 'sequence')
    assert.deepEqual(described.object.columns, [])
    assert.equal(described.object.rowIdentity.kind, 'none')
    assert.equal(described.ddlAvailable, true)
    const ddl = await env.kernel.catalogService.getDdl({ target: { connectionId: saved.id }, object: { namespace: ['main'], name: 'orders_seq', kind: 'sequence' } })
    assert.match(ddl.ddl, /CREATE TABLE main\.orders_seq/)
  } finally { await env.close() }
})
