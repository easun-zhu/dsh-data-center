/**
 * The Host's table-edit entry points (design D17, M3 round 2) against the fake adapter: the grid's read
 * goes over the only road, the preview comes from live metadata, the apply runs exactly the previewed
 * statements as bound parameters in one transaction, and every refusal (non-owner, read-only connection,
 * unconfirmed key, stale digest, conflict) happens before anything is written.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError, type ColumnObject, type TableFacts } from '../../src/shared/index.ts'
import { callerFromAuthenticatedPeer, callerFromToolInvocation, TABLE_ROWS_PAGE } from '../../src/host/domain/index.ts'
import type { DatabaseService } from '../../src/host/domain/index.ts'
import { FAKE_BROWSE, FAKE_ORDERS, makeHarness, rows, status } from '../helpers/fakes.ts'

const OWNER = callerFromAuthenticatedPeer({ principal: { kind: 'owner' } })
const AGENT = callerFromToolInvocation({ agent: { id: 'session-1' } })
const REF = { database: 'app', table: 'orders' }
const FIRST = { id: 1, customer_id: 2, email: null }
const SECOND = { id: 2, customer_id: 3, email: 'a@b' }
const UPDATE_FIRST = { kind: 'update' as const, original: FIRST, changes: { email: 'x@y' } }

async function codeOf(work: Promise<unknown>): Promise<string> {
  try { await work; return 'ok' } catch (error) { return error instanceof DomainError ? error.code : String(error) }
}
async function detailsOf(work: Promise<unknown>): Promise<Readonly<Record<string, unknown>>> {
  try { await work; return {} } catch (error) { return error instanceof DomainError ? error.details : {} }
}
function withoutPrimary(column: ColumnObject): ColumnObject {
  const { primaryKeyPosition: _position, ...rest } = column
  return rest
}
/** FAKE_ORDERS minus its primary key; `notNullEmail` makes the unique key a real candidate. */
function uniqueOnly(notNullEmail: boolean): TableFacts {
  return {
    ...FAKE_ORDERS,
    columns: FAKE_ORDERS.columns.map((column) => withoutPrimary(column.name === 'email' && notNullEmail ? { ...column, nullable: false } : column)),
    indexes: [{ name: 'ux_email', kind: 'unique', method: 'BTREE', columns: ['email'], comment: '' }],
  }
}

test('readTableRows: the grid read runs SELECT * … LIMIT n over the only road and comes back as column → value rows', async () => {
  const h = await makeHarness({ script: [rows([['id', 'INT'], ['email', 'VARCHAR']], [[1, 'a@b'], [2, null]])], browse: FAKE_BROWSE })
  const page = await h.service.readTableRows(OWNER, 'c1', REF, { limit: 50 })
  assert.deepEqual(h.adapter.connections[0]!.executed, ['SELECT * FROM `app`.`orders` LIMIT 50'])
  assert.equal(h.adapter.lastResolved?.database, 'app', 'the run opens its connection in the table\'s database')
  assert.deepEqual(page.columns.map((column) => column.name), ['id', 'email'])
  assert.deepEqual(page.rows, [{ id: 1, email: 'a@b' }, { id: 2, email: null }])
  assert.equal(page.truncated, false)
  assert.equal(h.adapter.connections[0]!.closed, true, 'the run releases its dedicated connection')

  const byDefault = await makeHarness({ script: [rows([['id', 'INT']], [])], browse: FAKE_BROWSE })
  await byDefault.service.readTableRows(OWNER, 'c1', REF)
  assert.equal(byDefault.adapter.connections[0]!.executed[0], `SELECT * FROM \`app\`.\`orders\` LIMIT ${TABLE_ROWS_PAGE}`)

  assert.equal(await codeOf(h.service.readTableRows(AGENT, 'c1', REF)), 'database/permission-denied')
  assert.equal(await codeOf(h.service.readTableRows(OWNER, 'c1', { database: '', table: 'orders' })), 'database/invalid-request')
  assert.equal(await codeOf(h.service.readTableRows(OWNER, 'nope', REF)), 'database/connection-not-found')
  const failing = await makeHarness({ script: [new DomainError('database/object-not-found', 'no such table', {})], browse: FAKE_BROWSE })
  assert.equal(await codeOf(failing.service.readTableRows(OWNER, 'c1', REF)), 'database/object-not-found')
})

