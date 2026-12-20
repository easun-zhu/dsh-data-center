/**
 * XML export (M4 round 8, D30): the document snapshot — columns first, then rows of typed cells in input
 * order; numbers raw, booleans true/false, NULL as an empty marked cell, text and attributes escaped,
 * XML-invalid code points dropped; a string that looks like a number stays a string.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { toXml } from '../../src/client/exporters/index.ts'

const columns = [{ name: 'id', type: 'INT' }, { name: 'name', type: 'VARCHAR' }, { name: 'flag', type: 'BOOLEAN' }]
const rows: readonly (readonly (string | number | boolean | null)[])[] = [[1, `<&>"'`, true], [2.5, null, false]]

test('exporters: XML writes columns, then rows of typed cells — numbers raw, booleans, NULL, text escaped', () => {
  assert.equal(toXml(columns, rows), [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<result columns="3" rows="2">',
    '  <column name="id" type="INT"/>',
    '  <column name="name" type="VARCHAR"/>',
    '  <column name="flag" type="BOOLEAN"/>',
    '  <row>',
    '    <cell type="number">1</cell>',
    '    <cell type="string">&lt;&amp;&gt;&quot;\'</cell>',
    '    <cell type="boolean">true</cell>',
    '  </row>',
    '  <row>',
    '    <cell type="number">2.5</cell>',
    '    <cell null="true"/>',
    '    <cell type="boolean">false</cell>',
    '  </row>',
    '</result>',
    '',
  ].join('\n'))
})

test('exporters: XML keeps the runtime kind apart from the database type and survives a short row', () => {
  // BIGINT and DECIMAL arrive as strings: the string "1" must not be written as the number 1.
  const xml = toXml([{ name: 'n', type: 'BIGINT' }, { name: 'd', type: 'DATE' }], [['1', '2026-12-19 12:34:56'], [1, null], [7]])
  // Escaped text never contains `<`, so a cell is either self-closing or `<cell …>text</cell>`.
  const cells = [...xml.matchAll(/<cell[^>]*\/>|<cell[^>]*>[^<]*<\/cell>/g)].map((match) => match[0])
  assert.deepEqual(cells, [
    '<cell type="string">1</cell>', '<cell type="string">2026-12-19 12:34:56</cell>',
    '<cell type="number">1</cell>', '<cell null="true"/>',
    '<cell type="number">7</cell>', '<cell null="true"/>',
  ])
  // A non-finite number has no numeric form; it is written as the text the grid shows.
  assert.ok(toXml([{ name: 'x', type: 'DOUBLE' }], [[Number.NaN], [Number.POSITIVE_INFINITY]]).includes('<cell type="string">NaN</cell>'))
  assert.ok(toXml([{ name: 'x', type: 'DOUBLE' }], [[Number.POSITIVE_INFINITY]]).includes('<cell type="string">Infinity</cell>'))
})

test('exporters: XML escapes attribute values, keeps CR as a reference and drops XML-invalid code points', () => {
  const xml = toXml([{ name: 'a"b\tc\nd\u0001', type: 'T<T' }, { name: 'plain', type: 'TEXT' }], [['x\ry', 'a\u0000b\u001F']])
  assert.ok(xml.includes('<column name="a&quot;b&#9;c&#10;d" type="T&lt;T"/>'))
  assert.ok(xml.includes('<cell type="string">x&#13;y</cell>'))
  assert.ok(xml.includes('<cell type="string">ab</cell>'), 'U+0000 and U+001F are gone')
  assert.doesNotMatch(xml, /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/)
})

test('exporters: XML of an empty result is a well-formed document with no cells', () => {
  assert.equal(toXml([], []), '<?xml version="1.0" encoding="UTF-8"?>\n<result columns="0" rows="0">\n</result>\n')
  assert.equal(toXml([], [[], []]), '<?xml version="1.0" encoding="UTF-8"?>\n<result columns="0" rows="2">\n  <row>\n  </row>\n  <row>\n  </row>\n</result>\n')
})
