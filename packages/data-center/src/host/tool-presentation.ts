/**
 * Host-side projection of canonical tool results into the bounded, persisted tool-card payload.
 * The browser never reads canonical result buffers from a session log; it only receives this view.
 */
import type { CellValue, ColumnMetadata, Diagnostic, JsonValue, PlanSummary, PlanTree } from '@dsh-data-center/driver-sdk/wire'
import { displayValue } from '@dsh-data-center/driver-sdk/cells'
import {
  CARD_MAX_CELL_CHARS, CARD_MAX_DIAGNOSTICS, CARD_MAX_OUT_PARAMS, CARD_MAX_PLAN_CHARS, CARD_MAX_ROWS, clipCardText,
  type DbExplainMeta, type DbRunMeta, type ToolConnectionMeta,
} from '../shared/tool-presentation.ts'

export interface CanonicalRunResult {
  readonly kind: 'dsh-data-center/run'
  readonly decision?: 'allow' | 'ask'
  readonly connection?: ToolConnectionMeta
  readonly runId: string
  readonly state: string
  readonly error: unknown | null
  readonly statements: readonly {
    readonly index: number; readonly sql: string; readonly category: string; readonly risk?: string; readonly status: string
    readonly affectedRows?: number; readonly rowCount?: number; readonly durationMs?: number; readonly error?: unknown
    readonly commandTag?: string; readonly changedRows?: number
    /** OUT / INOUT parameters of a CALL, each cell already clipped for the model. */
    readonly outParams?: Readonly<Record<string, CellValue>>
    readonly diagnostics?: readonly Diagnostic[]
  }[]
  readonly results: readonly {
    readonly resultId: string; readonly columns: readonly ColumnMetadata[]; readonly rows: readonly (readonly CellValue[])[]
    readonly rowCount: number; readonly hasMore: boolean; readonly truncated: readonly string[]; readonly affectedRows?: number
    /** Some cell text was cut at the tool cap; the full value stays in the workbench result. */
    readonly cellsClipped?: boolean
  }[]
}

export interface CanonicalExplainResult {
  readonly kind: 'dsh-data-center/explain'
  readonly connection?: ToolConnectionMeta
  readonly format: 'json' | 'text'
  readonly text: string
  readonly summary?: PlanSummary
  readonly tree?: PlanTree
  readonly analyze: boolean
}

export function runPresentationMeta(value: unknown): DbRunMeta {
  const result = value as CanonicalRunResult
  return {
    kind: 'dsh-data-center/run',
    ...(result.decision === undefined ? {} : { decision: result.decision }),
    state: result.state,
    ...(result.connection === undefined ? {} : { connection: result.connection }),
    statements: (result.statements ?? []).map((statement) => ({
      index: statement.index, sql: statement.sql, categories: [statement.category], status: statement.status,
      ...(statement.affectedRows === undefined ? {} : { affectedRows: statement.affectedRows }),
      ...(statement.changedRows === undefined ? {} : { changedRows: statement.changedRows }),
      ...(statement.rowCount === undefined ? {} : { rowCount: statement.rowCount }),
      ...(statement.durationMs === undefined ? {} : { durationMs: statement.durationMs }),
      ...(statement.commandTag === undefined ? {} : { commandTag: clipCardText(statement.commandTag) }),
      ...(statement.outParams === undefined ? {} : { outParams: outParamsCard(statement.outParams) }),
      ...(statement.diagnostics === undefined || statement.diagnostics.length === 0 ? {} : { diagnostics: diagnosticsCard(statement.diagnostics) }),
    })),
    results: (result.results ?? []).map((set) => ({
      columns: set.columns.map((column) => ({ name: column.name, type: column.logicalType })),
      rows: set.rows.slice(0, CARD_MAX_ROWS).map((row) => row.map((cell) => clipCardText(displayValue(cell), CARD_MAX_CELL_CHARS))),
      rowCount: set.rowCount, truncated: set.truncated.length > 0, hasMore: set.hasMore, ...(set.cellsClipped === true ? { cellsClipped: true } : {}),
    })),
    ...(result.error == null ? {} : {
      error: errorText(result.error),
    }),
  }
}

export function explainPresentationMeta(value: unknown): DbExplainMeta {
  const result = value as CanonicalExplainResult
  return {
    kind: 'dsh-data-center/explain', analyze: result.analyze === true, format: result.format ?? 'text',
    plan: result.text.length > CARD_MAX_PLAN_CHARS ? `${result.text.slice(0, CARD_MAX_PLAN_CHARS)}\n…` : result.text,
    ...(result.tree === undefined ? {} : { tree: boundedTree(result.tree) }),
    tables: (result.tree?.tables ?? []).map((table) => table.name),
    ...(result.connection === undefined ? {} : { connection: result.connection }),
  }
}

function boundedTree(tree: PlanTree): PlanTree {
  return {
    nodes: tree.nodes.slice(0, 60).map((node) => ({
      ...node, operation: clipCardText(node.operation, 160),
      ...(node.table === undefined ? {} : { table: clipCardText(node.table, 160) }),
      ...(node.index === undefined ? {} : { index: clipCardText(node.index, 160) }),
    })),
    tables: tree.tables.slice(0, 30).map((table) => ({ ...table, name: clipCardText(table.name, 160), ...(table.index === undefined ? {} : { index: clipCardText(table.index, 160) }) })),
  }
}

/** OUT parameters as `name → display text`, each value clipped like a result cell, at most `CARD_MAX_OUT_PARAMS` entries. */
function outParamsCard(outParams: Readonly<Record<string, CellValue>>): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(outParams).slice(0, CARD_MAX_OUT_PARAMS)
    .map(([name, cell]) => [name, clipCardText(displayValue(cell), CARD_MAX_CELL_CHARS)]))
}

/** The first `CARD_MAX_DIAGNOSTICS` server messages of a statement: level and clipped text only. */
function diagnosticsCard(diagnostics: readonly Diagnostic[]): DbRunMeta['statements'][number]['diagnostics'] {
  return diagnostics.slice(0, CARD_MAX_DIAGNOSTICS).map((diagnostic) => ({ level: diagnostic.level, message: clipCardText(diagnostic.message) }))
}

function errorText(error: unknown): string {
  if (typeof error === 'string') return clipCardText(error, 500)
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { message?: unknown; code?: unknown }
    return clipCardText(typeof candidate.message === 'string' ? candidate.message : String(candidate.code ?? 'failed'), 500)
  }
  return clipCardText(String(error), 500)
}

/** `output.presentationMeta` for all four tools; non-card tools deliberately store JSON null. */
export function presentationMetaFor(value: unknown): JsonValue {
  if (typeof value !== 'object' || value === null) return null
  const kind = (value as { kind?: unknown }).kind
  if (kind === 'dsh-data-center/run') return runPresentationMeta(value) as unknown as JsonValue
  if (kind === 'dsh-data-center/explain') return explainPresentationMeta(value) as unknown as JsonValue
  return null
}
