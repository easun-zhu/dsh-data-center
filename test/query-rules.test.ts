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
})

test('a CTE is classified by what its body does, outside literals and comments', () => {
  assert.equal(classifySql(authoring, 'WITH x AS (SELECT 1) SELECT * FROM x').risk, 'read', 'a plain CTE read is a read')
  assert.equal(classifySql(authoring, 'WITH x AS (SELECT 1), y AS (SELECT 2) SELECT * FROM x JOIN y').category, 'read')
  assert.equal(classifySql(authoring, "WITH x AS (SELECT 'DELETE') SELECT * FROM x").risk, 'read', 'a literal is not a DML keyword')
  assert.equal(classifySql(authoring, 'WITH x AS (SELECT 1 /* UPDATE */) SELECT * FROM x').risk, 'read')
  assert.equal(classifySql(authoring, 'WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x').category, 'delete')
  assert.equal(classifySql(authoring, 'WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x').risk, 'write')
  assert.equal(classifySql(authoring, 'WITH x AS (UPDATE t SET a=1 WHERE id=1 RETURNING *) SELECT * FROM x').noWhere, false)
  assert.equal(classifySql(authoring, 'WITH x AS (UPDATE t SET a=1 RETURNING *) SELECT * FROM x').noWhere, true)
  assert.equal(classifySql(authoring, 'WITH x AS (INSERT INTO t VALUES (1)) SELECT * FROM x').category, 'insert')
  assert.equal(classifySql(authoring, 'WITH x AS (SELECT 1) SELECT * FROM x FOR UPDATE').risk, 'write', 'locking reads inside a CTE are still writes')
  assert.equal(splitSql('WITH x AS (SELECT 1) SELECT * FROM x; WITH y AS (DELETE FROM t RETURNING *) SELECT * FROM y', authoring).map((s) => s.category).join(), 'read,delete')
  assert.equal(classifySql(authoring, 'EXPLAIN WITH x AS (SELECT 1) SELECT * FROM x').risk, 'read')
})

const oracle = {
  ...authoring, identifierQuote: '"' as const, supportsQQuote: true, anonymousBlock: true, batchSeparator: '/',
  routineObjectKeywords: ['PROCEDURE', 'FUNCTION', 'PACKAGE', 'TRIGGER', 'TYPE', 'LIBRARY'],
  statementCategories: {
    ...authoring.statementCategories, BEGIN: 'maintain' as const, DECLARE: 'maintain' as const, MERGE: 'update' as const,
    TRUNCATE: 'drop' as const, GRANT: 'grant' as const, CALL: 'call' as const, COMMENT: 'maintain' as const, LOCK: 'maintain' as const,
  },
}

test('Oracle anonymous blocks and routine bodies are one statement each, never cut at an inner semicolon', () => {
  const block = 'DECLARE\n  v NUMBER;\nBEGIN\n  IF (v > 1) THEN\n    dbms_output.put_line(\'a;b\');\n  END IF;\n  CASE WHEN v = 2 THEN NULL; END;\n  FOR r IN (SELECT 1 FROM dual) LOOP\n    NULL;\n  END LOOP;\nEND;\n/\nSELECT 1 FROM dual;\nBEGIN\n  NULL;\nEND;\n/'
  const slices = splitSql(block, oracle)
  assert.equal(slices.length, 3, slices.map((s) => s.sql.slice(0, 20)).join(' | '))
  assert.ok(slices[0]!.sql.startsWith('DECLARE') && slices[0]!.sql.trimEnd().endsWith('END'), 'the anonymous block keeps its DECLARE section and inner semicolons')
  assert.equal(slices[1]!.sql, 'SELECT 1 FROM dual', 'the `/` line is a terminator, never part of the next statement')
  assert.equal(slices[2]!.sql.replace(/\s+/g, ' '), 'BEGIN NULL; END', 'a block without a trailing `;` extends to the end')
  assert.equal(slices[0]!.category, 'maintain')

  const pkg = "CREATE OR REPLACE PACKAGE BODY p AS\n  PROCEDURE a IS BEGIN NULL; END;\n  FUNCTION b RETURN NUMBER IS BEGIN RETURN 1; END;\n  PROCEDURE c IS BEGIN SELECT 1 AS one FROM dual; END;\nEND;\n/\nDROP PACKAGE BODY p;"
  const body = splitSql(pkg, oracle)
  assert.equal(body.length, 2, body.map((s) => s.sql.slice(0, 20)).join(' | '))
  assert.ok(body[0]!.sql.endsWith('END') && body[0]!.sql.includes('RETURN 1; END;'))
  assert.equal(body[1]!.sql, 'DROP PACKAGE BODY p')
  assert.equal(body[0]!.category, 'create')

  // Routines whose body has no BEGIN end at their semicolon like any statement.
  assert.equal(splitSql('CREATE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW CALL f(); SELECT 1 FROM dual', oracle).length, 2)
  assert.equal(splitSql('CREATE TYPE t AS OBJECT (MEMBER FUNCTION f RETURN NUMBER); SELECT 1 FROM dual', oracle).length, 2)
  // A routine word later in a non-routine statement does not open a body: nothing waits for an END.
  assert.equal(splitSql('CREATE INDEX i ON t (function, case_id); SELECT 1 FROM dual', oracle).length, 2)
})

