import test from 'node:test'
import assert from 'node:assert/strict'
import { assertReadOnlyAllowed, classifySql, lexicalSkeleton, policyDecision, splitSql, sqlAuthoringForCapabilities } from '../packages/data-center/src/host/application/query-rules.ts'
import { mysqlAuthoring } from '../packages/driver-mysql/src/manifest.ts'
import { manifest as postgresManifest } from '../packages/driver-postgres/src/manifest.ts'
import { PRESET_CAPABILITIES_DEFAULTS } from '../packages/data-center/src/shared/preset-capabilities.ts'

// Build the profile without reaching into private manifest storage: read it from the contribution.
const authoring = (await (async () => { const { createFakeDriver } = await import('./helpers/fake-driver.ts'); return createFakeDriver().contribution.manifest.products[0]!.authoring })())

// The stock fake profile has no locking patterns: the core keeps no product regex of its own, so a
// test that expects a lock to be seen says so through the profile.
const LOCKING_READ_PATTERNS = ['\\bFOR\\s+(?:NO\\s+KEY\\s+)?UPDATE\\b', '\\bFOR\\s+SHARE\\b', '\\bLOCK\\s+IN\\s+SHARE\\s+MODE\\b']
const locking = { ...authoring, lockingReadPatterns: LOCKING_READ_PATTERNS }

test('splitSql respects strings, comments, identifiers and statement offsets', () => {
  const sql = "SELECT 'a;b' AS x; -- trailing ;\nUPDATE t SET x = 'it''s'; /* ; */ DELETE FROM t WHERE id = 2"
  const slices = splitSql(sql, authoring)
  assert.deepEqual(slices.map((slice) => slice.category), ['read', 'update', 'delete'])
  assert.equal(slices[0]!.sql, "SELECT 'a;b' AS x")
  assert.equal(slices[0]!.start, 0)
  assert.equal(slices[1]!.sql.startsWith('-- trailing'), true, 'leading comment stays attached to the slice')
  assert.equal(classifySql(locking, 'SELECT * FROM x FOR UPDATE').risk, 'write')
  assert.equal(classifySql(authoring, 'SELECT * FROM x FOR UPDATE').risk, 'read', 'a profile without locking patterns sees a plain read: the core has no regex of its own')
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
  assert.equal(classifySql(locking, 'WITH x AS (SELECT 1) SELECT * FROM x FOR UPDATE').risk, 'write', 'locking reads inside a CTE are still writes')
  assert.equal(splitSql('WITH x AS (SELECT 1) SELECT * FROM x; WITH y AS (DELETE FROM t RETURNING *) SELECT * FROM y', authoring).map((s) => s.category).join(), 'read,delete')
  assert.equal(classifySql(authoring, 'EXPLAIN WITH x AS (SELECT 1) SELECT * FROM x').risk, 'read')
})

