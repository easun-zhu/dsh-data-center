import test from 'node:test'
import assert from 'node:assert/strict'
import { formatSqlText, resolveScope, statementAtCaret, statementRanges } from '../packages/data-center/src/client/workbench/sql.ts'

// The product's authoring profile is the only lexical input: use the fake driver's real profile.
const baseProfile = (await (async () => { const { createFakeDriver } = await import('./helpers/fake-driver.ts'); return createFakeDriver().contribution.manifest.products[0]!.authoring })())
const profile = { ...baseProfile, keywords: [...new Set([...baseProfile.keywords, 'SELECT', 'AS', 'FROM', 'WHERE', 'AND', 'OR'])] }

test('restored editor resolves the selected or caret statement with the same boundary rules as v2', () => {
  const sql = "SELECT 'a;b' AS x; -- trailing ;\nSELECT id FROM users WHERE note = 'it''s';\nUPDATE t SET x = 2;"
  const ranges = statementRanges(sql, profile)
  assert.equal(ranges.length, 3)
  assert.equal(ranges[0]!.sql, "SELECT 'a;b' AS x")
  assert.equal(ranges[1]!.sql.includes("WHERE note = 'it''s'"), true)
  const caret = sql.indexOf('WHERE note') + 2
  assert.equal(statementAtCaret(sql, ranges, caret), 1)
  assert.deepEqual(resolveScope(sql, { from: caret, to: caret }, profile), { mode: 'current', sql: ranges[1]!.sql, index: 1 })
  assert.deepEqual(resolveScope(sql, { from: ranges[0]!.start, to: ranges[0]!.end }, profile), { mode: 'selection', sql: ranges[0]!.sql, index: -1 })
})

test('restored formatter only re-cases profile keywords and never rewrites numbers, operators or literals', () => {
  const sql = "select x+1, 'Mixed Case' as label from t where x >= 350 and y <> 'a;b' -- keep\nor z=1;"
  const formatted = formatSqlText(sql, profile, { keywordCase: 'upper', indent: 2 })
  // The full formatter breaks a SELECT list item per line and keeps two spaces before a trailing comment.
  assert.equal(formatted, "SELECT\n  x+1,\n  'Mixed Case' AS label\nFROM t\nWHERE x >= 350 AND y <> 'a;b'  -- keep\nOR z=1;")
  assert.equal(formatted.includes('350 AND'), true)
  const nested = 'select * from (select x from t) as s'
  assert.equal(formatSqlText(nested, profile, { keywordCase: 'lower', indent: 4 }), 'select * from (select x from t) as s', 'a statement that fits the line limit stays on one line')
  assert.equal(formatSqlText(nested, profile, { keywordCase: 'lower', indent: 2 }), 'select * from (select x from t) as s')
  assert.equal(formatSqlText(sql, profile, { keywordCase: 'preserve' }), "select\n  x+1,\n  'Mixed Case' as label\nfrom t\nwhere x >= 350 and y <> 'a;b'  -- keep\nor z=1;")
})
