import test from 'node:test'
import assert from 'node:assert/strict'
import type { ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { mysqlAuthoring } from '../packages/database-kit/src/mysql/authoring.ts'
import { oracleAuthoring } from '../packages/database-kit/src/oracle/authoring.ts'
import { mapResultProjection, parseResultEditSelect } from '../packages/data-center/src/host/application/result-edit-parser.ts'
import { postgresProduct } from '../packages/driver-postgres/src/manifest.ts'

const column = (name: string): ColumnMetadata => ({
  name, ordinal: 1, nativeType: 'TEXT', logicalType: 'text', nullable: false, editable: true, generated: false, identity: false,
})

test('result edit parser accepts only a plain single-table projection and keeps direct column mappings', () => {
  const star = parseResultEditSelect('SELECT * FROM "Mixed"."Order.Table" WHERE status = 1 ORDER BY id LIMIT 20', postgresProduct.authoring)
  assert.deepEqual({ schema: star?.schema, table: star?.table, projections: star?.projections }, {
    schema: 'Mixed', table: 'Order.Table', projections: [{ star: true }],
  })

  const direct = parseResultEditSelect('select u.ID, u.NAME as label from GAPS.T_USER u where u.ACTIVE = 1 order by u.ID', oracleAuthoring)
  assert.deepEqual(direct?.projections, [
    { qualifier: 'u', column: 'ID' },
    { qualifier: 'u', column: 'NAME', alias: 'label' },
  ])
  assert.deepEqual(mapResultProjection(direct!, [column('ID'), column('NAME')], ['ID', 'label']), [
    { resultIndex: 0, resultName: 'ID', columnName: 'ID' },
    { resultIndex: 1, resultName: 'label', columnName: 'NAME' },
  ])
  assert.deepEqual(mapResultProjection(star!, [column('ID'), column('STATUS')], ['ID', 'STATUS']), [
    { resultIndex: 0, resultName: 'ID', columnName: 'ID' },
    { resultIndex: 1, resultName: 'STATUS', columnName: 'STATUS' },
  ])
})

test('result edit parser leaves joins, expressions, grouping, set operations, subqueries and wrong aliases read-only', () => {
  const rejected = [
    'SELECT u.id FROM users u JOIN orders o ON o.user_id = u.id',
    'SELECT u.id, o.id FROM users u, orders o',
    'SELECT COUNT(*) AS n FROM users',
    'SELECT upper(name) AS name FROM users',
    'SELECT DISTINCT id FROM users',
    'SELECT id FROM users GROUP BY id',
    'SELECT id FROM users UNION SELECT id FROM archive',
    'SELECT id FROM users WHERE EXISTS (SELECT 1 FROM orders)',
    'WITH x AS (SELECT id FROM users) SELECT id FROM x',
    'SELECT u.id FROM users u WHERE EXISTS (SELECT 1 FROM other o)',
    'SELECT u.id FROM users x',
    'SELECT id FROM users FOR UPDATE',
  ]
  for (const sql of rejected) assert.equal(parseResultEditSelect(sql, postgresProduct.authoring), undefined, sql)
  assert.equal(parseResultEditSelect('SELECT * FROM users', postgresProduct.authoring)?.projections.length, 1)
  assert.equal(parseResultEditSelect('SELECT * FROM users /*!50000 JOIN other */', mysqlAuthoring), undefined)
})

test('projection mapping rejects computed/renamed columns that do not match the actual result metadata', () => {
  const parsed = parseResultEditSelect('SELECT ID, NAME AS label FROM USERS', oracleAuthoring)!
  const described = [column('ID'), column('NAME')]
  assert.equal(mapResultProjection(parsed, described, ['ID', 'NAME']), undefined, 'alias must match the result label')
  assert.equal(mapResultProjection(parsed, described, ['ID', 'label'])?.length, 2)
  assert.equal(mapResultProjection(parseResultEditSelect('SELECT ID, ID FROM USERS', oracleAuthoring)!, described, ['ID', 'ID']), undefined)
  assert.equal(mapResultProjection(parseResultEditSelect('SELECT ID, NAME AS ID FROM USERS', oracleAuthoring)!, described, ['ID', 'ID']), undefined,
    'duplicate result labels are ambiguous even when they map to different physical columns')
})
