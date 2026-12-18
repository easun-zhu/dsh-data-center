/**
 * Right-click menu for connection rows (user request, M1 round 1): actions are contributed to DSH's shared
 * `contextMenus` service (`@deepseek-ai/dsh-client-ui-context-menu`), which owns keyboard gestures, focus,
 * viewport placement and the popup itself. The entry registers one contribution for the `dcConnection`
 * target kind (client/index.ts); rows bind the gesture through the `useContextMenu` prop the service injects
 * into every Slot scope, or — when the service is not mounted — fall back to a plain contextmenu handler
 * that calls `ctx.contextMenus.open()` through the entry (or does nothing, keeping the native menu).
 *
 * Only the trigger-prop type is taken from the package; the rest is a local slice so the bundle and the
 * type-check do not depend on the package's own (dev-only) type dependencies.
 */
import type { ContextMenuTriggerProps } from '@deepseek-ai/dsh-client-ui-context-menu/client'

declare module '@deepseek-ai/dsh-client-ui-context-menu/client' {
  interface ContextMenuTargetMap {
    /** One saved connection row of the database workbench (dsh-data-center). */
    dcConnection: {
      readonly connectionId: string
      readonly name: string
    }
  }
}

export interface ConnectionMenuValue {
  readonly connectionId: string
  readonly name: string
}

export interface ConnectionMenuTarget {
  readonly kind: 'dcConnection'
  readonly value: ConnectionMenuValue
}

/** The fields of the service's `MenuAction` this plugin uses. */
export interface ConnectionMenuAction {
  readonly id: string
  readonly label: string
  readonly danger?: boolean
  readonly separatorBefore?: boolean
  readonly run?: () => void | Promise<void>
}

/** The slice of `ctx.contextMenus` the entry uses. */
export interface ContextMenusLike {
  register(contribution: {
    readonly id: string
    readonly target: 'dcConnection'
    readonly order: number
    readonly resolve: (target: ConnectionMenuValue) => readonly ConnectionMenuAction[]
  }): () => void
  open(target: ConnectionMenuTarget, point: { readonly x: number; readonly y: number }): void
  notify(text: string, success?: boolean): void
}

export function connectionTarget(connectionId: string, name: string): ConnectionMenuTarget {
  return { kind: 'dcConnection', value: { connectionId, name } }
}

/** The slice of `useContextMenu` the rows use. */
export interface ContextMenuBindingsLike {
  getTriggerProps(target: ConnectionMenuTarget, handlers?: ContextMenuTriggerProps): ContextMenuTriggerProps
}

/**
 * What the context-menu service injects into every Slot scope: a hook-shaped function that returns the
 * bindings (`useContextMenu()` → `{ getTriggerProps }`), not the bindings themselves (M1 UI round 1).
 */
export type UseContextMenuLike = () => ContextMenuBindingsLike

/** Opens the shared popup at a viewport point; supplied by the entry when the service is mounted. */
export type OpenContextMenu = (target: ConnectionMenuTarget, point: { readonly x: number; readonly y: number }) => void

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
