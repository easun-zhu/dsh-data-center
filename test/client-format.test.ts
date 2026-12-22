import test from 'node:test'
import assert from 'node:assert/strict'
import { formatSqlText } from '../packages/data-center/src/client/workbench/sql.ts'

const base = (await (async () => { const { createFakeDriver } = await import('./helpers/fake-driver.ts'); return createFakeDriver().contribution.manifest.products[0]!.authoring })())
const profile = {
  ...base,
  anonymousBlock: true, batchSeparator: '/',
  keywords: [...new Set([...base.keywords, 'SELECT', 'FROM', 'WHERE', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'JOIN', 'LEFT', 'GROUP', 'BY', 'ORDER', 'INSERT', 'INTO', 'VALUES'])],
}

function idempotent(sql: string): string {
  const once = formatSqlText(sql, profile)
  assert.equal(formatSqlText(once, profile), once, `format must be idempotent for: ${sql}`)
  return once
}

test('full formatter: a long SELECT breaks one list item per line, clauses at column 0', () => {
  const sql = 'SELECT a, b, c, d, e, f FROM very_long_table_name WHERE a = 1 AND b = 2 ORDER BY c'
  assert.equal(idempotent(sql), 'SELECT\n  a,\n  b,\n  c,\n  d,\n  e,\n  f\nFROM very_long_table_name\nWHERE a = 1 AND b = 2\nORDER BY c')
  // A line limit can force the same layout for a short statement.
  assert.equal(formatSqlText('SELECT a, b FROM t', profile, { lineLength: 10 }), 'SELECT\n  a,\n  b\nFROM t')
  // A single-item SELECT stays on the clause line.
  assert.equal(formatSqlText('SELECT 1 FROM dual', profile), 'SELECT 1 FROM dual')
})

test('full formatter: paren groups stay inline when short and nest when long; comments keep their lines', () => {
  assert.equal(formatSqlText('SELECT f(a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p) FROM t', profile), 'SELECT f(a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p) FROM t')
  assert.equal(idempotent('SELECT 1 -- trailing\nFROM dual'), 'SELECT 1  -- trailing\nFROM dual')
  assert.equal(formatSqlText("SELECT 'it''s; fine' AS x -- note\nFROM t", profile), "SELECT 'it''s; fine' AS x  -- note\nFROM t")
})

test('full formatter: CASE stays one expression; Oracle batch separator and blocks are kept', () => {
  assert.equal(formatSqlText('SELECT CASE WHEN a = 1 THEN 1 ELSE 0 END AS x FROM t', profile), 'SELECT CASE WHEN a = 1 THEN 1 ELSE 0 END AS x FROM t', 'a short statement fits on one line, CASE included')
  const block = 'BEGIN NULL; END;\n/'
  const out = idempotent(block)
  assert.ok(out.includes('BEGIN NULL;') && out.trimEnd().endsWith('/'), 'the PL/SQL block and its `/` terminator survive')
  assert.equal(formatSqlText('INSERT INTO t (a, b) VALUES (1, \'it\'\'s\'), (2, \'x;y\')', profile), "INSERT INTO t (a, b) VALUES (1, 'it''s'), (2, 'x;y')")
})

test('full formatter never invents whitespace between an operator and its operand', () => {
  assert.equal(formatSqlText('select a=1 from t where x+1>2 and y<>3', profile), 'SELECT a=1 FROM t WHERE x+1>2 AND y<>3')
  assert.equal(formatSqlText('select a = 1, b::text from t', profile), 'SELECT a = 1, b::text FROM t')
  assert.equal(formatSqlText('select 1+2, -1 from t', profile), 'SELECT 1+2, -1 FROM t')
})

test('full formatter options: keyword case and indentation', () => {
  const long = 'SELECT a, b, c, d, e, f FROM very_long_table_name'
  assert.equal(formatSqlText(long, profile, { keywordCase: 'lower', indent: 'tab', lineLength: 20 }), 'select\n\ta,\n\tb,\n\tc,\n\td,\n\te,\n\tf\nfrom very_long_table_name')
  assert.equal(formatSqlText(long, profile, { keywordCase: 'preserve', lineLength: 20 }), 'SELECT\n  a,\n  b,\n  c,\n  d,\n  e,\n  f\nFROM very_long_table_name')
  assert.equal(formatSqlText('SELECT a, b FROM t', profile, { keywordCase: 'lower' }), 'select a, b from t')
})
