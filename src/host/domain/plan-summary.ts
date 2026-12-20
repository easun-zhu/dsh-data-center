/**
 * The compact tree `db_explain` hands the model next to the server's own plan text (design §10):
 * node type, table, access path, estimated rows and cost, in plan order, depth-first. Pure and
 * fault tolerant — an unexpected shape yields what could be read, never an error.
 */
import type { PlanNode, PlanTable, PlanSummary } from '../../shared/index.ts'

const MAX_NODES = 60
const MAX_TABLES = 30

/** MySQL EXPLAIN FORMAT=JSON: one `query_block` whose blocks (`nested_loop`, `*_operation`, `table`) nest. */
const MYSQL_BLOCKS = new Set([
  'query_block', 'nested_loop', 'ordering_operation', 'grouping_operation', 'duplicates_removal', 'materialized_from_subquery',
  'union_result', 'table_scan', 'index_scan', 'sort_operation', 'windowing', 'derived', 'subquery', 'cache',
])

function numberish(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * MySQL EXPLAIN FORMAT=JSON: one `query_block` whose blocks (`ordering_operation`, `nested_loop`, …)
 * nest; a leaf is `{ table: { table_name, access_type, key, rows_examined_per_scan, … } }`. Every block
 * object is one node named by its parent's key (the root is the query block) carrying its own cost and
 * adding a depth level; `nested_loop` is only the list of its children and adds no node.
 */
function summarizeMysql(value: unknown, nodes: PlanNode[], tables: Map<string, PlanTable>, depth: number, name: string): void {
  if (nodes.length >= MAX_NODES) return
  if (Array.isArray(value)) {
    for (const item of value) summarizeMysql(item, nodes, tables, depth, name)
    return
  }
  if (!isObject(value)) return
  // A block object carries a select id or a query cost even when it also has a `table` leaf inside;
  // an object naming a table is always that leaf (it may carry its own per-table cost_info).
  const isBlock = !('table_name' in value) && (value.select_id !== undefined || isObject(value.cost_info))
  const leaf = isBlock ? undefined : isObject(value.table) ? value.table : typeof value.table_name === 'string' ? value : undefined
  if (leaf !== undefined) {
    const tableName = String(leaf.table_name)
    const index = typeof leaf.key === 'string' && leaf.key !== '' ? leaf.key
      : typeof leaf.access_type === 'string' ? leaf.access_type : undefined
    const rows = numberish(leaf.rows_examined_per_scan)
    nodes.push({
      depth, operation: String(leaf.access_type ?? 'unknown'), table: tableName,
      ...(index === undefined ? {} : { index }), ...(rows === undefined ? {} : { rows }),
    })
    if (!tables.has(tableName) && tables.size < MAX_TABLES) {
      tables.set(tableName, { name: tableName, ...(rows === undefined ? {} : { rows }), ...(index === undefined ? {} : { index }) })
    }
    return
  }
  const cost = isObject(value.cost_info) ? numberish(value.cost_info.query_cost) : undefined
  const blocks = Object.keys(value).filter((key) => MYSQL_BLOCKS.has(key) || key === 'table')
  if (blocks.length === 0) return
  if (name !== 'nested_loop') nodes.push({ depth, operation: name, ...(cost === undefined ? {} : { cost }) })
  // Children of a nested_loop entry stay on its level: the list itself is no node.
  const childDepth = name === 'nested_loop' ? depth : depth + 1
  for (const key of blocks) summarizeMysql(value[key], nodes, tables, childDepth, key)
}

/** PostgreSQL EXPLAIN (FORMAT JSON): an array of `{ Plan: { "Node Type", "Relation Name", "Plans": [...] } }`. */
function summarizePostgres(value: unknown, nodes: PlanNode[], tables: Map<string, PlanTable>, depth: number): void {
  if (nodes.length >= MAX_NODES) return
  if (Array.isArray(value)) {
    for (const item of value) summarizePostgres(item, nodes, tables, depth)
    return
  }
  if (!isObject(value)) return
  const plan = isObject(value.Plan) ? value.Plan : value
  if (typeof plan['Node Type'] !== 'string') {
    for (const child of Object.values(plan)) if (isObject(child) || Array.isArray(child)) summarizePostgres(child, nodes, tables, depth)
    return
  }
  const table = typeof plan['Relation Name'] === 'string' ? plan['Relation Name'] as string : undefined
  const index = typeof plan['Index Name'] === 'string' ? plan['Index Name'] as string : undefined
  const rows = numberish(plan['Plan Rows'])
  const cost = numberish(plan['Total Cost'])
  nodes.push({
    depth,
    operation: plan['Node Type'],
    ...(table === undefined ? {} : { table }),
    ...(index === undefined ? {} : { index }),
    ...(rows === undefined ? {} : { rows }),
    ...(cost === undefined ? {} : { cost: Math.round(cost * 100) / 100 }),
  })
  if (table !== undefined && !tables.has(table) && tables.size < MAX_TABLES) {
    tables.set(table, { name: table, ...(rows === undefined ? {} : { rows }), ...(index === undefined ? {} : { index }) })
  }
  const children = plan.Plans
  if (Array.isArray(children)) summarizePostgres(children, nodes, tables, depth + 1)
}

/**
 * OceanBase's `EXPLAIN FORMAT=JSON` (MySQL mode, 4.4) answers a flat array of operators — `{ ID, OPERATOR,
 * NAME, "EST.ROWS", "EST.TIME(us)" }` — one node each, in plan order; `NAME` is the table (or the
 * index) the operator works on.
 */
function summarizeOceanbase(parsed: unknown, nodes: PlanNode[], tables: Map<string, PlanTable>): boolean {
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((entry) => isObject(entry) && entry.OPERATOR !== undefined)) return false
  for (const entry of parsed as Record<string, unknown>[]) {
    if (nodes.length >= MAX_NODES) break
    const table = typeof entry.NAME === 'string' && entry.NAME !== '' ? entry.NAME : undefined
    nodes.push({ depth: 0, operation: String(entry.OPERATOR), ...(table === undefined ? {} : { table }), rows: numberish(entry['EST.ROWS']) })
    if (table !== undefined && !tables.has(table) && tables.size < MAX_TABLES) tables.set(table, { name: table, rows: numberish(entry['EST.ROWS']) })
  }
  return true
}

/** Builds the summary from the server's JSON plan; `undefined` when the text is not parseable JSON (other engines: nodes only). */
export function summarizePlan(engine: string, plan: string): PlanSummary | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(plan)
  } catch {
    return undefined
  }
  const nodes: PlanNode[] = []
  const tables = new Map<string, PlanTable>()
  if (engine === 'postgres') summarizePostgres(parsed, nodes, tables, 0)
  else if (summarizeOceanbase(parsed, nodes, tables)) void 0
  else summarizeMysql(isObject(parsed) && isObject(parsed.query_block) ? parsed.query_block : parsed, nodes, tables, 0, 'query_block')
  if (nodes.length === 0) return undefined
  return Object.freeze({ nodes: Object.freeze(nodes.map((node) => Object.freeze(node))), tables: Object.freeze([...tables.values()].map((table) => Object.freeze(table))) })
}
