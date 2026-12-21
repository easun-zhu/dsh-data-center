/**
 * The server-side cap's pure parts (design §8 止读): the MySQL wrap around a slice, the PostgreSQL cursor
 * statements, and the refusal classifications that send an unwrappable statement down the plain road.
 * No server needed; the engines' own gated tests pin the behaviour against real servers.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError } from '../../src/shared/index.ts'
import { WRAP_REFUSALS, isWrapRefusal, limitedSelect } from '../../src/host/adapters/mysql/index.ts'
import { CURSOR_REFUSALS, cursorDeclare, cursorFetch, isCursorRefusal } from '../../src/host/adapters/postgres/index.ts'

test('cap: a MySQL plain read becomes a derived table under LIMIT n + 1 — the slice verbatim, the alias the plugin\'s', () => {
  assert.equal(
    limitedSelect("SELECT id, v FROM t WHERE name = 'x(y)' ORDER BY id", 199),
    "SELECT * FROM (SELECT id, v FROM t WHERE name = 'x(y)' ORDER BY id) AS `dc_limit` LIMIT 200",
  )
  assert.equal(limitedSelect('WITH c AS (SELECT 1 AS n) SELECT n FROM c', 0), 'SELECT * FROM (WITH c AS (SELECT 1 AS n) SELECT n FROM c) AS `dc_limit` LIMIT 1')
})

test('cap: only the parser\'s "cannot be a derived table" answers take the plain road', () => {
  assert.deepEqual([...WRAP_REFUSALS].sort(), ['ER_PARSE_ERROR', 'ER_SYNTAX_ERROR'])
  assert.equal(isWrapRefusal(new DomainError('database/driver', 'You have an error in your SQL syntax', { code: 'ER_PARSE_ERROR' })), true)
  // A real fault of the statement is reported as is: the wrapped run fails the same way.
  assert.equal(isWrapRefusal(new DomainError('database/driver', "Table 'x.t' doesn't exist", { code: 'ER_NO_SUCH_TABLE' })), false)
  assert.equal(isWrapRefusal(new DomainError('database/driver', 'Unknown column', { code: 'ER_BAD_FIELD_ERROR' })), false)
  assert.equal(isWrapRefusal(new DomainError('database/cancelled', 'The statement was cancelled.', {})), false)
  assert.equal(isWrapRefusal(new Error('ER_PARSE_ERROR')), false)
  assert.equal(isWrapRefusal(undefined), false)
})

test('cap: a PostgreSQL cursor over the exact slice, FETCHed one past the cap, under a quoted plugin name', () => {
  const cursor = 'dc_0123456789abcdef'
  assert.equal(cursorDeclare(cursor, "SELECT 'a;b' AS s FROM t WHERE x = ')'"), `DECLARE "dc_0123456789abcdef" NO SCROLL CURSOR FOR SELECT 'a;b' AS s FROM t WHERE x = ')'`)
  assert.equal(cursorFetch(cursor, 201), 'FETCH 201 FROM "dc_0123456789abcdef"')
})

test('cap: only "cannot be a cursor" SQLSTATEs answer take the plain road', () => {
  assert.deepEqual([...CURSOR_REFUSALS].sort(), ['0A000', '42601'])
  assert.equal(isCursorRefusal(new DomainError('database/driver', 'syntax error at or near "EXPLAIN"', { sqlState: '42601' })), true)
  assert.equal(isCursorRefusal(new DomainError('database/driver', 'EXPLAIN cannot be used as a cursor', { sqlState: '0A000' })), true)
  assert.equal(isCursorRefusal(new DomainError('database/driver', 'relation does not exist', { sqlState: '42P01' })), false)
  assert.equal(isCursorRefusal(new DomainError('database/permission-denied', 'permission denied', { sqlState: '42501' })), false)
  assert.equal(isCursorRefusal(new DomainError('database/cancelled', 'The statement was cancelled.', {})), false)
  assert.equal(isCursorRefusal(null), false)
})
