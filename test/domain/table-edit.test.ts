import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError, type TableDescription } from '../../src/shared/index.ts'
import {
  applyTableEditPreview,
  assessTableEditability,
  buildTableEditPreview,
  editMetadataOf,
  editParam,
  previewDigest,
  rowsAsObjects,
  tableRowsSql,
  type EditStatement,
  type EditStatementExecutor,
  type TableEditMetadata,
  type UniqueKeyCandidate,
} from '../../src/host/domain/table-edit.ts'
import { TxManager, type LeasedConnection, type TxConnectionProvider, type TxOwner } from '../../src/host/domain/tx-leases.ts'

const columns = [
  { name: 'id', nullable: false },
  { name: 'name', nullable: false },
  { name: 'note', nullable: true },
  { name: 'version', nullable: false },
]
const metadata: TableEditMetadata = { schema: 'app', table: 'orders', columns, primaryKey: ['id'] }
const original = { id: 1, name: "O'Brien", note: null, version: 1 }
const owner: TxOwner = { kind: 'editor-tab', tabId: 'grid-orders' }
const errorCode = (code: string) => (error: unknown) => error instanceof DomainError && error.code === code
const unique = (partial: Partial<UniqueKeyCandidate> = {}): UniqueKeyCandidate => ({
  columns: ['name'],
  unique: true,
  confirmedByOwner: true,
  ...partial,
})

test('table edit: a primary key is preferred; without one only a confirmed, enforced, NOT NULL unique key is accepted', () => {
  const primary = assessTableEditability(metadata)
  assert.equal(primary.editable, true)
  assert.equal(primary.editable && primary.key.kind, 'primary-key')

  const noKey: TableEditMetadata = { table: 'logs', columns: [{ name: 'message', nullable: true }] }
  assert.deepEqual(assessTableEditability(noKey), { editable: false, reason: 'no-stable-key' })

  const withUnique: TableEditMetadata = { table: 'users', columns: [{ name: 'email', nullable: false }, { name: 'name', nullable: true }], uniqueCandidates: [unique({ columns: ['email'] })] }
  const uniqueResult = assessTableEditability(withUnique)
  assert.equal(uniqueResult.editable, true)
  assert.deepEqual(uniqueResult.editable && uniqueResult.key, { kind: 'confirmed-unique', columns: ['email'] })

  assert.deepEqual(assessTableEditability({ ...withUnique, uniqueCandidates: [unique({ columns: ['email'], confirmedByOwner: false })] }), {
    editable: false, reason: 'unique-key-unconfirmed',
  })
  assert.deepEqual(assessTableEditability({ ...withUnique, uniqueCandidates: [unique({ columns: ['name'] })] }), {
    editable: false, reason: 'unique-key-nullable',
  })
  assert.deepEqual(assessTableEditability({ ...withUnique, uniqueCandidates: [unique({ columns: ['missing'] })] }), {
    editable: false, reason: 'unique-key-invalid',
  })
  assert.deepEqual(assessTableEditability({ ...metadata, primaryKey: ['missing'] }), {
    editable: false, reason: 'primary-key-invalid',
  })
  // A valid confirmed candidate after a rejected one can still be selected.
  const mixed = assessTableEditability({ ...withUnique, uniqueCandidates: [unique({ columns: ['name'] }), unique({ columns: ['email'] })] })
  assert.equal(mixed.editable, true)
  assert.deepEqual(mixed.editable && mixed.key.columns, ['email'])
})

test('table edit: keyless and unconfirmed-key tables reject editable previews, including inserts', () => {
  const keyless: TableEditMetadata = { table: 'logs', columns: [{ name: 'message', nullable: true }] }
  assert.throws(
    () => buildTableEditPreview({ connectionId: 'conn-a', engine: 'mysql' }, keyless, [{ kind: 'insert', values: { message: 'x' } }]),
    errorCode('database/table-not-editable'),
  )
  const unconfirmed: TableEditMetadata = {
    table: 'users', columns: [{ name: 'email', nullable: false }, { name: 'name', nullable: true }],
    uniqueCandidates: [unique({ columns: ['email'], confirmedByOwner: false })],
  }
  assert.throws(
    () => buildTableEditPreview({ connectionId: 'conn-a', engine: 'postgres' }, unconfirmed, [{ kind: 'delete', original: { email: 'a@b', name: 'A' } }]),
    errorCode('database/table-not-editable'),
  )
})

