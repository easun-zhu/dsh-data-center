/**
 * Keyboard roaming (M4 round 9, D34): one pure function for every roving-tabindex widget — tab lists,
 * list boxes, the grid. The DOM widgets call it from their keydown handler and move focus to the answer;
 * keeping the arithmetic here makes the behaviour testable in Node and identical everywhere.
 */

export interface RovingOptions {
  /** `horizontal` answers ArrowLeft / ArrowRight (tab lists), `vertical` ArrowUp / ArrowDown (lists, grids). Default: horizontal. */
  readonly axis?: 'horizontal' | 'vertical'
  /** Wrap past the ends (DSH `SegmentedTabs` does); the default clamps, which is what a grid wants. */
  readonly loop?: boolean
}

/**
 * The index focus should move to for `key`, or null when the key is not a roaming key (the caller leaves
 * the event alone). `count` is the number of stops; an empty widget answers null for everything.
 */
export function rovingIndex(key: string, index: number, count: number, options: RovingOptions = {}): number | null {
  if (count <= 0) return null
  const vertical = options.axis === 'vertical'
  const loop = options.loop === true
  const forward = vertical ? 'ArrowDown' : 'ArrowRight'
  const backward = vertical ? 'ArrowUp' : 'ArrowLeft'
  let next: number
  switch (key) {
    case forward: next = index + 1; break
    case backward: next = index - 1; break
    case 'Home': next = 0; break
    case 'End': next = count - 1; break
    default: return null
  }
  if (loop) return ((next % count) + count) % count
  return Math.max(0, Math.min(count - 1, next))
}

/** Modifier-free navigation keys only: a Ctrl+Arrow or Alt+Home is the browser's (or an editor's), never a roam. Accepts React's and the DOM's keyboard events. */
export function isPlainKey(event: { readonly ctrlKey: boolean; readonly altKey: boolean; readonly metaKey: boolean; readonly shiftKey: boolean; readonly isComposing?: boolean; readonly nativeEvent?: { readonly isComposing?: boolean } }): boolean {
  return !event.ctrlKey && !event.altKey && !event.metaKey && !event.isComposing && !event.nativeEvent?.isComposing
}

/** The focusable stops inside a container, in DOM order, skipping disabled and hidden ones (DSH's `focusable` selector). */
export const FOCUSABLE_SELECTOR = 'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]'

/**
 * Where Tab goes inside a dialog: `first` / `last` when focus would leave the container, else null (the
 * browser's own order is fine). Focus outside the container counts as "would leave".
 */
export function tabWrapTarget(event: { readonly shiftKey: boolean }, container: HTMLElement, active: Element | null): 'first' | 'last' | null {
  const items = [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((item) => !item.closest('[inert], [hidden]'))
  const first = items[0] ?? container
  const last = items[items.length - 1] ?? container
  const atEdge = event.shiftKey ? active === first : active === last
  if (active === container || !container.contains(active) || atEdge) return event.shiftKey ? 'last' : 'first'
  return null
}

/** The focused cell in grid coordinates: `row` indexes `rows` (−1 = none yet), `col` indexes `columns`. */
export interface GridFocus {
  readonly row: number
  readonly col: number
}

/**
 * Where a roaming key moves the focused cell (pure): arrows step one row / column, PageUp / PageDown a
 * window of `page` rows, Home / End the row's first / last column, with Ctrl the grid's first / last cell.
 * Clamped to the grid; null for keys that are not roaming.
 */
export function gridFocusStep(key: string, focus: GridFocus, rows: number, cols: number, page: number, modifiers: { readonly ctrlKey: boolean; readonly metaKey: boolean }): GridFocus | null {
  const clamp = (value: number, max: number): number => Math.max(0, Math.min(max, value))
  const ctrl = modifiers.ctrlKey || modifiers.metaKey
  const row = clamp(focus.row, rows - 1)
  const col = clamp(focus.col, cols - 1)
  switch (key) {
    case 'ArrowUp': return { row: clamp(row - 1, rows - 1), col }
    case 'ArrowDown': return { row: clamp(row + 1, rows - 1), col }
    case 'ArrowLeft': return { row, col: clamp(col - 1, cols - 1) }
    case 'ArrowRight': return { row, col: clamp(col + 1, cols - 1) }
    case 'PageUp': return { row: clamp(row - Math.max(1, page), rows - 1), col }
    case 'PageDown': return { row: clamp(row + Math.max(1, page), rows - 1), col }
    case 'Home': return ctrl ? { row: 0, col: 0 } : { row, col: 0 }
    case 'End': return ctrl ? { row: rows - 1, col: cols - 1 } : { row, col: cols - 1 }
    default: return null
  }
}
