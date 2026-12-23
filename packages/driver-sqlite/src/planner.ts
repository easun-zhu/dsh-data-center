/**
 * SQLite estimated plans: `EXPLAIN QUERY PLAN` returns one row per access step with `id`, `parent`
 * and `detail`. The raw detail line stays the node operation; the parent ids give the tree. SQLite
 * has no EXPLAIN ANALYZE, so actual plans are refused as an unsupported feature.
 */
import type { PlannerFacet } from '@dsh-data-center/driver-sdk/runtime'
import { planNormalizer, unsupportedFeature } from '@dsh-data-center/driver-sdk/runtime'
import type { PlanOutcome, PlanTree } from '@dsh-data-center/driver-sdk/wire'
import { cancellationError, protocolError } from './errors.ts'

export interface SqlitePlanRow {
  readonly id: number
  readonly parent: number
  readonly detail: string
}

export interface SqlitePlanQueryResult {
  readonly columns: readonly { readonly name: string }[]
  readonly rows: readonly (readonly unknown[])[]
}

const ACCESS = /^(?:SCAN|SEARCH)\s+([^\s(]+)/i
const INDEX = /USING\s+(?:COVERING\s+)?INDEX\s+([^\s(]+)/i

/** Builds the normalized tree from EXPLAIN QUERY PLAN rows; null when there are no steps. */
export function normalizeSqlitePlan(rows: readonly SqlitePlanRow[]): PlanTree | undefined {
  const plan = planNormalizer()
  const depths = new Map<number, number>()
  for (const row of rows) {
    if (plan.isFull()) break
    const parentDepth = depths.get(row.parent)
    const depth = row.parent === 0 || parentDepth === undefined ? 0 : parentDepth + 1
    depths.set(row.id, depth)
    const table = ACCESS.exec(row.detail)?.[1]
    const index = INDEX.exec(row.detail)?.[1]
      ?? (/USING\s+INTEGER\s+PRIMARY\s+KEY/i.test(row.detail) ? 'INTEGER PRIMARY KEY' : undefined)
    if (!plan.addNode({
      depth, operation: row.detail,
      ...(table === undefined ? {} : { table }), ...(index === undefined ? {} : { index }),
    })) break
    if (table !== undefined) plan.addTable({ name: table, ...(index === undefined ? {} : { index }) })
  }
  return plan.tree()
}

function columnIndex(columns: readonly { readonly name: string }[], name: string, fallback: number): number {
  const index = columns.findIndex((column) => column.name.toLowerCase() === name)
  return index >= 0 ? index : fallback
}

export function createSqlitePlannerFacet(
  query: (sql: string, signal: AbortSignal) => Promise<SqlitePlanQueryResult>,
): PlannerFacet {
  return {
    explain: async (sql, options): Promise<PlanOutcome> => {
      if (options.analyze) {
        throw unsupportedFeature('planner.analyze', 'SQLite has no EXPLAIN ANALYZE; request the estimated plan.')
      }
      if (options.signal.aborted) throw cancellationError('query')
      const result = await query(`EXPLAIN QUERY PLAN ${sql}`, options.signal)
      const idAt = columnIndex(result.columns, 'id', 0)
      const parentAt = columnIndex(result.columns, 'parent', 1)
      const detailAt = columnIndex(result.columns, 'detail', 3)
      const rows: SqlitePlanRow[] = []
      for (const row of result.rows) {
        if (!Array.isArray(row)) throw protocolError('SQLite returned a malformed EXPLAIN QUERY PLAN row.')
        const id = typeof row[idAt] === 'number' ? row[idAt] as number : Number(row[idAt])
        const parent = typeof row[parentAt] === 'number' ? row[parentAt] as number : Number(row[parentAt])
        const detail = row[detailAt] === null || row[detailAt] === undefined ? '' : String(row[detailAt])
        if (!Number.isFinite(id) || !Number.isFinite(parent)) throw protocolError('SQLite returned a plan row without numeric ids.')
        rows.push({ id, parent, detail })
      }
      const text = rows.map((row) => row.detail).join('\n')
      const tree = normalizeSqlitePlan(rows)
      const raw = rows.map((row) => ({ id: row.id, parent: row.parent, detail: row.detail }))
      return { format: 'text', text, raw, ...(tree === undefined ? {} : { tree }) }
    },
  }
}