const oracle = {
  ...authoring, identifierQuote: '"' as const, supportsQQuote: true, anonymousBlock: true, batchTerminator: '/',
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
    presetCapabilities: PRESET_CAPABILITIES_DEFAULTS,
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
  assert.equal(classifySql(locking, 'SELECT 1 FOR /* lock */ UPDATE').risk, 'write')
  assert.equal(classifySql(locking, 'SELECT 1 -- FOR UPDATE\n').risk, 'read')
  assert.equal(classifySql(locking, "SELECT 'FOR UPDATE' AS x").risk, 'read')
  assert.equal(classifySql(locking, 'SELECT 1 FOR SHARE').risk, 'write')
  const dollar = { ...locking, supportsDollarQuote: true }
  assert.equal(classifySql(dollar, 'SELECT $$ FOR UPDATE $$').risk, 'read')
  assert.equal(classifySql(dollar, 'SELECT $tag$ ANALYZE $tag$ FOR UPDATE').risk, 'write')

  assert.equal(classifySql(authoring, "UPDATE t SET note = 'where'").noWhere, true, 'a literal is not a WHERE clause')
  assert.equal(classifySql(authoring, 'UPDATE t SET a = 1 -- where\n').noWhere, true)
  assert.equal(classifySql(authoring, 'UPDATE t SET a = 1 WHERE id = 2').noWhere, false)
  assert.equal(classifySql(authoring, "DELETE FROM t WHERE note = 'no where here'").noWhere, false)
  const policy = {
    allowInsert: true, allowUpdate: true, allowDelete: true, allowCreate: true, allowAlter: true, allowDrop: true,
    allowGrant: false, allowCall: true, allowMaintain: false, allowOther: false, confirmBeforeRun: false, confirmNoWhere: true,
    presetCapabilities: PRESET_CAPABILITIES_DEFAULTS,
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
  const { createFakeDriver } = await import('./helpers/fake-driver.ts')
  const env = await createTestKernel()
  try {
    // The stock fake profile has no locking patterns: re-register the driver with the patterns of
    // this test, which is exactly how a real DriverPack makes its locks visible to the gate.
    await env.catalog.unregister('fake')
    const lockingDriver = createFakeDriver()
    const [product] = lockingDriver.contribution.manifest.products
    await env.catalog.register({
      manifest: { ...lockingDriver.contribution.manifest, products: [{ ...product!, authoring: { ...product!.authoring, lockingReadPatterns: LOCKING_READ_PATTERNS } }] },
      load: (id: string) => lockingDriver.contribution.load(id),
    })
    const saved = await env.kernel.connectionService.save({ name: '只读库', driverId: 'fake', productId: 'fake', options: {}, readOnly: true })
    const before = lockingDriver.runtime.opened.length
    await assert.rejects(() => env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'UPDATE t SET x=1' }, { kind: 'user', id: 'u' }), (error: { code?: string }) => error.code === 'database/permission-denied')
    await assert.rejects(() => env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT * FROM t FOR UPDATE' }, { kind: 'user', id: 'u' }), (error: { code?: string; details?: { risk?: string } }) => error.code === 'database/permission-denied' && error.details?.risk === 'write')
    assert.equal(lockingDriver.runtime.opened.length, before + 1, 'only the capability probe opened a session; no write executed')
    assert.equal(lockingDriver.runtime.opened.at(-1)?.request.access, 'read-only')
  } finally { await env.close() }
})

test('locking reads, writing reads and read-lock are profile facts; the core keeps no product regex', () => {
  assert.equal(classifySql(authoring, 'SELECT 1 FOR KEY SHARE').risk, 'read', 'without a pattern the core does not guess a lock')
  const pg = { ...authoring, lockingReadPatterns: ['\\bFOR\\s+(?:NO\\s+KEY\\s+)?(?:UPDATE|SHARE|KEY\\s+SHARE)\\b'] }
  assert.equal(classifySql(pg, 'SELECT 1 FOR KEY SHARE').risk, 'write', 'a spelling the old core regex missed is now for the profile to declare')
  assert.equal(classifySql(pg, 'SELECT 1 FOR /* x */ NO KEY UPDATE').risk, 'write')
  assert.equal(classifySql(pg, "SELECT 'FOR KEY SHARE' AS x").risk, 'read')
  const writing = { ...authoring, writingReadPatterns: ['\\bINTO\\s+(?:OUTFILE|DUMPFILE)\\b', '\\bINTO\\s+TEMP(?:ORARY)?\\b'] }
  assert.equal(classifySql(writing, "SELECT 1 INTO OUTFILE '/tmp/x'").risk, 'write')
  assert.equal(classifySql(writing, 'SELECT 1 INTO TEMPORARY t').risk, 'write')
  assert.equal(classifySql(writing, "SELECT 'INTO OUTFILE' AS x").risk, 'read')
  assert.equal(classifySql(writing, 'SELECT 1 INTO OUTFILE /*x*/').risk, 'write')
  // A product may also file a locking statement under its own category: write risk, no policy switch.
  const readLock = { ...authoring, statementCategories: { ...authoring.statementCategories, LOCK: 'read-lock' as const } }
  const lock = classifySql(readLock, 'LOCK TABLE t IN SHARE MODE')
  assert.equal(lock.category, 'read-lock')
  assert.equal(lock.risk, 'write')
  assert.throws(() => assertReadOnlyAllowed(splitSql('LOCK TABLE t', readLock)), (error: { code?: string; details?: { category?: string } }) => error.code === 'database/permission-denied' && error.details?.category === 'read-lock')
  const everything = {
    presetCapabilities: PRESET_CAPABILITIES_DEFAULTS,
    allowInsert: true, allowUpdate: true, allowDelete: true, allowCreate: true, allowAlter: true, allowDrop: true,
    allowGrant: true, allowCall: true, allowMaintain: true, allowOther: true, confirmBeforeRun: false, confirmNoWhere: false,
  }
  assert.equal(policyDecision(splitSql('LOCK TABLE t', readLock), everything).allowed, false, 'no AI switch authorises a statement whose purpose is to lock')
  assert.equal(policyDecision(splitSql('LOCK TABLE t', readLock), everything).deniedCategory, 'read-lock')
})

