/**
 * Feature slices are Host contributions checked against the SDK's contract paths. The registry is
 * built per composition root from an injected module list; there is no shared mutable registry.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { FEATURE_MODULES, createFeatureRegistry, type FeatureModule } from '../packages/data-center/src/host/features/index.ts'
import { FEATURE_PATHS } from '@dsh-data-center/driver-sdk/contract'
import { DriverCatalog } from '../packages/data-center/src/host/catalog.ts'
import { createFakeDriver } from './helpers/fake-driver.ts'

test('feature modules: every Host feature has one definition, one contract path and the same facet', () => {
  const seen = new Set<string>()
  for (const module of FEATURE_MODULES) {
    assert.ok(module.features.length > 0, `${module.slice} declares no features`)
    for (const definition of module.features) {
      assert.equal(seen.has(definition.id), false, `duplicate feature ${definition.id}`)
      seen.add(definition.id)
      const path = FEATURE_PATHS[definition.id]
      assert.ok(path !== undefined, `feature ${definition.id} has no SDK contract path`)
      if (definition.facet === undefined) {
        assert.equal(path.surface.kind, 'session', `${definition.id} lives on the session base methods`)
      } else {
        assert.equal(path.surface.kind, 'facet', `${definition.id} must live on a session facet`)
        if (path.surface.kind === 'facet') assert.equal(path.surface.facet, definition.facet, `${definition.id} facet mismatch`)
      }
    }
  }
  // Every SDK contract path is owned by exactly one Host slice: neither side can drift ahead.
  assert.deepEqual([...seen].sort(), Object.keys(FEATURE_PATHS).sort())
  assert.deepEqual([...createFeatureRegistry().requiredIds()].sort(), ['query.cancel', 'query.execute'])
})

test('feature registry is built per composition root from injected modules, never shared module state', async () => {
  const onlyQuery = createFeatureRegistry(FEATURE_MODULES.filter((module) => module.slice === 'query'))
  const full = createFeatureRegistry()
  assert.deepEqual([...onlyQuery.ids()].sort(), ['query.cancel', 'query.execute'])
  assert.equal(full.ids().has('data.edit'), true)
  assert.equal(onlyQuery.ids().has('data.edit'), false)

  const custom: FeatureModule = { slice: 'custom', features: [{ id: 'custom.probe', description: 'A slice supplied by a composition root.' }] }
  const extended = createFeatureRegistry([...FEATURE_MODULES, custom])
  assert.equal(extended.has('custom.probe'), true)
  assert.equal(full.has('custom.probe'), false, 'extending one registry never leaks into another')

  // A driver declaring a feature id this catalog did not inject is rejected; the full root accepts it.
  const driver = createFakeDriver()
  const restricted = new DriverCatalog(onlyQuery)
  await assert.rejects(() => restricted.register(driver.contribution), (error: { code?: string; message?: string }) =>
    error.code === 'database/driver-manifest-invalid' && (error.message ?? '').includes('data.edit'))
  const catalog = new DriverCatalog(full)
  const unregister = await catalog.register(driver.contribution)
  await unregister()
})
