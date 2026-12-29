/**
 * Oracle-family plans. Native Oracle estimated plans use `EXPLAIN PLAN` + `DBMS_XPLAN.DISPLAY` read
 * back through our own STATEMENT_ID and cleaned up. OceanBase Oracle instead returns its formatted
 * `Query Plan` directly from `EXPLAIN <statement>`, without requiring `PLAN_TABLE`, and uses the
 * same profile table to select that strategy. Oracle has no `EXPLAIN ANALYZE` statement, so an
 * actual plan executes the statement itself behind a server-side row limit and reads runtime
 * statistics back through `DBMS_XPLAN.DISPLAY_CURSOR`: native Oracle runs the statement with the
 * `GATHER_PLAN_STATISTICS` hint and selects the cursor by `V$SESSION.PREV_SQL_ID`, while OceanBase
 * Oracle reads the session's last executed plan through its own `DISPLAY_CURSOR()` table function.
 * Only the server text is interpreted here; core and the workbench consume `PlanOutcome.tree`.
 * `FOR UPDATE` reads are refused by the Host's gate before they get here; the driver itself
 * explains them like any other read.
 */
import type { PlanOutcome, PlanSummary, PlanTree } from '@dsh-data-center/driver-sdk/wire'
import type { ExplainOptions, PlannerFacet } from '@dsh-data-center/driver-sdk/runtime'
import { isDriverError, planNormalizer } from '@dsh-data-center/driver-sdk/runtime'
import { classifyOracleError, fault, featureFault } from './errors.ts'
import { rowValue, type OracleQuery } from './catalog.ts'
import { performanceViewName, type OracleProfile } from './profile.ts'

/**
 * Row budget for the real execution behind an actual plan. The statement is a read the Host already
 * classified as safe, but an unbounded `SELECT *` must not be buffered whole: the wrapper's FETCH FIRST
 * stops the server after this many rows, and runtime statistics then describe exactly those rows,
 * which the summary says out loud.
 */
export const ACTUAL_PLAN_ROW_CAP = 1000
const ACTUAL_FORMAT = 'ALLSTATS LAST +COST'
const HINT = 'GATHER_PLAN_STATISTICS'
/*
 * Native Oracle's `EXPLAIN PLAN`, `SYS.DBMS_XPLAN.DISPLAY` and these reads intentionally share the
 * unqualified PLAN_TABLE name: Oracle resolves its public synonym to the SYS-owned session global
 * temporary table, while a user-created local PLAN_TABLE (the shape OceanBase documents) is used
 * consistently by all three statements. The SYS-owned packages are qualified explicitly; native
 * Oracle reaches `v$*` through public synonyms over SYS.V_$* views, while OceanBase Oracle needs
 * explicit `sys.` qualification because a bare name follows CURRENT_SCHEMA.
 */
/**
 * OceanBase Oracle's `DBMS_XPLAN.DISPLAY_CURSOR()` reads the session's last executed plan when all
 * arguments default. Oracle's signature (sql_id, child_number, format) is a different contract.
 */
const OB_DISPLAY_ACTUAL_SQL = 'SELECT * FROM TABLE(sys.DBMS_XPLAN.DISPLAY_CURSOR())'
const DISPLAY_SQL = `SELECT t.plan_table_output AS p FROM TABLE(sys.DBMS_XPLAN.DISPLAY_CURSOR(:1, :2, '${ACTUAL_FORMAT}')) t`
/** `DBMS_XPLAN` prints only `object_name`; the plan tables also know the owner. */
const PLAN_TABLE_OWNERS_SQL = 'SELECT DISTINCT object_owner, object_name FROM plan_table WHERE statement_id = :1 AND object_name IS NOT NULL'

/**
 * The native Oracle cursor this session executed last. V$SESSION.PREV_SQL_ID is reliable once the
 * statement ran to its natural end (the row-limit wrapper guarantees that); matching V$SQL by text
 * is not, because SQL_TEXT turns line breaks into spaces.
 */
function prevCursorSql(profile: OracleProfile | undefined): string {
  return `SELECT prev_sql_id AS sql_id, prev_child_number AS child_number FROM ${performanceViewName(profile, 'v$session')} WHERE audsid = SYS_CONTEXT('USERENV', 'SESSIONID')`
}