test('an executable comment is code for the skeleton: a lock spelled inside it is seen', () => {
  const mysql = { ...authoring, executableComments: ['/*!'], extraStringQuotes: ['"'], lockingReadPatterns: ['\\bFOR\\s+UPDATE\\b'] }
  const sql = 'SELECT 1 /*! FOR UPDATE */'
  const skeleton = lexicalSkeleton(mysql, sql)
  assert.equal(skeleton.length, sql.length, 'the skeleton keeps the statement length')
  assert.equal(skeleton.replace(/\s+/g, ' ').trim(), 'SELECT 1 FOR UPDATE', 'the comment body survives as code; only the markers are blanked')
  assert.equal(classifySql(mysql, sql).risk, 'write')
  assert.equal(classifySql(mysql, 'SELECT 1 /*!80000 FOR UPDATE */').risk, 'write', 'a version number after the marker is blanked as the SDK strips it')
  assert.equal(lexicalSkeleton(mysql, 'SELECT 1 /*!80000 FOR UPDATE */').includes('80000'), false)
  assert.equal(classifySql(mysql, 'SELECT 1 /*!40001 FOR UPDATE */ FROM t').risk, 'write')
  assert.equal(classifySql(mysql, '/*! FOR UPDATE */ SELECT 1').risk, 'write')
  assert.equal(classifySql(mysql, '/*! FOR UPDATE */ SELECT 1').category, 'read', 'the leading keyword is still read past the comment, as the server reads it')
  // The same text on a product without executable comments is an ordinary comment.
  assert.equal(classifySql(locking, sql).risk, 'read')
  assert.equal(lexicalSkeleton(locking, sql).includes('FOR'), false)
  // Inside a string the marker is data; a plain comment still hides everything; a line comment stays one.
  assert.equal(classifySql(mysql, "SELECT '/*! FOR UPDATE */' AS x").risk, 'read')
  assert.equal(classifySql(mysql, 'SELECT "/*! FOR UPDATE */" AS x').risk, 'read', 'an extra string quote is a string too')
  assert.equal(classifySql(mysql, 'SELECT 1 /* /*! FOR UPDATE */ */').risk, 'read')
  assert.equal(classifySql(mysql, 'SELECT 1 -- /*! FOR UPDATE */\n').risk, 'read')
})

