/**
 * Restored workbench right-click menus. Rows and grid cells bind to DSH's shared `contextMenus`
 * service (viewport placement, keyboard gestures, focus return); the entry registers our targets
 * once and reads the mounted controls through the small bridges below. When the service is absent
 * the plain contextmenu/keyboard fallback still opens the same contributions through `open`.
 */
import type { HTMLAttributes } from 'react'

export type CopyFormat = 'tsv' | 'csv' | 'json' | 'insert' | 'markdown'
export const COLUMN_COPY_FORMATS: readonly CopyFormat[] = Object.freeze(['tsv', 'csv', 'json'])
export const ROW_COPY_FORMATS: readonly CopyFormat[] = Object.freeze(['tsv', 'csv', 'json', 'insert', 'markdown'])

export interface ConnectionMenuValue {
  readonly connectionId: string
  readonly name: string
}
export interface GridColumnMenuValue { readonly tabKey: string; readonly column: string }
export interface GridRowMenuValue { readonly tabKey: string; readonly rowIndex: number }
export interface GridCellMenuValue { readonly tabKey: string; readonly rowIndex: number; readonly column: string }

export interface ContextMenuTargetMap {
  dcConnection: ConnectionMenuValue
  dcGridColumn: GridColumnMenuValue
  dcGridRow: GridRowMenuValue
  dcGridCell: GridCellMenuValue
}
export type MenuTargetKind = keyof ContextMenuTargetMap
export type MenuTarget = { [K in MenuTargetKind]: { readonly kind: K; readonly value: ContextMenuTargetMap[K] } }[MenuTargetKind]

export type ContextMenuTriggerProps = Pick<HTMLAttributes<HTMLElement>, 'onContextMenu' | 'onKeyDown' | 'tabIndex'>
export interface ContextMenuBindingsLike {
  getTriggerProps(target: MenuTarget | (() => MenuTarget) | undefined, handlers?: ContextMenuTriggerProps): ContextMenuTriggerProps
}
export type UseContextMenuLike = () => ContextMenuBindingsLike
export type OpenContextMenu = (target: MenuTarget, point: { readonly x: number; readonly y: number }) => void

export interface MenuAction {
  readonly id: string
  readonly label: string
  readonly danger?: boolean
  readonly disabled?: boolean
  readonly separatorBefore?: boolean
  readonly run?: () => void | Promise<void>
}
export interface MenuContribution<K extends MenuTargetKind> {
  readonly id: string
  readonly target: K
  readonly order: number
  readonly resolve: (target: ContextMenuTargetMap[K], signal: AbortSignal) => readonly MenuAction[] | Promise<readonly MenuAction[]>
}
export interface ContextMenusLike {
  register<K extends MenuTargetKind>(contribution: MenuContribution<K>): () => void
  open(target: MenuTarget, point: { readonly x: number; readonly y: number }): void
  notify(text: string, success?: boolean): void
}

export function connectionTarget(connectionId: string, name: string): MenuTarget {
  return { kind: 'dcConnection', value: { connectionId, name } }
}
export function gridColumnTarget(tabKey: string, column: string): MenuTarget {
  return { kind: 'dcGridColumn', value: { tabKey, column } }
}
export function gridRowTarget(tabKey: string, rowIndex: number): MenuTarget {
  return { kind: 'dcGridRow', value: { tabKey, rowIndex } }
}
export function gridCellTarget(tabKey: string, rowIndex: number, column: string): MenuTarget {
  return { kind: 'dcGridCell', value: { tabKey, rowIndex, column } }
}

/** Without the service's injected bindings: right-click and the standard keyboard menu gestures open the same popup. */
export function fallbackContextMenu(open: OpenContextMenu | undefined): ContextMenuBindingsLike {
  return {
    getTriggerProps: (target, handlers) => ({
      ...handlers,
      onContextMenu: (event) => {
        handlers?.onContextMenu?.(event)
        if (event.defaultPrevented || open === undefined) return
        const resolved = typeof target === 'function' ? target() : target
        if (resolved === undefined) return
        event.preventDefault()
        open(resolved, { x: event.clientX, y: event.clientY })
      },
      onKeyDown: (event) => {
        handlers?.onKeyDown?.(event)
        if (event.defaultPrevented || open === undefined) return
        if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
        const resolved = typeof target === 'function' ? target() : target
        if (resolved === undefined) return
        event.preventDefault()
        const rect = event.currentTarget.getBoundingClientRect()
        open(resolved, { x: rect.left + 12, y: rect.top + rect.height / 2 })
      },
    }),
  }
}

/** The connection menu's actions are owned by the mounted Workbench (latest state at open time). */
export interface ConnectionMenuController {
  actions(target: ConnectionMenuValue): readonly MenuAction[]
}
let connectionMenuController: ConnectionMenuController | undefined
export function provideConnectionMenuController(controller: ConnectionMenuController): () => void {
  connectionMenuController = controller
  return () => { if (connectionMenuController === controller) connectionMenuController = undefined }
}
export function connectionMenuActions(target: ConnectionMenuValue): readonly MenuAction[] {
  return connectionMenuController?.actions(target) ?? []
}

/** Edit/delete open the same dialogs as the row buttons; ConnectionSidebar owns their local state. */
export interface ConnectionDialogHooks {
  edit(connectionId: string): void
  delete(connectionId: string): void
}
let connectionDialogHooks: ConnectionDialogHooks | undefined
export function provideConnectionDialogHooks(hooks: ConnectionDialogHooks): () => void {
  connectionDialogHooks = hooks
  return () => { if (connectionDialogHooks === hooks) connectionDialogHooks = undefined }
}
export function requestConnectionDialog(kind: 'edit' | 'delete', connectionId: string): void {
  connectionDialogHooks?.[kind]?.(connectionId)
}

/** What the mounted ResultGrid does for a context-menu action; it reads its latest state when called. */
export interface GridMenuActions {
  sortDirection(column: string): 'asc' | 'desc' | null
  sort(column: string, direction: 'asc' | 'desc' | null): void
  filter(column: string): void
  hide(column: string): void
  showAllColumns(): void
  autofit(column: string): void
  openColumnList(): void
  copyColumn(column: string, format: CopyFormat): Promise<void>
  copyRow(rowIndex: number, format: CopyFormat): Promise<void>
  viewCell(rowIndex: number, column: string): void
}
const gridMenuHandlers = new Map<string, GridMenuActions>()
export function bindGridMenu(tabKey: string, actions: GridMenuActions): () => void {
  gridMenuHandlers.set(tabKey, actions)
  return () => { if (gridMenuHandlers.get(tabKey) === actions) gridMenuHandlers.delete(tabKey) }
}
export function gridMenuActionsFor(tabKey: string): GridMenuActions | undefined {
  return gridMenuHandlers.get(tabKey)
}
