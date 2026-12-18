import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError } from '../../src/host/domain/errors.ts'
import {
  TOOL_SURFACES,
  analyzeToolSql,
  isAgentToolName,
  validateToolArguments,
} from '../../src/host/domain/tool-surface.ts'

const errorCode = (code: string) => (error: unknown) => error instanceof DomainError && error.code === code

test('db_read: db_query is gone and the public surface is exactly four tools', () => {
  assert.deepEqual(Object.keys(TOOL_SURFACES).sort(), ['db_execute', 'db_explain', 'db_inspect', 'db_read'])
  assert.equal(isAgentToolName('db_query'), false)
  assert.equal(isAgentToolName('db_read'), true)
  assert.throws(() => validateToolArguments('db_query', { sql: 'SELECT 1' }), errorCode('database/invalid-request'))
})

test('db_read: every statement must be a plain read; multi-statement read scripts are accepted', () => {
  const ok = analyzeToolSql('db_read', { sql: 'SELECT * FROM orders', maxRows: 50 }, 'postgres')
  assert.equal(ok.executesSql, true)
  assert.equal(ok.statements.length, 1)
  assert.deepEqual(ok.statements[0].categories, ['read'])

  // Read-only scripts (a session setting plus a query, two queries to compare) have a home.
  const script = analyzeToolSql('db_read', { sql: "SELECT now(); SELECT * FROM orders LIMIT 2" }, 'postgres')
  assert.equal(script.statements.length, 2)
  assert.ok(script.statements.every((statement) => statement.categories[0] === 'read' && !statement.locks))

  for (const sql of [
    'UPDATE orders SET state = 2 WHERE id = 1',
    'WITH x AS (DELETE FROM orders RETURNING *) SELECT * FROM x',
    "SELECT * INTO OUTFILE '/tmp/orders' FROM orders",
    'EXPLAIN ANALYZE DELETE FROM orders',
    'SELECT 1; DELETE FROM orders WHERE id = 1',
    'SELECT * FROM orders FOR UPDATE',
    'CALL p()',
  ]) {
    assert.throws(() => analyzeToolSql('db_read', { sql }, 'postgres'), errorCode('database/write-not-allowed'), sql)
  }
  assert.throws(() => analyzeToolSql('db_read', { sql: 'SELECT 1', maxRows: 501 }, 'postgres'), errorCode('database/invalid-request'))
  assert.throws(() => analyzeToolSql('db_read', { sql: '   ' }, 'postgres'), errorCode('database/invalid-request'))
  // A read whose locking clause hides behind a backslash literal needs the connection's escape semantics.
  assert.throws(
    () => analyzeToolSql('db_read', { sql: "SELECT 'a\\'; SELECT * FROM orders FOR UPDATE" }, 'postgres'),
    errorCode('database/split-error'),
  )
  assert.equal(
    analyzeToolSql('db_read', { sql: "SELECT 'a\\'; SELECT 1" }, 'postgres', { stringEscapes: 'standard' }).statements.length,
    2,
  )
})

test('write operations: only db_execute accepts writes and locking reads, not db_read or actual-execution db_explain', () => {
  assert.deepEqual(
    analyzeToolSql('db_execute', { statements: ['UPDATE orders SET state = 2 WHERE id = 1'] }, 'postgres').statements[0].categories,
    ['update'],
  )
  const script = analyzeToolSql('db_execute', { script: "SELECT 'x'; DELETE FROM orders WHERE id = 1" }, 'postgres')
  assert.deepEqual(script.statements.map((statement) => statement.categories[0]), ['read', 'delete'])

  // A locking read blocks other sessions, so it is confirmed through db_execute even though it writes nothing.
  const locking = analyzeToolSql('db_execute', { script: 'SELECT * FROM orders WHERE id = 1 FOR UPDATE' }, 'postgres')
  assert.equal(locking.statements[0].locks, true)

  assert.throws(
    () => analyzeToolSql('db_explain', { sql: 'DELETE FROM orders', analyze: true }, 'postgres'),
    errorCode('database/write-not-allowed'),
  )
  assert.throws(
    () => analyzeToolSql('db_explain', { sql: 'SELECT * FROM orders FOR UPDATE', analyze: true }, 'postgres'),
    errorCode('database/write-not-allowed'),
  )
  const plainExplain = analyzeToolSql('db_explain', { sql: 'DELETE FROM orders', analyze: false }, 'postgres')
  assert.equal(plainExplain.executesSql, false)
  assert.deepEqual(plainExplain.statements[0].categories, ['delete'])
  assert.throws(
    () => analyzeToolSql('db_explain', { sql: 'EXPLAIN ANALYZE DELETE FROM orders', analyze: false }, 'postgres'),
    errorCode('database/invalid-request'),
  )

  assert.throws(
    () => analyzeToolSql('db_execute', { script: 'SELECT 1' }, 'postgres'),
    errorCode('database/invalid-request'),
  )
  assert.throws(
    () => analyzeToolSql('db_execute', { script: 'SELECT 1; SELECT 2' }, 'postgres'),
    errorCode('database/invalid-request'),
  )
})

test('write operations: EXPLAIN ANALYZE of a write remains a write and must pass through db_execute', () => {
  const asExecute = analyzeToolSql('db_execute', { script: 'EXPLAIN ANALYZE UPDATE orders SET state = 2 WHERE id = 1' }, 'postgres')
  assert.deepEqual(asExecute.statements[0].categories, ['update'])
  assert.equal(asExecute.statements[0].explainAnalyzes, true)
  assert.throws(
    () => analyzeToolSql('db_read', { sql: 'EXPLAIN ANALYZE UPDATE orders SET state = 2 WHERE id = 1' }, 'postgres'),
    errorCode('database/write-not-allowed'),
  )
})

test('tool arguments never choose caller, target connection, transaction or origin', () => {
  for (const field of ['origin', 'connectionId', 'sessionId', 'agentId', 'txId']) {
    for (const name of Object.keys(TOOL_SURFACES) as (keyof typeof TOOL_SURFACES)[]) {
      assert.throws(
        () => validateToolArguments(name, { sql: 'SELECT 1', [field]: 'evil' }),
        errorCode('database/invalid-request'),
        `${name}.${field}`,
      )
    }
  }
  assert.throws(
    () => analyzeToolSql('db_read', { sql: 'SELECT 1', connectionId: 'other-connection' }, 'postgres'),
    errorCode('database/invalid-request'),
  )
  assert.throws(() => validateToolArguments('db_read', { sql: 'SELECT 1', extra: true }), errorCode('database/invalid-request'))
})

test('db_execute: needs exactly one input form and refuses raw transaction control', () => {
  assert.throws(() => analyzeToolSql('db_execute', {}, 'postgres'), errorCode('database/invalid-request'))
  assert.throws(
    () => analyzeToolSql('db_execute', { script: 'DELETE FROM t WHERE id = 1', statements: ['DELETE FROM t WHERE id = 1'] }, 'postgres'),
    errorCode('database/invalid-request'),
  )
  assert.throws(() => analyzeToolSql('db_execute', { statements: [] }, 'postgres'), errorCode('database/invalid-request'))
  assert.throws(
    () => analyzeToolSql('db_execute', { script: 'BEGIN; DELETE FROM t WHERE id = 1; COMMIT' }, 'postgres'),
    errorCode('database/invalid-request'),
  )
})
