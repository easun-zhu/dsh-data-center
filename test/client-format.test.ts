import test from 'node:test'
import assert from 'node:assert/strict'
import { formatSqlText, lexTokens } from '../packages/data-center/src/client/workbench/sql.ts'

const base = (await (async () => { const { createFakeDriver } = await import('./helpers/fake-driver.ts'); return createFakeDriver().contribution.manifest.products[0]!.authoring })())
const profile = {
  ...base,
  anonymousBlock: true, batchTerminator: '/',
  keywords: [...new Set([...base.keywords, 'SELECT', 'FROM', 'WHERE', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'JOIN', 'LEFT', 'GROUP', 'BY', 'ORDER', 'INSERT', 'INTO', 'VALUES'])],
}

/** Non-whitespace token sequence, folding word case because keywordCase is allowed to re-case words. */
function tokenSequence(sql: string): string[] {
  return lexTokens(sql, profile)
    .filter((token) => token.kind !== 'ws')
    .map((token) => (token.kind === 'word' ? `word:${token.upper}` : `${token.kind}:${token.text}`))
}

function assertSameTokens(before: string, after: string): void {
  assert.deepEqual(tokenSequence(after), tokenSequence(before), `format must preserve the token sequence: ${before}`)
}

function idempotent(sql: string): string {
  const once = formatSqlText(sql, profile)
  assert.equal(formatSqlText(once, profile), once, `format must be idempotent for: ${sql}`)
  assertSameTokens(sql, once)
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

test('full formatter: a comment inside a paren group keeps its line and never swallows the closing paren', () => {
  const sql = 'SELECT f(a -- x\n) FROM t'
  const out = idempotent(sql)
  assert.equal(out, 'SELECT f(\n  a  -- x\n)\nFROM t')
  assert.match(out, /-- x\n\)/)
  assert.equal(out.includes('-- x)'), false)

  const nested = idempotent('SELECT f(g(a -- x\n)) FROM t')
  assert.equal(nested, 'SELECT f(\n  g(\n    a  -- x\n  )\n)\nFROM t')
  // A short block comment is fine while the whole statement stays on one line, but a breaking statement
  // must not take the inline fast path for a group that contains it either.
  assert.equal(formatSqlText('SELECT f(a /* x */) FROM t', profile), 'SELECT f(a /* x */) FROM t')
  const block = idempotent('SELECT f(a /* x */) FROM very_long_table_name WHERE a = 1 AND b = 2 AND c = 3 AND d = 4 ORDER BY c')
  assert.equal(block, 'SELECT f(\n  a /* x */\n)\nFROM very_long_table_name\nWHERE a = 1 AND b = 2 AND c = 3 AND d = 4\nORDER BY c')
})

test('full formatter: unbalanced parentheses return the source verbatim', () => {
  const unclosed = 'select f(a, b, c, d, e, g, h, i, j, k, l, m, n, o, p, q, r, s, u, v, w, x, y from t'
  assert.equal(formatSqlText(unclosed, profile), unclosed, 'no token may be dropped after an unclosed (')
  assert.equal(formatSqlText('select f(a, b from t', profile), 'select f(a, b from t')
  const extraClose = 'select a) from very_long_table_name where a = 1 and b = 2 and c = 3 and d = 4 and e = 5'
  assert.equal(formatSqlText(extraClose, profile), extraClose, 'an unmatched ) must not be reformatted either')
  const extraCloseInner = 'select f(g(a))) from very_long_table_name where a = 1 and b = 2 and c = 3 and d = 4'
  assert.equal(formatSqlText(extraCloseInner, profile), extraCloseInner)
})

test('full formatter: word prefixes stay glued to adjacent string literals', () => {
  const prefixed = "SELECT X'4142', _utf8mb4'abc', b'0101', q'[it's]' FROM t"
  assert.equal(idempotent(prefixed), prefixed)
  const more = "SELECT E'abc', N'abc', e'abc', n'abc', DATE'2020-01-01', U&'d!0061t' FROM t"
  assert.equal(idempotent(more), more)
  // Whitespace present in the source is still kept, collapsed to one space.
  assert.equal(formatSqlText("SELECT DATE '2020-01-01',  N 'abc', E 'abc' FROM t", profile), "SELECT DATE '2020-01-01', N 'abc', E 'abc' FROM t")
  // The line-breaking path glues the prefixes too.
  const long = "SELECT X'4142', _utf8mb4'abc', b'0101', N'xyz', E'pqr' FROM very_long_table_name WHERE a = 1 AND b = 2 AND c = 3"
  assert.equal(idempotent(long), "SELECT\n  X'4142',\n  _utf8mb4'abc',\n  b'0101',\n  N'xyz',\n  E'pqr'\nFROM very_long_table_name\nWHERE a = 1 AND b = 2 AND c = 3")
})

test('full formatter: formatting is idempotent and preserves the non-whitespace token sequence', () => {
  const samples = [
    'SELECT a, b, c, d, e, f FROM very_long_table_name WHERE a = 1 AND b = 2 ORDER BY c',
    "SELECT 'it''s; fine' AS x -- note\nFROM t",
    'SELECT CASE WHEN a = 1 THEN 1 ELSE 0 END AS x FROM t',
    "INSERT INTO t (a, b) VALUES (1, 'it''s'), (2, 'x;y')",
    'select a=1 from t where x+1>2 and y<>3',
    'select * from (select x from t) as s',
    'SELECT 1 -- trailing\nFROM dual',
    "SELECT X'4142', _utf8mb4'abc', b'0101', q'[it's]' FROM t",
    'SELECT 0xFF, 0b1010, 1e10, 1e-5, 1.5, 1_000 FROM t',
  ]
  for (const sql of samples) {
    const once = formatSqlText(sql, profile)
    assertSameTokens(sql, once)
    assert.equal(formatSqlText(once, profile), once, `format must be idempotent for: ${sql}`)
  }
})

test('full formatter: numeric literals keep their base, exponent, sign and underscores', () => {
  assert.equal(idempotent('SELECT 0xFF, 1e10, 1.5 FROM t'), 'SELECT 0xFF, 1e10, 1.5 FROM t')
  // Each literal stays exactly as typed, including the leading-dot and trailing-dot forms.
  for (const literal of ['0xFF', '0xFF_FF', '0b1010', '0o755', '1e10', '1e+10', '1e-5', '1.5e-3', '1.5', '1_000', '1_000.25', '.5', '5.', '2.5E+10']) {
    assert.equal(idempotent(`SELECT ${literal} FROM t`), `SELECT ${literal} FROM t`)
  }
  // A number only glues to a word when the source has no whitespace between them.
  assert.equal(formatSqlText('SELECT 1 FROM t', profile), 'SELECT 1 FROM t')
  // The line-breaking path keeps the literals intact too.
  const long = 'SELECT 0xFF, 0b1010, 1e10, 1e-5, 1.5, 1_000, 1_000.25 FROM very_long_table_name WHERE a = 0xFF AND b = 0b1010 AND c = 1e10 AND d = 1e-5 AND e = 1_000'
  assert.equal(idempotent(long), 'SELECT\n  0xFF,\n  0b1010,\n  1e10,\n  1e-5,\n  1.5,\n  1_000,\n  1_000.25\nFROM very_long_table_name\nWHERE a = 0xFF AND b = 0b1010 AND c = 1e10 AND d = 1e-5 AND e = 1_000')
})
