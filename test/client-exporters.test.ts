import test from 'node:test'
import assert from 'node:assert/strict'
import { unzipSync, strFromU8 } from 'fflate'
import { columnLetter, exportRows, toHtml, toXlsx, toXml } from '../packages/data-center/src/client/workbench/exporters.ts'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'

const columns = [
  { name: 'id', nativeType: 'INTEGER', logicalType: 'integer' },
  { name: 'name', nativeType: 'TEXT', logicalType: 'text' },
  { name: 'ok', nativeType: 'BOOLEAN', logicalType: 'boolean' },
  { name: 'nil', nativeType: 'TEXT', logicalType: 'text' },
] as unknown as ColumnMetadata[]
const rows: CellValue[][] = [[{ kind: 'number', value: 42 }, { kind: 'text', value: 'a<&>"b"' }, { kind: 'bool', value: true }, { kind: 'null' }]]

test('restored local exporters keep typed values, escape markup, and never need a Host round-trip', () => {
  const html = toHtml(columns, rows, { connection: '演示库', statement: 'select * from users', exportedAt: new Date('2026-12-21T00:00:00.000Z') })
  assert.match(html, /<title>演示库 · query result<\/title>/)
  assert.match(html, /<td class="dc-num">42<\/td><td>a&lt;&amp;&gt;&quot;b&quot;<\/td><td>true<\/td><td class="dc-null" title="NULL"><\/td>/)
  assert.equal(html.includes('<script'), false)
  const xml = toXml(columns, rows)
  assert.match(xml, /<column name="id" type="INTEGER"\/>/)
  assert.match(xml, /<cell type="number">42<\/cell>/)
  assert.match(xml, /<cell type="string">a&lt;&amp;&gt;&quot;b&quot;<\/cell>/)
  assert.match(xml, /<cell type="boolean">true<\/cell>\n    <cell null="true"\/>/)
  assert.equal(columnLetter(26), 'AA')
  assert.equal(columnLetter(702), 'AAA')
})

test('restored XLSX is a zipped OOXML workbook with inline strings, numeric cells and omitted NULLs', () => {
  const parts = unzipSync(toXlsx(columns, rows))
  assert.deepEqual(Object.keys(parts).sort(), ['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml'])
  const sheet = strFromU8(parts['xl/worksheets/sheet1.xml']!)
  assert.match(sheet, /<c r="A2"><v>42<\/v><\/c>/)
  assert.match(sheet, /<c r="B2" t="inlineStr"><is><t xml:space="preserve">a&lt;&amp;&gt;&quot;b&quot;<\/t><\/is><\/c>/)
  assert.match(sheet, /<c r="C2" t="b"><v>1<\/v><\/c>/)
  assert.equal(sheet.includes('r="D2"'), false)
})

test('local export menu formats and INSERT dialect wiring produce downloadable files', () => {
  const csv = exportRows('csv', columns, rows)
  assert.equal('text' in csv && csv.text.startsWith('\uFEFFid,name,ok,nil\r\n42,"a<&>""b""",true,\r\n'), true)
  const insert = exportRows('insert', columns, rows, { table: 'main.users', dialect: { identifierQuote: '"', stringEscape: 'standard', literals: { booleanLiteral: 'keywords', bytesLiteral: { kind: 'hex-string' }, arrayLiteral: 'json-text' } } })
  assert.equal('text' in insert && insert.text, 'INSERT INTO "main"."users" ("id", "name", "ok", "nil") VALUES\n  (42, \'a<&>"b"\', TRUE, NULL);\n')
  const xlsx = exportRows('xlsx', columns, rows)
  assert.equal('bytes' in xlsx && xlsx.filename.endsWith('.xlsx'), true)
})