test('table edit: UPDATE preview is parameterized and checks the original row values, including NULL', () => {
  const preview = buildTableEditPreview({ connectionId: 'conn-a', engine: 'mysql' }, metadata, [{
    kind: 'update', original, changes: { name: "x'); DROP TABLE orders; --" },
  }])
  const statement = preview.statements[0]
  assert.equal(statement.operation, 'update')
  assert.equal(statement.optimisticConcurrency, true)
  assert.equal(statement.expectedRows, 1)
  assert.equal(statement.sql,
    'UPDATE `app`.`orders` SET `name` = ? WHERE `id` = ? AND `name` = ? AND `note` IS NULL AND `version` = ?')
  assert.deepEqual(statement.params, ["x'); DROP TABLE orders; --", 1, "O'Brien", 1])
  assert.equal(statement.sql.includes('DROP TABLE'), false)
  assert.equal(preview.engine, 'mysql')
  assert.deepEqual(preview.key, { kind: 'primary-key', columns: ['id'] })
  assert.ok(Object.isFrozen(statement))
  assert.ok(Object.isFrozen(statement.params))
})

test('table edit: placeholder syntax follows the engine, not the OceanBase flavor', () => {
  const pg = buildTableEditPreview({ connectionId: 'conn-pg', engine: 'postgres' }, metadata, [{
    kind: 'update', original, changes: { note: 'new' },
  }]).statements[0]
  assert.equal(pg.sql, 'UPDATE "app"."orders" SET "note" = $1 WHERE "id" = $2 AND "name" = $3 AND "note" IS NULL AND "version" = $4')
  assert.deepEqual(pg.params, ['new', 1, "O'Brien", 1])
  const oracle = buildTableEditPreview({ connectionId: 'conn-ob', engine: 'oracle' }, metadata, [{
    kind: 'delete', original,
  }]).statements[0]
  assert.equal(oracle.sql, 'DELETE FROM "app"."orders" WHERE "id" = :1 AND "name" = :2 AND "note" IS NULL AND "version" = :3')
  assert.deepEqual(oracle.params, [1, "O'Brien", 1])
  const sqlite = buildTableEditPreview({ connectionId: 'conn-sqlite', engine: 'sqlite' }, metadata, [{
    kind: 'delete', original,
  }]).statements[0]
  assert.match(sqlite.sql, /\?/)
})

test('table edit: delete checks the whole old row; updates cannot mutate identity or omit original values', () => {
  const preview = buildTableEditPreview({ connectionId: 'conn-a', engine: 'postgres' }, metadata, [{ kind: 'delete', original }])
  assert.equal(preview.statements[0].sql,
    'DELETE FROM "app"."orders" WHERE "id" = $1 AND "name" = $2 AND "note" IS NULL AND "version" = $3')
  assert.deepEqual(preview.statements[0].params, [1, "O'Brien", 1])

  assert.throws(
    () => buildTableEditPreview({ connectionId: 'conn-a', engine: 'postgres' }, metadata, [{ kind: 'update', original, changes: { id: 2 } }]),
    errorCode('database/invalid-request'),
  )
  assert.throws(
    () => buildTableEditPreview({ connectionId: 'conn-a', engine: 'postgres' }, metadata, [{ kind: 'update', original, changes: {} }]),
    errorCode('database/invalid-request'),
  )
  assert.throws(
    () => buildTableEditPreview({ connectionId: 'conn-a', engine: 'postgres' }, metadata, [{ kind: 'delete', original: { id: 1, name: 'A', version: 1 } }]),
    errorCode('database/invalid-request'),
  )
  assert.throws(
    () => buildTableEditPreview({ connectionId: 'conn-a', engine: 'postgres' }, metadata, [{ kind: 'delete', original: { ...original, id: null as never } }]),
    errorCode('database/edit-key-null'),
  )
})

