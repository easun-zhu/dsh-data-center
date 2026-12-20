/**
 * XLSX export (M4 round 8, D30): the hand-written OOXML workbook, unzipped with fflate — the five parts and
 * their relationships, the sheet with the header as row 1 (inline strings), raw numbers, 0/1 booleans, no cell
 * for NULL, Excel's `_xHHHH_` escapes for control characters, XML-invalid code points dropped; an empty
 * result is a valid workbook; the zip compresses and is byte-reproducible.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { unzipSync } from 'fflate'
import { exportFilePart, exportRows, toXlsx } from '../../src/client/exporters/index.ts'
import { columnLetter } from '../../src/client/exporters/xlsx.ts'

const decoder = new TextDecoder()
const columns = [{ name: 'id', type: 'INT' }, { name: 'name', type: 'VARCHAR' }, { name: 'flag', type: 'BOOLEAN' }]
const rows: readonly (readonly (string | number | boolean | null)[])[] = [[1, `<&>"'`, true], [2.5, null, false], [null, 'x\ty\nz', null]]

function partsOf(resultColumns: readonly { readonly name: string; readonly type: string }[], resultRows: readonly (readonly (string | number | boolean | null)[])[]): Record<string, string> {
  return Object.fromEntries(Object.entries(unzipSync(toXlsx(resultColumns, resultRows))).map(([name, bytes]) => [name, decoder.decode(bytes)]))
}

test('exporters: XLSX is a five-part package whose relationships lead to one sheet named Result', () => {
  const parts = partsOf(columns, rows)
  assert.deepEqual(Object.keys(parts).sort(), ['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml'])
  assert.match(parts['[Content_Types].xml']!, /^<\?xml version="1\.0" encoding="UTF-8" standalone="yes"\?>\n/)
  assert.ok(parts['[Content_Types].xml']!.includes('<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'))
  assert.ok(parts['[Content_Types].xml']!.includes('<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'))
  assert.ok(parts['[Content_Types].xml']!.includes('<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'))
  assert.ok(parts['_rels/.rels']!.includes('Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"'))
  assert.ok(parts['xl/workbook.xml']!.includes('<sheet name="Result" sheetId="1" r:id="rId1"/>'))
  assert.ok(parts['xl/_rels/workbook.xml.rels']!.includes('Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"'))
})

test('exporters: XLSX sheet has the header as row 1, inline strings, raw numbers, 0/1 booleans and no cell for NULL', () => {
  assert.equal(partsOf(columns, rows)['xl/worksheets/sheet1.xml'], [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '<sheetData>',
    '<row r="1"><c r="A1" t="inlineStr"><is><t xml:space="preserve">id</t></is></c><c r="B1" t="inlineStr"><is><t xml:space="preserve">name</t></is></c><c r="C1" t="inlineStr"><is><t xml:space="preserve">flag</t></is></c></row>',
    '<row r="2"><c r="A2"><v>1</v></c><c r="B2" t="inlineStr"><is><t xml:space="preserve">&lt;&amp;&gt;&quot;\'</t></is></c><c r="C2" t="b"><v>1</v></c></row>',
    '<row r="3"><c r="A3"><v>2.5</v></c><c r="C3" t="b"><v>0</v></c></row>',
    '<row r="4"><c r="B4" t="inlineStr"><is><t xml:space="preserve">x_x0009_y_x000A_z</t></is></c></row>',
    '</sheetData>',
    '</worksheet>',
    '',
  ].join('\n'))
})

test('exporters: XLSX writes strings that look like numbers, dates and NaN as strings, and escapes control characters the Excel way', () => {
  const sheet = partsOf([{ name: 'c', type: 'TEXT' }], [['1'], ['2026-12-19 12:34:56'], [Number.NaN], [' lead & trail '], ['_x0009_ literal'], ['a\rb'], ['a\u0000b\u001Fc']])['xl/worksheets/sheet1.xml']!
  const cells = [...sheet.matchAll(/<c r="A\d+"[^>]*>(?:<is><t[^>]*>([^<]*)<\/t><\/is>|<v>([^<]*)<\/v>)<\/c>/g)].map((match) => [match[1], match[2]])
  assert.deepEqual(cells.slice(1), [
    ['1', undefined], ['2026-12-19 12:34:56', undefined], ['NaN', undefined], [' lead &amp; trail ', undefined],
    ['_x005F_x0009_ literal', undefined], ['a_x000D_b', undefined], ['abc', undefined],
  ], 'A1 is the header, the data follows')
  assert.ok(sheet.includes('<c r="A5" t="inlineStr"><is><t xml:space="preserve"> lead &amp; trail </t></is></c>'), 'xml:space keeps the spaces')
  assert.doesNotMatch(sheet, /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/)
})

test('exporters: XLSX of an empty result is a valid package with an empty sheet, and column letters follow Excel past Z', () => {
  const parts = partsOf([], [])
  assert.deepEqual(Object.keys(parts).sort(), ['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml'])
  assert.equal(parts['xl/worksheets/sheet1.xml'], [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '<sheetData/>',
    '</worksheet>',
    '',
  ].join('\n'))
  assert.deepEqual([0, 1, 25, 26, 27, 51, 52, 701, 702].map(columnLetter), ['A', 'B', 'Z', 'AA', 'AB', 'AZ', 'BA', 'ZZ', 'AAA'])
  const wide = partsOf(Array.from({ length: 27 }, (_value, index) => ({ name: `c${index}`, type: 'INT' })), [])['xl/worksheets/sheet1.xml']!
  assert.ok(wide.includes('<c r="Z1" t="inlineStr"><is><t xml:space="preserve">c25</t></is></c><c r="AA1" t="inlineStr"><is><t xml:space="preserve">c26</t></is></c>'))
})

test('exporters: XLSX compresses (1000 × 10 well under 150 KB) and equal results give equal bytes', () => {
  const wide = Array.from({ length: 10 }, (_value, index) => ({ name: `col_${index}`, type: 'VARCHAR' }))
  const many = Array.from({ length: 1000 }, (_value, row) => wide.map((_column, index) => (index % 3 === 0 ? row * 10 + index : index % 3 === 1 ? `value ${row % 97}` : null)))
  const bytes = toXlsx(wide, many)
  const raw = Object.values(unzipSync(bytes)).reduce((total, part) => total + part.length, 0)
  assert.ok(bytes.length < 150 * 1024, `zipped ${bytes.length} bytes`)
  assert.ok(bytes.length * 4 < raw, `zipped ${bytes.length} of ${raw} raw bytes`)
  assert.deepEqual(Buffer.from(toXlsx(wide, many)), Buffer.from(bytes))
})

test('exporters: exportRows writes XLSX as bytes with the spreadsheet MIME type, and exportFilePart hands the Blob its part', () => {
  const file = exportRows('xlsx', columns, rows, { engine: 'mysql', now: new Date('2026-12-19T12:34:56Z') })
  assert.equal(file.filename, 'export-20261219-123456.xlsx')
  assert.equal(file.mime, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  assert.equal('text' in file, false)
  assert.equal(file.bytes, exportFilePart(file))
  assert.equal(new TextDecoder().decode(unzipSync(file.bytes)['xl/workbook.xml']).includes('name="Result"'), true)
  const text = exportRows('xml', columns, rows, { engine: 'mysql', now: new Date('2026-12-19T12:34:56Z') })
  assert.equal(exportFilePart(text), text.text)
})
