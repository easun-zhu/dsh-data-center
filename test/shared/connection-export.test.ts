/**
 * Connection import / export file (design §4 菜单：导入 导出): definitions and credential references
 * only, judged by the shared rules on the way in, with every entry's position kept for the summary.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CONNECTIONS_EXPORT_FORMAT, connectionIssues, parseConnectionsExport, serializeConnections, toConnectionInput,
  type ConnectionInput,
} from '../../src/shared/index.ts'

const A: ConnectionInput = {
  name: 'local84', engine: 'mysql', flavor: 'native', host: '127.0.0.1', port: 3308, user: 'root', database: 'test',
  auth: { kind: 'env', passwordRef: 'DC_DB_LOCAL84_PASSWORD' }, tls: 'unverified', readOnly: false,
}
const B: ConnectionInput = {
  name: 'pg', engine: 'postgres', flavor: 'native', host: 'db.internal', port: 5432, user: 'app',
  auth: { kind: 'none' }, tls: 'disabled',
}

test('connection export: the document carries definitions and references only — no ids, no passwords — and round-trips', () => {
  const exported = serializeConnections([
    { ...A, id: 'c-keep-out', revision: 7, credentialConfigured: true, password: 'hunter2' } as unknown as ConnectionInput,
    B,
  ], new Date('2026-12-18T01:00:00.000Z'))
  assert.match(exported, /"format": "dsh-data-center\/connections"/)
  assert.match(exported, /"version": 1/)
  assert.match(exported, /"exportedAt": "2026-12-18T01:00:00.000Z"/)
  assert.equal(exported.includes('hunter2'), false, 'a stray password never leaves the browser')
  assert.equal(exported.includes('c-keep-out'), false, 'ids are local to the profile')
  assert.equal(exported.includes('credentialConfigured'), false)
  assert.equal(exported.includes('DC_DB_LOCAL84_PASSWORD'), true, 'the reference travels, not the value')
  const parsed = parseConnectionsExport(exported)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.imported.exportedAt, '2026-12-18T01:00:00.000Z')
  assert.deepEqual(parsed.imported.entries.map((entry) => entry.input), [A, B])
  assert.ok(parsed.imported.entries.every((entry) => entry.issues.length === 0))
  assert.equal(toConnectionInput({ ...A, database: '' })?.database, undefined, 'an empty database is omitted')
})

test('connection export: import judges every entry with the shared rules, keeps positions, and names the file problem', () => {
  const file = JSON.stringify({
    format: CONNECTIONS_EXPORT_FORMAT, version: 1, exportedAt: 'x',
    connections: [
      A,
      { ...B, name: 'bad port', port: 70000 },
      { name: 'no host', engine: 'mysql', flavor: 'native', port: 3306, user: 'root', auth: { kind: 'none' }, tls: 'disabled' },
      { name: 'bad ref', engine: 'mysql', flavor: 'native', host: 'h', port: 3306, user: 'u', auth: { kind: 'env', passwordRef: '1bad' }, tls: 'disabled' },
      { name: 'unknown engine', engine: 'db2', flavor: 'native', host: 'h', port: 1, user: 'u', auth: { kind: 'none' }, tls: 'disabled' },
      'not even an object',
    ],
  })
  const parsed = parseConnectionsExport(file)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  const entries = parsed.imported.entries
  assert.deepEqual(entries.map((entry) => entry.index), [0, 1, 2, 3, 4, 5])
  assert.deepEqual(entries.map((entry) => entry.name), ['local84', 'bad port', 'no host', 'bad ref', 'unknown engine', '#6'])
  assert.deepEqual(entries.map((entry) => entry.input !== undefined), [true, false, false, false, false, false])
  assert.deepEqual(entries[1]?.issues, connectionIssues({ ...B, name: 'bad port', port: 70000 }))
  assert.equal(entries[1]?.issues[0]?.rule, 'port-range')
  assert.equal(entries[2]?.issues[0]?.field, 'host')
  assert.equal(entries[3]?.issues[0]?.rule, 'bad-ref')
  assert.equal(entries[4]?.issues[0]?.rule, 'unsupported-engine')
  assert.deepEqual(entries[5]?.issues, [{ field: 'connection', rule: 'required' }])
  // Entries that pass the rules but have no record shape (none in practice) still fail closed.
  assert.equal(toConnectionInput({ ...A, tls: 'maybe' }), undefined)
})

test('connection export: the environment label and tint ride along; files from before D27 carry neither and still import (M4 round 5)', () => {
  const labelled: ConnectionInput = { ...A, environment: 'prod', color: 'error' }
  const parsed = parseConnectionsExport(serializeConnections([labelled, B]))
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.imported.entries.map((entry) => entry.input), [labelled, B], 'the version stays 1: old readers ignore the two fields, new readers fill none')
  // A blank label is dropped on the way in; an unknown tint is dropped rather than refused (it is decoration, not a coordinate).
  assert.deepEqual(toConnectionInput({ ...A, environment: '   ', color: 'neutral' }), { ...A, color: 'neutral' })
  assert.equal('environment' in toConnectionInput({ ...A, environment: '   ' })!, false)
  assert.equal('color' in toConnectionInput({ ...A, color: 'purple' })!, false)
  // A label too long for the record is an import issue on its own field.
  const tooLong = parseConnectionsExport(JSON.stringify({ format: CONNECTIONS_EXPORT_FORMAT, version: 1, connections: [{ ...A, environment: 'x'.repeat(31) }] }))
  assert.equal(tooLong.ok, true)
  if (tooLong.ok) assert.deepEqual(tooLong.imported.entries[0]?.issues, [{ field: 'environment', rule: 'bad-environment' }])
})

test('connection export: files that are not exports say which problem they have', () => {
  assert.deepEqual(parseConnectionsExport('{ not json'), { ok: false, error: 'not-json' })
  assert.deepEqual(parseConnectionsExport('[]'), { ok: false, error: 'not-connections-file' })
  assert.deepEqual(parseConnectionsExport(JSON.stringify({ format: 'other', connections: [] })), { ok: false, error: 'not-connections-file' })
  assert.deepEqual(parseConnectionsExport(JSON.stringify({ format: CONNECTIONS_EXPORT_FORMAT, version: 2, connections: [] })), { ok: false, error: 'unsupported-version' })
  const empty = parseConnectionsExport(serializeConnections([]))
  assert.equal(empty.ok && empty.imported.entries.length, 0)
})
