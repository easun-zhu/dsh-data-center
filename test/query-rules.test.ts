import test from 'node:test'
import assert from 'node:assert/strict'
import { classifySql, lexicalSkeleton, policyDecision, splitSql } from '../packages/data-center/src/host/application/query-rules.ts'

// Build the profile without reaching into private manifest storage: read it from the contribution.
const authoring = (await (async () => { const { createFakeDriver } = await import('./helpers/fake-driver.ts'); return createFakeDriver().contribution.manifest.products[0]!.authoring })())

test('splitSql respects strings, comments, identifiers and statement offsets', () => {
  const sql = "SELECT 'a;b' AS x; -- trailing ;\nUPDATE t SET x = 'it''s'; /* ; */ DELETE FROM t WHERE id = 2"
  const slices = splitSql(sql, authoring)
  assert.deepEqual(slices.map((slice) => slice.category), ['read', 'update', 'delete'])
  assert.equal(slices[0]!.sql, "SELECT 'a;b' AS x")
  assert.equal(slices[0]!.start, 0)
  assert.equal(slices[1]!.sql.startsWith('-- trailing'), true, 'leading comment stays attached to the slice')
  assert.equal(classifySql(authoring, 'SELECT * FROM x FOR UPDATE').risk, 'write')
  assert.equal(classifySql(authoring, 'EXPLAIN ANALYZE UPDATE x').risk, 'write')
  assert.equal(classifySql(authoring, 'WITH x AS (SELECT 1) SELECT * FROM x').risk, 'unknown', 'core never assumes a CTE is read-only')
})

test('policy is data-driven and never allows an unknown/ungranted category silently', () => {
  const base = {
    allowInsert: true, allowUpdate: true, allowDelete: true, allowCreate: false, allowAlter: false, allowDrop: false,
    allowGrant: false, allowCall: false, allowMaintain: false, allowOther: false, confirmBeforeRun: false, confirmNoWhere: true,
  }
  assert.equal(policyDecision(splitSql('SELECT 1', authoring), base).allowed, true)
  assert.equal(policyDecision(splitSql('DELETE FROM t', authoring), base).allowed, true)
  assert.equal(policyDecision(splitSql('DELETE FROM t', authoring), base).noWhere, true)
  assert.equal(policyDecision(splitSql('DROP TABLE t', authoring), base).allowed, false)
  assert.equal(policyDecision(splitSql('MYSTERY x', authoring), base).allowed, false)
})

test('risk regexes read the keyword skeleton: executing EXPLAIN spellings, comments and literals', () => {
  // Every spelling PostgreSQL accepts executes the statement and must never reach db_read as a read.
  assert.equal(classifySql(authoring, 'EXPLAIN ANALYSE DELETE FROM t').risk, 'write')
  assert.equal(classifySql(authoring, 'explain (analyse, buffers) select 1').risk, 'write')
  assert.equal(classifySql(authoring, 'EXPLAIN /*c*/ ANALYZE SELECT 1').risk, 'write')
  assert.equal(classifySql(authoring, 'EXPLAIN ANALYZE SELECT 1').risk, 'write')
  assert.equal(classifySql(authoring, 'EXPLAIN SELECT 1').risk, 'read')
  assert.equal(classifySql(authoring, "EXPLAIN SELECT 'ANALYZE' AS x").risk, 'read', 'a literal is not a keyword')
  // A comment is whitespace to the server: ANAL/*x*/YZE is two identifiers, not the ANALYZE modifier.
  assert.equal(classifySql(authoring, 'EXPLAIN ANAL/*x*/YZE SELECT 1').risk, 'read')
  assert.equal(classifySql(authoring, 'EXPLAIN ANAL/*x*/YZE SELECT 1').category, 'explain')
})

test('locking reads and missing WHERE are judged outside literals and comments', () => {
  assert.equal(classifySql(authoring, 'SELECT 1 FOR /* lock */ UPDATE').risk, 'write')
  assert.equal(classifySql(authoring, 'SELECT 1 -- FOR UPDATE\n').risk, 'read')
  assert.equal(classifySql(authoring, "SELECT 'FOR UPDATE' AS x").risk, 'read')
  assert.equal(classifySql(authoring, 'SELECT 1 FOR SHARE').risk, 'write')
  const dollar = { ...authoring, supportsDollarQuote: true }
  assert.equal(classifySql(dollar, 'SELECT $$ FOR UPDATE $$').risk, 'read')
  assert.equal(classifySql(dollar, 'SELECT $tag$ ANALYZE $tag$ FOR UPDATE').risk, 'write')

  assert.equal(classifySql(authoring, "UPDATE t SET note = 'where'").noWhere, true, 'a literal is not a WHERE clause')
  assert.equal(classifySql(authoring, 'UPDATE t SET a = 1 -- where\n').noWhere, true)
  assert.equal(classifySql(authoring, 'UPDATE t SET a = 1 WHERE id = 2').noWhere, false)
  assert.equal(classifySql(authoring, "DELETE FROM t WHERE note = 'no where here'").noWhere, false)
  const policy = {
    allowInsert: true, allowUpdate: true, allowDelete: true, allowCreate: true, allowAlter: true, allowDrop: true,
    allowGrant: false, allowCall: true, allowMaintain: false, allowOther: false, confirmBeforeRun: false, confirmNoWhere: true,
  }
  assert.equal(policyDecision(splitSql("UPDATE t SET note = 'where'", authoring), policy).needsConfirmation, true)
  assert.equal(policyDecision(splitSql('UPDATE t SET a = 1 WHERE id = 2', authoring), policy).needsConfirmation, false)
})

test('lexicalSkeleton preserves length and newlines while blanking comments and literal bodies', () => {
  const sql = "SELECT 'ab' /* x\ny */ AS \"c d\", $$e$$"
  const skeleton = lexicalSkeleton({ ...authoring, supportsDollarQuote: true }, sql)
  assert.equal(skeleton.length, sql.length)
  assert.equal(skeleton.includes('\n'), true)
  assert.equal(skeleton.startsWith("SELECT '  ' "), true)
  assert.equal(/\bAS\b/.test(skeleton), true)
  for (const literal of ['ab', 'x', 'y', 'c d', 'e']) assert.equal(skeleton.includes(literal), false, `skeleton must not contain ${literal}`)
  // Backslash escaping is a profile fact: with the standard profile a backslash does not continue the
  // literal, so `'a\'` closes and `b' AS x` opens an unterminated one.
  assert.equal(lexicalSkeleton(authoring, "SELECT 'a\\'b' AS x"), "SELECT '  'b'     ")
  assert.equal(lexicalSkeleton({ ...authoring, stringEscape: 'backslash' }, "SELECT 'a\\'b' AS x"), "SELECT '    ' AS x")
})

test('read-only connections reject writes and locking reads before opening a session', async () => {
  const { createTestKernel } = await import('./helpers/kernel.ts')
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '只读库', driverId: 'fake', productId: 'fake', options: {}, readOnly: true })
    const before = env.driver.runtime.opened.length
    await assert.rejects(() => env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'UPDATE t SET x=1' }, { kind: 'user', id: 'u' }), (error: { code?: string }) => error.code === 'database/permission-denied')
    await assert.rejects(() => env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT * FROM t FOR UPDATE' }, { kind: 'user', id: 'u' }), (error: { code?: string }) => error.code === 'database/permission-denied')
    assert.equal(env.driver.runtime.opened.length, before + 1, 'only the capability probe opened a session; no write executed')
    assert.equal(env.driver.runtime.opened.at(-1)?.request.access, 'read-only')
  } finally { await env.close() }
})
