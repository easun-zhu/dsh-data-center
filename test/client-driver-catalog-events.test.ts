import test from 'node:test'
import assert from 'node:assert/strict'
import { announceDriverCatalog, refreshDriverCatalog, subscribeDriverCatalog } from '../packages/data-center/src/client/driver-catalog-events.ts'
import type { DriverCatalogView } from '../packages/data-center/src/shared/types.ts'

test('driver catalog changes from settings reach a workbench listener on the window event', () => {
  const previous = (globalThis as { window?: unknown }).window
  const target = new EventTarget()
  ;(globalThis as { window?: unknown }).window = target
  const got: DriverCatalogView[] = []
  const off = subscribeDriverCatalog((view) => got.push(view))
  try {
    const view: DriverCatalogView = { apiVersion: 3, packs: [] }
    announceDriverCatalog(view)
    assert.deepEqual(got, [view])
    off()
    announceDriverCatalog(view)
    assert.equal(got.length, 1, 'unsubscribed listeners no longer receive changes')
  } finally {
    off()
    if (previous === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = previous
  }
})

test('a JDBC save or unload can re-read and announce the ordinary catalog after its own view was refreshed', async () => {
  const previous = (globalThis as { window?: unknown }).window
  const target = new EventTarget()
  ;(globalThis as { window?: unknown }).window = target
  const got: DriverCatalogView[] = []
  const off = subscribeDriverCatalog((view) => got.push(view))
  try {
    const catalog: DriverCatalogView = {
      apiVersion: 3,
      packs: [
        { id: 'mysql', version: '1.0.0', label: 'MySQL', products: [{ manifest: { id: 'mysql', label: 'MySQL' } } as never] },
        {
          id: 'jdbc-mysql-8-4-0', version: '8.4.0', label: { zh: 'MySQL（JDBC）', en: 'MySQL (JDBC)' },
          products: [{ manifest: { id: 'mysql', label: { zh: 'MySQL（JDBC）', en: 'MySQL (JDBC)' } } } as never],
          source: { kind: 'jdbc', jars: [], digest: 'a'.repeat(64), driverClass: 'com.mysql.cj.jdbc.Driver' },
        },
      ],
    }
    await refreshDriverCatalog(async () => catalog)
    assert.deepEqual(got, [catalog], 'the picker receives the catalog with the newly registered JDBC pack')
    // A refresh failure must not undo or fail the save / unload that triggered it.
    await refreshDriverCatalog(async () => { throw new Error('host temporarily unavailable') })
    assert.equal(got.length, 1)
  } finally {
    off()
    if (previous === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = previous
  }
})
