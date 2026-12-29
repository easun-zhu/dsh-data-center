/**
 * Result views are contributions, not a closed set of tab-id prefixes. Each contribution owns one
 * `kind`, lists the items it can show for the current run and renders them; the result pane asks the
 * registry for every contribution in order and resolves a tab id back to its contribution. The
 * registry is internal to the Client (no public plugin API in v2).
 */
import type { ReactNode } from 'react'
import type { ExportTaskRequest, StatementSummary } from '../../shared/types.ts'
import type { UiError } from '../api.ts'
import type { PlanGate } from './target-binding.ts'
import type { PlanView, ResultView, RunTerminalEvent, RunView } from './view-model.ts'

export type ResultViewKind = 'result' | 'status' | 'plan' | 'messages'

export interface ResultViewItem {
  readonly kind: ResultViewKind
  readonly key: string
  readonly label: ReactNode
  readonly closeLabel: string
  readonly title?: string
  /** DOM marker for tests and styles (`data` / `messages` / `plan`). */
  readonly dataKind: string
  readonly warn?: boolean
  /**
   * Statement position the item belongs to: items of different contributions are interleaved by it
   * (result sets and command-tag cards appear in statement order); absent keeps registry order.
   */
  readonly orderKey?: number
}

export interface ResultViewActions {
  fetchMore(resultId: string): void
  fetchAll(resultId: string): Promise<void>
  release(resultId: string): void
  startExport(format: ExportTaskRequest['format'], sql?: string): void
  /** Requests a plan for the active tab: estimated (`false`) or actual (`true`). */
  explain(analyze: boolean): Promise<void>
  /** The plan tab's close: drops the active tab's plan. */
  clearPlan(): void
}

/** Everything a contribution may read for the active SQL tab; built once per result pane render. */
export interface ResultViewContext {
  readonly tabId: string
  readonly run: RunView | undefined
  readonly plan: PlanView | undefined
  readonly error: UiError | undefined
  readonly running: boolean
  readonly terminal: RunTerminalEvent | undefined
  readonly statements: readonly StatementSummary[]
  /** Result sets ordered by statement index. */
  readonly results: readonly ResultView[]
  readonly fetching: Readonly<Record<string, boolean>>
  readonly sqlText: string
  readonly targetUsable: boolean
  /** Gate for the plan pane's 「查看实际执行计划」 action. */
  readonly actualPlanGate: PlanGate
  readonly actions: ResultViewActions
}

export interface ResultViewContribution {
  readonly kind: ResultViewKind
  readonly order: number
  /** Items this contribution can show now; empty hides it. */
  items(ctx: ResultViewContext): readonly ResultViewItem[]
  render(item: ResultViewItem, ctx: ResultViewContext): ReactNode
  /** Kind-specific close (the plan tab drops the plan); when absent the pane only dismisses the tab locally. */
  close?(item: ResultViewItem, ctx: ResultViewContext): void
}

export interface ResultViewRegistry {
  register(contribution: ResultViewContribution): () => void
  get(kind: string): ResultViewContribution | undefined
  /** Registered contributions ordered by `order`, then registration. */
  list(): readonly ResultViewContribution[]
  has(kind: string): boolean
}

export function createResultViewRegistry(): ResultViewRegistry {
  const contributions = new Map<string, ResultViewContribution>()
  const order = (left: ResultViewContribution, right: ResultViewContribution): number => left.order - right.order
  return {
    register: (contribution) => {
      contributions.set(contribution.kind, contribution)
      return () => { if (contributions.get(contribution.kind) === contribution) contributions.delete(contribution.kind) }
    },
    get: (kind) => contributions.get(kind),
    list: () => [...contributions.values()].sort(order),
    has: (kind) => contributions.has(kind),
  }
}

export function resultViewId(kind: string, key: string | number): string {
  return `${kind}:${key}`
}

/** Splits a tab id into its registered contribution and item key; unknown kinds are not result views. */
export function parseResultViewId(registry: ResultViewRegistry, id: string): { readonly kind: ResultViewKind; readonly key: string } | undefined {
  const at = id.indexOf(':')
  if (at <= 0) return undefined
  const kind = id.slice(0, at)
  if (!registry.has(kind)) return undefined
  return { kind: kind as ResultViewKind, key: id.slice(at + 1) }
}

/** Every visible item across contributions, in registry order (the tab order of the result pane). */
export function collectResultItems(registry: ResultViewRegistry, ctx: ResultViewContext): readonly ResultViewItem[] {
  const out: ResultViewItem[] = []
  for (const contribution of registry.list()) out.push(...contribution.items(ctx))
  // Items that name a statement are ordered by it (stable, so sets of one statement keep registry
  // order and items without a statement — plans, the overview — stay after them).
  return out.sort((left, right) => {
    const a = left.orderKey ?? Number.POSITIVE_INFINITY
    const b = right.orderKey ?? Number.POSITIVE_INFINITY
    return a === b ? 0 : a - b
  })
}