test('previewTableEdit: statements come from live metadata and execute nothing; owner only', async () => {
  const h = await makeHarness({ browse: FAKE_BROWSE })
  const preview = await h.service.previewTableEdit(OWNER, {
    connectionId: 'c1', ref: REF,
    operations: [UPDATE_FIRST, { kind: 'delete', original: SECOND }, { kind: 'insert', values: { customer_id: 4, email: null } }],
  })
  assert.deepEqual(preview.statements.map((statement) => statement.sql), [
    'UPDATE `app`.`orders` SET `email` = ? WHERE `id` = ? AND `customer_id` = ? AND `email` IS NULL',
    'DELETE FROM `app`.`orders` WHERE `id` = ? AND `customer_id` = ? AND `email` = ?',
    'INSERT INTO `app`.`orders` (`customer_id`, `email`) VALUES (?, ?)',
  ])
  assert.deepEqual(preview.statements.map((statement) => statement.params), [['x@y', 1, 2], [2, 3, 'a@b'], [4, null]])
  assert.deepEqual(preview.key, { kind: 'primary-key', columns: ['id'] })
  assert.match(preview.digest, /^[0-9a-f]{64}$/)
  assert.ok(h.adapter.connections.every((connection) => connection.calls.length === 0), 'a preview executes nothing')
  assert.equal(await codeOf(h.service.previewTableEdit(AGENT, { connectionId: 'c1', ref: REF, operations: [UPDATE_FIRST] })), 'database/permission-denied')
  assert.equal(await codeOf(h.service.previewTableEdit(OWNER, { connectionId: 'c1', ref: REF, operations: [] })), 'database/invalid-request')
  assert.equal(await codeOf(h.service.previewTableEdit(OWNER, { connectionId: 'c1', ref: REF, operations: [UPDATE_FIRST], confirmedKey: [1] as never })), 'database/invalid-request')
})

test('previewTableEdit: a read-only connection refuses; without a primary key the owner must confirm a NOT NULL unique key', async () => {
  const readOnly = await makeHarness({ caps: { readOnly: true }, browse: FAKE_BROWSE })
  const outcome = await codeOf(readOnly.service.previewTableEdit(OWNER, { connectionId: 'c1', ref: REF, operations: [UPDATE_FIRST] }))
  assert.equal(outcome, 'database/policy-denied')
  assert.deepEqual(await detailsOf(readOnly.service.previewTableEdit(OWNER, { connectionId: 'c1', ref: REF, operations: [UPDATE_FIRST] })), { connectionId: 'c1', readOnly: true })

  const nullable = await makeHarness({ browse: { ...FAKE_BROWSE, descriptions: { 'app.orders': uniqueOnly(false) } } })
  const request = { connectionId: 'c1', ref: REF, operations: [{ kind: 'delete' as const, original: SECOND }] }
  assert.equal(await codeOf(nullable.service.previewTableEdit(OWNER, request)), 'database/table-not-editable')
  assert.equal((await detailsOf(nullable.service.previewTableEdit(OWNER, request))).reason, 'unique-key-nullable')
  assert.equal((await detailsOf(nullable.service.previewTableEdit(OWNER, { ...request, confirmedKey: ['email'] }))).reason, 'unique-key-nullable', 'confirming a nullable key changes nothing')

  const candidates = await makeHarness({ browse: { ...FAKE_BROWSE, descriptions: { 'app.orders': uniqueOnly(true) } } })
  assert.equal((await detailsOf(candidates.service.previewTableEdit(OWNER, request))).reason, 'unique-key-unconfirmed')
  assert.equal(await codeOf(candidates.service.previewTableEdit(OWNER, { ...request, confirmedKey: ['customer_id'] })), 'database/table-not-editable', 'only a real unique key can be confirmed')
  const confirmed = await candidates.service.previewTableEdit(OWNER, { ...request, confirmedKey: ['email'] })
  assert.deepEqual(confirmed.key, { kind: 'confirmed-unique', columns: ['email'] })
  assert.equal(confirmed.statements[0]!.sql, 'DELETE FROM `app`.`orders` WHERE `id` = ? AND `customer_id` = ? AND `email` = ?')
})

