/**
 * Right-click menus of the data grid (M4 round 3, D25): the contributions are registered once by the
 * client entry against DSH's `contextMenus` service (target kinds `dcGridColumn` / `dcGridRow`, like
 * `dcConnection` for connection rows), while the grid that can act on them is a React view that is mounted
 * only while its tab is active. The view binds its handler here for its tab key; the contributions look the
 * handler up when the menu opens and render nothing when the tab has no grid (a plan tab, say).
 */
import type { ContextMenuTriggerProps } from '@deepseek-ai/dsh-client-ui-context-menu/client'

export type CopyFormat = 'tsv' | 'csv' | 'json' | 'insert' | 'markdown'
export const COLUMN_COPY_FORMATS: readonly CopyFormat[] = Object.freeze(['tsv', 'csv', 'json'])
export const ROW_COPY_FORMATS: readonly CopyFormat[] = Object.freeze(['tsv', 'csv', 'json', 'insert', 'markdown'])

/** What the grid does for a menu action; the view's handler reads its latest state when called. */
export interface GridMenuActions {
  sortDirection(column: string): 'asc' | 'desc' | null
  isHidden(column: string): boolean
  sort(column: string, direction: 'asc' | 'desc' | null): void
  /** Opens the filter editor on the column. */
  filter(column: string): void
  hide(column: string): void
  showAllColumns(): void
  autofit(column: string): void
  openColumnList(): void
  copyColumn(column: string, format: CopyFormat): Promise<void>
  copyRow(rowIndex: number, format: CopyFormat): Promise<void>
  /** Opens the value viewer on a cell (M4 round 7, D26). */
  viewCell(rowIndex: number, column: string): void
}

export interface GridColumnMenuValue {
  readonly tabKey: string
  readonly column: string
}

/** `rowIndex` is the row's index in the tab's own rows (the number the grid shows), not its sorted position. */
export interface GridRowMenuValue {
  readonly tabKey: string
  readonly rowIndex: number
}

/** One cell (M4 round 7): the row by its index in the tab's rows, the column by name. */
export interface GridCellMenuValue {
  readonly tabKey: string
  readonly rowIndex: number
  readonly column: string
}

export type GridMenuTarget =
  | { readonly kind: 'dcGridColumn'; readonly value: GridColumnMenuValue }
  | { readonly kind: 'dcGridRow'; readonly value: GridRowMenuValue }
  | { readonly kind: 'dcGridCell'; readonly value: GridCellMenuValue }

export function gridColumnTarget(tabKey: string, column: string): GridMenuTarget {
  return { kind: 'dcGridColumn', value: { tabKey, column } }
}

export function gridRowTarget(tabKey: string, rowIndex: number): GridMenuTarget {
  return { kind: 'dcGridRow', value: { tabKey, rowIndex } }
}

export function gridCellTarget(tabKey: string, rowIndex: number, column: string): GridMenuTarget {
  return { kind: 'dcGridCell', value: { tabKey, rowIndex, column } }
}

const handlers = new Map<string, GridMenuActions>()

/** Binds the handler of one tab; the returned function unbinds it (the view's effect cleanup). */
export function bindGridMenu(tabKey: string, actions: GridMenuActions): () => void {
  handlers.set(tabKey, actions)
  return () => { if (handlers.get(tabKey) === actions) handlers.delete(tabKey) }
}

export function gridMenuActionsFor(tabKey: string): GridMenuActions | undefined {
  return handlers.get(tabKey)
}

/** The trigger props the grid spreads on a header or row: supplied by the page (the service's bindings or the fallback). */
export type GridMenuTrigger = (target: GridMenuTarget) => ContextMenuTriggerProps
