import test from 'node:test'
import assert from 'node:assert/strict'
import { planOutcomeFromText, normalizeMysqlPlan } from '../packages/driver-mysql/src/planner.ts'
import { normalizePostgresPlan } from '../packages/driver-postgres/src/planner.ts'
import { normalizeOraclePlan } from '../packages/driver-oracle/src/catalog.ts'
import { explainResultSchema } from '../packages/data-center/src/shared/schemas.ts'

test('MySQL JSON normalizes nested blocks and table leaves, OceanBase flattens its operator array', () => {
  const raw = JSON.stringify({
    query_block: {
      select_id: 1, cost_info: { query_cost: '2.75' },
      ordering_operation: {
        cost_info: { query_cost: '3.00' }, nested_loop: [
          { table: { table_name: 'customers', access_type: 'ALL', rows_examined_per_scan: 100 } },
          { table: { table_name: 'orders', access_type: 'ref', key: 'fk_customer', rows_examined_per_scan: 12 } },
        ],
      },
    },
  })
  const outcome = planOutcomeFromText(raw)
  assert.deepEqual(outcome.tree?.nodes.map((node) => [node.depth, node.operation, node.table ?? '', node.index ?? '']), [
    [0, 'query_block', '', ''], [1, 'ordering_operation', '', ''],
    [2, 'ALL', 'customers', 'ALL'], [2, 'ref', 'orders', 'fk_customer'],
  ])
  assert.equal(outcome.tree?.nodes[1]?.cost, 3)
  assert.deepEqual(outcome.tree?.tables, [
    { name: 'customers', index: 'ALL', estimatedRows: 100 },
    { name: 'orders', index: 'fk_customer', estimatedRows: 12 },
  ])
  const validated = explainResultSchema.parse({
    ...outcome, analyze: false, generationId: 'g_test',
    scope: { connectionId: 'c1', connectionRevision: 1, driverId: 'fake', productId: 'fake', driverVersion: '1', namespace: ['main'], access: 'read-write' },
  }) as { tree?: { nodes: { operation: string }[] } }
  assert.equal(validated.tree?.nodes[3]?.operation, 'ref')

  const oceanbase = normalizeMysqlPlan([
    { ID: 0, OPERATOR: 'TABLE GET', NAME: 'orders', 'EST.ROWS': 1, 'EST.TIME(us)': 5 },
    { ID: 1, OPERATOR: 'TABLE SCAN', NAME: 'customers', 'EST.ROWS': 1200, 'EST.TIME(us)': 120 },
  ])
  assert.deepEqual(oceanbase?.nodes, [
    { depth: 0, operation: 'TABLE GET', table: 'orders', estimatedRows: 1 },
    { depth: 0, operation: 'TABLE SCAN', table: 'customers', estimatedRows: 1200 },
  ])
  assert.deepEqual(oceanbase?.tables.map((table) => `${table.name}:${table.estimatedRows}`), ['orders:1', 'customers:1200'])
  assert.equal(planOutcomeFromText('not json').tree, undefined)
  assert.equal(planOutcomeFromText('{}').tree, undefined)
})

test('PostgreSQL JSON keeps operator hierarchy, estimated/actual rows, cost and time on the normalized tree', () => {
  const tree = normalizePostgresPlan([{
    Plan: {
      'Node Type': 'Nested Loop', 'Total Cost': 12.3456, 'Plan Rows': 3, 'Actual Rows': 2, 'Actual Total Time': 0.125, Plans: [
        { 'Node Type': 'Seq Scan', 'Relation Name': 'customers', 'Total Cost': 2.5, 'Plan Rows': 100, 'Actual Rows': 10 },
        { 'Node Type': 'Index Scan', 'Relation Name': 'orders', 'Index Name': 'orders_customer_idx', 'Total Cost': 0.5, 'Plan Rows': 4, 'Actual Rows': 1 },
      ],
    },
  }])
  assert.deepEqual(tree?.nodes.map((node) => [node.depth, node.operation, node.table ?? '', node.index ?? '', node.cost, node.estimatedRows, node.actualRows]), [
    [0, 'Nested Loop', '', '', 12.35, 3, 2],
    [1, 'Seq Scan', 'customers', '', 2.5, 100, 10],
    [1, 'Index Scan', 'orders', 'orders_customer_idx', 0.5, 4, 1],
  ])
  assert.deepEqual(tree?.tables, [
    { name: 'customers', estimatedRows: 100, actualRows: 10 },
    { name: 'orders', index: 'orders_customer_idx', estimatedRows: 4, actualRows: 1 },
  ])
  assert.equal(normalizePostgresPlan({}), undefined)
})

test('Oracle text output is normalized when a BASIC row/cost table is present and otherwise falls back', () => {
  const text = [
    'Plan hash value: 123',
    '',
    '------------------------------------------------------------------------------------------',
    '| Id  | Operation                   | Name              | Rows  | Cost (%CPU) | Time     |',
    '------------------------------------------------------------------------------------------',
    '|   0 | SELECT STATEMENT            |                   |     1 |     3 (0)   | 00:00:01 |',
    '|   1 |  TABLE ACCESS BY INDEX ROWID| EMPLOYEES         |     1 |     2 (0)   | 00:00:01 |',
    '|*  2 |   INDEX UNIQUE SCAN         | EMP_EMP_ID_PK     |     1 |     1 (0)   | 00:00:01 |',
    '------------------------------------------------------------------------------------------',
    'Predicate Information (identified by operation id):',
    '   2 - access("EMPLOYEE_ID"=1)',
  ].join('\n')
  const tree = normalizeOraclePlan(text)
  assert.deepEqual(tree?.nodes.map((node) => [node.depth, node.operation, node.table ?? '', node.index ?? '', node.estimatedRows, node.cost]), [
    [0, 'SELECT STATEMENT', '', '', 1, 3],
    [1, 'TABLE ACCESS BY INDEX ROWID', 'EMPLOYEES', '', 1, 2],
    [2, 'INDEX UNIQUE SCAN', '', 'EMP_EMP_ID_PK', 1, 1],
  ])
  assert.deepEqual(tree?.tables, [{ name: 'EMPLOYEES', estimatedRows: 1 }])
  assert.equal(normalizeOraclePlan('no tabular plan here'), undefined)
})
