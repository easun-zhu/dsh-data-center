/**
 * Result exporters (M3 round 5): CSV quoting and BOM, JSON typing, Markdown escaping, INSERT literals per
 * engine with batching; the HTML / XML envelope (M4 round 8, D30 — the formats themselves in
 * exporters-html / -xml / -xlsx). Pure functions; the download itself is the page's.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { EXPORT_FORMATS, exportRows, quoteIdentifier, sqlLiteral, toCsv, toInserts, toJson, toMarkdown } from '../../src/client/exporters/index.ts'

const columns = [{ name: 'id', type: 'INT' }, { name: 'name', type: 'VARCHAR' }, { name: 'note', type: 'TEXT' }, { name: 'flag', type: 'TINYINT' }, { name: 'blob', type: 'BLOB' }]
const rows: readonly (readonly (string | number | boolean | null)[])[] = [
  ['1', 'Ann', 'a "quoted", line\nbreak', true, 'hex:00ff'],
  ['2', 'Bob; --', null, false, null],
]
const now = new Date('2026-12-19T12:34:56Z')

test('exporters: CSV quotes what needs quoting, doubles quotes, prints NULL as empty, ends lines with CRLF and starts with a BOM', () => {
  const file = exportRows('csv', columns, rows, { engine: 'mysql', now })
  assert.equal(file.filename, 'export-20261219-123456.csv')
  assert.equal(file.mime, 'text/csv;charset=utf-8')
  const [head, first, second] = file.text.slice(1).split('\r\n')
  assert.equal(file.text.charCodeAt(0), 0xFEFF, 'BOM first')
  assert.equal(head, 'id,name,note,flag,blob')
  assert.equal(first, '1,Ann,"a ""quoted"", line\nbreak",true,hex:00ff')
  assert.equal(second, '2,Bob; --,,false,')
  assert.ok(file.text.endsWith('\r\n'))
  assert.equal(toCsv(columns, rows, 'NULL').split('\r\n')[2]!.endsWith('false,NULL'), true, 'a NULL text of the caller\'s choosing')
})

test('exporters: JSON keeps the cells typed as the grid has them and NULL as null', () => {
  const file = exportRows('json', columns, rows, { engine: 'postgres', now })
  assert.equal(file.filename, 'export-20261219-123456.json')
  const parsed = JSON.parse(file.text) as Record<string, unknown>[]
  assert.deepEqual(parsed[0], { id: '1', name: 'Ann', note: 'a "quoted", line\nbreak', flag: true, blob: 'hex:00ff' })
  assert.deepEqual(parsed[1], { id: '2', name: 'Bob; --', note: null, flag: false, blob: null })
  assert.equal(toJson([{ name: 'n', type: 'INT' }], [[7]]).trim(), '[\n  {\n    "n": 7\n  }\n]')
})

test('exporters: Markdown escapes pipes and turns line breaks into <br>', () => {
  const text = toMarkdown(columns, [rows[0]!], '')
  const lines = text.trimEnd().split('\n')
  assert.equal(lines[0], '| id | name | note | flag | blob |')
  assert.equal(lines[1], '| --- | --- | --- | --- | --- |')
  assert.equal(lines[2], '| 1 | Ann | a "quoted", line<br>break | true | hex:00ff |')
  assert.equal(toMarkdown([{ name: 'a|b', type: 'T' }], [['x|y']], 'NULL').split('\n')[0], '| a\\|b |')
})

test('exporters: INSERT statements quote identifiers and literals per engine and batch rows', () => {
  const mysql = toInserts(columns, rows, 'mysql', 'app.orders', 1)
  assert.equal(mysql, [
    'INSERT INTO `app`.`orders` (`id`, `name`, `note`, `flag`, `blob`) VALUES',
    "  ('1', 'Ann', 'a \"quoted\", line\nbreak', 1, X'00ff');",
    'INSERT INTO `app`.`orders` (`id`, `name`, `note`, `flag`, `blob`) VALUES',
    "  ('2', 'Bob; --', NULL, 0, NULL);",
    '',
  ].join('\n'))
  const postgres = toInserts(columns, rows, 'postgres', 'app.orders', 100)
  assert.equal(postgres, [
    'INSERT INTO "app"."orders" ("id", "name", "note", "flag", "blob") VALUES',
    "  ('1', 'Ann', 'a \"quoted\", line\nbreak', TRUE, '\\x00ff'::bytea),",
    "  ('2', 'Bob; --', NULL, FALSE, NULL);",
    '',
  ].join('\n'), 'both rows in one statement when the batch allows it')
  assert.equal(sqlLiteral('mysql', "it's"), "'it''s'")
  assert.equal(sqlLiteral('mysql', 1.5), '1.5')
  assert.equal(sqlLiteral('mysql', Number.NaN), 'NULL')
  assert.equal(quoteIdentifier('mysql', 'weird`name'), '`weird``name`')
  assert.equal(quoteIdentifier('postgres', 'weird"name'), '"weird""name"')
  assert.match(toInserts(columns, [], 'mysql', 't'), /^-- .* no rows\n$/)
})

test('exporters: the file envelope per format, and INSERT without a table is refused', () => {
  const file = exportRows('markdown', columns, rows, { engine: 'mysql', now })
  assert.equal(file.filename, 'export-20261219-123456.md')
  assert.equal(file.mime, 'text/markdown')
  const sql = exportRows('insert', columns, rows, { engine: 'mysql', table: ' t ', now })
  assert.equal(sql.filename, 'export-20261219-123456.sql')
  assert.match(sql.text, /INSERT INTO `t` /)
  assert.throws(() => exportRows('insert', columns, rows, { engine: 'mysql' }), /table name/)
  assert.throws(() => exportRows('insert', columns, rows, { engine: 'mysql', table: '  ' }), /table name/)
})

test('exporters: the M4 formats join the same envelope — HTML and XML as text, XLSX (in exporters-xlsx) as bytes', () => {
  assert.deepEqual(EXPORT_FORMATS, ['csv', 'json', 'markdown', 'insert', 'html', 'xml', 'xlsx'])
  const html = exportRows('html', columns, rows, { engine: 'mysql', now, connection: 'app-prod', statement: 'SELECT 1' })
  assert.equal(html.filename, 'export-20261219-123456.html')
  assert.equal(html.mime, 'text/html;charset=utf-8')
  assert.match(html.text, /<caption>app-prod · SELECT 1 · 2026-12-19T12:34:56.000Z<\/caption>/)
  const xml = exportRows('xml', columns, rows, { engine: 'mysql', now })
  assert.equal(xml.filename, 'export-20261219-123456.xml')
  assert.equal(xml.mime, 'application/xml;charset=utf-8')
  assert.match(xml.text, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<result columns="5" rows="2">\n/)
})
