/** SQL generators (M4 round 4, D31): skeletons from a table description, identifiers quoted per engine, no bound parameters. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError, generateDelete, generateInsert, generateSelect, generateSql, generateUpdate, isWritableColumn, placeholderOf } from '../../src/shared/index.ts'
import type { ColumnObject, TableDescription } from '../../src/shared/index.ts'

const COLUMNS: readonly ColumnObject[] = [
  { name: 'id', ordinal: 1, type: 'bigint', nullable: false, defaultValue: 'nextval(\'t_id_seq\')', extra: '', comment: '', primaryKeyPosition: 1 },
  { name: 'Order', ordinal: 2, type: 'varchar(50)', nullable: true, defaultValue: null, extra: '', comment: '' },
  { name: 'amount', ordinal: 3, type: 'decimal(10,2)', nullable: false, defaultValue: '0.00', extra: '', comment: '' },
  { name: 'body', ordinal: 4, type: 'json', nullable: true, defaultValue: null, extra: 'VIRTUAL GENERATED', comment: '' },
  { name: 'created', ordinal: 5, type: 'timestamp', nullable: false, defaultValue: 'CURRENT_TIMESTAMP', extra: '', comment: '' },
]
const DESCRIPTION: TableDescription = {
  database: 'app', schema: 'public', table: 'Items', kind: 'table', comment: '', columns: COLUMNS, indexes: [], foreignKeys: [], rowIdentity: 'primary-key',
}

test('generators: placeholders by type and writable columns (no sequence, identity or generated columns)', () => {
  assert.equal(placeholderOf(COLUMNS[2]!), '0')
  assert.equal(placeholderOf(COLUMNS[1]!), "''")
  assert.equal(placeholderOf({ type: 'INT UNSIGNED' }), '0')
  assert.equal(placeholderOf({ type: 'TEXT' }), "''")
  assert.equal(placeholderOf({ type: 'timestamp with time zone' }), 'NULL')
  assert.equal(isWritableColumn(COLUMNS[0]!), false, 'a nextval() default is the server\'s')
  assert.equal(isWritableColumn(COLUMNS[3]!), false, 'a generated column takes no value')
  assert.equal(isWritableColumn({ extra: 'auto_increment', defaultValue: null }), false)
  assert.equal(isWritableColumn(COLUMNS[1]!), true)
})

test('generators: SELECT lists every column one per line; MySQL qualifies by database, the others by schema', () => {
  assert.equal(generateSelect('mysql', DESCRIPTION), 'SELECT\n  `id`,\n  `Order`,\n  `amount`,\n  `body`,\n  `created`\nFROM `app`.`Items`')
  assert.equal(generateSelect('postgres', DESCRIPTION), 'SELECT\n  "id",\n  "Order",\n  "amount",\n  "body",\n  "created"\nFROM "public"."Items"')
  assert.equal(generateSelect('sqlite', { ...DESCRIPTION, schema: undefined }), 'SELECT\n  "id",\n  "Order",\n  "amount",\n  "body",\n  "created"\nFROM "Items"')
})

test('generators: INSERT names the writable columns with neutral values; UPDATE sets them under a key or 1 = 1; DELETE has the same WHERE', () => {
  assert.equal(generateInsert('mysql', DESCRIPTION), 'INSERT INTO `app`.`Items` (\n  `Order`,\n  `amount`,\n  `created`\n)\nVALUES (\n  \'\',\n  0,\n  NULL\n)')
  assert.equal(generateUpdate('mysql', DESCRIPTION), 'UPDATE `app`.`Items`\nSET\n  `Order` = \'\',\n  `amount` = 0,\n  `created` = NULL\nWHERE `id` = 0')
  assert.equal(generateDelete('oracle', DESCRIPTION), 'DELETE FROM "public"."Items"\nWHERE "id" = 0')
  const keyless = { ...DESCRIPTION, columns: COLUMNS.map((column) => ({ ...column, primaryKeyPosition: undefined })) }
  assert.equal(generateDelete('postgres', keyless), 'DELETE FROM "public"."Items"\nWHERE 1 = 1')
  const composite = { ...DESCRIPTION, columns: [{ ...COLUMNS[1]!, primaryKeyPosition: 2 }, { ...COLUMNS[0]!, primaryKeyPosition: 1 }] }
  assert.equal(generateDelete('postgres', composite), 'DELETE FROM "public"."Items"\nWHERE "id" = 0 AND "Order" = \'\'', 'key columns in key order, text keys get \'\'')
  assert.equal(generateSql('insert', 'postgres', DESCRIPTION), generateInsert('postgres', DESCRIPTION))
})

test('generators: a table with no columns, or one where the server fills everything, is refused with a reason', () => {
  const empty = { ...DESCRIPTION, columns: [] }
  assert.throws(() => generateSelect('postgres', empty), (error: unknown) => error instanceof DomainError && error.code === 'database/invalid-request')
  const allGenerated = { ...DESCRIPTION, columns: [{ ...COLUMNS[0]!, extra: 'auto_increment' }] }
  assert.throws(() => generateInsert('postgres', allGenerated), (error: unknown) => error instanceof DomainError && error.code === 'database/invalid-request')
  assert.equal(generateUpdate('postgres', allGenerated), 'UPDATE "public"."Items"\nWHERE "id" = 0', 'an UPDATE with nothing to set keeps only the WHERE')
})
