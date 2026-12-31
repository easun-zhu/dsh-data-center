/**
 * Restored workbench right-click menus. Rows and grid cells bind to DSH's shared `contextMenus`
 * service (viewport placement, keyboard gestures, focus return); the entry registers our targets
 * once and reads the mounted controls through the small bridges below. When the service is absent
 * the plain contextmenu/keyboard fallback still opens the same contributions through `open`.
 */
import type { HTMLAttributes } from 'react'
import { t } from '../i18n.ts'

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
/** Opens the shared popup for `target`; returns `false` when no popup service is available so the trigger keeps the native menu. */
export type OpenContextMenu = (target: MenuTarget, point: { readonly x: number; readonly y: number }) => boolean | void

export interface MenuAction {
  readonly id: string
  readonly label: string
  readonly danger?: boolean
  readonly disabled?: boolean
  readonly title?: string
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
  /** `true` when the gesture was taken over (the native menu must then be suppressed). */
  const dispatch = (target: MenuTarget | (() => MenuTarget) | undefined, point: { readonly x: number; readonly y: number }): boolean => {
    if (open === undefined) return false
    const resolved = typeof target === 'function' ? target() : target
    if (resolved === undefined) return false
    return open(resolved, point) !== false
  }
  return {
    getTriggerProps: (target, handlers) => ({
      ...handlers,
      onContextMenu: (event) => {
        handlers?.onContextMenu?.(event)
        if (event.defaultPrevented || !dispatch(target, { x: event.clientX, y: event.clientY })) return
        event.preventDefault()
      },
      onKeyDown: (event) => {
        handlers?.onKeyDown?.(event)
        if (event.defaultPrevented || open === undefined) return
        if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
        const rect = event.currentTarget.getBoundingClientRect()
        if (!dispatch(target, { x: rect.left + 12, y: rect.top + rect.height / 2 })) return
        event.preventDefault()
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

const mark = (on: boolean): string => (on ? '✓ ' : '')
const copyFormatLabel = (format: CopyFormat): string => t('ui.menu.copy', { format: format === 'tsv' ? t('TSV（可粘贴到 Excel）') : format.toUpperCase() })

/** The complete row menu used by the row-number header and appended to every data-cell menu. */
function rowMenuActions(grid: GridMenuActions, rowIndex: number, separated = false): readonly MenuAction[] {
  const editable = grid.rowEditState(rowIndex)
  return [
    { id: 'view-row', label: t('ui.menu.viewRow'), ...(separated ? { separatorBefore: true } : {}), run: () => grid.viewRow(rowIndex) },
    {
      id: 'edit-row', label: t('ui.menu.editRow'), disabled: !editable.canEdit,
      ...(editable.disabledReason === undefined ? {} : { title: editable.disabledReason }),
      run: () => grid.editRow(rowIndex),
    },
    {
      id: 'delete-row', label: t('ui.menu.deleteRow'), danger: true, disabled: !editable.canDelete,
      ...(editable.disabledReason === undefined ? {} : { title: editable.disabledReason }),
      run: () => grid.deleteRow(rowIndex),
    },
    ...ROW_COPY_FORMATS.map((format, index) => ({
      id: `copy-${format}`, label: format === 'insert' ? t('ui.menu.copyInsert') : copyFormatLabel(format),
      separatorBefore: index === 0,
      run: () => grid.copyRow(rowIndex, format),
    })),
  ]
}

/**
 * Registers every data-center contribution (connection rows; grid column, row and cell) on DSH's
 * shared menus and returns a disposer that withdraws them all. It lives here, in the module that
 * also owns the controller and grid registries the `resolve` functions read: the shell used to
 * register these, but a chunk is bundled on its own, so the shell's copy of this module never saw
 * what the mounted Workbench wrote into its own copy and every menu resolved to no actions.
 */
export function registerDataCenterMenus(menus: ContextMenusLike): () => void {
  const disposers: (() => void)[] = []
  const add = <K extends MenuTargetKind>(contribution: MenuContribution<K>): void => { disposers.push(menus.register(contribution)) }
  add({
    id: 'dsh-data-center.connection', target: 'dcConnection', order: 10,
    resolve: (target) => connectionMenuActions(target),
  })
  add({
    id: 'dsh-data-center.gridColumn', target: 'dcGridColumn', order: 10,
    resolve: (target) => {
      const grid = gridMenuActionsFor(target.tabKey)
      if (grid === undefined) return []
      const direction = grid.sortDirection(target.column)
      const boundary = grid.pinBoundary()
      return [
        { id: 'sort-asc', label: `${mark(direction === 'asc')}${t('ui.menu.sortAsc')}`, run: () => grid.sort(target.column, 'asc') },
        { id: 'sort-desc', label: `${mark(direction === 'desc')}${t('ui.menu.sortDesc')}`, run: () => grid.sort(target.column, 'desc') },
        ...(direction === null ? [] : [{ id: 'sort-none', label: t('ui.menu.sortNone'), run: () => grid.sort(target.column, null) }]),
        // Freezing: this column and every visible column left of it stop scrolling sideways.
        { id: 'pin', label: `${mark(boundary === target.column)}${t('ui.menu.pinThrough')}`, separatorBefore: true, run: () => grid.pinThrough(target.column) },
        ...(boundary === undefined ? [] : [{ id: 'unpin', label: t('ui.menu.unpinColumns'), run: () => grid.unpin() }]),
        { id: 'filter', label: t('ui.menu.filter'), separatorBefore: true, run: () => grid.filter(target.column) },
        { id: 'autofit', label: t('ui.menu.autofit'), run: () => grid.autofit(target.column) },
        { id: 'hide', label: t('ui.menu.hide'), run: () => grid.hide(target.column) },
        { id: 'columns', label: t('ui.menu.columns'), run: () => grid.openColumnList() },
        ...COLUMN_COPY_FORMATS.map((format, index) => ({
          id: `copy-${format}`, label: copyFormatLabel(format), separatorBefore: index === 0,
          run: () => grid.copyColumn(target.column, format),
        })),
      ]
    },
  })
  add({
    id: 'dsh-data-center.gridRow', target: 'dcGridRow', order: 10,
    resolve: (target) => {
      const grid = gridMenuActionsFor(target.tabKey)
      if (grid === undefined) return []
      return rowMenuActions(grid, target.rowIndex)
    },
  })
  add({
    id: 'dsh-data-center.gridCell', target: 'dcGridCell', order: 10,
    resolve: (target) => {
      const grid = gridMenuActionsFor(target.tabKey)
      if (grid === undefined) return []
      return [
        { id: 'view', label: t('ui.menu.viewValue'), run: () => grid.viewCell(target.rowIndex, target.column) },
        ...rowMenuActions(grid, target.rowIndex, true),
      ]
    },
  })
  return () => { for (const dispose of disposers.splice(0).reverse()) dispose() }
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
  /** The freeze boundary column, or undefined while nothing is pinned. */
  pinBoundary(): string | undefined
  /** Freezes `column` and every visible column left of it; the same boundary again is a no-op. */
  pinThrough(column: string): void
  unpin(): void
  copyColumn(column: string, format: CopyFormat): Promise<void>
  copyRow(rowIndex: number, format: CopyFormat): Promise<void>
  viewRow(rowIndex: number): void
  viewCell(rowIndex: number, column: string): void
  rowEditState(rowIndex: number): { readonly canEdit: boolean; readonly canDelete: boolean; readonly disabledReason?: string }
  editRow(rowIndex: number): void
  deleteRow(rowIndex: number): void
}
const gridMenuHandlers = new Map<string, GridMenuActions>()
export function bindGridMenu(tabKey: string, actions: GridMenuActions): () => void {
  gridMenuHandlers.set(tabKey, actions)
  return () => { if (gridMenuHandlers.get(tabKey) === actions) gridMenuHandlers.delete(tabKey) }
}
export function gridMenuActionsFor(tabKey: string): GridMenuActions | undefined {
  return gridMenuHandlers.get(tabKey)
}
