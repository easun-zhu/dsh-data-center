/**
 * Shared connection rules: the Host's authoritative gate and the Client's inline feedback read the same
 * function. Every rule fires on its own field, in form order; a complete definition yields no issue.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { connectionIssues, firstConnectionIssue } from '../../src/shared/index.ts'
import { TEST_INPUT } from '../helpers/fakes.ts'

const none = { ...TEST_INPUT, auth: { kind: 'none' as const } }

test('connection rules: a complete definition has no issue, typed password or not', () => {
  assert.deepEqual(connectionIssues(TEST_INPUT), [])
  assert.deepEqual(connectionIssues(TEST_INPUT, 's3cret'), [])
  assert.equal(firstConnectionIssue(TEST_INPUT), undefined)
})

test('connection rules: every required field, the port range, the reference format, the auth kind', () => {
  assert.deepEqual(connectionIssues(null), [{ field: 'connection', rule: 'required' }])
  assert.deepEqual(connectionIssues('mysql'), [{ field: 'connection', rule: 'required' }])
  assert.deepEqual(connectionIssues({ ...TEST_INPUT, name: '  ', host: '', port: undefined, user: '' }), [
    { field: 'name', rule: 'required' }, { field: 'host', rule: 'required' }, { field: 'port', rule: 'required' }, { field: 'user', rule: 'required' },
  ])
  for (const port of [0, -1, 65536, 3308.5, '3308', Infinity]) {
    assert.deepEqual(connectionIssues({ ...TEST_INPUT, port }), [{ field: 'port', rule: 'port-range' }], `port ${String(port)}`)
  }
  // The form's empty port box reaches the rules as NaN and reads as "missing", not "out of range".
  assert.deepEqual(connectionIssues({ ...TEST_INPUT, port: Number.NaN }), [{ field: 'port', rule: 'required' }])
  assert.deepEqual(connectionIssues({ ...TEST_INPUT, port: 1 }), [])
  assert.deepEqual(connectionIssues({ ...TEST_INPUT, port: 65535 }), [])
  for (const passwordRef of ['has-dash', '1abc', 'with space', '']) {
    assert.deepEqual(connectionIssues({ ...TEST_INPUT, auth: { kind: 'env', passwordRef } }), [{ field: 'auth.passwordRef', rule: 'bad-ref' }], passwordRef)
  }
  assert.deepEqual(connectionIssues({ ...TEST_INPUT, auth: { kind: 'basic' } }), [{ field: 'auth.kind', rule: 'bad-auth' }])
  assert.deepEqual(connectionIssues({ ...TEST_INPUT, auth: undefined }), [{ field: 'auth.kind', rule: 'bad-auth' }])
  assert.deepEqual(connectionIssues({ ...TEST_INPUT, engine: 'mongo' }), [{ field: 'engine', rule: 'unsupported-engine' }])
  assert.deepEqual(connectionIssues({ ...TEST_INPUT, flavor: 'aurora' }), [{ field: 'flavor', rule: 'unsupported-flavor' }])
  assert.deepEqual(connectionIssues({ ...TEST_INPUT, tls: 'maybe' }), [{ field: 'tls', rule: 'bad-tls' }])
})

test('connection rules: a typed password needs a reference; the record alone does not', () => {
  assert.deepEqual(connectionIssues(none), [])
  assert.deepEqual(connectionIssues(none, ''), [])
  assert.deepEqual(connectionIssues(none, 's3cret'), [{ field: 'auth.passwordRef', rule: 'password-needs-ref' }])
})

test('connection rules: issues come in form order and the Host refuses the first one', () => {
  const issues = connectionIssues({ ...TEST_INPUT, name: '', port: 70000, tls: 'maybe', auth: { kind: 'env', passwordRef: 'x y' } })
  assert.deepEqual(issues.map((issue) => issue.field), ['name', 'port', 'auth.passwordRef', 'tls'])
  assert.equal(firstConnectionIssue({ ...TEST_INPUT, name: '', port: 70000 })?.rule, 'required')
})
