import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError } from '../../src/shared/index.ts'
import { analyzeSql, assertNoRawTransactionControl } from '../../src/host/domain/sql-risk.ts'

const only = (sql: string, dialect: 'mysql' | 'postgres' | 'sqlite' | 'oracle' = 'postgres') => {
  const statements = analyzeSql(sql, dialect)
  assert.equal(statements.length, 1, sql)
  return statements[0]
}
const errorCode = (code: string) => (error: unknown) => error instanceof DomainError && error.code === code

test('R1/classifier: an ordinary SELECT is read, but data-modifying CTEs are never read', () => {
  assert.deepEqual(only('SELECT * FROM orders').categories, ['read'])
  assert.deepEqual(
    only('WITH removed AS (DELETE FROM orders WHERE id = 1 RETURNING *) SELECT * FROM removed').categories,
    ['delete'],
  )
  assert.deepEqual(
    only('WITH moved AS (UPDATE orders SET state = 2 WHERE id = 1 RETURNING *) SELECT * FROM moved').categories,
    ['update'],
  )
  assert.deepEqual(
    only('WITH x AS (SELECT * FROM audit WHERE ok) DELETE FROM orders').categories,
    ['delete'],
  )
  // CTE attribution is not implemented; erring toward confirmation is deliberate.
  assert.equal(only('WITH moved AS (UPDATE orders SET state = 2 WHERE id = 1) SELECT 1').noWhere, true)
})

test('P0/string escapes: a backslash in a literal is a connection-level fact, never a dialect guess', () => {
  // Under standard strings (PostgreSQL default, SQLite, Oracle, MySQL with
  // NO_BACKSLASH_ESCAPES) this is three statements; under backslash escapes
  // (MySQL default) the semicolons sit inside one literal.
  const attack = "SELECT 'C:\\'; DROP TABLE t; SELECT 'a' --'"

  // Unknown (the default): refuse rather than guess in either direction.
  for (const dialect of ['postgres', 'sqlite', 'oracle', 'mysql'] as const) {
    assert.throws(() => analyzeSql(attack, dialect), errorCode('database/split-error'), dialect)
  }

  for (const dialect of ['postgres', 'sqlite', 'oracle'] as const) {
    const standard = analyzeSql(attack, dialect, { stringEscapes: 'standard' })
    assert.deepEqual(standard.map((s) => s.categories), [['read'], ['drop'], ['read']], `${dialect} standard`)
    assert.equal(standard[1].rawSql, 'DROP TABLE t')
    const escaped = analyzeSql(attack, dialect, { stringEscapes: 'backslash' })
    assert.equal(escaped.length, 1, `${dialect} backslash`)
    assert.deepEqual(escaped[0].categories, ['read'])
  }

  // MySQL without the comment tail, so its "-- " rule does not interfere.
  const mysqlAttack = "SELECT 'C:\\'; DROP TABLE t; SELECT 'a'"
  assert.deepEqual(
    analyzeSql(mysqlAttack, 'mysql', { stringEscapes: 'standard' }).map((s) => s.categories),
    [['read'], ['drop'], ['read']],
  )
  // Under backslash escapes the same text is an unterminated literal: fail closed.
  assert.throws(() => analyzeSql(mysqlAttack, 'mysql', { stringEscapes: 'backslash' }), errorCode('database/split-error'))
  assert.deepEqual(analyzeSql(attack, 'mysql', { stringEscapes: 'backslash' }).map((s) => s.categories), [['read']])

  // Literals without a backslash need no escape knowledge.
  assert.deepEqual(analyzeSql("SELECT 'a; b'", 'postgres').map((s) => s.categories), [['read']])

  // PostgreSQL E'...' always escapes, even under standard strings.
  const explicit = analyzeSql("SELECT E'it\\'s; ok'", 'postgres', { stringEscapes: 'standard' })
  assert.equal(explicit.length, 1)
  assert.deepEqual(explicit[0].categories, ['read'])
})

test('classifier: Oracle q-quoted strings may contain quotes and semicolons', () => {
  const statements = analyzeSql("SELECT q'[a;'b;]' FROM dual; DELETE FROM t", 'oracle')
  assert.deepEqual(statements.map((s) => s.categories), [['read'], ['delete']])
  assert.equal(statements[0].rawSql, "SELECT q'[a;'b;]' FROM dual")
  assert.throws(() => analyzeSql("SELECT q'[unterminated FROM dual", 'oracle'), errorCode('database/split-error'))
})

