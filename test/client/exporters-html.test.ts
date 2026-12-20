/**
 * HTML export (M4 round 8, D30): a full-document snapshot — caption with connection · statement · time,
 * the column type on every header cell, every cell escaped, NULL as an empty marked cell, no script and
 * system colours only; the statement is clipped to its first non-blank line and a budget; an empty result
 * is still a document.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { toHtml } from '../../src/client/exporters/index.ts'

const columns = [{ name: 'id', type: 'INT' }, { name: 'name', type: 'VARCHAR' }]
const rows: readonly (readonly (string | number | boolean | null)[])[] = [[1, `<&>"'`], [2, null]]
const exportedAt = new Date('2026-12-19T12:34:56Z')

test('exporters: HTML is a standalone document with a caption, typed header cells, escaped cells and a marked NULL', () => {
  const html = toHtml(columns, rows, { connection: ' app-prod ', statement: 'SELECT *\nFROM users -- the second line is dropped', exportedAt })
  assert.equal(html, [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<title>app-prod · query result</title>',
    '<style>',
    ':root { color-scheme: light dark; }',
    'body { margin: 2em; font-family: system-ui, sans-serif; color: CanvasText; background: Canvas; }',
    'table { border-collapse: collapse; }',
    'caption { margin-bottom: 0.75em; color: GrayText; text-align: start; overflow-wrap: anywhere; }',
    'th, td { border: 1px solid ButtonBorder; padding: 0.25em 0.75em; text-align: start; vertical-align: top; }',
    'th { font-weight: 600; }',
    'th small { color: GrayText; font-weight: normal; margin-left: 0.5em; }',
    'td.dc-num { text-align: end; font-variant-numeric: tabular-nums; }',
    'td.dc-null { background: color-mix(in srgb, GrayText 15%, Canvas); }',
    '</style>',
    '</head>',
    '<body>',
    '<table>',
    '<caption>app-prod · SELECT * · 2026-12-19T12:34:56.000Z</caption>',
    '<thead>',
    '  <tr><th scope="col">id <small>INT</small></th><th scope="col">name <small>VARCHAR</small></th></tr>',
    '</thead>',
    '<tbody>',
    '  <tr><td class="dc-num">1</td><td>&lt;&amp;&gt;&quot;&#39;</td></tr>',
    '  <tr><td class="dc-num">2</td><td class="dc-null" title="NULL"></td></tr>',
    '</tbody>',
    '</table>',
    '</body>',
    '</html>',
    '',
  ].join('\n'))
})

test('exporters: HTML escapes column names and types, keeps booleans and numbers as text, and has no script or literal colour', () => {
  const html = toHtml(
    [{ name: 'a<b', type: 'T&T' }, { name: 'no type', type: '' }],
    [[true, false], [1.5, Number.NaN]],
    { exportedAt },
  )
  assert.ok(html.includes('<th scope="col">a&lt;b <small>T&amp;T</small></th><th scope="col">no type</th>'))
  assert.ok(html.includes('<tr><td>true</td><td>false</td></tr>'))
  assert.ok(html.includes('<tr><td class="dc-num">1.5</td><td class="dc-num">NaN</td></tr>'))
  assert.doesNotMatch(html, /<script/i)
  assert.doesNotMatch(html, /<[^>]*\son[a-z]+=/i, 'no inline event handlers')
  // The style lint's rule, pinned for the generated document: no literal colour anywhere in the file.
  assert.doesNotMatch(html, /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/)
})

test('exporters: HTML clips the statement to its first non-blank line within the budget and drops missing meta', () => {
  const long = `${'x'.repeat(119)}yz`
  const html = toHtml([], [], { statement: `\n   \n${long}\n-- never shown`, exportedAt })
  assert.ok(html.includes(`<caption>${'x'.repeat(119)}… · 2026-12-19T12:34:56.000Z</caption>`), '119 characters and an ellipsis')
  const exact = toHtml([], [], { statement: 'y'.repeat(120), exportedAt })
  assert.ok(exact.includes(`<caption>${'y'.repeat(120)} · 2026-12-19T12:34:56.000Z</caption>`), 'exactly the budget is not clipped')
  const bare = toHtml([], [], { connection: '   ', statement: '', exportedAt })
  assert.ok(bare.includes('<caption>2026-12-19T12:34:56.000Z</caption>'), 'only the time when nothing else is known')
  assert.ok(bare.includes('<title>Query result</title>'))
})

test('exporters: HTML of an empty result is still a document, and a short row renders its missing cells as NULL', () => {
  const html = toHtml([], [], { exportedAt })
  assert.ok(html.startsWith('<!DOCTYPE html>\n<html lang="en">\n<head>\n'))
  assert.ok(html.includes('<thead>\n  <tr></tr>\n</thead>\n<tbody>\n</tbody>\n'))
  assert.ok(html.endsWith('</html>\n'))
  const short = toHtml(columns, [[7]], { exportedAt })
  assert.ok(short.includes('<tr><td class="dc-num">7</td><td class="dc-null" title="NULL"></td></tr>'))
})
