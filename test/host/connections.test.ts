/**
 * ConnectionRegistry: records carry no secret, the typed password lands under the reference only,
 * deferred products fail closed, a missing credential is an auth failure, and a resolved connection
 * hands the adapter exactly what it needs (product included).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { ResolvedConnection } from '../../src/host/ports/index.ts'
import { ConnectionRegistry, validateConnectionInput } from '../../src/host/domain/index.ts'
import { FakeAdapter, FakeCredentials, InMemoryConnectionStore, TEST_INPUT } from '../helpers/fakes.ts'

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try { await promise; return 'resolved' } catch (error) { return (error as { code?: string }).code ?? String(error) }
}

function registry(options: { credentials?: FakeCredentials; adapter?: FakeAdapter } = {}) {
  const store = new InMemoryConnectionStore()
  const credentials = options.credentials ?? new FakeCredentials()
  const adapter = options.adapter ?? new FakeAdapter()
  let issued = 0
  const reg = new ConnectionRegistry({ store, credentials, adapters: { resolve: () => adapter }, newId: () => `c-${(issued += 1)}` })
  return { store, credentials, adapter, reg }
}

test('connections: validation refuses malformed input with the offending field', () => {
  assert.equal(validateConnectionInput(TEST_INPUT).name, 'test')
  const bad = { ...TEST_INPUT, port: 70000 }
  assert.throws(() => validateConnectionInput(bad), (error: { code?: string; details?: { field?: string } }) => error.code === 'database/invalid-request' && error.details?.field === 'port')
  assert.throws(() => validateConnectionInput({ ...TEST_INPUT, auth: { kind: 'env', passwordRef: 'has-dash' } }), /environment-variable name/)
  assert.throws(() => validateConnectionInput({ ...TEST_INPUT, engine: 'mongo' } as never), /Unsupported engine/)
})

test('connections: validation is the shared rule set; a typed password without a reference is refused before anything is stored', async () => {
  const { reg, store, credentials } = registry()
  const noRef = { ...TEST_INPUT, auth: { kind: 'none' as const } }
  assert.equal(validateConnectionInput(noRef).auth.kind, 'none')
  assert.throws(() => validateConnectionInput({ ...TEST_INPUT, port: Number.NaN }), /A port is required/)
  assert.throws(
    () => validateConnectionInput(noRef, 'pw'),
    (error: { code?: string; details?: { field?: string } }) => error.code === 'database/invalid-request' && error.details?.field === 'auth.passwordRef',
  )
  assert.equal(await codeOf(reg.save(noRef, 'pw')), 'database/invalid-request')
  assert.equal((await store.list()).length, 0)
  assert.equal(credentials.stored.length, 0)
})

test('connections: save writes the password to the credential store under the reference, never into the record', async () => {
  const { reg, store, credentials } = registry()
  const view = await reg.save(TEST_INPUT, 's3cret')
  assert.equal(view.id, 'c-1')
  assert.equal(view.credentialConfigured, true)
  assert.deepEqual(credentials.stored, [['DC_DB_TEST_PASSWORD', 's3cret']])
  const stored = await store.get('c-1')
  assert.equal(JSON.stringify(stored).includes('s3cret'), false)
  assert.equal(stored?.auth.kind, 'env')
  assert.equal(stored?.revision, 1)
  const updated = await reg.save({ ...TEST_INPUT, id: 'c-1', name: 'renamed' })
  assert.equal(updated.revision, 2)
  assert.equal((await store.get('c-1'))?.name, 'renamed')
})

test('connections: a saved record that moves to another reference takes its password along (M4 round 13)', async () => {
  const { reg, credentials } = registry()
  await reg.save({ ...TEST_INPUT, name: 'local84' }, 's3cret')
  // A rename onto the derived reference: the stored value is copied, the unshared old reference dropped.
  const renamed = await reg.save({ ...TEST_INPUT, id: 'c-1', name: 'local84-prod', auth: { kind: 'env', passwordRef: 'DC_DB_LOCAL84_PROD_PASSWORD' } })
  assert.equal(renamed.credentialConfigured, true)
  assert.equal(credentials.values.get('DC_DB_LOCAL84_PROD_PASSWORD'), 's3cret')
  assert.deepEqual(credentials.removed, ['DC_DB_TEST_PASSWORD'])
  // A value already provided under the new name (the environment, typically) is left to it.
  credentials.values.set('DC_DB_PROVIDED_PASSWORD', 'from-env')
  await reg.save({ ...TEST_INPUT, id: 'c-1', auth: { kind: 'env', passwordRef: 'DC_DB_PROVIDED_PASSWORD' } })
  assert.equal(credentials.values.get('DC_DB_PROVIDED_PASSWORD'), 'from-env')
  assert.deepEqual(credentials.removed.slice(-1), ['DC_DB_LOCAL84_PROD_PASSWORD'])
  // A typed password wins over the copy.
  await reg.save({ ...TEST_INPUT, id: 'c-1', auth: { kind: 'env', passwordRef: 'DC_DB_TYPED_PASSWORD' } }, 'typed')
  assert.equal(credentials.values.get('DC_DB_TYPED_PASSWORD'), 'typed')
  assert.deepEqual(credentials.removed.slice(-1), ['DC_DB_PROVIDED_PASSWORD'])
  // 「无密码」: the record stops using a reference; an unshared one is dropped.
  await reg.save({ ...TEST_INPUT, id: 'c-1', auth: { kind: 'none' } })
  assert.deepEqual(credentials.removed.slice(-1), ['DC_DB_TYPED_PASSWORD'])
  // Another record on the old reference keeps it: only the copy happens.
  await reg.save({ ...TEST_INPUT, name: 'shared-a' }, 'shared')
  await reg.save({ ...TEST_INPUT, name: 'shared-b' }, 'shared')
  const removedBefore = credentials.removed.length
  await reg.save({ ...TEST_INPUT, id: 'c-2', auth: { kind: 'env', passwordRef: 'DC_DB_SHARED_A_PASSWORD' } })
  assert.equal(credentials.values.get('DC_DB_SHARED_A_PASSWORD'), 'shared')
  assert.equal(credentials.values.has('DC_DB_TEST_PASSWORD'), true, 'c-3 still names the old reference')
  assert.deepEqual(credentials.removed.slice(removedBefore), [], 'nothing dropped while another record names it')
})

test('connections: an unsupported engine/flavor combination fails closed and nothing is saved', async () => {
  const { reg, store } = registry()
  const code = await codeOf(reg.save({ ...TEST_INPUT, engine: 'postgres', flavor: 'oceanbase' }))
  assert.equal(code, 'database/unsupported')
  assert.equal((await store.list()).length, 0)
})

test('connections: opening a connection whose credential is missing fails with auth-failed', async () => {
  const { reg } = registry()
  await reg.save(TEST_INPUT)
  const record = await reg.get('c-1')
  assert.equal(await codeOf(reg.open(record)), 'database/auth-failed')
  // The form shows this under its password input: the reference and the field travel in details.
  const details = await reg.open(record).catch((error: { details?: Record<string, unknown> }) => error.details)
  assert.deepEqual(details, { passwordRef: 'DC_DB_TEST_PASSWORD', field: 'password' })
  // A typed password is used as-is by "test" even while nothing is stored under the reference.
  assert.equal((await reg.test(TEST_INPUT, 'typed-once')).product, 'MySQL')
})

test('connections: open resolves the credential and hands the adapter the product and resolved fields', async () => {
  const credentials = new FakeCredentials({ DC_DB_TEST_PASSWORD: 'env-secret' })
  const { reg, adapter } = registry({ credentials })
  await reg.save(TEST_INPUT)
  const record = await reg.get('c-1')
  await reg.open(record)
  assert.equal(adapter.connections.length, 1)
  const resolved: ResolvedConnection | undefined = adapter.lastResolved
  assert.ok(resolved !== undefined)
  assert.equal(resolved.password, 'env-secret')
  assert.equal(resolved.product.key, 'mysql+native')
  assert.equal(resolved.product.minimumVersion, '8.0')
  assert.equal(resolved.tls, 'unverified')
})

test('connections: delete reports a missing connection and list mirrors the store', async () => {
  const { reg } = registry()
  await reg.save(TEST_INPUT)
  await reg.save({ ...TEST_INPUT, name: 'second' })
  assert.equal((await reg.list()).length, 2)
  await reg.delete('c-1')
  assert.equal(await codeOf(reg.delete('c-1')), 'database/connection-not-found')
  assert.equal((await reg.list()).length, 1)
})

test('connections: the environment label is trimmed or dropped, the tint defaults to neutral, and records from before D27 read as unlabelled (M4 round 5)', async () => {
  const { reg, store } = registry()
  const plain = await reg.save(TEST_INPUT)
  assert.equal(plain.environment, '')
  assert.equal(plain.color, 'neutral')
  assert.equal('environment' in (await store.get('c-1'))!, false, 'no label, no field')
  assert.equal((await store.get('c-1'))?.color, 'neutral', 'the tint is always written, so the zod schema stays simple')
  const labelled = await reg.save({ ...TEST_INPUT, id: 'c-1', name: 'renamed', environment: '  prod ', color: 'error' })
  assert.equal(labelled.environment, 'prod')
  assert.equal(labelled.color, 'error')
  // An over-long label or an unknown tint is refused on its own field before anything is written.
  assert.equal(await codeOf(reg.save({ ...TEST_INPUT, id: 'c-1', environment: 'x'.repeat(31) })), 'database/invalid-request')
  const longField = await reg.save({ ...TEST_INPUT, id: 'c-1', environment: 'x'.repeat(31) }).catch((error: { details?: { field?: string } }) => error.details?.field)
  assert.equal(longField, 'environment')
  assert.equal(await codeOf(reg.save({ ...TEST_INPUT, id: 'c-1', color: 'purple' as never })), 'database/invalid-request')
  // Clearing the label on edit drops the field again; the tint stays whatever the form sent.
  const cleared = await reg.save({ ...TEST_INPUT, id: 'c-1', environment: '   ' })
  assert.equal(cleared.environment, '')
  assert.equal('environment' in (await store.get('c-1'))!, false)
  // A record written before D27 has neither field: the view normalises instead of throwing.
  await store.put({ ...(await store.get('c-1'))!, id: 'old', environment: undefined, color: undefined } as never)
  const old = (await reg.list()).find((item) => item.id === 'old')
  assert.equal(old?.environment, '')
  assert.equal(old?.color, 'neutral')
})
