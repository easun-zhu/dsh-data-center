import test from 'node:test'
import assert from 'node:assert/strict'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { mysqlAuthoring } from '../packages/database-kit/src/mysql/authoring.ts'
import { oracleAuthoring } from '../packages/database-kit/src/oracle/authoring.ts'
import { postgresProduct } from '../packages/driver-postgres/src/manifest.ts'
import {
  formatIdentifierInput, formatKnownIdentifier, parseQualifiedIdentifier,
} from '../packages/data-center/src/shared/sql-identifiers.ts'
import { toInsert } from '../packages/data-center/src/client/workbench/copy-format.ts'
import { suggestInsertTable } from '../packages/data-center/src/client/workbench/insert-target.ts'

const postgresAuthoring = postgresProduct.authoring

const column = (name: string): ColumnMetadata => ({
  name, ordinal: 0, nativeType: 'VARCHAR2', logicalType: 'text', nullable: true,
  editable: false, generated: false, identity: false,
})

test('minimal identifier quoting follows each dialect folding rule and preserves explicit quotes', () => {
  assert.equal(formatKnownIdentifier('ID', oracleAuthoring), 'ID')
  assert.equal(formatKnownIdentifier('ORDER', oracleAuthoring), '"ORDER"')
  assert.equal(formatKnownIdentifier('lower', oracleAuthoring), '"lower"')
  assert.equal(formatKnownIdentifier('MixedCase', oracleAuthoring), '"MixedCase"')
  assert.equal(formatKnownIdentifier('V$SESSION', oracleAuthoring), 'V$SESSION')
  assert.equal(formatIdentifierInput('gaps.t_order', oracleAuthoring), 'gaps.t_order', 'unquoted lower-case input keeps Oracle folding semantics')
  assert.equal(formatIdentifierInput('gaps.order', oracleAuthoring), 'gaps."order"', 'a reserved word is quoted even when typed unquoted')
  assert.equal(formatIdentifierInput('"Mixed"."Order.Table"', oracleAuthoring), '"Mixed"."Order.Table"', 'explicit quotes protect case and embedded dots')

  assert.equal(formatKnownIdentifier('id', postgresAuthoring), 'id')
  assert.equal(formatKnownIdentifier('UserId', postgresAuthoring), '"UserId"')
  assert.equal(formatIdentifierInput('public.users', postgresAuthoring), 'public.users')

  assert.equal(formatKnownIdentifier('ID', mysqlAuthoring), 'ID')
  assert.equal(formatIdentifierInput('shop.users', mysqlAuthoring), 'shop.users')
  assert.equal(formatIdentifierInput('`shop`.`order`', mysqlAuthoring), '`shop`.`order`')

  assert.deepEqual(parseQualifiedIdentifier('"a""b"."c.d"', '"'), {
    ok: true, parts: [{ value: 'a"b', quoted: true }, { value: 'c.d', quoted: true }],
  })
  for (const invalid of ['', 'app..items', '.items', 'app.', '"unterminated']) {
    assert.equal(formatIdentifierInput(invalid, oracleAuthoring), undefined, invalid)
  }
})

test('INSERT copy emits readable Oracle SQL for ordinary names and quotes only exceptional ones', () => {
  const row: CellValue[] = [{ kind: 'int64', value: '7' }, { kind: 'text', value: "O'Reilly" }, { kind: 'null' }]
  assert.equal(
    toInsert([{ name: 'ID' }, { name: 'NAME' }, { name: 'ORDER' }], row, 'gaps.users', oracleAuthoring),
    'INSERT INTO gaps.users (ID, NAME, "ORDER") VALUES\n  (7, \'O\'\'Reilly\', NULL);\n',
  )
})

test('single-table plain projections suggest their real table name', () => {
  assert.equal(
    suggestInsertTable('SELECT * FROM gaps.t_order WHERE status = \'A\'', oracleAuthoring, [column('ID'), column('STATUS')]),
    'gaps.t_order',
  )
  assert.equal(
    suggestInsertTable('select u.ID, u.NAME from GAPS.T_USER u', oracleAuthoring, [column('ID'), column('NAME')]),
    'GAPS.T_USER',
    'an alias changes the qualifier in the query, not the INSERT target',
  )
  assert.equal(
    suggestInsertTable('SELECT * FROM "Mixed"."Order.Table"', oracleAuthoring, [column('ID')]),
    '"Mixed"."Order.Table"',
  )
  assert.equal(
    suggestInsertTable('SELECT "UserId" FROM public.users', postgresAuthoring, [column('UserId')]),
    'public.users',
  )
})

test('joins, expressions, aliases, set operations, CTEs, subqueries and table functions stay manual', () => {
  const cases: readonly [string, readonly ColumnMetadata[]][] = [
    ['SELECT u.ID FROM users u JOIN orders o ON o.user_id = u.id', [column('ID')]],
    ['SELECT COUNT(*) AS total FROM users', [column('TOTAL')]],
    ['SELECT id AS code FROM users', [column('CODE')]],
    ['SELECT id FROM users UNION SELECT id FROM archive_users', [column('ID')]],
    ['WITH recent AS (SELECT * FROM users) SELECT * FROM recent', [column('ID')]],
    ['SELECT * FROM (SELECT * FROM users) u', [column('ID')]],
    ['SELECT * FROM generate_series(1, 10)', [column('value')]],
    ['SELECT * FROM users WHERE EXISTS (SELECT 1 FROM audit_log)', [column('ID')]],
    ['SELECT * FROM users, regions', [column('ID')]],
  ]
  for (const [sql, columns] of cases) assert.equal(suggestInsertTable(sql, oracleAuthoring, columns), undefined, sql)
  assert.equal(suggestInsertTable('SELECT * FROM users', undefined, [column('ID')]), undefined)
  assert.equal(suggestInsertTable('SELECT * FROM users', oracleAuthoring, []), undefined)
})
