/**
 * MySQL / OceanBase-MySQL plan parsing. The product-specific JSON shapes stay in this DriverPack;
 * core and the workbench only consume `PlanOutcome.tree`. Unrecognised shapes leave `tree` absent
 * and keep the server text raw, never an error.
 */
import type { JsonValue, PlanNode, PlanOutcome, PlanSummary, PlanTable, PlanTree } from '@dsh-data-center/driver-sdk/wire'

const MAX_NODES = 60
const MAX_TABLES = 30

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function numberish(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/** MySQL EXPLAIN FORMAT=JSON: block objects nest and a table leaf is identified by `table`. */
export function normalizeMysqlPlan(parsed: unknown): PlanTree | undefined {
  const nodes: PlanNode[] = []
  const tables: PlanTable[] = []
  const seen = new Set<string>()

  // OceanBase-MySQL answers with a flat operator array: one node per operator, NAME is its object.
  if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((entry) => isRecord(entry) && entry.OPERATOR !== undefined)) {
    for (const entry of parsed as Record<string, unknown>[]) {
      if (nodes.length >= MAX_NODES) break
      const table = typeof entry.NAME === 'string' && entry.NAME !== '' ? entry.NAME : undefined
      const estimatedRows = numberish(entry['EST.ROWS'])
      nodes.push({ depth: 0, operation: String(entry.OPERATOR), ...(table === undefined ? {} : { table }), ...(estimatedRows === undefined ? {} : { estimatedRows }) })
      if (table !== undefined && !seen.has(table) && tables.length < MAX_TABLES) {
        seen.add(table)
        tables.push({ name: table, ...(estimatedRows === undefined ? {} : { estimatedRows }) })
      }
    }
    return nodes.length === 0 ? undefined : { nodes, tables }
  }

  const BLOCKS = new Set([
    'query_block', 'ordering_operation', 'grouping_operation', 'duplicates_removal', 'materialized_from_subquery',
    'union_result', 'table_scan', 'index_scan', 'sort_operation', 'windowing', 'derived', 'subquery', 'cache',
  ])
  const visit = (value: unknown, nodesDepth: number, name: string): void => {
    if (nodes.length >= MAX_NODES) return
    if (Array.isArray(value)) { for (const item of value) visit(item, nodesDepth, name); return }
    if (!isRecord(value)) return
    const isBlock = !('table_name' in value) && (value.select_id !== undefined || isRecord(value.cost_info))
    const leaf = isBlock ? undefined : isRecord(value.table) ? value.table : typeof value.table_name === 'string' ? value : undefined
    if (leaf !== undefined) {
      const tableName = typeof leaf.table_name === 'string' ? leaf.table_name : ''
      const access = typeof leaf.access_type === 'string' ? leaf.access_type : undefined
      const key = typeof leaf.key === 'string' && leaf.key !== '' ? leaf.key : access
      const estimatedRows = numberish(leaf.rows_examined_per_scan)
      nodes.push({
        depth: nodesDepth, operation: access ?? 'unknown', ...(tableName === '' ? {} : { table: tableName }),
        ...(key === undefined ? {} : { index: key }), ...(estimatedRows === undefined ? {} : { estimatedRows }),
      })
      if (tableName !== '' && !seen.has(tableName) && tables.length < MAX_TABLES) {
        seen.add(tableName)
        tables.push({ name: tableName, ...(key === undefined ? {} : { index: key }), ...(estimatedRows === undefined ? {} : { estimatedRows }) })
      }
      return
    }
    const costInfo = isRecord(value.cost_info) ? value.cost_info : undefined
    const cost = costInfo === undefined ? undefined : numberish(costInfo.query_cost)
    const blocks = Object.keys(value).filter((key) => BLOCKS.has(key) || key === 'table' || key === 'nested_loop')
    if (blocks.length === 0) return
    if (name !== 'nested_loop') nodes.push({ depth: nodesDepth, operation: name, ...(cost === undefined ? {} : { cost }) })
    const childDepth = name === 'nested_loop' ? nodesDepth : nodesDepth + 1
    for (const key of blocks) visit(value[key], childDepth, key)
  }
  if (isRecord(parsed) && isRecord(parsed.query_block)) visit(parsed.query_block, 0, 'query_block')
  else visit(parsed, 0, 'query_block')
  return nodes.length === 0 ? undefined : { nodes, tables }
}

export function planSummaryFromJson(raw: JsonValue): PlanSummary | undefined {
  const root = isRecord(raw) ? raw : undefined
  const queryBlock = root === undefined ? undefined : isRecord(root.query_block) ? root.query_block : undefined
  const costInfo = queryBlock === undefined ? undefined : isRecord(queryBlock.cost_info) ? queryBlock.cost_info : undefined
  if (costInfo === undefined) return undefined
  const cost = numberish(costInfo.query_cost)
  if (cost === undefined) return undefined
  return { totalCost: cost, text: `Estimated query cost: ${cost}` }
}

export function planOutcomeFromText(text: string): PlanOutcome {
  const trimmed = text.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const raw = JSON.parse(trimmed) as JsonValue
      const summary = planSummaryFromJson(raw)
      const tree = normalizeMysqlPlan(raw)
      return {
        format: 'json', text, raw,
        ...(summary === undefined ? {} : { summary }),
        ...(tree === undefined ? {} : { tree }),
      }
    } catch { /* plain text that happens to start with JSON punctuation */ }
  }
  return { format: 'text', text }
}