test('endsTransaction: explicit control statements and the profile implicit-commit keywords', () => {
  const ddl = { ...authoring, implicitCommitKeywords: ['CREATE', 'ALTER', 'DROP', 'TRUNCATE'] }
  assert.equal(classifySql(ddl, 'CREATE TABLE t (id int)').endsTransaction, true)
  assert.equal(classifySql(ddl, 'alter table t add c int').endsTransaction, true)
  assert.equal(classifySql(ddl, 'DROP TABLE t').endsTransaction, true)
  assert.equal(classifySql(ddl, 'INSERT INTO t VALUES (1)').endsTransaction, false)
  assert.equal(classifySql(ddl, 'SELECT 1').endsTransaction, false)
  assert.equal(classifySql(ddl, 'COMMIT').endsTransaction, true)
  assert.equal(classifySql(ddl, 'ROLLBACK').endsTransaction, true)
  assert.equal(classifySql(ddl, 'ROLLBACK TO SAVEPOINT sp1').endsTransaction, false, 'a rollback to a savepoint keeps the transaction')
  assert.equal(classifySql(ddl, 'SAVEPOINT sp1').endsTransaction, false)
  assert.equal(classifySql(ddl, 'SET autocommit = 1').endsTransaction, true)
  assert.equal(classifySql(ddl, 'SET autocommit = 0').endsTransaction, false)
  assert.equal(classifySql(ddl, '/* hint */ CREATE TABLE t (id int)').endsTransaction, true, 'the keyword is read past leading comments')
  assert.equal(classifySql(ddl, "SELECT 'CREATE TABLE' AS x").endsTransaction, false)
  assert.equal(classifySql(authoring, 'CREATE TABLE t (id int)').endsTransaction, false, 'a profile without implicit-commit keywords keeps DDL transactional')
  assert.equal(splitSql('SELECT 1; COMMIT;', ddl)[1]!.endsTransaction, true, 'the slice carries the fact for the run summary')
  assert.equal(splitSql('SELECT 1', ddl)[0]!.endsTransaction, false)
})

test('WITH checks every DML category and judges WHERE on each DML clause', () => {
  const policy = {
    allowInsert: true, allowUpdate: true, allowDelete: true, allowCreate: false, allowAlter: false, allowDrop: false,
    allowGrant: false, allowCall: false, allowMaintain: false, allowOther: false, confirmBeforeRun: false, confirmNoWhere: true,
    presetCapabilities: PRESET_CAPABILITIES_DEFAULTS,
  }
  const mixed = splitSql('WITH d AS (DELETE FROM t RETURNING *) INSERT INTO log SELECT * FROM d', authoring)
  assert.deepEqual(mixed[0]!.categories, ['delete', 'insert'])
  assert.equal(mixed[0]!.category, 'delete')
  assert.equal(mixed[0]!.risk, 'write')
  assert.equal(policyDecision(mixed, policy).allowed, true, 'both delete and insert are enabled')
  const denied = policyDecision(mixed, { ...policy, allowInsert: false })
  assert.equal(denied.allowed, false, 'allowDelete=true must not authorize the INSERT')
  assert.equal(denied.deniedCategory, 'insert')

  const reverse = splitSql('WITH ins AS (INSERT INTO log VALUES (1) RETURNING 1) DELETE FROM t WHERE id = 1', authoring)
  assert.deepEqual(reverse[0]!.categories, ['insert', 'delete'])
  assert.equal(policyDecision(reverse, { ...policy, allowDelete: false }).allowed, false)
  assert.equal(policyDecision(reverse, policy).allowed, true)
  const nested = splitSql('WITH a AS (WITH b AS (SELECT 1) UPDATE t SET x = 1 RETURNING *) INSERT INTO log SELECT * FROM a', authoring)
  assert.deepEqual(nested[0]!.categories, ['update', 'insert'])
  assert.equal(policyDecision(nested, { ...policy, allowUpdate: false }).allowed, false, 'an UPDATE inside a nested WITH is still checked')

  const cteWhereDoesNotMaskOuter = splitSql('WITH x AS (SELECT 1 WHERE true) UPDATE t SET a = 1', authoring)
  assert.equal(cteWhereDoesNotMaskOuter[0]!.noWhere, true)
  assert.equal(policyDecision(cteWhereDoesNotMaskOuter, policy).needsConfirmation, true)
  const ownWhere = splitSql('WITH x AS (SELECT 1) UPDATE t SET a = 1 WHERE id = 1', authoring)
  assert.equal(ownWhere[0]!.noWhere, false)
  assert.equal(policyDecision(ownWhere, policy).needsConfirmation, false)
  assert.equal(classifySql(authoring, 'WITH x AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM x WHERE true').noWhere, true, 'an outer WHERE does not filter the CTE UPDATE')
  assert.equal(classifySql(authoring, 'WITH x AS (UPDATE t SET a = 1 WHERE id = 1 RETURNING *) SELECT * FROM x').noWhere, false)
  assert.equal(classifySql(authoring, 'WITH x AS (DELETE FROM t WHERE id = 1 RETURNING *), y AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM x').noWhere, true)
  assert.equal(classifySql(authoring, 'WITH x AS (SELECT 1 WHERE true) DELETE FROM t').noWhere, true)
  // ON CONFLICT's UPDATE is part of the INSERT, not a second DML statement with its own policy switch.
  assert.deepEqual(classifySql(authoring, 'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x ON CONFLICT (id) DO UPDATE SET a = 1').categories, ['insert'])
  assert.deepEqual(classifySql(authoring, 'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x ON DUPLICATE KEY UPDATE a = 1').categories, ['insert'])
  assert.deepEqual(classifySql(authoring, 'WITH RECURSIVE x(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM x WHERE n < 3) SEARCH DEPTH FIRST BY n SET ordercol DELETE FROM t WHERE id = 1').categories, ['delete'])
  // A subquery WHERE does not make a top-level UPDATE filtered.
  assert.equal(classifySql(authoring, 'UPDATE t SET a = (SELECT max(a) FROM s WHERE id = 1)').noWhere, true)
  assert.equal(classifySql(authoring, 'SELECT (SELECT 1 WHERE true)').noWhere, false)
})

