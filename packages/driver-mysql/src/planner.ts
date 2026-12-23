/**
 * MySQL / OceanBase-MySQL plan parsing. The product-specific JSON shapes stay in this DriverPack;
 * core and the workbench only consume `PlanOutcome.tree`. Unrecognised shapes leave `tree` absent
 * and keep the server text raw, never an error.
 */
import type { JsonValue, PlanOutcome, PlanSummary, PlanTree } from '@dsh-data-center/driver-sdk/wire'
import { numberish, planNormalizer } from '@dsh-data-center/driver-sdk/runtime'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** MySQL EXPLAIN FORMAT=JSON: block objects nest and a table leaf is identified by `table`. */
export function normalizeMysqlPlan(parsed: unknown): PlanTree | undefined {
  const plan = planNormalizer()

  // OceanBase-MySQL answers with a flat operator array: one node per operator, NAME is its object.
  if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((entry) => isRecord(entry) && entry.OPERATOR !== undefined)) {
    for (const entry of parsed as Record<string, unknown>[]) {
      if (plan.isFull()) break
      const table = typeof entry.NAME === 'string' && entry.NAME !== '' ? entry.NAME : undefined
      const estimatedRows = numberish(entry['EST.ROWS'])
      if (!plan.addNode({ depth: 0, operation: String(entry.OPERATOR), ...(table === undefined ? {} : { table }), ...(estimatedRows === undefined ? {} : { estimatedRows }) })) break
      if (table !== undefined) plan.addTable({ name: table, ...(estimatedRows === undefined ? {} : { estimatedRows }) })
    }
    return plan.tree()
  }

  const BLOCKS = new Set([
    'query_block', 'ordering_operation', 'grouping_operation', 'duplicates_removal', 'materialized_from_subquery',
    'union_result', 'table_scan', 'index_scan', 'sort_operation', 'windowing', 'derived', 'subquery', 'cache',
  ])
  const visit = (value: unknown, nodesDepth: number, name: string): void => {
    if (plan.isFull()) return
    if (Array.isArray(value)) { for (const item of value) visit(item, nodesDepth, name); return }
    if (!isRecord(value)) return
    const isBlock = !('table_name' in value) && (value.select_id !== undefined || isRecord(value.cost_info))
    const leaf = isBlock ? undefined : isRecord(value.table) ? value.table : typeof value.table_name === 'string' ? value : undefined
    if (leaf !== undefined) {
      const tableName = typeof leaf.table_name === 'string' ? leaf.table_name : ''
      const access = typeof leaf.access_type === 'string' ? leaf.access_type : undefined
      const key = typeof leaf.key === 'string' && leaf.key !== '' ? leaf.key : access
      const estimatedRows = numberish(leaf.rows_examined_per_scan)
      plan.addNode({
        depth: nodesDepth, operation: access ?? 'unknown', ...(tableName === '' ? {} : { table: tableName }),
        ...(key === undefined ? {} : { index: key }), ...(estimatedRows === undefined ? {} : { estimatedRows }),
      })
      if (tableName !== '') plan.addTable({ name: tableName, ...(key === undefined ? {} : { index: key }), ...(estimatedRows === undefined ? {} : { estimatedRows }) })
      return
    }
    const costInfo = isRecord(value.cost_info) ? value.cost_info : undefined
    const cost = costInfo === undefined ? undefined : numberish(costInfo.query_cost)
    const blocks = Object.keys(value).filter((key) => BLOCKS.has(key) || key === 'table' || key === 'nested_loop')
    if (blocks.length === 0) return
    if (name !== 'nested_loop') plan.addNode({ depth: nodesDepth, operation: name, ...(cost === undefined ? {} : { cost }) })
    const childDepth = name === 'nested_loop' ? nodesDepth : nodesDepth + 1
    for (const key of blocks) visit(value[key], childDepth, key)
  }
  if (isRecord(parsed) && isRecord(parsed.query_block)) visit(parsed.query_block, 0, 'query_block')
  else visit(parsed, 0, 'query_block')
  return plan.tree()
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
