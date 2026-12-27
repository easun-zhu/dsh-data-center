import test from 'node:test'
import assert from 'node:assert/strict'
import { fieldSpecSchema, type FieldSpec, type ProductManifest } from '@dsh-data-center/driver-sdk/wire'
import { fieldVisible, resolvedFieldValue, visibilityMatches } from '../packages/data-center/src/shared/field-visibility.ts'

const fields: readonly FieldSpec[] = [
  { key: 'tls', label: 'TLS', kind: 'enum', default: 'disabled', options: [
    { value: 'disabled', label: 'Disabled' }, { value: 'prefer', label: 'Prefer' }, { value: 'verify-ca', label: 'Verify CA' },
  ] },
  { key: 'sslCa', label: 'CA', kind: 'path', visibleWhen: { field: 'tls', notEquals: 'disabled' } },
  { key: 'sslCert', label: 'Cert', kind: 'path', visibleWhen: { field: 'tls', equals: 'verify-ca' } },
]
const manifest = { fields } as unknown as ProductManifest
const notEqualsField = fields[1]!
const equalsField = fields[2]!

test('field visibility supports equals and notEquals and resolves the gate field default', () => {
  assert.equal(fieldVisible(manifest, notEqualsField, {}), false, 'the default TLS mode is disabled, so the certificate fields stay hidden')
  for (const tls of ['prefer', 'require', 'verify-ca', 'verify-full']) {
    const value = { tls }
    assert.equal(fieldVisible(manifest, notEqualsField, value), true, `notEquals shows the certificate fields for ${tls}`)
  }
  assert.equal(fieldVisible(manifest, notEqualsField, { tls: 'disabled' }), false)
  assert.equal(fieldVisible(manifest, equalsField, { tls: 'verify-ca' }), true, 'equals still works for a single mode')
  assert.equal(fieldVisible(manifest, equalsField, { tls: 'prefer' }), false)
  assert.equal(visibilityMatches(undefined, undefined), true, 'a field without a condition is always visible')
  assert.equal(visibilityMatches({ field: 'tls', equals: ['a', 'b'] }, ['a', 'b']), true, 'JSON values compare structurally')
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

test('the field schema accepts a notEquals condition and refuses a condition that is both equals and notEquals', () => {
  assert.equal(fieldSpecSchema.safeParse(notEqualsField).success, true)
  assert.equal(fieldSpecSchema.safeParse({ key: 'bad', label: 'Bad', kind: 'path', visibleWhen: { field: 'tls', equals: 'a', notEquals: 'b' } }).success, false)
})
