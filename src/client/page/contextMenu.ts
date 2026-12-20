/**
 * Right-click menus (user request, M1 round 1; grid menus M4 round 3): actions are contributed to DSH's shared
 * `contextMenus` service (`@deepseek-ai/dsh-client-ui-context-menu`), which owns keyboard gestures, focus,
 * viewport placement and the popup itself. The entry registers one contribution per target kind —
 * `dcConnection` for connection rows (client/index.ts), `dcGridColumn` / `dcGridRow` for the data grid (the
 * values come from client/grid/menu-bridge.ts, which also bridges the actions to the mounted grid) — and
 * elements bind the gesture through the `useContextMenu` prop the service injects into every Slot scope, or —
 * when the service is not mounted — fall back to a plain contextmenu handler that calls `ctx.contextMenus.open()`
 * through the entry (or does nothing, keeping the native menu).
 *
 * Only the trigger-prop type is taken from the package; the rest is a local slice so the bundle and the
 * type-check do not depend on the package's own (dev-only) type dependencies.
 */
import type { ContextMenuTargetMap, ContextMenuTriggerProps } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { GridCellMenuValue, GridColumnMenuValue, GridMenuTarget, GridRowMenuValue } from '../grid/index.ts'

declare module '@deepseek-ai/dsh-client-ui-context-menu/client' {
  interface ContextMenuTargetMap {
    /** One saved connection row of the database workbench (dsh-data-center). */
    dcConnection: {
      readonly connectionId: string
      readonly name: string
    }
    /** A column header of a data grid (M4 round 3). */
    dcGridColumn: GridColumnMenuValue
    /** A row of a data grid, by the number the grid shows. */
    dcGridRow: GridRowMenuValue
    /** One cell of a data grid (M4 round 7: 查看值). */
    dcGridCell: GridCellMenuValue
  }
}

export type MenuTargetKind = 'dcConnection' | 'dcGridColumn' | 'dcGridRow' | 'dcGridCell'

export interface ConnectionMenuValue {
  readonly connectionId: string
  readonly name: string
}

export interface ConnectionMenuTarget {
  readonly kind: 'dcConnection'
  readonly value: ConnectionMenuValue
}

export type MenuTarget = ConnectionMenuTarget | GridMenuTarget

/** The fields of the service's `MenuAction` this plugin uses. */
export interface ConnectionMenuAction {
  readonly id: string
  readonly label: string
  readonly danger?: boolean
  readonly separatorBefore?: boolean
  readonly run?: () => void | Promise<void>
}
export type MenuAction = ConnectionMenuAction

export interface MenuContribution<K extends MenuTargetKind = MenuTargetKind> {
  readonly id: string
  readonly target: K
  readonly order: number
  readonly resolve: (target: ContextMenuTargetMap[K]) => readonly ConnectionMenuAction[]
}

/** The slice of `ctx.contextMenus` the entry uses. */
export interface ContextMenusLike {
  register(contribution: MenuContribution<'dcConnection'> | MenuContribution<'dcGridColumn'> | MenuContribution<'dcGridRow'> | MenuContribution<'dcGridCell'>): () => void
  open(target: MenuTarget, point: { readonly x: number; readonly y: number }): void
  notify(text: string, success?: boolean): void
}

export function connectionTarget(connectionId: string, name: string): ConnectionMenuTarget {
  return { kind: 'dcConnection', value: { connectionId, name } }
}

/** The slice of `useContextMenu` the rows use. */
export interface ContextMenuBindingsLike {
  getTriggerProps(target: MenuTarget, handlers?: ContextMenuTriggerProps): ContextMenuTriggerProps
}

/**
 * What the context-menu service injects into every Slot scope: a hook-shaped function that returns the
 * bindings (`useContextMenu()` → `{ getTriggerProps }`), not the bindings themselves (M1 UI round 1).
 */
export type UseContextMenuLike = () => ContextMenuBindingsLike

/** Opens the shared popup at a viewport point; supplied by the entry when the service is mounted. */
export type OpenContextMenu = (target: MenuTarget, point: { readonly x: number; readonly y: number }) => void

/** Without the service's bindings: a plain contextmenu handler that opens the popup through the entry. */
export function fallbackContextMenu(open: OpenContextMenu | undefined): ContextMenuBindingsLike {
  return {
    getTriggerProps: (target, handlers) => ({
      ...handlers,
      onContextMenu: (event) => {
        handlers?.onContextMenu?.(event)
        if (event.defaultPrevented || open === undefined) return
        event.preventDefault()
        open(target, { x: event.clientX, y: event.clientY })
      },
    }),
  }
}