test('applyTableEdit: runs exactly the previewed statements with bound parameters in one transaction', async () => {
  const h = await makeHarness({ script: [status(1), status(1)], browse: FAKE_BROWSE })
  const request = { connectionId: 'c1', ref: REF, operations: [UPDATE_FIRST, { kind: 'delete' as const, original: SECOND }] }
  const preview = await h.service.previewTableEdit(OWNER, request)
  const result = await h.service.applyTableEdit(OWNER, { ...request, previewDigest: preview.digest })
  assert.deepEqual(result.affectedRows, [1, 1])
  const writer = h.adapter.connections.find((connection) => connection.calls.length > 0)!
  assert.ok(writer !== undefined)
  assert.equal(writer.begins, 1)
  assert.equal(writer.rollbacks, 0)
  assert.equal(writer.closed, true, 'the lease closes its dedicated connection')
  assert.deepEqual(writer.calls.map((call) => call.options.params), [['x@y', 1, 2], [2, 3, 'a@b']])
  assert.deepEqual(writer.calls.map((call) => call.sql), preview.statements.map((statement) => statement.sql))
  assert.equal(h.adapter.lastResolved?.database, 'app', 'the lease opens in the table\'s database (PostgreSQL needs it)')
  assert.equal(await codeOf(h.service.applyTableEdit(AGENT, { ...request, previewDigest: preview.digest })), 'database/permission-denied')
})

test('applyTableEdit: a missing, stale or no-longer-matching digest is refused before any statement runs', async () => {
  const h = await makeHarness({ script: [status(1)], browse: FAKE_BROWSE })
  const request = { connectionId: 'c1', ref: REF, operations: [UPDATE_FIRST] }
  const preview = await h.service.previewTableEdit(OWNER, request)
  assert.equal(await codeOf(h.service.applyTableEdit(OWNER, request)), 'database/edit-stale', 'no digest')
  assert.equal(await codeOf(h.service.applyTableEdit(OWNER, { ...request, previewDigest: 'f'.repeat(64) })), 'database/edit-stale')
  const edited = { ...request, previewDigest: preview.digest, operations: [{ kind: 'delete' as const, original: SECOND }] }
  assert.equal(await codeOf(h.service.applyTableEdit(OWNER, edited)), 'database/edit-stale', 'the edit changed after the preview')
  assert.deepEqual(await detailsOf(h.service.applyTableEdit(OWNER, edited)), { expected: preview.digest, actual: (await h.service.previewTableEdit(OWNER, edited)).digest })
  assert.ok(h.adapter.connections.every((connection) => connection.calls.length === 0))
})

test('applyTableEdit: a conflict (0 or 2 rows) rolls the whole set back and names the statement', async () => {
  for (const affected of [0, 2]) {
    const h = await makeHarness({ script: [status(1), status(affected)], browse: FAKE_BROWSE })
    const service: DatabaseService = h.service
    const request = { connectionId: 'c1', ref: REF, operations: [UPDATE_FIRST, { kind: 'delete' as const, original: SECOND }] }
    const preview = await service.previewTableEdit(OWNER, request)
    const details = await detailsOf(service.applyTableEdit(OWNER, { ...request, previewDigest: preview.digest }))
    assert.equal(await codeOf(service.applyTableEdit(OWNER, { ...request, previewDigest: preview.digest })), 'database/edit-conflict')
    assert.equal(details.index, 1)
    assert.equal(details.operation, 'delete')
    assert.equal(details.affectedRows, affected)
    const writer = h.adapter.connections.find((connection) => connection.calls.length > 0)!
    assert.equal(writer.calls.length, 2)
    assert.equal(writer.rollbacks, 1)
    assert.equal(writer.closed, true)
  }
})

test('applyTableEdit: binary values bind as bytes and the other values as they came; a driver error rolls back', async () => {
  const h = await makeHarness({ script: [status(1)], browse: FAKE_BROWSE })
  const request = { connectionId: 'c1', ref: REF, operations: [{ kind: 'delete' as const, original: { id: 1, customer_id: 2, email: 'hex:0aff' } }] }
  const preview = await h.service.previewTableEdit(OWNER, request)
  await h.service.applyTableEdit(OWNER, { ...request, previewDigest: preview.digest })
  const params = h.adapter.connections.find((connection) => connection.calls.length > 0)!.calls[0]!.options.params!
  assert.equal(params[0], 1)
  assert.equal(params[1], 2)
  assert.ok(Buffer.isBuffer(params[2]) && params[2].toString('hex') === '0aff')

  const failing = await makeHarness({ script: [new DomainError('database/driver', 'dup key', { code: 'ER_DUP_ENTRY' })], browse: FAKE_BROWSE })
  const preview2 = await failing.service.previewTableEdit(OWNER, request)
  assert.equal(await codeOf(failing.service.applyTableEdit(OWNER, { ...request, previewDigest: preview2.digest })), 'database/driver')
  const writer = failing.adapter.connections.find((connection) => connection.calls.length > 0)!
  assert.equal(writer.rollbacks, 1)
  assert.equal(writer.closed, true)
})
