/**
 * Feature slices are Host contributions checked against the shared feature catalog, the SDK's
 * contract paths and the RPC route table. The registry is built per composition root from an
 * injected module list; there is no shared mutable registry.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { FEATURE_MODULES, createFeatureRegistry, type FeatureModule } from '../packages/data-center/src/host/features/index.ts'
import { CORE_FEATURE_IDS, FEATURE_SLICES, type CoreFeatureId } from '../packages/data-center/src/shared/features.ts'
import { ROUTES } from '../packages/data-center/src/shared/api.ts'
import { FEATURE_PATHS } from '@dsh-data-center/driver-sdk/contract'
import { DriverCatalog } from '../packages/data-center/src/host/catalog.ts'
import { createFakeDriver } from './helpers/fake-driver.ts'

test('feature catalog, Host slices and SDK contract paths agree', () => {
  const slices = Object.keys(FEATURE_SLICES).sort()
  assert.deepEqual(FEATURE_MODULES.map((module) => module.slice).sort(), slices, 'one Host module per shared feature slice')
  const seen = new Set<string>()
  for (const module of FEATURE_MODULES) {
    const declared = (FEATURE_SLICES as Record<string, Record<string, CoreFeatureId>>)[module.slice]!
    assert.deepEqual(module.features.map((definition) => definition.id).sort(), Object.values(declared).sort(), `${module.slice} declarations match shared/features.ts`)
    const schemas = Object.entries(module.schema)
    assert.ok(schemas.length > 0, `${module.slice} owns no RPC schema`)
    for (const [name, value] of schemas) {
      assert.equal(typeof (value as { safeParse?: unknown }).safeParse, 'function', `${module.slice}.${name} must be a zod schema`)
    }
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
  // Neither the shared catalog nor the SDK contract kit can drift away from the Host slices.
  assert.deepEqual([...seen].sort(), [...CORE_FEATURE_IDS].sort())
  assert.deepEqual([...seen].sort(), Object.keys(FEATURE_PATHS).sort())
  assert.deepEqual([...createFeatureRegistry().requiredIds()].sort(), ['query.cancel', 'query.execute'])
})

test('every feature-sliced RPC route is owned by exactly one Host slice', () => {
  const known = new Set<string>(ROUTES.map((route) => route.key))
  const owner = new Map<string, string>()
  for (const module of FEATURE_MODULES) {
    assert.ok(module.routes.length > 0, `${module.slice} owns no RPC route`)
    for (const key of module.routes) {
      assert.equal(known.has(key), true, `${module.slice} lists unknown route ${key}`)
      assert.equal(owner.has(key), false, `${key} is owned by both ${owner.get(key)} and ${module.slice}`)
      owner.set(key, module.slice)
    }
  }
  const expected = [
    'startRun', 'watchRun', 'runStatus', 'cancelRun',
    'resultPage', 'fetchMore', 'releaseResult', 'releaseRunResults',
    'beginTransaction', 'savepointTransaction', 'rollbackToSavepoint', 'commitTransaction', 'rollbackTransaction', 'listTransactions', 'watchTransactions',
    'listNamespaces', 'listObjects', 'describeObject', 'getDdl', 'listRoutines', 'getRoutineSource', 'searchObjects',
    'explain',
    'listServerSessions', 'killServerSession',
    'previewEdit', 'previewEditBatch', 'applyEdit', 'resolveResultEdit',
  ]
  assert.deepEqual([...owner.keys()].sort(), expected.sort(), 'the feature-sliced RPC surface is exactly these routes')
})

test('feature registry is built per composition root from injected modules, never shared module state', async () => {
  const onlyQuery = createFeatureRegistry(FEATURE_MODULES.filter((module) => module.slice === 'query'))
  const full = createFeatureRegistry()
  assert.deepEqual([...onlyQuery.ids()].sort(), ['query.cancel', 'query.execute'])
  assert.equal(full.ids().has('data.edit'), true)
  assert.equal(onlyQuery.ids().has('data.edit'), false)

  const custom: FeatureModule = { slice: 'custom', features: [{ id: 'custom.probe', description: 'A slice supplied by a composition root.' }], routes: [], schema: {} }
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
