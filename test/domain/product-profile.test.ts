import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError, compareVersions, parseVersion } from '../../src/shared/index.ts'
import {
  AVAILABLE_PRODUCT_PROFILES,
  ENGINES,
  PRODUCT_PROFILES,
  getEngineAdapter,
  isSupportedVersion,
  requireProduct,
  resolveProduct,
} from '../../src/host/domain/product-profile.ts'

test('engine+flavor: four engine adapters model six product profiles, all six open for connections', () => {
  assert.deepEqual([...ENGINES], ['mysql', 'postgres', 'sqlite', 'oracle'])
  const keys = PRODUCT_PROFILES.map((profile) => profile.key).sort()
  assert.deepEqual(keys, ['mysql+native', 'mysql+oceanbase', 'oracle+native', 'oracle+oceanbase', 'postgres+native', 'sqlite+native'])
  assert.deepEqual(
    AVAILABLE_PRODUCT_PROFILES.map((profile) => profile.key).sort(),
    ['mysql+native', 'mysql+oceanbase', 'oracle+native', 'oracle+oceanbase', 'postgres+native', 'sqlite+native'],
  )
  assert.equal(new Set(PRODUCT_PROFILES.map((profile) => profile.engine)).size, 4)
  assert.deepEqual(
    [...new Set(PRODUCT_PROFILES.filter((profile) => profile.flavor === 'oceanbase').map((profile) => profile.engine))].sort(),
    ['mysql', 'oracle'],
  )
  for (const engine of ENGINES) {
    assert.equal(getEngineAdapter(engine).engine, engine)
  }
})

test('engine+flavor: OceanBase modes reuse a single adapter per engine instead of copying implementations', () => {
  const mysqlNative = requireProduct('mysql', 'native')
  const mysqlOceanBase = requireProduct('mysql', 'oceanbase')
  const oracleNative = requireProduct('oracle', 'native')
  const oracleOceanBase = requireProduct('oracle', 'oceanbase')

  assert.equal(mysqlNative.adapter, mysqlOceanBase.adapter)
  assert.equal(oracleNative.adapter, oracleOceanBase?.adapter)
  assert.equal(new Set(PRODUCT_PROFILES.map((profile) => profile.adapter)).size, 4)
  assert.equal(mysqlOceanBase.adapter.driver, 'mysql2')
  assert.equal(oracleOceanBase?.adapter.driver, 'oracledb-thin')
  assert.match(mysqlOceanBase.capabilityNotes, /disable MySQL-8-only/)
  assert.match(oracleOceanBase.capabilityNotes, /estimated plans only/)
})

test('engine+flavor: OceanBase in Oracle mode is open for connections (M4 round 13), and the deferred gate stays in the model', () => {
  const oracleOceanBase = resolveProduct('oracle', 'oceanbase')
  assert.equal(oracleOceanBase?.status, 'available')
  assert.equal(oracleOceanBase?.deferredReason, undefined)
  assert.equal(requireProduct('oracle', 'oceanbase').displayName, 'OceanBase (Oracle mode)')
  assert.equal(requireProduct('mysql', 'oceanbase').status, 'available')
  // The gate itself: a deferred profile would refuse with `status: 'deferred'` in details (D2); none is deferred now.
  assert.equal(PRODUCT_PROFILES.some((profile) => profile.status === 'deferred'), false)
})

test('engine+flavor: unsupported combinations fail closed instead of guessing from a version string', () => {
  assert.equal(resolveProduct('postgres', 'oceanbase'), undefined)
  assert.equal(resolveProduct('sqlite', 'oceanbase'), undefined)
  for (const [engine, flavor] of [['postgres', 'oceanbase'], ['sqlite', 'oceanbase']] as const) {
    assert.throws(
      () => requireProduct(engine, flavor),
      (error: unknown) => error instanceof DomainError && error.code === 'database/unsupported',
    )
  }
  assert.ok(Object.isFrozen(PRODUCT_PROFILES[0]))
  assert.ok(Object.isFrozen(PRODUCT_PROFILES[0].adapter.flavors))
})

test('versions: every floor is parseable and compared numerically against the detected server version', () => {
  for (const profile of PRODUCT_PROFILES) {
    assert.ok(parseVersion(profile.minimumVersion).length >= 1, profile.key)
  }
  assert.deepEqual(parseVersion('8.0.34'), [8, 0, 34])
  assert.deepEqual(parseVersion('19c'), [19])
  assert.deepEqual(parseVersion('PostgreSQL 16.3 (Debian)'), [16, 3])
  assert.deepEqual(parseVersion('not a version'), [])
  assert.equal(compareVersions([8, 4], [8, 0, 18]), 1)
  assert.equal(compareVersions([8, 0, 17], [8, 0, 18]), -1)
  assert.equal(compareVersions([14], [14, 0]), 0)
  assert.equal(compareVersions([5, 7], [8, 0]), -1)

  const mysql = requireProduct('mysql', 'native')
  assert.equal(isSupportedVersion(mysql, '8.0.34'), true)
  assert.equal(isSupportedVersion(mysql, '5.7.44'), false)
  assert.equal(isSupportedVersion(mysql, '9.1.0'), true)
  assert.equal(isSupportedVersion(mysql, 'unknown'), false)
  assert.equal(isSupportedVersion(requireProduct('oracle', 'native'), '19.0.0.0.0'), true)
  assert.equal(isSupportedVersion(requireProduct('postgres', 'native'), 'PostgreSQL 16.3'), true)
  assert.equal(isSupportedVersion(requireProduct('postgres', 'native'), '13.9'), false)
  // OceanBase reports a MySQL-compat prefix (5.7.x) in its version string; the adapter must pass
  // the OceanBase version (ob_version(), e.g. "4.2.1.0") here, not the compat prefix.
  assert.equal(isSupportedVersion(requireProduct('mysql', 'oceanbase'), '4.2.1.0'), true)
  assert.equal(isSupportedVersion(requireProduct('mysql', 'oceanbase'), '3.2.4.0'), false)
})
