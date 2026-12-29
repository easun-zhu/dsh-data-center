import test from 'node:test'
import assert from 'node:assert/strict'
import type { ColumnMetadata, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import {
  parseProjectionHints, parseSqlTables, resolveRowComments,
} from '../packages/data-center/src/client/workbench/row-comments.ts'

const oracle = {
  editorLanguageId: 'oracle', identifierQuote: '"', stringQuote: "'", stringEscape: 'standard', supportsDollarQuote: false,
  lineComments: ['--'], blockComments: [{ start: '/*', end: '*/', nested: false }],
} as unknown as SqlAuthoringProfile

const column = (name: string, comment?: string, ordinal = 0): ColumnMetadata => ({
  name, ordinal, nativeType: 'VARCHAR2', logicalType: 'text', nullable: true, editable: false, generated: false, identity: false,
  ...(comment === undefined ? {} : { comment }),
})

test('SQL table extraction follows FROM / JOIN, comma joins and subqueries without mistaking EXTRACT for a table', () => {
  const refs = parseSqlTables(
    'select extract(year from created_at) as y, u.id from gaps.users u, regions r join orders o on o.user_id = u.id where r.id = u.region_id',
    oracle,
  )
  assert.deepEqual(refs.map((table) => [table.schema, table.name, table.alias]), [
    ['gaps', 'users', 'u'],
    [undefined, 'regions', 'r'],
    [undefined, 'orders', 'o'],
  ])
  const nested = parseSqlTables('select * from (select * from inner_table) x join outer_table o on o.id = x.id', oracle)
  assert.deepEqual(nested.map((table) => table.name), ['inner_table', 'outer_table'])
  const correlated = parseSqlTables('select * from users where exists (select 1 from audit_log where audit_log.user_id = users.id)', oracle)
  assert.deepEqual(correlated.map((table) => table.name), ['users'], 'a correlated subquery does not become a result source')
})

test('projection hints map qualified columns, aliases and star selectors', () => {
  assert.deepEqual(parseProjectionHints('select u.id, name, count(*) as c from users u', oracle), {
    items: [{ qualifier: 'u', column: 'id' }, { column: 'name' }, {}],
    hasStar: false,
  })
  assert.deepEqual(parseProjectionHints('select distinct id no from users', oracle), {
    items: [{ column: 'id' }],
    hasStar: false,
  })
  assert.deepEqual(parseProjectionHints('select u.* from users u', oracle), {
    items: [{ star: true, qualifier: 'u' }],
    hasStar: true,
  })
})

test('row comments resolve from the catalog using SQL qualifiers and result aliases', async () => {
  const tables: Record<string, readonly ColumnMetadata[]> = {
    users: [column('ID', '用户编号', 0), column('NAME', '用户名', 1), column('STATUS', '状态', 2)],
    orders: [column('ID', '订单编号', 0), column('USER_ID', '下单用户', 1), column('TOTAL', '金额', 2)],
  }
  const comments = await resolveRowComments({
    columns: [column('ID'), column('USER_ID'), column('ALIASED')],
    statementSql: 'select u.id, o.user_id, u.name as aliased from users u join orders o on o.user_id = u.id',
    profile: oracle,
    loadTable: async (ref) => tables[ref.name.toLowerCase()],
  })
  assert.deepEqual(comments, { 0: '用户编号', 1: '下单用户', 2: '用户名' })
})

test('ambiguous unqualified columns stay blank while qualified joins resolve', async () => {
  const tables: Record<string, readonly ColumnMetadata[]> = {
    users: [column('ID', '用户编号'), column('NAME', '用户名')],
    orders: [column('ID', '订单编号'), column('USER_ID', '下单用户')],
  }
  const ambiguous = await resolveRowComments({
    columns: [column('ID')],
    statementSql: 'select id from users u join orders o on o.user_id = u.id',
    profile: oracle,
    loadTable: async (ref) => tables[ref.name.toLowerCase()],
  })
  assert.deepEqual(ambiguous, {})
  const qualified = await resolveRowComments({
    columns: [column('ID')],
    statementSql: 'select u.id from users u join orders o on o.user_id = u.id',
    profile: oracle,
    loadTable: async (ref) => tables[ref.name.toLowerCase()],
  })
  assert.deepEqual(qualified, { 0: '用户编号' })
})

test('star projection resolves mixed joins and ignores duplicate columns from WHERE subqueries', async () => {
  const tables: Record<string, readonly ColumnMetadata[]> = {
    users: [column('ID', '用户编号', 0), column('NAME', '用户名', 1)],
    orders: [column('ID', '订单编号', 0), column('TOTAL', '金额', 1)],
    audit_log: [column('ID', '审计编号', 0), column('USER_ID', '用户', 1)],
  }
  const joined = await resolveRowComments({
    columns: [column('ID'), column('NAME'), column('TOTAL')],
    statementSql: 'select u.*, o.total from users u join orders o on o.id = u.id',
    profile: oracle,
    loadTable: async (ref) => tables[ref.name.toLowerCase()],
  })
  assert.deepEqual(joined, { 0: '用户编号', 1: '用户名', 2: '金额' })
  const correlated = await resolveRowComments({
    columns: [column('ID'), column('NAME')],
    statementSql: 'select * from users where exists (select 1 from audit_log where audit_log.user_id = users.id)',
    profile: oracle,
    loadTable: async (ref) => tables[ref.name.toLowerCase()],
  })
  assert.deepEqual(correlated, { 0: '用户编号', 1: '用户名' })
})

test('driver source coordinates resolve comments without SQL parsing and tolerate case differences', async () => {
  const users = [column('ID', '用户编号'), column('STATUS', '状态')]
  const fromSource = await resolveRowComments({
    columns: [{ ...column('DISPLAY_STATUS'), source: { namespace: 'GAPS', table: 'USERS', column: 'STATUS' } }],
    loadTable: async () => users,
  })
  assert.deepEqual(fromSource, { 0: '状态' })
  const fromSql = await resolveRowComments({
    columns: [column('id'), column('status')],
    statementSql: 'select id, status from users',
    profile: oracle,
    loadTable: async () => users,
  })
  assert.deepEqual(fromSql, { 0: '用户编号', 1: '状态' })
  const existing = await resolveRowComments({
    columns: [column('ID', '已有备注')],
    statementSql: 'select id from users',
    profile: oracle,
    loadTable: async () => users,
  })
  assert.deepEqual(existing, {}, 'a comment already on the result metadata needs no catalog lookup')
})
