import test from 'node:test'
import assert from 'node:assert/strict'
import { planOutcomeFromAnalyzeText, planOutcomeFromText, normalizeMysqlAnalyzePlan, normalizeMysqlPlan } from '../packages/driver-mysql/src/planner.ts'
import { normalizePostgresPlan } from '../packages/driver-postgres/src/planner.ts'
import { hasRuntimeStatistics, normalizeOraclePlan, planTimeMs } from '../packages/driver-oracle/src/planner.ts'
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

test('MySQL EXPLAIN ANALYZE tree text carries measured rows and time, estimates, cost, tables and indexes', () => {
  // Verbatim shape observed on MySQL 8.4.13: four-space indentation, a cost range, scientific-notation
  // times, a per-loop row average and a single-row lookup named by its index.
  const join = planOutcomeFromAnalyzeText([
    '-> Aggregate: count(0)  (cost=110 rows=1) (actual time=0.154..0.154 rows=1 loops=1)',
    '    -> Nested loop inner join  (cost=90.2 rows=200) (actual time=0.0393..0.141 rows=189 loops=1)',
    '        -> Filter: (j2.b is not null)  (cost=20.2 rows=200) (actual time=0.026..0.0626 rows=200 loops=1)',
    '            -> Covering index scan on j2 using b  (cost=20.2 rows=200) (actual time=0.019..0.0407 rows=200 loops=1)',
    '        -> Single-row covering index lookup on j1 using PRIMARY (a=j2.b)  (cost=0.251 rows=1) (actual time=180e-6..211e-6 rows=0.945 loops=200)',
  ].join('\n'))
  assert.equal(join.format, 'text')
  assert.deepEqual(join.tree?.nodes.map((node) => [node.depth, node.operation, node.table ?? '', node.index ?? '', node.cost, node.estimatedRows, node.actualRows, node.actualTimeMs]), [
    [0, 'Aggregate: count(0)', '', '', 110, 1, 1, 0.154],
    [1, 'Nested loop inner join', '', '', 90.2, 200, 189, 0.141],
    [2, 'Filter: (j2.b is not null)', '', '', 20.2, 200, 200, 0.0626],
    [3, 'Covering index scan on j2 using b', 'j2', 'b', 20.2, 200, 200, 0.0407],
    [2, 'Single-row covering index lookup on j1 using PRIMARY (a=j2.b)', 'j1', 'PRIMARY', 0.251, 1, 0.945, 0.000211],
  ])
  assert.deepEqual(join.tree?.tables, [
    { name: 'j2', index: 'b', estimatedRows: 200, actualRows: 200 },
    { name: 'j1', index: 'PRIMARY', estimatedRows: 1, actualRows: 0.945 },
  ])
  assert.deepEqual(join.summary, { totalCost: 110, estimatedRows: 1, actualRows: 1, actualTimeMs: 0.154, text: join.summary?.text })
  assert.match(join.summary?.text ?? '', /really ran/)

  // A subquery line carries no statistics at all and keeps its own parenthesised role in the operation.
  const subquery = planOutcomeFromAnalyzeText([
    '-> Filter: (t.a < (select #2))  (cost=40.1 rows=199) (actual time=0.013..0.0553 rows=199 loops=1)',
    '    -> Index range scan on t using PRIMARY over (a < 200)  (cost=40.1 rows=199) (actual time=0.0125..0.0376 rows=199 loops=1)',
    '    -> Select #2 (subquery in condition; run only once)',
    '        -> Aggregate: max(t.a)  (cost=40.2 rows=1) (actual time=0.0572..0.0573 rows=1 loops=1)',
  ].join('\n'))
  assert.deepEqual(subquery.tree?.nodes.map((node) => [node.depth, node.operation, node.table ?? '', node.index ?? '', node.cost, node.actualRows]), [
    [0, 'Filter: (t.a < (select #2))', '', '', 40.1, 199],
    [1, 'Index range scan on t using PRIMARY over (a < 200)', 't', 'PRIMARY', 40.1, 199],
    [1, 'Select #2 (subquery in condition; run only once)', '', '', undefined, undefined],
    [2, 'Aggregate: max(t.a)', '', '', 40.2, 1],
  ])

  // Nodes without estimates, a cost range (the second number is the total), a never-started iterator
  // and an unknown trailing statistic group.
  const shapes = normalizeMysqlAnalyzePlan([
    '-> Rows fetched before execution  (cost=0..0 rows=1) (actual time=717e-6..775e-6 rows=1 loops=1)',
    '-> Sort: `COUNT(*)`  (actual time=0.0618..0.0627 rows=17 loops=1)',
    '-> Zero rows (no matching row in const table)  (cost=0..0 rows=0) (actual time=192e-6..192e-6 rows=0 loops=1)',
    '-> Table scan on <temporary>  (cost=2.5 rows=0) (actual time=0.01..0.01 rows=0 loops=1)',
    '-> Limit: 10 row(s)  (cost=0.35 rows=10) (buffers: 3) (actual time=0.1..0.2 rows=10 loops=1)',
    '    -> Filter: (t.a > 1)  (cost=0.25 rows=1) (never executed)',
  ].join('\n'))
  assert.deepEqual(shapes?.nodes.map((node) => [node.operation, node.table ?? '', node.cost, node.estimatedRows, node.actualRows, node.actualTimeMs]), [
    ['Rows fetched before execution', '', 0, 1, 1, 0.000775],
    ['Sort: `COUNT(*)`', '', undefined, undefined, 17, 0.0627],
    ['Zero rows (no matching row in const table)', '', 0, 0, 0, 0.000192],
    ['Table scan on <temporary>', '', 2.5, 0, 0, 0.01],
    ['Limit: 10 row(s)', '', 0.35, 10, 10, 0.2],
    ['Filter: (t.a > 1)', '', 0.25, 1, 0, undefined],
  ])
  assert.equal(planOutcomeFromAnalyzeText('nothing to read').tree, undefined)
  assert.equal(planOutcomeFromAnalyzeText('nothing to read').summary, undefined)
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
  assert.equal(hasRuntimeStatistics(text), false)
})