/** Native Oracle's owner check over V$SQL_PLAN; OceanBase does not expose that view reliably. */
function cursorPlanOwnersSql(profile: OracleProfile | undefined): string {
  return `SELECT DISTINCT object_owner, object_name FROM ${performanceViewName(profile, 'v$sql_plan')} WHERE sql_id = :1 AND child_number = :2 AND object_name IS NOT NULL`
}

function planNumber(cell: string | undefined): number | undefined {
  if (cell === undefined) return undefined
  const match = /[-+]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)/.exec(cell)
  if (match === null) return undefined
  const value = Number(match[0].replaceAll(',', ''))
  return Number.isFinite(value) ? value : undefined
}

/** `00:00:00.01` (DBMS_XPLAN A-Time) or `12us` / `1.5ms` / `2s` → milliseconds. */
export function planTimeMs(cell: string | undefined): number | undefined {
  if (cell === undefined) return undefined
  const clock = /^(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/.exec(cell.trim())
  if (clock !== null) {
    const ms = (Number(clock[1]) * 3600 + Number(clock[2]) * 60 + Number(clock[3])) * 1000 + Math.round(Number(`0.${clock[4] ?? '0'}`) * 1000)
    return Number.isFinite(ms) ? ms : undefined
  }
  const unit = /^(\d+(?:\.\d+)?)\s*(us|ms|s)$/.exec(cell.trim())
  if (unit === null) return undefined
  const value = Number(unit[1]) * (unit[2] === 'us' ? 0.001 : unit[2] === 's' ? 1000 : 1)
  return Number.isFinite(value) ? Math.round(value * 1000) / 1000 : undefined
}

function planHeader(text: string): string | undefined {
  return text.split(/\r?\n/).find((line) => line.includes('|') && /\|\s*Id\s*\|/.test(line) && /\bOperation\b/.test(line))
}

/**
 * `BASIC +ROWS +COST` and `ALLSTATS LAST +COST` tables are both a tree via indentation. Normalize only
 * the facts that are present (E-Rows / A-Rows / A-Time / Cost); a Predicate Information section, notes
 * or an unfamiliar table simply yield no extra nodes.
 */
export function normalizeOraclePlan(text: string): PlanTree | undefined {
  const lines = text.split(/\r?\n/)
  const headerLine = planHeader(text)
  if (headerLine === undefined) return undefined
  const header = headerLine.split('|').map((cell) => cell.trim())
  const idAt = header.findIndex((cell) => cell === 'Id')
  const operationAt = header.findIndex((cell) => cell === 'Operation')
  const nameAt = header.findIndex((cell) => cell === 'Name')
  const rowsAt = header.findIndex((cell) => cell === 'Rows' || cell === 'E-Rows')
  const costAt = header.findIndex((cell) => cell.startsWith('Cost'))
  const actualAt = header.findIndex((cell) => cell === 'A-Rows')
  const timeAt = header.findIndex((cell) => cell === 'A-Time')
  if (idAt < 0 || operationAt < 0) return undefined
  const plan = planNormalizer()
  for (const line of lines) {
    if (plan.isFull()) break
    const trimmed = line.trim()
    if (!trimmed.startsWith('|')) continue
    const cells = trimmed.split('|').map((cell) => cell.trimEnd())
    const id = (cells[idAt] ?? '').replaceAll('*', '').trim()
    if (!/^\d+$/.test(id)) continue
    const rawOperation = cells[operationAt] ?? ''
    const operation = rawOperation.trim()
    if (operation === '') continue
    const leading = rawOperation.length - rawOperation.trimStart().length
    const depth = Math.max(0, leading - 1)
    const name = nameAt >= 0 ? (cells[nameAt] ?? '').trim() : ''
    const upper = operation.toUpperCase()
    const isTable = name !== '' && (upper.includes('TABLE ACCESS') || upper.startsWith('TABLE'))
    const isIndex = name !== '' && !isTable && upper.includes('INDEX')
    const table = isTable ? name : undefined
    const index = isIndex ? name : undefined
    const estimatedRows = rowsAt >= 0 ? planNumber(cells[rowsAt]) : undefined
    const actualRows = actualAt >= 0 ? planNumber(cells[actualAt]) : undefined
    const actualTimeMs = timeAt >= 0 ? planTimeMs(cells[timeAt]) : undefined
    const cost = costAt >= 0 ? planNumber(cells[costAt]) : undefined
    plan.addNode({
      depth, operation,
      ...(table === undefined ? {} : { table }), ...(index === undefined ? {} : { index }),
      ...(estimatedRows === undefined ? {} : { estimatedRows }), ...(actualRows === undefined ? {} : { actualRows }), ...(actualTimeMs === undefined ? {} : { actualTimeMs }), ...(cost === undefined ? {} : { cost }),
    })
    if (table !== undefined) plan.addTable({ name: table, ...(estimatedRows === undefined ? {} : { estimatedRows }), ...(actualRows === undefined ? {} : { actualRows }), ...(index === undefined ? {} : { index }) })
  }
  return plan.tree()
}

/** True when the plan table carries runtime statistics (an A-Rows column), i.e. the statement really ran. */
export function hasRuntimeStatistics(text: string): boolean {
  const headerLine = planHeader(text)
  return headerLine !== undefined && headerLine.split('|').map((cell) => cell.trim()).includes('A-Rows')
}

/**
 * `DBMS_XPLAN` names plan objects by `object_name` only. When two objects in one plan share a name
 * across schemas (`DC.T` and `HR.T`), the normalized tree cannot tell them apart, so the plan is
 * refused by name instead of pointing the workbench at the wrong table.
 */
export function ambiguousPlanObjects(rows: readonly Record<string, unknown>[]): string[] {
  const owners = new Map<string, Set<string>>()
  for (const row of rows) {
    const name = rowValue(row, 'OBJECT_NAME')
    const owner = rowValue(row, 'OBJECT_OWNER')
    if (name === null || name === undefined || owner === null || owner === undefined) continue
    const set = owners.get(String(name)) ?? new Set<string>()
    set.add(String(owner).toUpperCase())
    owners.set(String(name), set)
  }
  return [...owners].filter(([, set]) => set.size > 1).map(([name]) => name)
}

async function refuseAmbiguousObjects(query: OracleQuery, sql: string, binds: readonly unknown[], signal: AbortSignal, tolerant: boolean): Promise<void> {
  let rows: Record<string, unknown>[]
  try {
    rows = await query(sql, binds, signal)
  } catch (error) {
    // The owner check is a refinement: a tenant that cannot read V$SQL_PLAN still gets its plan text.
    const kind = classifyOracleError(error).kind
    if (!tolerant || (kind !== 'permission' && kind !== 'not-found')) throw error
    return
  }
  const names = ambiguousPlanObjects(rows)
  if (names.length === 0) return
  throw fault('data', 'DC-PLAN-AMBIGUOUS', `The plan names objects that cannot be told apart from their bare names (${names.join(', ')}); DBMS_XPLAN prints no owner.`, false,
    { hint: 'Two schemas in this statement own an object with the same name; the plan tree would point at the wrong one.' })
}

/** One line about the root (Id 0) step: what the optimizer expected and, for an actual plan, what happened. */
function summaryOf(tree: PlanTree | undefined, analyze: boolean, actualPlan: 'oracle' | 'oceanbase' = 'oracle'): PlanSummary | undefined {
  const root = tree?.nodes[0]
  if (root === undefined) return undefined
  return {
    ...(root.cost === undefined ? {} : { totalCost: root.cost }),
    ...(root.estimatedRows === undefined ? {} : { estimatedRows: root.estimatedRows }),
    ...(root.actualRows === undefined ? {} : { actualRows: root.actualRows }),
    ...(root.actualTimeMs === undefined ? {} : { actualTimeMs: root.actualTimeMs }),
    text: analyze
      ? actualPlan === 'oceanbase'
        ? `Actual plan: the statement ran behind FETCH FIRST ${ACTUAL_PLAN_ROW_CAP} ROWS ONLY; REAL.ROWS and REAL.TIME describe those rows.`
        : `Actual plan: the statement ran with the ${HINT} hint behind FETCH FIRST ${ACTUAL_PLAN_ROW_CAP} ROWS ONLY; A-Rows and A-Time describe those rows.`
      : 'Estimated plan: rows and cost are optimizer estimates; nothing was executed.',
  }
}

/**
 * Pull the plan text out of the rows OceanBase Oracle returns for `EXPLAIN`. JDBC drivers commonly
 * expose a single `Query Plan` column containing one line per row, while some versions return the
 * whole formatted plan in one cell; both shapes join to the same text.
 */
function oceanBasePlanText(rows: readonly Record<string, unknown>[]): string {
  const lines: string[] = []
  for (const row of rows) {
    const entries = Object.entries(row).filter(([, value]) => value !== null && value !== undefined)
    const selected = entries.find(([name]) => /^(?:query\s*plan|plan|explain|column_value)$/i.test(name.trim())) ?? entries[0]
    if (selected === undefined) continue
    const value = selected[1]
    const text = typeof value === 'string' ? value : String(value)
    if (text !== '') lines.push(text.replace(/\r\n?/g, '\n').replace(/\s+$/, ''))
  }
  return lines.join('\n').replace(/\s+$/, '')
}

function oceanBasePlanCells(line: string): string[] | undefined {
  const trimmed = line.trim()
  if (trimmed.length < 2 || !trimmed.startsWith('|') || !trimmed.endsWith('|')) return undefined
  const cells = trimmed.slice(1, -1).split('|').map((cell) => cell.replace(/\s+$/, ''))
  // obclient can show one outer presentation border around the Query Plan cell. Drop only blank
  // wrapper cells at the edges; an empty NAME column in the middle stays aligned.
  while (cells.length > 0 && cells[0]!.trim() === '') cells.shift()
  while (cells.length > 0 && cells[cells.length - 1]!.trim() === '') cells.pop()
  return cells
}

function oceanBaseOperatorDepth(raw: string): number {
  const value = raw.replace(/\s+$/, '')
  const leading = value.length - value.trimStart().length
  const afterSpaces = value.slice(leading)
  const branch = afterSpaces.search(/[├└]/u)
  // The formatted tree uses `└─` / `├─` every two columns per level. Older versions only indent
  // the operator column with one space per level, which has no branch glyph.
  return branch >= 0 ? Math.floor((leading + branch) / 2) + 1 : leading
}

/**
 * Normalize OceanBase Oracle's direct `EXPLAIN` text:
 *
 *   |ID|OPERATOR              |NAME       |EST.ROWS|EST.TIME(us)|
 *   |0 |PX COORDINATOR        |           |1       |20          |
 *   |1 |└─TABLE FULL SCAN     |T1         |1       |4           |
 *
 * Older versions may spell the estimate columns `EST. ROWS` and `COST`. Anything that does not
 * carry an OceanBase operator table remains raw text.
 */
export function normalizeOceanBaseOraclePlan(text: string): PlanTree | undefined {
  const lines = text.split(/\r?\n/)
  const headerIndex = lines.findIndex((line) => {
    const cells = oceanBasePlanCells(line)
    if (cells === undefined) return false
    const names = cells.map((cell) => cell.trim().toUpperCase().replace(/\s+/g, ' '))
    return names.includes('OPERATOR') && names.includes('NAME')
  })
  if (headerIndex < 0) return undefined
  const header = oceanBasePlanCells(lines[headerIndex]!)!.map((cell) => cell.trim().toUpperCase().replace(/\s+/g, ' '))
  const at = (predicate: (cell: string) => boolean): number => header.findIndex(predicate)
  const idAt = at((cell) => cell === 'ID')
  const operatorAt = at((cell) => cell === 'OPERATOR')
  const nameAt = at((cell) => cell === 'NAME')
  const estimatedAt = at((cell) => ['EST.ROWS', 'EST. ROWS', 'EST ROWS', 'E-ROWS', 'ROWS'].includes(cell))
  const actualAt = at((cell) => ['REAL.ROWS', 'REAL. ROWS', 'ACTUAL ROWS', 'A-ROWS'].includes(cell))
  const costAt = at((cell) => cell === 'COST' || cell.startsWith('COST ') || cell.startsWith('COST('))
  const timeAt = at((cell) => cell.startsWith('REAL.TIME') || cell === 'TIME' || cell === 'A-TIME')
  if (operatorAt < 0) return undefined
  const plan = planNormalizer()
  let sawNode = false
  for (const line of lines.slice(headerIndex + 1)) {
    const cells = oceanBasePlanCells(line)
    if (cells === undefined) {
      if (sawNode) break
      continue
    }
    if (cells.every((cell) => cell.trim() === '' || /^[-=]+$/.test(cell.trim()))) continue
    if (idAt >= 0 && !/^\d+$/.test((cells[idAt] ?? '').replaceAll('*', '').trim())) {
      if (sawNode) break
      continue
    }
    const rawOperator = cells[operatorAt] ?? ''
    const operation = rawOperator.replace(/^[\s│├└─-]+/u, '').trim()
    if (operation === '') continue
    sawNode = true
    const depth = oceanBaseOperatorDepth(rawOperator)
    const cell = (index: number): string | undefined => index < 0 ? undefined : cells[index]?.trim()
    const estimatedRows = planNumber(cell(estimatedAt))
    const actualRows = planNumber(cell(actualAt))
    const cost = planNumber(cell(costAt))
    const timeCell = cell(timeAt)
    let actualTimeMs = planTimeMs(timeCell)
    if (actualTimeMs === undefined && timeCell !== undefined) {
      const numeric = planNumber(timeCell)
      if (numeric !== undefined) actualTimeMs = timeAt >= 0 && /\((?:US|µS)\)/i.test(header[timeAt]!) ? numeric / 1000 : numeric
    }
    const name = cell(nameAt) ?? ''
    const upper = operation.toUpperCase()
    const access = /^([^()]+?)(?:\(([^()]*)\))?$/.exec(name)
    const table = upper.includes('TABLE') && name !== '' && !name.startsWith(':') ? (access?.[1] ?? name).trim() : undefined
    const index = table !== undefined
      ? (access?.[2]?.trim() || undefined)
      : upper.includes('INDEX') && name !== '' && !name.startsWith(':') ? name : undefined
    if (!plan.addNode({
      depth, operation,
      ...(table === undefined ? {} : { table }), ...(index === undefined ? {} : { index }),
      ...(estimatedRows === undefined ? {} : { estimatedRows }), ...(actualRows === undefined ? {} : { actualRows }),
      ...(cost === undefined ? {} : { cost }), ...(actualTimeMs === undefined ? {} : { actualTimeMs }),
    })) break
    if (table !== undefined) {
      plan.addTable({
        name: table, ...(index === undefined ? {} : { index }),
        ...(estimatedRows === undefined ? {} : { estimatedRows }), ...(actualRows === undefined ? {} : { actualRows }),
      })
    }
  }
  return plan.tree()
}

async function explainOceanBaseEstimatedPlan(query: OracleQuery, sql: string, options: ExplainOptions, signal: AbortSignal): Promise<PlanOutcome> {
  if (sql.trim() === '') throw fault('protocol', 'DC-EMPTY-SQL', 'Cannot explain an empty statement.')
  const rows = await query(`${options.costs === false ? 'EXPLAIN BASIC' : 'EXPLAIN'} ${sql}`, [], signal)
  const text = oceanBasePlanText(rows)
  if (text === '') throw fault('unknown', 'DC-PLAN-EMPTY', 'The server returned an empty execution plan.')
  const tree = normalizeOceanBaseOraclePlan(text)
  const summary = summaryOf(tree, false)
  return { format: 'text', text, ...(tree === undefined ? {} : { tree }), ...(summary === undefined ? {} : { summary }) }
}

/** Probe the estimated-plan path the active Oracle-family profile actually uses. */
export async function probeOracleEstimatedPlan(profile: OracleProfile | undefined, query: OracleQuery, signal: AbortSignal): Promise<void> {
  if (profile?.estimatedPlan === 'explain') {
    const rows = await query('EXPLAIN SELECT 1 FROM dual', [], signal)
    if (oceanBasePlanText(rows) === '') throw fault('unknown', 'DC-PLAN-EMPTY', 'EXPLAIN returned no plan rows.')
    return
  }
  await query('SELECT 1 AS ok FROM plan_table WHERE ROWNUM = 1', [], signal, 1)
}

/**
 * The read as Oracle executes it for an actual plan: the statistics hint on the outer SELECT (a
 * session-level STATISTICS_LEVEL = ALL would not reach a statement parsed before under TYPICAL, by any
 * session, whose statistics-less child cursor is simply reused), a server-side row limit so the cursor
 * always completes naturally (a cursor cut short by the client never publishes runtime statistics), and
 * the user's own text and hints untouched inside. The newline before the closing parenthesis keeps a
 * trailing line comment from swallowing it.
 */
export function actualPlanStatement(sql: string): string {
  return `SELECT /*+ ${HINT} */ * FROM (${sql}\n) FETCH FIRST ${ACTUAL_PLAN_ROW_CAP} ROWS ONLY`
}

/**
 * OceanBase Oracle's actual-plan wrapper. It keeps the user SQL untouched inside a derived table and
 * stops the server after the row budget; OceanBase records execution feedback on the plan itself,
 * so no statistics hint is needed.
 */
export function oceanBaseActualPlanStatement(sql: string): string {
  return `SELECT * FROM (${sql}\n) FETCH FIRST ${ACTUAL_PLAN_ROW_CAP} ROWS ONLY`
}

/**
 * OceanBase Oracle's actual plan: run the wrapper, then read the session's last executed plan with
 * `DBMS_XPLAN.DISPLAY_CURSOR()` in its native `(plan_id, format)` contract. The result rows are
 * `COLUMN_VALUE` lines in OceanBase's operator-table format, whose `REAL.ROWS` / `REAL.TIME(us)`
 * columns carry the measured execution feedback. No V$SESSION / V$SQL_PLAN access is required.
 */
async function explainOceanBaseActualPlan(query: OracleQuery, sql: string, signal: AbortSignal): Promise<PlanOutcome> {
  if (sql.trim() === '') throw fault('protocol', 'DC-EMPTY-SQL', 'Cannot explain an empty statement.')
  await query(oceanBaseActualPlanStatement(sql), [], signal, ACTUAL_PLAN_ROW_CAP)
  const rows = await query(OB_DISPLAY_ACTUAL_SQL, [], signal)
  const text = oceanBasePlanText(rows)
  if (text === '') throw fault('unknown', 'DC-PLAN-EMPTY', 'The server returned an empty execution plan.')
  const tree = normalizeOceanBaseOraclePlan(text)
  if (tree === undefined) {
    throw fault('unknown', 'DC-PLAN-EMPTY', `The server returned no actual plan for the statement: ${text.slice(0, 200)}`)
  }
  if (!tree.nodes.some((node) => node.actualRows !== undefined)) {
    throw fault('unknown', 'DC-PLAN-NO-STATS', `The server returned a plan without runtime statistics: ${text.slice(0, 200)}`)
  }
  const summary = summaryOf(tree, true, 'oceanbase')
  return { format: 'text', text, tree, ...(summary === undefined ? {} : { summary }) }
}

/**
 * The actual plan of one read. The wrapped statement runs with one row above the server-side limit so
 * the fetch sees the natural end of the cursor; the cursor is then identified as this session's previous
 * statement and its runtime statistics are read back. Nothing between the execution and the lookup may
 * touch the session.
 */
export async function explainOracleActualPlan(query: OracleQuery, sql: string, signal: AbortSignal, profile?: OracleProfile): Promise<PlanOutcome> {
  if (profile?.actualPlan === 'oceanbase-last-plan') return explainOceanBaseActualPlan(query, sql, signal)
  if (sql.trim() === '') throw fault('protocol', 'DC-EMPTY-SQL', 'Cannot explain an empty statement.')
  const statement = actualPlanStatement(sql)
  await query(statement, [], signal, ACTUAL_PLAN_ROW_CAP + 1)
  const found = await query(prevCursorSql(profile), [], signal, 1)
  const sqlId = found[0] === undefined ? undefined : rowValue(found[0], 'SQL_ID')
  const child = found[0] === undefined ? undefined : rowValue(found[0], 'CHILD_NUMBER')
  if (typeof sqlId !== 'string' || sqlId === '') throw fault('unknown', 'DC-PLAN-EMPTY', 'The session reported no previous cursor for the statement; its actual plan is not available.')
  await refuseAmbiguousObjects(query, cursorPlanOwnersSql(profile), [sqlId, typeof child === 'number' ? child : Number(child ?? 0)], signal, true)
  const rows = await query(DISPLAY_SQL, [sqlId, typeof child === 'number' ? child : Number(child ?? 0)], signal)
  const text = rows.map((row) => String(rowValue(row, 'P') ?? '')).join('\n').replace(/\s+$/, '')
  const tree = normalizeOraclePlan(text)
  if (tree === undefined) throw fault('unknown', 'DC-PLAN-EMPTY', `The server returned no actual plan for the statement: ${text.slice(0, 200)}`)
  if (!hasRuntimeStatistics(text)) throw fault('unknown', 'DC-PLAN-NO-STATS', `The server returned a plan without runtime statistics; the ${HINT} hint did not take effect: ${text.slice(0, 200)}`)
  const summary = summaryOf(tree, true)
  return { format: 'text', text, tree, ...(summary === undefined ? {} : { summary }) }
}

let planSequence = 0

export function createPlannerFacet(ctx: { readonly query: OracleQuery; readonly profile?: OracleProfile }): PlannerFacet {
  return {
    // Oracle's EXPLAIN PLAN wraps SQL as DDL text, so this driver cannot bind parameters for it.
    // Returning `unsupported` is required by the SDK (silently dropping binds would send :n
    // placeholders with no binds or plan a different statement).
    async explain(sql: string, options: ExplainOptions): Promise<PlanOutcome> {
      if (options.params !== undefined && options.params.length > 0) {
        throw featureFault(options.analyze ? 'planner.analyze' : 'planner.estimated', 'DC-PLAN-BINDS',
          'Oracle EXPLAIN PLAN cannot bind parameters; execute the query with binds or inline the values before explaining.')
      }
      if (options.verbose === true || options.buffers === true) {
        throw featureFault(options.analyze ? 'planner.analyze' : 'planner.estimated', 'DC-PLAN-OPTION-UNSUPPORTED',
          'Oracle DBMS_XPLAN cannot expose verbose or buffer counters through this planner path.')
      }
      if (options.analyze && options.costs === false) {
        throw featureFault('planner.analyze', 'DC-PLAN-OPTION-UNSUPPORTED',
          'Oracle actual plans always include cost; disabling costs is not supported for planner.analyze.')
      }
      const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.max(1, Math.trunc(options.timeoutMs)) : undefined
      const timeout = new AbortController()
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => timeout.abort(), timeoutMs)
      const signal = timeoutMs === undefined ? options.signal : AbortSignal.any([options.signal, timeout.signal])
      const run = async (): Promise<PlanOutcome> => {
        if (options.analyze) return explainOracleActualPlan(ctx.query, sql, signal, ctx.profile)
        if (ctx.profile?.estimatedPlan === 'explain') return explainOceanBaseEstimatedPlan(ctx.query, sql, options, signal)
        if (sql.trim() === '') throw fault('protocol', 'DC-EMPTY-SQL', 'Cannot explain an empty statement.')
        planSequence += 1
        const statementId = `DC_${Date.now().toString(36)}_${planSequence.toString(36)}`.toUpperCase().slice(0, 30)
        let primaryError: unknown
        try {
          await ctx.query(`EXPLAIN PLAN SET STATEMENT_ID = '${statementId}' FOR ${sql}`, [], signal)
          // The owner check reads the plan rows before the display text (a refused plan still cleans up).
          await refuseAmbiguousObjects(ctx.query, PLAN_TABLE_OWNERS_SQL, [statementId], signal, false)
          const format = options.costs === false ? 'BASIC +ROWS +PREDICATE' : 'BASIC +ROWS +COST +PREDICATE'
          const rows = await ctx.query(
            `SELECT plan_table_output AS p FROM TABLE(sys.DBMS_XPLAN.DISPLAY(NULL, '${statementId}', '${format}')) t`,
            [], signal,
          )
          const text = rows.map((row) => String(rowValue(row, 'P') ?? '')).join('\n').replace(/\s+$/, '')
          if (text === '') throw fault('unknown', 'DC-PLAN-EMPTY', 'The server returned an empty execution plan.')
          const tree = normalizeOraclePlan(text)
          const summary = summaryOf(tree, false)
          return { format: 'text', text, ...(tree === undefined ? {} : { tree }), ...(summary === undefined ? {} : { summary }) }
        } catch (error) {
          primaryError = error
          throw error
        } finally {
          // PLAN_TABLE is a real table; clean our own row. A cancelled statement leaves the session alone
          // (the Host is cancelling or closing it), and a cleanup failure never hides the plan error.
          if (primaryError === undefined || !(isDriverError(primaryError) && primaryError.kind === 'cancelled')) {
            try { await ctx.query('DELETE FROM plan_table WHERE statement_id = :1', [statementId]) } catch { /* best effort */ }
          }
        }
      }
      try {
        return await run()
      } catch (error) {
        if (timeout.signal.aborted && !options.signal.aborted) {
          throw fault('timeout', 'DC-PLAN-TIMEOUT', `EXPLAIN exceeded ${String(timeoutMs)} ms.`)
        }
        throw error
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
  }
}