test('WITH statement heads are structural: column names and CYCLE clauses neither hide nor invent DML', () => {
  const policy = {
    allowInsert: true, allowUpdate: true, allowDelete: true, allowCreate: false, allowAlter: false, allowDrop: false,
    allowGrant: false, allowCall: false, allowMaintain: false, allowOther: false, confirmBeforeRun: false, confirmNoWhere: true,
    presetCapabilities: PRESET_CAPABILITIES_DEFAULTS,
  }
  // `merge` is a column here (twice), not a MERGE statement head: no update category, no bogus noWhere.
  const columnNamedMerge = splitSql('WITH d AS (DELETE FROM t WHERE id=1 RETURNING id) SELECT d.id, merge FROM d,(SELECT 1 AS merge) q', authoring)[0]!
  assert.deepEqual(columnNamedMerge.categories, ['delete'])
  assert.equal(columnNamedMerge.noWhere, false)
  assert.equal(policyDecision([columnNamedMerge], { ...policy, allowUpdate: false }).allowed, true)
  const readWithColumn = splitSql('WITH x AS (SELECT merge FROM t) SELECT * FROM x', authoring)[0]!
  assert.deepEqual(readWithColumn.categories, ['read'])
  assert.equal(readWithColumn.risk, 'read')

  // `... USING key DELETE ...`: the keyword before the main DELETE is a column name, not a modifier.
  const cycleDelete = splitSql('WITH ins AS (INSERT INTO log VALUES (1) RETURNING id) CYCLE n SET cyc USING key DELETE FROM victim WHERE id=1', authoring)[0]!
  assert.deepEqual(cycleDelete.categories, ['insert', 'delete'])
  assert.equal(cycleDelete.noWhere, false)
  assert.equal(policyDecision([cycleDelete], { ...policy, allowDelete: false }).allowed, false)
  // A quoted CTE name is still a name (the structural tokenizer keeps lexical runs opaque).
  const quoted = splitSql('WITH "update" AS (DELETE FROM t WHERE id=1 RETURNING *) INSERT INTO log SELECT * FROM "update"', authoring)[0]!
  assert.deepEqual(quoted.categories, ['delete', 'insert'])
  // A quoted key named `where` must not filter an unfiltered UPDATE.
  assert.equal(classifySql(authoring, 'WITH x AS (SELECT 1) UPDATE t SET "where" = 1').noWhere, true)
})

