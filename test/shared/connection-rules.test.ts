/**
 * Shared connection rules: the Host's authoritative gate and the Client's inline feedback read the same
 * function. Every rule fires on its own field, in form order; a complete definition yields no issue.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { connectionIssues, connectionTarget, firstConnectionIssue, requiredConnectionFields } from '../../src/shared/index.ts'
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

test('connection rules: SQLite asks for the database file instead of host / port / user (M3)', () => {
  const sqlite = { ...none, engine: 'sqlite' as const, host: '', port: 0, user: '', database: 'D:\\data\\app.db' }
  assert.deepEqual(connectionIssues(sqlite), [])
  assert.deepEqual(connectionIssues({ ...sqlite, database: '  ' }), [{ field: 'database', rule: 'required' }])
  assert.deepEqual(connectionIssues({ ...sqlite, database: ':memory:' }), [])
  assert.deepEqual(connectionIssues({ ...sqlite, port: Number.NaN, host: undefined }), [], 'the network fields are not judged')
  assert.deepEqual(connectionIssues({ ...sqlite, tls: 'maybe' }), [{ field: 'tls', rule: 'bad-tls' }])
  assert.deepEqual(connectionIssues({ ...sqlite, auth: { kind: 'env', passwordRef: 'x y' } }), [{ field: 'auth.passwordRef', rule: 'bad-ref' }])
  assert.deepEqual(requiredConnectionFields('sqlite'), ['name', 'database'])
  assert.deepEqual(requiredConnectionFields('mysql'), ['name', 'host', 'port', 'user'])
  assert.deepEqual(requiredConnectionFields(undefined), ['name', 'host', 'port', 'user'])
})

test('connection target: servers show host:port/db, SQLite shows its file', () => {
  assert.equal(connectionTarget({ engine: 'mysql', host: '127.0.0.1', port: 3308, database: 'app' }), '127.0.0.1:3308/app')
  assert.equal(connectionTarget({ engine: 'postgres', host: 'h', port: 5432, database: '' }), 'h:5432')
  assert.equal(connectionTarget({ engine: 'sqlite', host: '', port: 0, database: 'D:\\data\\app.db' }), 'D:\\data\\app.db')
  assert.equal(connectionTarget({ engine: 'sqlite', host: '', port: 0 }), '')
})

test('connection rules: Oracle needs every network field and the service name in the database field (M3)', () => {
  const oracle = { ...none, engine: 'oracle' as const, database: 'FREEPDB1' }
  assert.deepEqual(connectionIssues(oracle), [])
  assert.deepEqual(connectionIssues({ ...oracle, database: '' }), [{ field: 'database', rule: 'required' }])
  assert.deepEqual(connectionIssues({ ...oracle, host: '', database: '  ' }), [{ field: 'host', rule: 'required' }, { field: 'database', rule: 'required' }])
  assert.deepEqual(connectionIssues({ ...oracle, port: 0 }), [{ field: 'port', rule: 'port-range' }])
  assert.deepEqual(requiredConnectionFields('oracle'), ['name', 'host', 'port', 'user', 'database'])
})
