/** EXPLAIN (FORMAT JSON) parsing: top-level summary plus a driver-neutral operator tree. */
import { numberish, planNormalizer, raceAbort, type PlannerFacet } from '@dsh-data-center/driver-sdk/runtime'
import type { JsonValue, PlanOutcome, PlanSummary, PlanTree } from '@dsh-data-center/driver-sdk/wire'
import type { QueryRunner } from './client.ts'
import { encodeCell } from './codec.ts'
import { makeDriverError } from './errors.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseCell(raw: unknown): { ok: true; value: unknown } | { ok: false } {
  if (typeof raw === 'string') {
    try { return { ok: true, value: JSON.parse(raw) } } catch { return { ok: false } }
  }
  if (raw !== null && typeof raw === 'object') return { ok: true, value: raw }
  return { ok: false }
}

function rounded(value: number | undefined, places = 2): number | undefined {
  if (value === undefined) return undefined
  const factor = 10 ** places
  return Math.round(value * factor) / factor
}

/** PostgreSQL owns the meaning of `Plan` / `Plans` / `Node Type` / `Relation Name`. */
export function normalizePostgresPlan(parsed: unknown): PlanTree | undefined {
  const plan = planNormalizer()
  const visit = (value: unknown, depth: number): void => {
    if (plan.isFull() || !isRecord(value)) return
    if (typeof value['Node Type'] !== 'string') return
    const table = typeof value['Relation Name'] === 'string' && value['Relation Name'] !== '' ? value['Relation Name'] as string : undefined
    const index = typeof value['Index Name'] === 'string' && value['Index Name'] !== '' ? value['Index Name'] as string : undefined
    const estimatedRows = numberish(value['Plan Rows'])
    const actualRows = numberish(value['Actual Rows'])
    const cost = rounded(numberish(value['Total Cost']))
    const actualTimeMs = rounded(numberish(value['Actual Total Time']), 3)
    plan.addNode({
      depth, operation: value['Node Type'],
      ...(table === undefined ? {} : { table }), ...(index === undefined ? {} : { index }),
      ...(estimatedRows === undefined ? {} : { estimatedRows }), ...(actualRows === undefined ? {} : { actualRows }),
      ...(cost === undefined ? {} : { cost }), ...(actualTimeMs === undefined ? {} : { actualTimeMs }),
    })
    if (table !== undefined) {
      plan.addTable({ name: table, ...(index === undefined ? {} : { index }), ...(estimatedRows === undefined ? {} : { estimatedRows }), ...(actualRows === undefined ? {} : { actualRows }) })
    }
    const children = value.Plans
    if (Array.isArray(children)) for (const child of children) visit(child, depth + 1)
  }
  const roots = Array.isArray(parsed) ? parsed : [parsed]
  for (const root of roots) if (isRecord(root) && isRecord(root.Plan)) visit(root.Plan, 0)
  return plan.tree()
}

export function summarizePostgresPlan(parsed: unknown): PlanSummary | undefined {
  const first = Array.isArray(parsed) ? parsed[0] : parsed
  const plan = isRecord(first) && isRecord(first.Plan) ? first.Plan : undefined
  if (plan === undefined) return undefined
  const totalCost = numberish(plan['Total Cost'])
  const estimatedRows = numberish(plan['Plan Rows'])
  const actualRows = numberish(plan['Actual Rows'])
  const actualTimeMs = numberish(plan['Actual Total Time'])
  const parts: string[] = []
  if (totalCost !== undefined) parts.push(`Total Cost: ${totalCost}`)
  if (estimatedRows !== undefined) parts.push(`Plan Rows: ${estimatedRows}`)
  if (actualRows !== undefined) parts.push(`Actual Rows: ${actualRows}`)
  if (actualTimeMs !== undefined) parts.push(`Actual Total Time: ${actualTimeMs} ms`)
  if (parts.length === 0) return undefined
  return {
    ...(totalCost === undefined ? {} : { totalCost }),
    ...(estimatedRows === undefined ? {} : { estimatedRows }),
    ...(actualRows === undefined ? {} : { actualRows }),
    ...(actualTimeMs === undefined ? {} : { actualTimeMs }),
    text: parts.join(' · '),
  }
}

export function createPlannerFacet(run: QueryRunner): PlannerFacet {
  return {
    explain: async (sql, options): Promise<PlanOutcome> => {
      if (options.signal.aborted) throw makeDriverError('cancelled', 'The statement was cancelled.', { driverCode: 'DC_CANCELLED', retryable: false })
      const modifiers: string[] = []
      if (options.analyze) modifiers.push('ANALYZE')
      if (options.verbose === true) modifiers.push('VERBOSE')
      // PostgreSQL only accepts BUFFERS together with ANALYZE.
      if (options.buffers === true && options.analyze) modifiers.push('BUFFERS')
      if (options.costs === false) modifiers.push('COSTS FALSE')
      modifiers.push('FORMAT JSON')
      const prefix = `EXPLAIN (${modifiers.join(', ')}) `
      // Parameters go through the same codec as execute, so a parameterised statement can be
      // EXPLAINed with binds. The controller lets a client deadline abort the underlying query
      // (the session then cancels it) instead of leaving it running.
      const values = options.params === undefined ? [] : options.params.map((cell) => encodeCell(cell))
      const controller = new AbortController()
      const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.floor(options.timeoutMs) : undefined
      const result = await raceAbort(run.query(`${prefix}${sql}`, values, controller.signal), options.signal, {
        abortedError: () => makeDriverError('cancelled', 'The statement was cancelled.', { driverCode: 'DC_CANCELLED', retryable: false }),
        onAbort: () => controller.abort(),
        ...(timeoutMs === undefined ? {} : {
          timeoutMs,
          timeoutError: () => makeDriverError('timeout', `EXPLAIN exceeded ${timeoutMs} ms.`, { driverCode: 'DC_EXPLAIN_TIMEOUT', retryable: true }),
          onTimeout: () => controller.abort(),
        }),
      })
      const cells = result.rows.map((row) => row[0]).filter((cell) => cell !== null && cell !== undefined)
      if (cells.length === 0) throw makeDriverError('protocol', 'EXPLAIN returned no plan rows.', { driverCode: 'DC_EXPLAIN_EMPTY', retryable: false })
      const parsedCells: unknown[] = []
      for (const cell of cells) {
        const parsed = parseCell(cell)
        if (!parsed.ok) {
          return {
            format: 'text',
            text: cells.map((value) => (typeof value === 'string' ? value : JSON.stringify(value))).join('\n'),
          }
        }
        parsedCells.push(parsed.value)
      }
      const raw = (parsedCells.length === 1 ? parsedCells[0] : parsedCells) as JsonValue
      let text: string
      try { text = JSON.stringify(raw, null, 2) } catch { text = String(raw) }
      const summary = summarizePostgresPlan(raw)
      const tree = normalizePostgresPlan(raw)
      return { format: 'json', text, ...(summary === undefined ? {} : { summary }), ...(tree === undefined ? {} : { tree }), raw }
    },
  }
}
