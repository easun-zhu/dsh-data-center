import test from 'node:test'
import assert from 'node:assert/strict'
import { fieldSpecSchema, type FieldSpec, type ProductManifest } from '@dsh-data-center/driver-sdk/wire'
import { fieldVisible, resolvedFieldValue, visibilityMatches } from '../packages/data-center/src/shared/field-visibility.ts'
import { manifestFieldIssues } from '../packages/data-center/src/client/workbench/helpers.ts'

const fields: readonly FieldSpec[] = [
  { key: 'tls', label: 'TLS', kind: 'enum', default: 'disabled', options: [
    { value: 'disabled', label: 'Disabled' }, { value: 'prefer', label: 'Prefer' }, { value: 'verify-ca', label: 'Verify CA' },
  ] },
  { key: 'sslCa', label: 'CA', kind: 'path', visibleWhen: { field: 'tls', notEquals: 'disabled' } },
  { key: 'sslCert', label: 'Cert', kind: 'path', visibleWhen: { field: 'tls', equals: 'verify-ca' } },
  { key: 'mode', label: 'Mode', kind: 'enum', default: 'observer', options: [
    { value: 'observer', label: 'Observer' }, { value: 'cluster', label: 'Cluster' }, { value: 'service', label: 'Service' }, { value: 'raw', label: 'Raw' },
  ] },
  { key: 'tenant', label: 'Tenant', kind: 'text', required: true, visibleWhen: { field: 'mode', in: ['observer', 'cluster'] } },
]
const manifest = { fields } as unknown as ProductManifest
const notEqualsField = fields[1]!
const equalsField = fields[2]!
const inField = fields[4]!

test('field visibility supports equals, notEquals and in and resolves the gate field default', () => {
  assert.equal(fieldVisible(manifest, notEqualsField, {}), false, 'the default TLS mode is disabled, so the certificate fields stay hidden')
  for (const tls of ['prefer', 'require', 'verify-ca', 'verify-full']) {
    const value = { tls }
    assert.equal(fieldVisible(manifest, notEqualsField, value), true, `notEquals shows the certificate fields for ${tls}`)
  }
  assert.equal(fieldVisible(manifest, notEqualsField, { tls: 'disabled' }), false)
  assert.equal(fieldVisible(manifest, equalsField, { tls: 'verify-ca' }), true, 'equals still works for a single mode')
  assert.equal(fieldVisible(manifest, equalsField, { tls: 'prefer' }), false)
  assert.equal(fieldVisible(manifest, inField, {}), true, 'in resolves the gate field default')
  assert.equal(fieldVisible(manifest, inField, { mode: 'observer' }), true)
  assert.equal(fieldVisible(manifest, inField, { mode: 'cluster' }), true)
  assert.equal(fieldVisible(manifest, inField, { mode: 'service' }), false)
  assert.equal(fieldVisible(manifest, inField, { mode: 'raw' }), false)
  assert.equal(visibilityMatches(undefined, undefined), true, 'a field without a condition is always visible')
  assert.equal(visibilityMatches({ field: 'tls', equals: ['a', 'b'] }, ['a', 'b']), true, 'JSON values compare structurally')
  assert.equal(visibilityMatches({ field: 'mode', in: ['observer', 'cluster'] }, 'cluster'), true)
  assert.equal(visibilityMatches({ field: 'mode', in: ['observer', 'cluster'] }, 'service'), false)
})

test('field visibility resolves defaults in the same explicit → product default → field default order as validation', () => {
  const withProductDefault = { ...manifest, defaultOptions: { tls: 'prefer' } } as ProductManifest
  assert.equal(fieldVisible(withProductDefault, notEqualsField, {}), true, 'the product default turns TLS on')
  assert.equal(fieldVisible(withProductDefault, notEqualsField, { tls: 'disabled' }), false, 'an explicit option wins over the product default')
  const tlsField = fields[0]!
  assert.equal(resolvedFieldValue(withProductDefault, tlsField, { tls: 'require' }), 'require')
  assert.equal(resolvedFieldValue(withProductDefault, tlsField, {}), 'prefer')
  assert.equal(resolvedFieldValue(manifest, tlsField, {}), 'disabled')
})

test('the field schema accepts equals, notEquals and non-empty in conditions and refuses mixed or empty ones', () => {
  assert.equal(fieldSpecSchema.safeParse(notEqualsField).success, true)
  assert.equal(fieldSpecSchema.safeParse(inField).success, true)
  assert.equal(fieldSpecSchema.safeParse({ key: 'bad', label: 'Bad', kind: 'path', visibleWhen: { field: 'tls', equals: 'a', notEquals: 'b' } }).success, false)
  assert.equal(fieldSpecSchema.safeParse({ key: 'bad', label: 'Bad', kind: 'path', visibleWhen: { field: 'mode', in: ['a'], equals: 'a' } }).success, false)
  assert.equal(fieldSpecSchema.safeParse({ key: 'bad', label: 'Bad', kind: 'path', visibleWhen: { field: 'mode', in: [] } }).success, false)
})

test('field visibility gates client required checks so hidden conditional fields never report issues', () => {
  assert.deepEqual(manifestFieldIssues(manifest, { mode: 'observer' }).map((issue) => issue.field), ['tenant'])
  assert.deepEqual(manifestFieldIssues(manifest, { mode: 'cluster', tenant: 'tenant_a' }).map((issue) => issue.field), [])
  assert.deepEqual(manifestFieldIssues(manifest, { mode: 'service' }).map((issue) => issue.field), [])
  assert.deepEqual(manifestFieldIssues(manifest, { mode: 'raw' }).map((issue) => issue.field), [])
})
