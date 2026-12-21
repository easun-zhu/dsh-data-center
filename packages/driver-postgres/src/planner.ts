/** EXPLAIN (FORMAT JSON) parsing and top-level Plan summary. */
import type { PlannerFacet } from '@dsh-data-center/driver-sdk/runtime'
import type { JsonValue, PlanOutcome, PlanSummary } from '@dsh-data-center/driver-sdk/wire'
import type { QueryRunner } from './client.ts'
import { makeDriverError } from './errors.ts'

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

function parseCell(raw: unknown): { ok: true; value: unknown } | { ok: false } {
  if (typeof raw === 'string') {
    try { return { ok: true, value: JSON.parse(raw) } } catch { return { ok: false } }
  }
  if (raw !== null && typeof raw === 'object') return { ok: true, value: raw }
  return { ok: false }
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
      const prefix = options.analyze ? 'EXPLAIN (ANALYZE, FORMAT JSON) ' : 'EXPLAIN (FORMAT JSON) '
      const result = await run.query(`${prefix}${sql}`, [], options.signal)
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
      return { format: 'json', text, ...(summary === undefined ? {} : { summary }), raw }
    },
  }
}
