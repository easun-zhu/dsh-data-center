import assert from 'node:assert/strict'
import test from 'node:test'
import { validateManifest } from '@dsh-data-center/driver-sdk/runtime'
import { driverId } from '@dsh-data-center/driver-sdk/wire'
import {
  defaultPortForOceanBase, oceanBaseBaseUserOf, resolveOceanBaseIdentity, validateOceanBaseIdentity,
} from '../../packages/database-kit/src/oceanbase/access.ts'
import { fieldVisible } from '../../packages/data-center/src/shared/field-visibility.ts'
import { manifest, OCEANBASE_DRIVER_ID, OCEANBASE_DRIVER_VERSION } from '../../packages/driver-oceanbase/src/manifest.ts'
import { loadProduct } from '../../packages/driver-oceanbase/src/runtime.ts'

test('OceanBase manifest: dedicated driver, native MySQL product, routing fields and no native Oracle pretence', () => {
  assert.equal(manifest.apiVersion, 3)
  assert.equal(manifest.id, driverId(OCEANBASE_DRIVER_ID))
  assert.equal(manifest.version, OCEANBASE_DRIVER_VERSION)
  assert.deepEqual(manifest.products.map((product) => product.id), ['oceanbase-mysql'])
  const product = manifest.products[0]!
  assert.deepEqual(validateManifest(manifest, new Set(Object.keys(product.features))), [])
  const fields = new Map(product.fields.map((field) => [field.key, field]))
  for (const key of ['host', 'port', 'access', 'user', 'tenant', 'cluster', 'service', 'database', 'tls']) {
    assert.ok(fields.has(key), `missing ${key}`)
  }
  assert.equal(fields.get('port')?.default, undefined, 'the port default depends on the selected access mode')
  assert.equal(fields.get('access')?.default, 'observer')
  assert.equal(fields.get('tls')?.default, 'disabled')
  assert.equal(product.defaultOptions?.tls, 'disabled')
  assert.deepEqual(fields.get('access')?.options?.map((option) => option.value), [
    'observer', 'odp-cluster', 'odp-service', 'raw-observer', 'raw-odp',
  ])
  assert.deepEqual(fields.get('tenant')?.visibleWhen, { field: 'access', in: ['observer', 'odp-cluster'] })
  assert.deepEqual(fields.get('cluster')?.visibleWhen, { field: 'access', equals: 'odp-cluster' })
  assert.deepEqual(fields.get('service')?.visibleWhen, { field: 'access', equals: 'odp-service' })
  for (const key of ['tenant', 'cluster', 'service']) assert.equal(fields.get(key)?.required, true, `${key} is required while visible`)
  const routingFieldsFor = (access: string): string[] => ['tenant', 'cluster', 'service'].filter((key) => {
    const field = fields.get(key)
    return field !== undefined && fieldVisible(product, field, { access })
  })
  assert.deepEqual(routingFieldsFor('observer'), ['tenant'])
  assert.deepEqual(routingFieldsFor('odp-cluster'), ['tenant', 'cluster'])
  assert.deepEqual(routingFieldsFor('odp-service'), ['service'])
  assert.deepEqual(routingFieldsFor('raw-observer'), [])
  assert.deepEqual(routingFieldsFor('raw-odp'), [])
  assert.equal(fieldVisible(product, fields.get('tenant')!, {}), true, 'the default observer access keeps the tenant field visible')
  assert.equal(manifest.products.some((entry) => String(entry.id) === 'oceanbase-oracle'), false)
})

test('OceanBase identity: access mode determines login format, endpoint defaults and route', () => {
  assert.deepEqual(resolveOceanBaseIdentity({ host: 'h', user: 'app', tenant: 'tenant_a' }).identity, {
    access: 'observer', route: 'observer', host: 'h', port: 2881, loginUser: 'app@tenant_a', baseUser: 'app',
  })
  assert.deepEqual(resolveOceanBaseIdentity({ access: 'odp-cluster', host: 'proxy', user: 'app', tenant: 'tenant_a', cluster: 'cluster_a' }).identity, {
    access: 'odp-cluster', route: 'odp', host: 'proxy', port: 2883, loginUser: 'app@tenant_a#cluster_a', baseUser: 'app',
  })
  assert.deepEqual(resolveOceanBaseIdentity({ access: 'odp-service', host: 'proxy', user: 'app', service: 'orders' }).identity, {
    access: 'odp-service', route: 'odp', host: 'proxy', port: 2883, loginUser: 'app@SERVICE:orders', baseUser: 'app',
  })
  assert.equal(resolveOceanBaseIdentity({ access: 'raw-observer', host: 'h', user: 'cluster_a:tenant_a:app', port: 3999 }).identity?.loginUser, 'cluster_a:tenant_a:app')
  assert.equal(resolveOceanBaseIdentity({ access: 'raw-odp', host: 'h', user: 'cluster_a:tenant_a:app' }).identity?.port, 2883)
  assert.equal(defaultPortForOceanBase('observer'), 2881)
  assert.equal(defaultPortForOceanBase('odp-service'), 2883)
  assert.equal(oceanBaseBaseUserOf('app@tenant_a#cluster_a'), 'app')
  assert.equal(oceanBaseBaseUserOf('cluster_a:tenant_a:app'), 'app')
})

test('OceanBase identity validation reports every required routing component and ignores irrelevant stale fields', () => {
  assert.deepEqual(validateOceanBaseIdentity({}).map((issue) => issue.path).sort(), ['tenant', 'user'])
  assert.deepEqual(validateOceanBaseIdentity({ access: 'odp-cluster', host: 'h', user: 'app', tenant: 't' }).map((issue) => issue.path), ['cluster'])
  assert.deepEqual(validateOceanBaseIdentity({ access: 'odp-service', host: 'h', user: 'app' }).map((issue) => issue.path), ['service'])
  assert.deepEqual(validateOceanBaseIdentity({ access: 'odp-service', host: 'h', user: 'app', service: 'svc', tenant: 'stale', cluster: 'stale' }).map((issue) => issue.path), [])
  assert.deepEqual(validateOceanBaseIdentity({ access: 'observer', host: 'h', user: 'app@tenant', tenant: 't' }).map((issue) => issue.path), ['user'])
  assert.equal(validateOceanBaseIdentity({ access: 'raw-observer', host: 'h', user: 'app@tenant#cluster' }).length, 0)
  assert.equal(validateOceanBaseIdentity({ access: 'observer', host: 'h', user: 'app', tenant: 't', port: 0 }).some((issue) => issue.path === 'port'), true)
})

test('OceanBase runtime exposes only the native MySQL product and validates through the shared identity rules', async () => {
  const runtime = await loadProduct('oceanbase-mysql')
  const valid = await runtime.validateConnection({
    driverId: 'oceanbase', productId: 'oceanbase-mysql', readOnly: false,
    options: { access: 'odp-service', host: 'proxy', user: 'app', service: 'orders', tls: 'disabled' }, secrets: {},
  })
  assert.deepEqual(valid, [])
  const invalid = await runtime.validateConnection({
    driverId: 'oceanbase', productId: 'oceanbase-mysql', readOnly: false,
    options: { access: 'odp-cluster', host: 'proxy', user: 'app', tenant: 't', tls: 'disabled' }, secrets: {},
  })
  assert.deepEqual(invalid.filter((issue) => issue.path === 'cluster').length, 1)
  await assert.rejects(loadProduct('oceanbase-oracle'), /no native product/)
})
