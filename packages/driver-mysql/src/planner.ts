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

/**
 * EXPLAIN ANALYZE (tree format, MySQL 8.0.18+): one iterator per line, four spaces of indentation per
 * level, `-> <operation>` followed by the optimizer's `(cost=A[..B] rows=N)` and the runtime statistics
 * `(actual time=T1..T2 rows=N loops=L)`, or `(never executed)` for an iterator that was never started.
 * The shapes below were read from MySQL 8.4.13 (times may be scientific notation such as `717e-6`,
 * rows may be a per-loop average such as `0.945`); a trailing group of an unknown shape stays part of
 * the operation text and is never an error.
 */
const ACTUAL_GROUP = /\(actual time=(\S+?)\.\.(\S+?) rows=(\S+) loops=(\d+)\)\s*$/
const NEVER_GROUP = /\(never executed\)\s*$/
/**
 * A statistic group: two spaces separate the first one from the operation, one space separates the
 * groups from each other. The separator is matched (not captured) so the operation keeps its own text.
 */
const STAT_GROUP = /(?:\s{2}|\)\s)(\([^()]*\))\s*$/
const COST_STAT = /^cost=(\S+?)(?:\.\.(\S+?))? rows=(\S+)$/
/** The access paths that name a table; `<temporary>` is not one and joins / sorts / aggregates name none. */
const ACCESS = /^(?:Table scan|(?:Covering |Single-row covering |Single-row )?Index (?:range scan|skip scan|lookup|subquery lookup|scan)|Full text index lookup) on (?!<temporary>)(\S+?)(?: using ([^\s(]+))?(?:\s|$)/i

export function normalizeMysqlAnalyzePlan(text: string): PlanTree | undefined {
  const plan = planNormalizer()
  for (const rawLine of text.split('\n')) {
    if (plan.isFull()) break
    const line = rawLine.trimEnd()
    const trimmed = line.trimStart()
    if (!trimmed.startsWith('-> ')) continue
    const depth = Math.floor((line.length - trimmed.length) / 4)
    let operation = trimmed.slice(3).trimEnd()
    let actualRows: number | undefined
    let actualTimeMs: number | undefined
    let estimatedRows: number | undefined
    let cost: number | undefined
    const actual = ACTUAL_GROUP.exec(operation)
    const hasStatistics = actual !== null || NEVER_GROUP.test(operation)
    if (actual !== null) {
      operation = operation.slice(0, actual.index).trimEnd()
      actualTimeMs = numberish(actual[2])
      actualRows = numberish(actual[3])
    } else if (hasStatistics) {
      operation = operation.slice(0, operation.length - '(never executed)'.length).trimEnd()
      actualRows = 0
    }
    // Only a statistics line carries groups: the operation's own parentheses follow a single space.
    while (hasStatistics) {
      const group = STAT_GROUP.exec(operation)
      if (group === null) break
      operation = operation.slice(0, operation.length - group[1]!.length).trimEnd()
      const estimate = COST_STAT.exec(group[1]!.slice(1, -1))
      if (estimate !== null) {
        // `cost=A..B`: A is the cost to the first row, B the cost to all rows; the total is the comparable one.
        cost = numberish(estimate[2] ?? estimate[1])
        estimatedRows = numberish(estimate[3])
      }
      // Any other group (a newer server's extra statistic) is dropped, never an error.
    }
    if (operation === '') continue
    const access = ACCESS.exec(operation)
    const table = access === null || access[1] === '' ? undefined : access[1]
    const index = access === null ? undefined : access[2]
    if (!plan.addNode({
      depth, operation,
      ...(table === undefined ? {} : { table }), ...(index === undefined ? {} : { index }),
      ...(estimatedRows === undefined ? {} : { estimatedRows }), ...(actualRows === undefined ? {} : { actualRows }),
      ...(cost === undefined ? {} : { cost }), ...(actualTimeMs === undefined ? {} : { actualTimeMs }),
    })) break
    if (table !== undefined) {
      plan.addTable({ name: table, ...(index === undefined ? {} : { index }), ...(estimatedRows === undefined ? {} : { estimatedRows }), ...(actualRows === undefined ? {} : { actualRows }) })
    }
  }
  return plan.tree()
}

/** One line about the root iterator: what the optimizer expected and what really ran. */
function analyzeSummary(tree: PlanTree | undefined): PlanSummary | undefined {
  const root = tree?.nodes[0]
  if (root === undefined) return undefined
  return {
    ...(root.cost === undefined ? {} : { totalCost: root.cost }),
    ...(root.estimatedRows === undefined ? {} : { estimatedRows: root.estimatedRows }),
    ...(root.actualRows === undefined ? {} : { actualRows: root.actualRows }),
    ...(root.actualTimeMs === undefined ? {} : { actualTimeMs: root.actualTimeMs }),
    text: 'Actual plan: the statement really ran (EXPLAIN ANALYZE); rows and time are measured, cost and estimated rows are optimizer estimates.',
  }
}

export function planOutcomeFromAnalyzeText(text: string): PlanOutcome {
  const tree = normalizeMysqlAnalyzePlan(text)
  const summary = analyzeSummary(tree)
  return { format: 'text', text, ...(tree === undefined ? {} : { tree }), ...(summary === undefined ? {} : { summary }) }
}

/* -------------------------------------------------------------------------- */
/* Traditional tabular output                                                */
/* -------------------------------------------------------------------------- */

type PlanRow = Record<string, unknown>

function cellText(value: unknown): string {
  if (value === null || value === undefined) return 'NULL'
  return Buffer.isBuffer(value) ? value.toString('utf8') : typeof value === 'object' ? JSON.stringify(value) : String(value)
}

/**
 * The traditional EXPLAIN table as column-aligned text (the `mysql` client's layout): the header, a rule
 * of dashes the width of every column, then one line per row. `rows` are object rows; `columns` their order.
 */
export function formatPlanTable(rows: readonly PlanRow[], columns: readonly string[]): string {
  const cells = rows.map((row) => columns.map((column) => cellText(row[column])))
  const widths = columns.map((column, index) => Math.max(column.length, ...cells.map((row) => (row[index] ?? '').length)))
  const line = (values: readonly string[]): string => values.map((value, index) => (value ?? '').padEnd(widths[index] ?? 0)).join('  ').trimEnd()
  return [line(columns), widths.map((width) => '-'.repeat(width)).join('  '), ...cells.map((row) => line(row))].join('\n')
}

/**
 * A tree from the traditional EXPLAIN table: one node per row, `operation` = the access type (`type`),
 * `table` / `index` / `estimatedRows` from the columns of the same names; rows of a subquery, derived table
 * or union (`id` other than the first row's) sit one level below the primary block.
 */
export function planOutcomeFromLegacyTable(rows: readonly PlanRow[], columns: readonly string[]): PlanOutcome {
  const text = formatPlanTable(rows, columns)
  if (rows.length === 0) return { format: 'text', text }
  const plan = planNormalizer()
  const primaryId = rows[0]?.id
  for (const row of rows) {
    const table = typeof row.table === 'string' && row.table !== '' && !row.table.startsWith('<') ? row.table : undefined
    const key = typeof row.key === 'string' && row.key !== '' ? row.key : undefined
    const estimatedRows = numberish(row.rows)
    const depth = row.id === primaryId ? 0 : 1
    if (!plan.addNode({
      depth, operation: cellText(row.type), ...(table === undefined ? {} : { table }),
      ...(key === undefined ? {} : { index: key }), ...(estimatedRows === undefined ? {} : { estimatedRows }),
    })) break
    if (table !== undefined) plan.addTable({ name: table, ...(key === undefined ? {} : { index: key }), ...(estimatedRows === undefined ? {} : { estimatedRows }) })
  }
  return { format: 'text', text, ...(plan.tree() === undefined ? {} : { tree: plan.tree() }) }
}

/**
 * OceanBase's `EXPLAIN` / `EXPLAIN ANALYZE` answer: a dashed table whose rows are `|ID|OPERATOR|NAME|EST. ROWS|COST|TIME|`,
 * the operator indented two spaces per tree level, followed by `Outputs & filters:` prose. Recognised by the
 * header line; anything else stays text. `TIME` (analyze) is in ms or µs.
 */
const OB_TABLE_ROW = /^\|(.+)\|\s*$/
const OB_TIME = /^\s*(\d+(?:\.\d+)?)\s*(ms|µs|us|s)?\s*$/i

export function normalizeObPlanTable(text: string): { readonly tree: PlanTree; readonly analyze: boolean } | undefined {
  const lines = text.split('\n').map((line) => line.trimEnd())
  const headerIndex = lines.findIndex((line) => OB_TABLE_ROW.test(line) && /\bOPERATOR\b/.test(line) && /\bNAME\b/.test(line))
  if (headerIndex < 0) return undefined
  const header = lines[headerIndex]!.split('|').map((cell) => cell.trim()).filter((cell) => cell !== '')
  const at = (name: string): number => header.findIndex((cell) => cell.toUpperCase().replace(/\s+/g, ' ') === name)
  const operatorAt = at('OPERATOR')
  const nameAt = at('NAME')
  const estAt = at('EST. ROWS')
  const timeAt = at('TIME')
  const actualAt = at('ACTUAL ROWS')
  if (operatorAt < 0) return undefined
  const analyze = timeAt >= 0 || actualAt >= 0
  const plan = planNormalizer()
  for (const line of lines.slice(headerIndex + 1)) {
    const match = OB_TABLE_ROW.exec(line)
    if (match === null) break
    const cells = match[1]!.split('|').map((cell) => cell.trim())
    if (cells.every((cell) => cell === '' || /^-+$/.test(cell))) continue
    const operator = cells[operatorAt] ?? ''
    if (operator === '') continue
    const rawOperator = match[1]!.split('|')[operatorAt] ?? ''
    const depth = Math.floor((rawOperator.length - rawOperator.trimStart().length) / 2)
    const table = nameAt >= 0 && cells[nameAt] !== '' ? cells[nameAt] : undefined
    const estimatedRows = estAt >= 0 ? numberish(cells[estAt]) : undefined
    const actualRows = actualAt >= 0 ? numberish(cells[actualAt]) : undefined
    const time = timeAt >= 0 ? OB_TIME.exec(cells[timeAt] ?? '') : null
    const amount = time === null ? undefined : Number(time[1])
    const unit = time?.[2]?.toLowerCase()
    const actualTimeMs = amount === undefined ? undefined : unit === 'µs' || unit === 'us' ? Math.round(amount / 1000 * 1e6) / 1e6 : unit === 's' ? amount * 1000 : amount
    if (!plan.addNode({
      depth, operation: operator, ...(table === undefined ? {} : { table }),
      ...(estimatedRows === undefined ? {} : { estimatedRows }), ...(actualRows === undefined ? {} : { actualRows }),
      ...(actualTimeMs === undefined ? {} : { actualTimeMs }),
    })) break
    if (table !== undefined) plan.addTable({ name: table, ...(estimatedRows === undefined ? {} : { estimatedRows }), ...(actualRows === undefined ? {} : { actualRows }) })
  }
  const tree = plan.tree()
  return tree === undefined ? undefined : { tree, analyze }
}

/** `EXPLAIN ANALYZE` text from either product: MySQL's iterator tree or OceanBase's dashed table. */
export function analyzeOutcome(text: string): PlanOutcome {
  const ob = normalizeObPlanTable(text)
  if (ob !== undefined) {
    const root = ob.tree.nodes[0]
    return {
      format: 'text', text, tree: ob.tree,
      ...(root === undefined ? {} : { summary: analyzeSummary(ob.tree) }),
    }
  }
  return planOutcomeFromAnalyzeText(text)
}