test('table edit: INSERT values are bound and the confirmed unique non-null key is eligible', () => {
  const meta: TableEditMetadata = { table: 'users', columns: [{ name: 'email', nullable: false }, { name: 'name', nullable: true }], uniqueCandidates: [unique({ columns: ['email'] })] }
  const preview = buildTableEditPreview({ connectionId: 'conn-a', engine: 'postgres' }, meta, [{
    kind: 'insert', values: { email: 'a@b', name: "Bobby'); DROP TABLE x; --" },
  }])
  assert.equal(preview.statements[0].sql, 'INSERT INTO "users" ("email", "name") VALUES ($1, $2)')
  assert.deepEqual(preview.statements[0].params, ['a@b', "Bobby'); DROP TABLE x; --"])
  assert.equal(preview.statements[0].optimisticConcurrency, false)
  assert.equal(preview.key.kind, 'confirmed-unique')
  assert.throws(
    () => buildTableEditPreview({ connectionId: 'conn-a', engine: 'postgres' }, meta, [{ kind: 'insert', values: { email: null } }]),
    errorCode('database/edit-key-null'),
  )
})

class FakeConnection implements LeasedConnection {
  inTx = false
  commitCount = 0
  rollbackCount = 0
  async begin(): Promise<void> { this.inTx = true }
  async commit(): Promise<void> { this.commitCount += 1; this.inTx = false }
  async rollback(): Promise<void> { this.rollbackCount += 1; this.inTx = false }
  inTransaction(): boolean { return this.inTx }
}
class FakeProvider implements TxConnectionProvider {
  readonly connections: FakeConnection[] = []
  async acquire(): Promise<LeasedConnection> { const c = new FakeConnection(); this.connections.push(c); return c }
  release(): void {}
  destroy(): void {}
}
function harness() {
  const provider = new FakeProvider()
  const tx = new TxManager(provider)
  const executed: EditStatement[] = []
  const executor: EditStatementExecutor = {
    async execute(_connection, statement) {
      executed.push(statement)
      return affected.shift() ?? 1
    },
  }
  let affected: number[] = []
  return { tx, provider, executor, executed, setAffected: (next: number[]) => { affected = next } }
}

test('table edit: a preview is applied in one managed transaction and commits only after all statements match one row', async () => {
  const h = harness()
  const preview = buildTableEditPreview({ connectionId: 'conn-a', engine: 'postgres' }, metadata, [
    { kind: 'update', original, changes: { name: 'new' } },
    { kind: 'update', original: { ...original, id: 2, name: 'other' }, changes: { name: 'new2' } },
  ])
  h.setAffected([1, 1])
  const result = await applyTableEditPreview(preview, h.tx, owner, h.executor)
  assert.deepEqual(result.affectedRows, [1, 1])
  assert.equal(h.provider.connections.length, 1, 'both statements run on the pinned connection')
  assert.equal(h.provider.connections[0].commitCount, 1)
  assert.equal(h.provider.connections[0].rollbackCount, 0)
  assert.deepEqual(h.executed.map((s) => s.params), preview.statements.map((s) => s.params))
})

test('table edit: an optimistic conflict rolls back the whole preview and never commits', async () => {
  const h = harness()
  const preview = buildTableEditPreview({ connectionId: 'conn-a', engine: 'postgres' }, metadata, [
    { kind: 'update', original, changes: { name: 'new' } },
    { kind: 'delete', original: { ...original, id: 2, name: 'other' } },
  ])
  h.setAffected([1, 0])
  await assert.rejects(applyTableEditPreview(preview, h.tx, owner, h.executor), errorCode('database/edit-conflict'))
  assert.equal(h.executed.length, 2)
  assert.equal(h.provider.connections[0].commitCount, 0)
  assert.equal(h.provider.connections[0].rollbackCount, 1)
  assert.equal(h.provider.connections[0].inTx, false)
})

test('table edit: an executor failure also rolls back; a further row count (non-unique locator) is a conflict', async () => {
  const h = harness()
  const preview = buildTableEditPreview({ connectionId: 'conn-a', engine: 'postgres' }, metadata, [
    { kind: 'update', original, changes: { name: 'new' } },
  ])
  h.setAffected([2])
  await assert.rejects(applyTableEditPreview(preview, h.tx, owner, h.executor), errorCode('database/edit-conflict'))
  assert.equal(h.provider.connections[0].rollbackCount, 1)

  const h2 = harness()
  const failing: EditStatementExecutor = { async execute() { throw new Error('network lost') } }
  await assert.rejects(applyTableEditPreview(preview, h2.tx, owner, failing), /network lost/)
  assert.equal(h2.provider.connections[0].commitCount, 0)
  assert.equal(h2.provider.connections[0].rollbackCount, 1)
})

