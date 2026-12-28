import test from 'node:test'
import assert from 'node:assert/strict'
import type { ObjectInfo, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { oracleAuthoring } from '@dsh-data-center/database-kit/oracle'
import { mysqlAuthoring } from '@dsh-data-center/database-kit/mysql-knowledge'
import { lexTokens } from '../packages/data-center/src/client/workbench/sql.ts'
import {
  hasSqlCompletionObject, isSqlKeywordIdentifier, matchSqlNamespace, resolveSqlObject, sqlIdentifierAt,
  sqlObjectLookups, sqlObjectOf, type SqlIdentifier,
} from '../packages/data-center/src/client/workbench/sql-navigation.ts'

function identifierAt(sql: string, profile: SqlAuthoringProfile, needle: string, part = 0): SqlIdentifier {
  let from = -1
  for (let count = 0; count <= part; count += 1) from = sql.indexOf(needle, from + 1)
  assert.ok(from >= 0, `${needle} occurs in ${sql}`)
  const identifier = sqlIdentifierAt(sql, profile, from + Math.floor(needle.length / 2))
  assert.ok(identifier !== undefined, `an identifier exists at ${needle}`)
  return identifier
}

const object = (name: string, kind: ObjectInfo['kind'], schema = 'APP'): ObjectInfo => ({ name, kind, schema })

test('SQL object navigation decodes plain, schema-qualified, quoted and bracketed identifiers at the pointer', () => {
  const oracleSql = 'SELECT u.id FROM APP.ORDERS u JOIN "Mixed"."Order""Items" mi ON mi.id = u.id'
  assert.deepEqual(identifierAt(oracleSql, oracleAuthoring, 'ORDERS').parts, [
    { value: 'APP', quoted: false }, { value: 'ORDERS', quoted: false },
  ])
  assert.deepEqual(identifierAt(oracleSql, oracleAuthoring, 'Order""Items').parts, [
    { value: 'Mixed', quoted: true }, { value: 'Order"Items', quoted: true },
  ])
  assert.deepEqual(identifierAt('select * from app . orders', oracleAuthoring, 'orders').parts.map((part) => part.value), ['app', 'orders'])
  assert.deepEqual(identifierAt('select * from `销售`.`订单`', mysqlAuthoring, '订单').parts, [
    { value: '销售', quoted: true }, { value: '订单', quoted: true },
  ])

  const sqlServer: SqlAuthoringProfile = { ...oracleAuthoring, identifierQuote: '[' }
  const bracketed = 'SELECT * FROM [dbo].[Order]]Items]'
  assert.deepEqual(identifierAt(bracketed, sqlServer, 'Order]]Items').parts, [
    { value: 'dbo', quoted: true }, { value: 'Order]Items', quoted: true },
  ])
  assert.deepEqual(lexTokens(bracketed, sqlServer).filter((token) => token.kind === 'identifier').map((token) => token.text), ['[dbo]', '[Order]]Items]'])
})

test('SQL object navigation ignores strings, comments and non-identifier punctuation', () => {
  const sql = "SELECT 'APP.ORDERS' AS text /* ORDERS */ FROM APP.ORDERS"
  assert.equal(sqlIdentifierAt(sql, oracleAuthoring, sql.indexOf('APP.ORDERS') + 3), undefined)
  assert.equal(sqlIdentifierAt(sql, oracleAuthoring, sql.indexOf('ORDERS */') + 2), undefined)
  assert.equal(sqlIdentifierAt(sql, oracleAuthoring, sql.indexOf('FROM') - 1), undefined, 'whitespace between tokens is not an identifier')
  assert.equal(sqlIdentifierAt(sql, oracleAuthoring, -1), undefined)
  const keyword = identifierAt(sql, oracleAuthoring, 'FROM')
  assert.equal(isSqlKeywordIdentifier(keyword, oracleAuthoring), true)
  assert.equal(isSqlKeywordIdentifier(identifierAt('SELECT "FROM" FROM t', oracleAuthoring, '"FROM"'), oracleAuthoring), false)
})

test('SQL object candidates cover schema.table, table.column and three-part references in priority order', () => {
  const id = (sql: string): SqlIdentifier => identifierAt(sql, oracleAuthoring, 'ORDERS')
  assert.deepEqual(sqlObjectLookups(id('select * from ORDERS'), 'HR').map((lookup) => [lookup.schema, lookup.name.value]), [['HR', 'ORDERS']])
  assert.deepEqual(sqlObjectLookups(id('select * from APP.ORDERS'), 'HR').map((lookup) => [lookup.schema, lookup.name.value]), [
    ['APP', 'ORDERS'], ['HR', 'APP'],
  ])
  assert.deepEqual(sqlObjectLookups(id('select * from APP.ORDERS.TOTAL'), 'HR').map((lookup) => [lookup.schema, lookup.name.value]), [
    ['ORDERS', 'TOTAL'], ['APP', 'ORDERS'], ['HR', 'APP'],
  ])
  assert.deepEqual(sqlObjectLookups(id('select ORDERS.TOTAL from ORDERS'), 'HR').map((lookup) => [lookup.schema, lookup.name.value]), [
    ['ORDERS', 'TOTAL'], ['HR', 'ORDERS'],
  ])
})

test('SQL object resolution canonicalises unquoted namespaces and prefers relations over other kinds', async () => {
  const order = object('ORDERS', 'table')
  const quoted = object('Order"Items', 'view', 'Mixed')
  const routine = object('RUN_JOB', 'procedure')
  const namespaces = ['PUBLIC', 'APP', 'Mixed']
  const objects: Readonly<Record<string, readonly ObjectInfo[]>> = {
    APP: [object('ORDERS', 'synonym'), order, object('ORDERS', 'view')],
    PUBLIC: [object('USERS', 'table')],
    Mixed: [quoted],
  }
  const load = async (lookup: ReturnType<typeof sqlObjectLookups>[number]) => {
    const namespace = matchSqlNamespace(namespaces, lookup)
    return namespace === undefined ? undefined : { namespace, objects: objects[namespace] ?? [] }
  }

  assert.deepEqual(await resolveSqlObject(identifierAt('select * from app.orders', oracleAuthoring, 'orders'), 'PUBLIC', load), {
    namespace: 'APP', object: order,
  }, 'unquoted app canonicalises to APP and the table beats the view/synonym with the same name')
  assert.deepEqual(await resolveSqlObject(identifierAt('select * from ORDERS.TOTAL', oracleAuthoring, 'ORDERS'), 'APP', load), {
    namespace: 'APP', object: order,
  }, 'the qualifier of a column resolves to its table when no schema.column object exists')
  assert.deepEqual(await resolveSqlObject(identifierAt('select * from "Mixed"."Order""Items"', oracleAuthoring, 'Order""Items'), 'PUBLIC', load), {
    namespace: 'Mixed', object: quoted,
  })
  assert.equal(await resolveSqlObject(identifierAt('select * from "mixed"."Order""Items"', oracleAuthoring, 'Order""Items'), 'PUBLIC', load), undefined,
    'a quoted namespace stays case-sensitive')
  assert.equal(await resolveSqlObject(identifierAt('select * from APP.RUN_JOB', oracleAuthoring, 'RUN_JOB'), 'PUBLIC', load), undefined,
    'routine names are not table-structure targets')
  assert.deepEqual(sqlObjectOf([routine], { value: 'RUN_JOB', quoted: false }), undefined)
})

test('completion-backed hover knows only objects in the loaded default namespace', () => {
  const namespace = { Orders: ['id', 'total'], users: ['id'] }
  assert.equal(hasSqlCompletionObject(identifierAt('select * from orders', oracleAuthoring, 'orders'), 'PUBLIC', namespace), true)
  assert.equal(hasSqlCompletionObject(identifierAt('select * from public.ORDERS', oracleAuthoring, 'ORDERS'), 'PUBLIC', namespace), true)
  assert.equal(hasSqlCompletionObject(identifierAt('select orders.total from orders', oracleAuthoring, 'orders'), 'PUBLIC', namespace), true)
  assert.equal(hasSqlCompletionObject(identifierAt('select * from other.orders', oracleAuthoring, 'orders'), 'PUBLIC', namespace), false)
  assert.equal(hasSqlCompletionObject(identifierAt('select * from missing', oracleAuthoring, 'missing'), 'PUBLIC', namespace), false)
})