test('classifier: strings and comments cannot hide or invent a write', () => {
  const hidden = "SELECT 'DROP TABLE orders; --' AS text"
  assert.deepEqual(only(hidden).categories, ['read'])
  assert.equal(analyzeSql(hidden, 'postgres').length, 1)

  const dollar = 'SELECT $$; DELETE FROM orders; $$'
  assert.deepEqual(only(dollar).categories, ['read'])
  assert.equal(analyzeSql(dollar, 'postgres').length, 1)

  assert.deepEqual(only('SELECT 1 /* DELETE FROM orders */ -- DROP TABLE orders\n').categories, ['read'])
  assert.deepEqual(only('SELECT 1 /* outer /* inner */ still comment */').categories, ['read'])
})

test('classifier: SELECT side effects are not read, and locking reads are read plus a lock flag', () => {
  assert.deepEqual(only("SELECT * INTO OUTFILE '/tmp/orders' FROM orders", 'mysql').categories, ['other'])

  for (const [sql, dialect] of [
    ['SELECT * FROM orders FOR UPDATE', 'postgres'],
    ['SELECT * FROM orders FOR SHARE', 'postgres'],
    ['SELECT * FROM orders FOR NO KEY UPDATE', 'postgres'],
    ['SELECT * FROM orders LOCK IN SHARE MODE', 'mysql'],
    ['SELECT * FROM orders WHERE id IN (SELECT id FROM locks FOR UPDATE)', 'postgres'],
  ] as const) {
    const statement = only(sql, dialect)
    assert.deepEqual(statement.categories, ['read'], sql)
    assert.equal(statement.locks, true, sql)
  }

  // FOR UPDATE is a clause, not a DML verb: the UPDATE switch must not be asked for it.
  assert.deepEqual(only('UPDATE orders SET a = 1 WHERE id IN (SELECT id FROM t FOR UPDATE)').categories, ['update'])
  assert.equal(only('UPDATE orders SET a = 1 WHERE id IN (SELECT id FROM t FOR UPDATE)').noWhere, false)
})

test('R2/classifier: EXPLAIN ANALYZE uses the inner statement category', () => {
  const plain = only('EXPLAIN DELETE FROM orders')
  assert.deepEqual(plain.categories, ['read'])
  assert.equal(plain.explainAnalyzes, false)

  const actual = only('EXPLAIN ANALYZE DELETE FROM orders')
  assert.deepEqual(actual.categories, ['delete'])
  assert.equal(actual.explainAnalyzes, true)
  assert.equal(actual.noWhere, true)

  const pgActual = only('EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM orders')
  assert.deepEqual(pgActual.categories, ['read'])
  assert.equal(pgActual.explainAnalyzes, true)

  const pgLock = only('EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM orders FOR UPDATE')
  assert.deepEqual(pgLock.categories, ['read'])
  assert.equal(pgLock.explainAnalyzes, true)
  assert.equal(pgLock.locks, true)
})

test('classifier: write statements expose enough categories for every relevant switch', () => {
  assert.deepEqual(only('INSERT INTO orders VALUES (1)').categories, ['insert'])
  assert.deepEqual(only("INSERT INTO orders VALUES (1) ON CONFLICT DO UPDATE SET x = 1").categories, ['insert', 'update'])
  assert.deepEqual(only("INSERT INTO orders VALUES (1) ON DUPLICATE KEY UPDATE x = 1", 'mysql').categories, ['insert', 'update'])
  // REPLACE deletes and inserts: both switches are needed.
  assert.deepEqual(only('REPLACE INTO orders VALUES (1)', 'mysql').categories, ['delete', 'insert'])
  assert.deepEqual(only('TRUNCATE TABLE orders').categories, ['drop'])
  assert.deepEqual(only('CREATE OR REPLACE VIEW v AS SELECT 1').categories, ['create'])
  assert.deepEqual(only('ALTER TABLE orders ADD COLUMN x int').categories, ['alter'])
  assert.deepEqual(only('DROP TABLE orders').categories, ['drop'])
  assert.deepEqual(only('GRANT SELECT ON orders TO reader').categories, ['grant'])
  assert.deepEqual(only('CALL rotate_orders()').categories, ['call'])
  assert.deepEqual(only('VACUUM orders').categories, ['maintain'])
  // SET is a session/maintenance statement, deliberately not a plain read.
  assert.deepEqual(only("SET TIME ZONE 'UTC'").categories, ['maintain'])
})

