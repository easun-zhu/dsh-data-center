import test from 'node:test'
import assert from 'node:assert/strict'
import { announceDriverCatalog, subscribeDriverCatalog } from '../packages/data-center/src/client/driver-catalog-events.ts'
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