test('Oracle DECLARE blocks keep nested subprogram declarations inside the outer block', () => {
  const sql = `DECLARE
  PROCEDURE p IS
  BEGIN
    NULL;
  END;
  FUNCTION f RETURN NUMBER IS
  BEGIN
    RETURN 1;
  END;
BEGIN
  p;
  IF f = 1 THEN NULL; END IF;
END;
/
SELECT 1 FROM dual;`
  const slices = splitSql(sql, oracle)
  assert.equal(slices.length, 2, slices.map((slice) => slice.sql.slice(0, 30)).join(' | '))
  assert.ok(slices[0]!.sql.startsWith('DECLARE') && slices[0]!.sql.includes('FUNCTION f RETURN NUMBER') && slices[0]!.sql.includes('BEGIN\n  p;'))
  assert.ok(slices[0]!.sql.trimEnd().endsWith('END'))
  assert.equal(slices[1]!.sql, 'SELECT 1 FROM dual')

  const routine = splitSql('CREATE OR REPLACE PROCEDURE p IS v NUMBER; PROCEDURE q IS BEGIN NULL; END; BEGIN v := 1; q; END;\n/\nSELECT 1 FROM dual;', oracle)
  assert.equal(routine.length, 2, routine.map((slice) => slice.sql.slice(0, 40)).join(' | '))
  assert.ok(routine[0]!.sql.endsWith('END') && routine[0]!.sql.includes('PROCEDURE q IS BEGIN NULL; END;'))
  assert.equal(routine[1]!.sql, 'SELECT 1 FROM dual')

  const trigger = splitSql('CREATE OR REPLACE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW DECLARE v NUMBER; BEGIN v := 1; END;\n/\nSELECT 1 FROM dual;', oracle)
  assert.equal(trigger.length, 2, trigger.map((slice) => slice.sql.slice(0, 40)).join(' | '))
  assert.ok(trigger[0]!.sql.includes('DECLARE v NUMBER; BEGIN v := 1; END'))
  assert.equal(trigger[1]!.sql, 'SELECT 1 FROM dual')

  const forward = splitSql('DECLARE\n  PROCEDURE a;\n  PROCEDURE b IS BEGIN a; END;\n  PROCEDURE a IS BEGIN NULL; END;\nBEGIN\n  b;\nEND;\n/\nSELECT 1 FROM dual;', oracle)
  assert.equal(forward.length, 2, forward.map((slice) => slice.sql.slice(0, 40)).join(' | '))
  assert.equal(forward[1]!.sql, 'SELECT 1 FROM dual')
})