test('Oracle actual plan (ALLSTATS LAST +COST from DBMS_XPLAN.DISPLAY_CURSOR) carries E-Rows, A-Rows, A-Time and Cost per node', () => {
  // Verbatim shape observed on Oracle Database 23ai Free; the asterisk marks a Predicate Information step.
  const text = [
    'SQL_ID  bnnnyf03tb12t, child number 0',
    '-------------------------------------',
    "SELECT /* probe2 */ id, name FROM dc_probe2 WHERE name = 'name1500'",
    '',
    'Plan hash value: 2985978011',
    '',
    '--------------------------------------------------------------------------------------------------------------',
    '| Id  | Operation                           | Name         | Starts | E-Rows | Cost (%CPU)| A-Rows |   A-Time   | Buffers |',
    '--------------------------------------------------------------------------------------------------------------',
    '|   0 | SELECT STATEMENT                    |              |      1 |        |     3   (0)|      1 |00:00:00.01 |       3 |',
    '|   1 |  TABLE ACCESS BY INDEX ROWID BATCHED| DC_PROBE2    |      1 |      1 |     3   (0)|      1 |00:00:00.01 |       3 |',
    '|*  2 |   INDEX RANGE SCAN                  | DC_PROBE2_IX |      1 |      1 |     1   (0)|      1 |00:00:00.01 |       2 |',
    '--------------------------------------------------------------------------------------------------------------',
    '',
    'Predicate Information (identified by operation id):',
    '---------------------------------------------------',
    '',
    '   2 - access("NAME"=\'name1500\')',
    '',
    'Note',
    '-----',
    '   - dynamic statistics used: dynamic sampling (level=2)',
  ].join('\n')
  const tree = normalizeOraclePlan(text)
  assert.deepEqual(tree?.nodes.map((node) => [node.depth, node.operation, node.table ?? '', node.index ?? '', node.estimatedRows, node.actualRows, node.actualTimeMs, node.cost]), [
    [0, 'SELECT STATEMENT', '', '', undefined, 1, 10, 3],
    [1, 'TABLE ACCESS BY INDEX ROWID BATCHED', 'DC_PROBE2', '', 1, 1, 10, 3],
    [2, 'INDEX RANGE SCAN', '', 'DC_PROBE2_IX', 1, 1, 10, 1],
  ])
  assert.deepEqual(tree?.tables, [{ name: 'DC_PROBE2', estimatedRows: 1, actualRows: 1 }])
  assert.equal(hasRuntimeStatistics(text), true)
  assert.equal(planTimeMs('00:01:02.25'), 62250)
  assert.equal(planTimeMs('12us'), 0.012)
  assert.equal(planTimeMs('1.5ms'), 1.5)
  assert.equal(planTimeMs('n/a'), undefined)
})
