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

test('restored INSERT copy quotes dotted identifiers and typed literals per connection dialect', () => {
  const mysql = { identifierQuote: '`' as const, stringEscape: 'standard' as const, driverId: 'mysql' }
  assert.equal(toInsert([{ name: 'id' }, { name: 'name' }, { name: 'nil' }], rows[0]!, 'shop.users', mysql),
    "INSERT INTO `shop`.`users` (`id`, `name`, `nil`) VALUES\n  (9007199254740993, 'a\tb\n\"c\"', NULL);\n")
  const pg = { identifierQuote: '"' as const, stringEscape: 'standard' as const, driverId: 'postgres' }
  assert.equal(sqlLiteralOf({ kind: 'bytes', base64: 'AP8=', length: 2 }, pg), "'\\x00ff'::bytea")
  assert.equal(sqlLiteralOf({ kind: 'bool', value: true }, pg), 'TRUE')
})
