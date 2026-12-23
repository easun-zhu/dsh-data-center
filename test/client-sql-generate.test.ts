import test from 'node:test'
import assert from 'node:assert/strict'
import { generateDelete, generateInsert, generateSelect, generateSql, generateUpdate, placeholderOf, type SqlTableShape } from '../packages/data-center/src/client/workbench/sql-generate.ts'

const baseProfile = (await (async () => { const { createFakeDriver } = await import('./helpers/fake-driver.ts'); return createFakeDriver().contribution.manifest.products[0]!.authoring })())
const profile = { ...baseProfile }

function column(name: string, logicalType: 'integer' | 'text' | 'bool' | 'json' | 'timestamp' | 'unknown' = 'text', extra: Partial<SqlTableShape['columns'][number]> = {}): SqlTableShape['columns'][number] {
  return { name, ordinal: 1, nativeType: logicalType === 'integer' ? 'int' : logicalType, logicalType, nullable: false, editable: true, generated: false, identity: false, ...extra }
}

const table: SqlTableShape = {
  ref: { namespace: ['app'], name: 'orders' },
  columns: [
    column('id', 'integer', { identity: true }),
    column('code', 'text'),
    column('total', 'integer'),
    column('note', 'text', { generated: true }),
    column('payload', 'json'),
    column('created_at', 'timestamp'),
  ],
  rowIdentity: { kind: 'primary-key', columns: ['id'] },
}

test('SQL generators quote namespace and name with the authoring profile', () => {
  const quoted = generateSelect(profile, table)
  assert.equal(quoted.split('\n')[0], 'SELECT')
  assert.match(quoted, /FROM .*app.*\.*orders/)
  assert.equal(quoted.includes('  "id"') || quoted.includes('  `id`'), true)
  assert.equal(quoted.includes('created_at'), true)
})

test('SQL generators skip generated and identity columns for INSERT / UPDATE and use neutral placeholders', () => {
  const insert = generateInsert(profile, table)
  assert.equal(insert.includes('"id"') || insert.includes('`id`'), false, 'identity column is filled by the server')
  assert.equal(insert.includes('"note"') || insert.includes('`note`'), false, 'generated column is filled by the server')
  assert.equal(insert.includes('VALUES ('), true)
  assert.equal(insert.includes("  ''"), true, 'text payload gets a neutral empty string literal')
  assert.equal(insert.includes('  NULL'), true, 'timestamp gets NULL')
  const update = generateUpdate(profile, table)
  assert.equal(update.includes('SET'), true)
  assert.equal(update.includes('WHERE id') || update.includes('WHERE "id"') || update.includes('WHERE `id`'), true)
  assert.equal(update.includes('"payload" = \'\'') || update.includes('`payload` = \'\'') || update.includes('payload = \'\''), true)
})

test('UPDATE / DELETE use the row identity, falling back to WHERE 1 = 1 without a key', () => {
  const withKey = { ...table, rowIdentity: { kind: 'primary-key' as const, columns: ['id'] } }
  assert.match(generateDelete(profile, withKey), /WHERE .*id.* = 0$/)
  const noKey: SqlTableShape = { ...table, rowIdentity: { kind: 'none', columns: [] } }
  assert.match(generateDelete(profile, noKey), /WHERE 1 = 1$/)
  assert.match(generateUpdate(profile, noKey), /WHERE 1 = 1$/)
  const textKey: SqlTableShape = { ...table, columns: [column('slug', 'text')], rowIdentity: { kind: 'unique-key', columns: ['slug'] } }
  assert.match(generateDelete(profile, textKey), /WHERE .*slug.* = ''$/)
})

test('placeholderOf covers the logical families and quoted identifiers double their quote character', () => {
  assert.equal(placeholderOf(column('a', 'integer')), '0')
  assert.equal(placeholderOf(column('a', 'bool')), 'false')
  assert.equal(placeholderOf(column('a', 'text')), "''")
  assert.equal(placeholderOf(column('a', 'json')), "''")
  assert.equal(placeholderOf(column('a', 'timestamp')), 'NULL')
  const backtick = { ...profile, identifierQuote: '`' as const }
  const odd: SqlTableShape = { ...table, columns: [column('we`ird')], rowIdentity: { kind: 'none', columns: [] } }
  assert.match(generateSql('select', backtick, odd), /`we``ird`/)
})

test('generators refuse an object without columns and every kind is dispatchable', () => {
  const empty: SqlTableShape = { ...table, columns: [] }
  assert.throws(() => generateSelect(profile, empty))
  assert.throws(() => generateInsert(profile, empty))
  for (const kind of ['select', 'insert', 'update', 'delete'] as const) assert.equal(typeof generateSql(kind, profile, table), 'string')
})

test('non-editable, generated and identity columns are skipped; a table with no writable column refuses INSERT/UPDATE', () => {
  const hidden: SqlTableShape = { ...table, columns: [column('secret', 'unknown', { editable: false }), column('x', 'text')], rowIdentity: { kind: 'none', columns: [] } }
  const insert = generateInsert(profile, hidden)
  assert.equal(insert.includes('secret'), false)
  assert.equal(insert.includes('"x"') || insert.includes('`x`'), true)

  const serverFilled: SqlTableShape = {
    ...table,
    columns: [column('id', 'integer', { identity: true }), column('note', 'text', { generated: true }), column('blob', 'unknown', { editable: false })],
  }
  assert.throws(() => generateInsert(profile, serverFilled), /nothing to insert/)
  assert.throws(() => generateUpdate(profile, serverFilled), /nothing to update/)
  assert.equal(generateDelete(profile, serverFilled).includes('DELETE FROM'), true)
})
