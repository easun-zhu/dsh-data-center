/**
 * Persisted, bounded presentation payloads for the database tool cards. These are display-only
 * projections of canonical tool results: the model keeps the full canonical value, while the session
 * log stores only enough rows / plan nodes for a compact card. Pure types and helpers; safe for both
 * Host and browser bundles.
 */
import type { PlanTree } from '@dsh-data-center/driver-sdk/wire'

export interface ToolConnectionMeta {
  readonly name: string
  readonly environment?: string
  readonly color?: string
}

/** One server message (notice, warning) of a statement, already clipped for the card. */
export interface ToolCardDiagnostic {
  readonly level: string
  readonly message: string
}

export interface ToolCardStatement {
  readonly index: number
  readonly sql: string
  readonly categories: readonly string[]
  readonly status: string
  readonly affectedRows?: number
  /** Rows actually changed where the product reports it apart from matched rows. */
  readonly changedRows?: number
  readonly rowCount?: number
  readonly durationMs?: number
  /** Server command tag of the primary result (`SELECT 3`, `INSERT 0 3`, `CREATE TABLE`). */
  readonly commandTag?: string
  /** OUT / INOUT parameters of a CALL or anonymous block, by the driver's names; values rendered and clipped. */
  readonly outParams?: Readonly<Record<string, string>>
  /** Server messages raised by the statement, at most `CARD_MAX_DIAGNOSTICS`. */
  readonly diagnostics?: readonly ToolCardDiagnostic[]
}

export interface ToolCardColumn {
  readonly name: string
  readonly type: string
}

export interface ToolCardResult {
  readonly columns: readonly ToolCardColumn[]
  /** Already rendered and clipped for display; no secret or canonical value crosses this projection. */
  readonly rows: readonly (readonly string[])[]
  readonly rowCount: number
  readonly truncated: boolean
  readonly hasMore?: boolean
  /** Cell text shown to the model was cut at the tool cap; the full value is in the workbench result. */
  readonly cellsClipped?: boolean
}

export interface DbRunMeta {
  readonly kind: 'dsh-data-center/run'
  readonly decision?: 'allow' | 'ask'
  readonly state?: string
  readonly connection?: ToolConnectionMeta
  readonly statements: readonly ToolCardStatement[]
  readonly results: readonly ToolCardResult[]
  readonly error?: string
}

export interface DbExplainMeta {
  readonly kind: 'dsh-data-center/explain'
  readonly analyze: boolean
  readonly format: 'json' | 'text'
  readonly plan: string
  readonly tree?: PlanTree
  readonly tables: readonly string[]
  readonly connection?: ToolConnectionMeta
}

export type DatabaseToolMeta = DbRunMeta | DbExplainMeta

export function isDbRunMeta(value: unknown): value is DbRunMeta {
  return typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'dsh-data-center/run'
}
export function isDbExplainMeta(value: unknown): value is DbExplainMeta {
  return typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'dsh-data-center/explain'
}

export const CARD_MAX_ROWS = 100
export const CARD_MAX_CELL_CHARS = 200
export const CARD_MAX_PLAN_CHARS = 20_000
export const CARD_MAX_DIAGNOSTICS = 20
export const CARD_MAX_OUT_PARAMS = 50

export function clipCardText(text: string, max = CARD_MAX_CELL_CHARS): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > max ? `${compact.slice(0, Math.max(0, max - 1))}…` : compact
}