/* ---------- M3 round 2: from a TableDescription to a preview, with digest and bind values ---------- */

const DESCRIPTION: TableDescription = {
  database: 'app', table: 'orders', kind: 'table', comment: '',
  columns: [
    { name: 'id', ordinal: 1, type: 'int', nullable: false, defaultValue: null, extra: 'auto_increment', comment: '', primaryKeyPosition: 1 },
    { name: 'email', ordinal: 2, type: 'varchar(255)', nullable: false, defaultValue: null, extra: '', comment: '' },
    { name: 'note', ordinal: 3, type: 'text', nullable: true, defaultValue: null, extra: '', comment: '' },
    { name: 'total', ordinal: 4, type: 'decimal(10,2)', nullable: true, defaultValue: null, extra: 'VIRTUAL GENERATED', comment: '' },
    { name: 'code', ordinal: 5, type: 'varchar(10)', nullable: true, defaultValue: null, extra: '', comment: '' },
  ],
  indexes: [
    { name: 'PRIMARY', kind: 'primary', method: 'BTREE', columns: ['id'], comment: '' },
    { name: 'ux_email', kind: 'unique', method: 'BTREE', columns: ['email'], comment: '' },
    { name: 'ux_code_prefix', kind: 'unique', method: 'BTREE', columns: ['code'], comment: '', partial: true },
  ],
  foreignKeys: [],
  rowIdentity: 'primary-key',
}
const ROW = { id: 1, email: 'a@b', note: null, total: '1.00', code: null }

test('editMetadataOf: real columns, the primary key, full-column unique candidates (confirmed only by the owner), generated columns flagged', () => {
  const meta = editMetadataOf(DESCRIPTION, ['email'])
  assert.equal(meta.schema, 'app', 'an engine without schemas qualifies by database')
  assert.deepEqual(meta.primaryKey, ['id'])
  assert.deepEqual(meta.columns.map((column) => [column.name, column.generated === true]), [['id', false], ['email', false], ['note', false], ['total', true], ['code', false]])
  assert.deepEqual(meta.uniqueCandidates, [{ columns: ['email'], unique: true, confirmedByOwner: true }], 'the prefix index is skipped')
  assert.equal(editMetadataOf(DESCRIPTION).uniqueCandidates?.[0]?.confirmedByOwner, false)
  assert.equal(editMetadataOf({ ...DESCRIPTION, schema: 'pub' }, undefined).schema, 'pub', 'PostgreSQL qualifies by schema')
})

test('editMetadataOf: without a primary key the owner must confirm a NOT NULL unique key; a prefix key never qualifies', () => {
  const noPrimary: TableDescription = {
    ...DESCRIPTION, rowIdentity: 'unique-key',
    columns: DESCRIPTION.columns.map((column) => column.name === 'id' ? { ...column, extra: '' } : column),
    indexes: DESCRIPTION.indexes.slice(1),
  }
  assert.deepEqual(assessTableEditability(editMetadataOf(noPrimary)), { editable: false, reason: 'unique-key-unconfirmed' })
  const confirmed = assessTableEditability(editMetadataOf(noPrimary, ['email']))
  assert.equal(confirmed.editable && confirmed.key.kind, 'confirmed-unique')
  assert.deepEqual(assessTableEditability(editMetadataOf(noPrimary, ['code'])), { editable: false, reason: 'unique-key-unconfirmed' })
  assert.deepEqual(assessTableEditability(editMetadataOf({ ...noPrimary, columns: noPrimary.columns.map((column) => ({ ...column, nullable: true })) }, ['email'])), {
    editable: false, reason: 'unique-key-nullable',
  })
})

