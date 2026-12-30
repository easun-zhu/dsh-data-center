import test from 'node:test'
import assert from 'node:assert/strict'
import { copyTextOf, jsonValueOf, sqlLiteralOf, toInsert } from '../packages/data-center/src/client/workbench/copy-format.ts'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'

const columns = [{ name: 'id' }, { name: 'name' }, { name: 'nil' }] as ColumnMetadata[]
const rows: CellValue[][] = [
  [{ kind: 'int64', value: '9007199254740993' }, { kind: 'text', value: 'a\tb\n"c"' }, { kind: 'null' }],
]

test('restored grid copy keeps typed JSON values and spreadsheet-safe TSV/CSV blocks', () => {
  assert.equal(jsonValueOf(rows[0]![0]!), '9007199254740993')
  assert.equal(copyTextOf('tsv', columns, rows), 'id\tname\tnil\n9007199254740993\ta b "c"\t\n')
  assert.equal(copyTextOf('csv', columns, rows), '\uFEFFid,name,nil\r\n9007199254740993,"a\tb\n""c""",\r\n')
  assert.equal(copyTextOf('markdown', columns, rows), '| id | name | nil |\n| --- | --- | --- |\n| 9007199254740993 | a\tb<br>"c" |  |\n')
  assert.deepEqual(JSON.parse(copyTextOf('json', columns, rows)), [{ id: '9007199254740993', name: 'a\tb\n"c"', nil: null }])
})

test('INSERT copy quotes only necessary identifiers and spells literals from the manifest, never from a product name', () => {
  const integers = { identifierQuote: '`' as const, identifierFolding: 'case-insensitive' as const, identifierExtraChars: '$', identifierLeadingUnderscore: true, keywords: ['ORDER'], stringEscape: 'standard' as const, literals: { booleanLiteral: 'integers' as const, bytesLiteral: { kind: 'hex-string' as const }, arrayLiteral: 'json-text' as const, timestampLiteral: 'bare' as const, timestamptzLiteral: 'bare' as const, intervalLiteral: 'unit-text' as const, jsonLiteral: 'text' as const } }
  assert.equal(toInsert([{ name: 'id' }, { name: 'name' }, { name: 'nil' }], rows[0]!, 'shop.users', integers),
    "INSERT INTO shop.users (id, name, nil) VALUES\n  (9007199254740993, 'a\tb\n\"c\"', NULL);\n")
  assert.equal(toInsert([{ name: 'order' }], [{ kind: 'int64', value: '1' }], 'shop.order', integers),
    "INSERT INTO shop.`order` (`order`) VALUES\n  (1);\n")
  assert.equal(sqlLiteralOf({ kind: 'bool', value: true }, integers), '1')
  const bytea = { identifierQuote: '"' as const, stringEscape: 'standard' as const, literals: { booleanLiteral: 'keywords' as const, bytesLiteral: { kind: 'backslash-hex' as const, cast: 'bytea' }, arrayLiteral: 'brace-list' as const, timestampLiteral: 'bare' as const, timestamptzLiteral: 'bare' as const, intervalLiteral: 'unit-text' as const, jsonLiteral: 'text' as const } }
  assert.equal(sqlLiteralOf({ kind: 'bytes', base64: 'AP8=', length: 2 }, bytea), "'\\x00ff'::bytea")
  assert.equal(sqlLiteralOf({ kind: 'bool', value: true }, bytea), 'TRUE')
  assert.equal(sqlLiteralOf({ kind: 'array', elementType: 'integer', value: [{ kind: 'number', value: 1 }, { kind: 'null' }, { kind: 'text', value: 'x,y' }] }, bytea), "'{1,NULL,\"x,y\"}'")
  const hextoraw = { ...bytea, literals: { ...bytea.literals, bytesLiteral: { kind: 'function' as const, name: 'HEXTORAW' } } }
  assert.equal(sqlLiteralOf({ kind: 'bytes', base64: 'AP8=', length: 2 }, hextoraw), "HEXTORAW('00ff')")
  assert.equal(sqlLiteralOf({ kind: 'array', elementType: 'integer', value: [{ kind: 'number', value: 1 }] }, integers), "'[1]'")
})