test('classifier: WHERE is measured at the outer statement level', () => {
  assert.equal(only('DELETE FROM orders').noWhere, true)
  assert.equal(only('DELETE FROM orders WHERE id = 1').noWhere, false)
  assert.equal(only('UPDATE orders SET state = 2').noWhere, true)
  assert.equal(only('UPDATE orders SET state = 2 WHERE id = 1').noWhere, false)
  assert.equal(only('UPDATE orders SET a = (SELECT b FROM other WHERE other.id = orders.id)').noWhere, true)
})

test('classifier: unknown statements fall into other and are not optimistically executable', () => {
  assert.deepEqual(only('SOME NEW DIALECT STATEMENT').categories, ['other'])
  assert.deepEqual(only('PRAGMA journal_mode = WAL', 'sqlite').categories, ['maintain'])
})

test('R1/R5: exact slices are retained, including quoted separators, and raw transaction control is flagged', () => {
  const text = "SELECT ';' AS sep; /* note */ SELECT 2"
  const statements = analyzeSql(text, 'postgres')
  assert.equal(statements.length, 2)
  assert.equal(statements[0].rawSql, "SELECT ';' AS sep")
  assert.equal(text.slice(statements[0].start, statements[0].end), statements[0].rawSql)
  assert.equal(statements[1].rawSql, '/* note */ SELECT 2')
  assert.deepEqual(statements.map((s) => s.categories), [['read'], ['read']])

  const withControl = analyzeSql('BEGIN; UPDATE orders SET state = 2 WHERE id = 1; COMMIT', 'postgres')
  assert.deepEqual(withControl.map((s) => s.categories), [['transaction-control'], ['update'], ['transaction-control']])
  assert.throws(
    () => assertNoRawTransactionControl(withControl),
    errorCode('database/invalid-request'),
  )
  assert.doesNotThrow(() => assertNoRawTransactionControl(statements))
})

test('classifier: routine bodies stay one other statement ending at their last END; the rest is analyzed normally', () => {
  for (const [sql, dialect] of [
    ['CREATE OR REPLACE PROCEDURE p AS BEGIN DELETE FROM orders; END;', 'oracle'],
    ['CREATE OR REPLACE PROCEDURE p AS BEGIN DELETE FROM orders; END', 'oracle'],
  ] as const) {
    const routine = analyzeSql(sql, dialect)
    assert.equal(routine.length, 1, sql)
    assert.deepEqual(routine[0].categories, ['other'])
  }

  const followed = analyzeSql('CREATE OR REPLACE PROCEDURE p AS BEGIN DELETE FROM orders; END; SELECT 1', 'oracle')
  assert.deepEqual(followed.map((s) => s.categories), [['other'], ['read']])
  assert.equal(followed[1].rawSql, 'SELECT 1')

  const mysql = analyzeSql('CREATE PROCEDURE p() BEGIN DELETE FROM a; END; SELECT 1', 'mysql')
  assert.deepEqual(mysql.map((s) => s.categories), [['other'], ['read']])

  const sqlite = analyzeSql('CREATE TRIGGER tr AFTER INSERT ON a BEGIN DELETE FROM b; END; SELECT 2', 'sqlite')
  assert.deepEqual(sqlite.map((s) => s.categories), [['other'], ['read']])

  const anonymous = analyzeSql('BEGIN DELETE FROM orders; END; SELECT 1', 'oracle')
  assert.deepEqual(anonymous.map((s) => s.categories), [['other'], ['read']])

  // Oracle's SQL*Plus `/` terminates a block: it belongs to the block's terminator, not to the next
  // statement (M3 round 7 — before this the next slice read "/\nSELECT 2 FROM dual" and failed).
  const slashed = analyzeSql('BEGIN\n  NULL;\nEND;\n/\nSELECT 2 FROM dual', 'oracle')
  assert.deepEqual(slashed.map((s) => s.rawSql), ['BEGIN\n  NULL;\nEND;', 'SELECT 2 FROM dual'])
  const routineSlashed = analyzeSql('CREATE PROCEDURE p IS BEGIN NULL; END;\n/\nSELECT 3 FROM dual', 'oracle')
  assert.deepEqual(routineSlashed.map((s) => s.rawSql), ['CREATE PROCEDURE p IS BEGIN NULL; END;', 'SELECT 3 FROM dual'])
  // A `/` right after the block on the same line is not the SQL*Plus terminator; it stays with the next statement.
  const inline = analyzeSql('BEGIN NULL; END; / SELECT 4 FROM dual', 'oracle')
  assert.equal(inline[1]?.rawSql, '/ SELECT 4 FROM dual')

  assert.throws(
    () => analyzeSql("SELECT 'unterminated", 'postgres'),
    errorCode('database/split-error'),
  )
})