test('MySQL and SQLite routine bodies use the same nesting rule without anonymous blocks', () => {
  const mysql = { ...authoring, routineObjectKeywords: ['PROCEDURE', 'TRIGGER'] }
  const proc = 'CREATE PROCEDURE p(IN x INT)\nBEGIN\n  SET @v = IF(x > 0, 1, 0);\n  IF x THEN\n    SET @v = 2;\n  END IF;\n  CASE WHEN @v = 1 THEN SET @v = 3; END CASE;\nEND;\nSELECT 1;'
  const slices = splitSql(proc, mysql)
  assert.equal(slices.length, 2, slices.map((s) => s.sql.slice(0, 20)).join(' | '))
  assert.ok(slices[0]!.sql.endsWith('END'))
  assert.equal(slices[1]!.sql, 'SELECT 1')
  // MySQL BEGIN is transaction control, not a block.
  assert.deepEqual(splitSql('BEGIN; SELECT 1; COMMIT;', mysql).map((s) => s.sql), ['BEGIN', 'SELECT 1', 'COMMIT'])
  const trigger = 'CREATE TRIGGER tr AFTER INSERT ON t BEGIN UPDATE c SET n = n + 1; DELETE FROM old; END;\nSELECT 2;'
  assert.equal(splitSql(trigger, mysql).length, 2)
})

test('Oracle q-quotes, parenthesised semicolons and batch separators are honoured', () => {
  const slices = splitSql("SELECT q'[a;b]' AS x, q'!c;d!' AS y FROM dual; SELECT 2 FROM dual", oracle)
  assert.equal(slices.length, 2)
  assert.equal(slices[0]!.sql, "SELECT q'[a;b]' AS x, q'!c;d!' AS y FROM dual")
  assert.equal(classifySql(oracle, "SELECT q'[FOR UPDATE]' AS x FROM dual").risk, 'read')
  // PostgreSQL function bodies in dollar quotes and a `;` inside parentheses.
  const pg = { ...authoring, supportsDollarQuote: true }
  assert.equal(splitSql('SELECT f((1; 2)); -- not valid SQL, but the splitter must not cut inside parentheses\nSELECT 3', pg).length, 2)
  assert.equal(splitSql('CREATE FUNCTION f() RETURNS void AS $f$ BEGIN NULL; END; $f$ LANGUAGE plpgsql; SELECT 1', pg).length, 2)
})

test('the splitter fails closed on unterminated literals, comments and full-width semicolons', () => {
  const bad = (sql: string) => assert.throws(() => splitSql(sql, authoring), (error: { code?: string }) => error.code === 'database/bad-request')
  bad("SELECT 'unterminated")
  bad('SELECT "unterminated')
  bad('SELECT 1 /* unterminated')
  assert.throws(() => splitSql('SELECT $$unterminated', { ...authoring, supportsDollarQuote: true }), (error: { code?: string }) => error.code === 'database/bad-request')
  assert.throws(() => splitSql("SELECT q'[unterminated", oracle), (error: { code?: string }) => error.code === 'database/bad-request')
  assert.throws(() => splitSql('SELECT 1；SELECT 2', authoring), (error: { code?: string; details?: { position?: number } }) => error.code === 'database/bad-request' && error.details?.position === 8)
  // A full-width semicolon inside a literal is data.
  assert.equal(splitSql("SELECT '；' AS x; SELECT 2", authoring).length, 2)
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