test('MySQL routine headers and REPEAT expressions are split correctly; Oracle nq quotes are literals', () => {
  const mysql = { ...authoring, routineObjectKeywords: ['PROCEDURE', 'FUNCTION', 'TRIGGER', 'EVENT'] }
  const repeatFn = splitSql("CREATE PROCEDURE p() BEGIN SET @v = REPEAT('x', 3); SET @w = 1; END; SELECT 1;", mysql)
  assert.equal(repeatFn.length, 2, repeatFn.map((slice) => slice.sql.slice(0, 40)).join(' | '))
  assert.ok(repeatFn[0]!.sql.endsWith('END') && repeatFn[0]!.sql.includes("REPEAT('x', 3)"))
  assert.equal(repeatFn[1]!.sql, 'SELECT 1')

  const repeatLoop = splitSql('CREATE PROCEDURE p() BEGIN REPEAT SET @v = COALESCE(@v, 0) + 1; UNTIL @v > 3 END REPEAT; END; SELECT 1;', mysql)
  assert.equal(repeatLoop.length, 2, repeatLoop.map((slice) => slice.sql.slice(0, 40)).join(' | '))
  assert.ok(repeatLoop[0]!.sql.includes('END REPEAT; END'))
  assert.equal(repeatLoop[1]!.sql, 'SELECT 1')

  const longHeader = splitSql('CREATE ALGORITHM=UNDEFINED DEFINER=root@localhost SQL SECURITY DEFINER FUNCTION f() RETURNS INT DETERMINISTIC BEGIN RETURN 1; END; SELECT 1;', mysql)
  assert.equal(longHeader.length, 2, longHeader.map((slice) => slice.sql.slice(0, 40)).join(' | '))
  assert.ok(longHeader[0]!.sql.includes('RETURN 1; END'))
  assert.equal(longHeader[1]!.sql, 'SELECT 1')
  assert.equal(splitSql('CREATE INDEX i ON t (function, case_id); SELECT 1;', mysql).length, 2, 'a word in a column list is not a routine header')

  const nq = splitSql("SELECT nq'[it's; ok]' FROM dual; SELECT 2 FROM dual", oracle)
  assert.equal(nq.length, 2, nq.map((slice) => slice.sql.slice(0, 40)).join(' | '))
  assert.equal(nq[0]!.sql, "SELECT nq'[it's; ok]' FROM dual")
  assert.equal(nq[1]!.sql, 'SELECT 2 FROM dual')
  assert.equal(splitSql("SELECT NQ'[a;b]' FROM dual; SELECT 2 FROM dual", oracle).length, 2)
  assert.equal(classifySql(oracle, "SELECT nq'[FOR UPDATE]' AS x FROM dual").risk, 'read')
})

test('review regressions: host gates use effective sql_mode and executable-comment semantics', () => {
  const facts = (stringEscapes: 'backslash' | 'standard' | 'unknown') => ({ readOnlyEnforcement: 'policy-only' as const, stringEscapes })
  const standard = sqlAuthoringForCapabilities(mysqlAuthoring, facts('standard'))
  const backslash = sqlAuthoringForCapabilities(mysqlAuthoring, facts('backslash'))
  // Under NO_BACKSLASH_ESCAPES the quote after `a\` closes the literal, and the server runs INTO OUTFILE.
  const writing = "SELECT 'a\\' INTO OUTFILE '/tmp/x' -- '"
  assert.equal(classifySql(standard, writing).risk, 'write')
  assert.equal(classifySql(backslash, writing).risk, 'read', 'under backslash escapes the marker stays inside the literal')
  assert.throws(() => sqlAuthoringForCapabilities(mysqlAuthoring, facts('unknown')), /escaping mode could not be determined/)

  const commentDml = 'WITH x AS (SELECT 1) /*!80000 UPDATE t SET a=1 */'
  assert.equal(classifySql(mysqlAuthoring, commentDml).category, 'update')
  assert.equal(classifySql(mysqlAuthoring, commentDml).risk, 'write')
  assert.equal(classifySql(mysqlAuthoring, '/*!50000 DROP TABLE victim */').risk, 'danger')
  assert.equal(classifySql(mysqlAuthoring, '/*! FOR UPDATE */ SELECT 1').risk, 'write')

  const pg = postgresManifest.products[0]!.authoring
  for (const sql of [
    'SELECT * FROM t FOR UPDATE', 'SELECT * FROM t FOR NO KEY UPDATE',
    'SELECT * FROM t FOR SHARE', 'SELECT * FROM t FOR KEY SHARE',
  ]) assert.equal(classifySql(pg, sql).risk, 'write', sql)
  const escapeString = splitSql("SELECT e'a\\'; DROP TABLE victim; --'; SELECT 2", pg)
  assert.equal(escapeString.length, 2)
  assert.match(escapeString[0]!.sql, /DROP TABLE victim/)
  assert.equal(escapeString[0]!.risk, 'read', 'the DROP text is inside the lower-case E string, not a second statement')
  assert.equal(escapeString[1]!.sql, 'SELECT 2')
})