test('table edit: generated columns cannot be set, on update or on insert', () => {
  const meta = editMetadataOf(DESCRIPTION)
  assert.throws(() => buildTableEditPreview({ connectionId: 'c', engine: 'mysql' }, meta, [{ kind: 'update', original: ROW, changes: { total: '2.00' } }]), /computed by the server/)
  assert.throws(() => buildTableEditPreview({ connectionId: 'c', engine: 'mysql' }, meta, [{ kind: 'insert', values: { email: 'x@y', total: '1.00' } }]), /computed by the server/)
  // The generated column still takes part in the optimistic WHERE (it is part of the row the user saw).
  const preview = buildTableEditPreview({ connectionId: 'c', engine: 'mysql' }, meta, [{ kind: 'update', original: ROW, changes: { note: 'x' } }])
  assert.equal(preview.statements[0].sql, 'UPDATE `app`.`orders` SET `note` = ? WHERE `id` = ? AND `email` = ? AND `note` IS NULL AND `total` = ? AND `code` IS NULL')
  assert.deepEqual(preview.statements[0].params, ['x', 1, 'a@b', '1.00'])
})

test('table edit: the preview carries a digest over its statements; a different edit or table gives a different digest', () => {
  const meta = editMetadataOf(DESCRIPTION)
  const a = buildTableEditPreview({ connectionId: 'c', engine: 'mysql' }, meta, [{ kind: 'update', original: ROW, changes: { note: 'x' } }])
  const b = buildTableEditPreview({ connectionId: 'c', engine: 'mysql' }, meta, [{ kind: 'update', original: ROW, changes: { note: 'y' } }])
  const same = buildTableEditPreview({ connectionId: 'c', engine: 'mysql' }, meta, [{ kind: 'update', original: ROW, changes: { note: 'x' } }])
  assert.match(a.digest, /^[0-9a-f]{64}$/)
  assert.equal(a.digest, same.digest)
  assert.equal(previewDigest(a), a.digest)
  assert.notEqual(a.digest, b.digest)
  const moved = buildTableEditPreview({ connectionId: 'c', engine: 'mysql' }, { ...meta, schema: 'other' }, [{ kind: 'update', original: ROW, changes: { note: 'x' } }])
  assert.notEqual(moved.digest, a.digest)
  assert.deepEqual(a.table, { schema: 'app', table: 'orders' })
})

test('table edit: bind values decode binary, rows become column → value objects, the row read is composed from metadata only', () => {
  const binary = editParam('hex:0aff')
  assert.ok(Buffer.isBuffer(binary))
  assert.equal(binary.toString('hex'), '0aff')
  assert.equal(editParam('plain'), 'plain')
  assert.equal(editParam(null), null)
  assert.equal(editParam(3), 3)
  assert.deepEqual(rowsAsObjects([{ name: 'id', type: 'INT' }, { name: 'b', type: 'BLOB' }], [[1, 'hex:00'], [2, null]]), [{ id: 1, b: 'hex:00' }, { id: 2, b: null }])
  assert.equal(tableRowsSql('mysql', { database: 'app', table: 'orders' }, 200), 'SELECT * FROM `app`.`orders` LIMIT 200')
  assert.equal(tableRowsSql('postgres', { database: 'app', schema: 'pub', table: 'orders' }, 50), 'SELECT * FROM "pub"."orders" LIMIT 50', 'per-database catalogs: no database part')
  assert.equal(tableRowsSql('postgres', { database: 'app', table: 'orders' }, 50), 'SELECT * FROM "orders" LIMIT 50')
  assert.throws(() => tableRowsSql('mysql', { database: 'app', table: 'orders' }, 0), errorCode('database/invalid-request'))
})

test('table edit: a MySQL JSON column compares through CAST(? AS JSON); PostgreSQL infers the type and needs no cast', () => {
  const meta: TableEditMetadata = {
    schema: 'app', table: 'docs', primaryKey: ['id'],
    columns: [{ name: 'id', nullable: false, type: 'int' }, { name: 'doc', nullable: true, type: 'json' }],
  }
  const original = { id: 1, doc: '{"k":1}' }
  const mysql = buildTableEditPreview({ connectionId: 'c', engine: 'mysql' }, meta, [{ kind: 'update', original, changes: { doc: '{"k":2}' } }])
  assert.equal(mysql.statements[0]!.sql, 'UPDATE `app`.`docs` SET `doc` = ? WHERE `id` = ? AND `doc` = CAST(? AS JSON)')
  const postgres = buildTableEditPreview({ connectionId: 'c', engine: 'postgres' }, meta, [{ kind: 'update', original, changes: { doc: '{"k":2}' } }])
  assert.equal(postgres.statements[0]!.sql, 'UPDATE "app"."docs" SET "doc" = $1 WHERE "id" = $2 AND "doc" = $3')
})
