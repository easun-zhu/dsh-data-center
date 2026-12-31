/**
 * Local grid views (sort / filters / column and row order / hidden columns / manual widths / frozen columns) keyed by Host result id.
 * Bounded LRU: switching between many results never grows without limit, and results that were
 * released, cleared or whose tab closed are evicted explicitly by the result store's retention hook.
 */
export interface SortKey { readonly column: string; readonly direction: 'asc' | 'desc' }
export interface FilterRule { readonly column: string; readonly op: string; readonly value: string }
export interface GridViewState {
  readonly sort: readonly SortKey[]
  readonly filters: readonly FilterRule[]
  /** Original result-column indexes in display order; absent means the server order. */
  readonly columnOrder?: readonly number[]
  /** Original result-row indexes in display order; absent means the server order. */
  readonly rowOrder?: readonly number[]
  readonly hidden: readonly string[]
  readonly widths: Readonly<Record<string, number>>
  /** Freeze boundary: this column and every visible column left of it stay put while the rest scrolls. */
  readonly pinnedThrough?: string
}

export const DEFAULT_GRID_LIMIT = 48
/** Width of the leading row-number column; it freezes together with the pinned columns. */
export const ROW_NUMBER_WIDTH = 52

export interface PinLayout {
  /** Names of the frozen columns: the boundary and every visible column left of it. */
  readonly frozen: ReadonlySet<string>
  /** The `left` of every frozen column, counted from the table's left edge past the row-number column. */
  readonly leftOf: ReadonlyMap<string, number>
  /** The boundary column; undefined when nothing is pinned or the boundary column is hidden. */
  readonly boundary: string | undefined
  /** Width that stays put while the rest scrolls (row-number column included); 0 when nothing is pinned. */
  readonly width: number
}

const NO_FROZEN: ReadonlySet<string> = new Set()
const NO_OFFSETS: ReadonlyMap<string, number> = new Map()
const NO_HIDDEN_INDEXES: ReadonlySet<number> = new Set()

/** Drops stale / duplicate indexes from a cached order and appends entries added since the cache entry. */
export function normalizeIndexOrder(saved: readonly number[] | undefined, itemCount: number): number[] {
  const count = Math.max(0, Math.trunc(itemCount))
  const order: number[] = []
  const seen = new Set<number>()
  for (const value of saved ?? []) {
    if (!Number.isInteger(value) || value < 0 || value >= count || seen.has(value)) continue
    seen.add(value)
    order.push(value)
  }
  for (let index = 0; index < count; index += 1) if (!seen.has(index)) order.push(index)
  return order
}

/** Column-specific alias kept for callers that make the axis explicit. */
export const normalizeColumnOrder = normalizeIndexOrder

/**
 * Moves one visible entry before or after another while keeping hidden/filtered entries in their
 * existing slots. `order` holds original indexes, so duplicate display names never collide.
 */
export function moveIndexOrder(
  order: readonly number[],
  source: number,
  target: number,
  after: boolean,
  hidden: ReadonlySet<number> = NO_HIDDEN_INDEXES,
): number[] {
  if (source === target) return [...order]
  const visible = order.filter((index) => !hidden.has(index))
  if (!visible.includes(source) || !visible.includes(target)) return [...order]
  const moved = visible.filter((index) => index !== source)
  const targetIndex = moved.indexOf(target)
  moved.splice(targetIndex + (after ? 1 : 0), 0, source)
  let visibleIndex = 0
  return order.map((index) => hidden.has(index) ? index : moved[visibleIndex++]!)
}

export const moveColumnOrder = moveIndexOrder

/**
 * Sticky offsets for a frozen region. `columns` are the visible columns in display order; hiding a
 * column left of the boundary just closes the gap, hiding the boundary itself lifts the freeze.
 */
export function computePinLayout(columns: readonly { readonly name: string }[], widthOf: (name: string) => number, pinnedThrough: string | undefined, leading = ROW_NUMBER_WIDTH): PinLayout {
  if (pinnedThrough === undefined) return { frozen: NO_FROZEN, leftOf: NO_OFFSETS, boundary: undefined, width: 0 }
  const frozen = new Set<string>()
  const leftOf = new Map<string, number>()
  let offset = leading
  let boundary: string | undefined
  for (const column of columns) {
    frozen.add(column.name)
    leftOf.set(column.name, offset)
    boundary = column.name
    offset += widthOf(column.name)
    if (column.name === pinnedThrough) break
  }
  if (boundary !== pinnedThrough) return { frozen: NO_FROZEN, leftOf: NO_OFFSETS, boundary: undefined, width: 0 }
  return { frozen, leftOf, boundary, width: offset }
}

export class GridViewCache {
  readonly #limit: number
  readonly #entries = new Map<string, GridViewState>()

  constructor(limit = DEFAULT_GRID_LIMIT) {
    this.#limit = Math.max(1, Math.trunc(limit))
  }

  get size(): number { return this.#entries.size }

  get(key: string): GridViewState | undefined {
    const entry = this.#entries.get(key)
    if (entry !== undefined) {
      // Re-insert so Map iteration order tracks recency.
      this.#entries.delete(key)
      this.#entries.set(key, entry)
    }
    return entry
  }

  set(key: string, view: GridViewState): void {
    this.#entries.delete(key)
    this.#entries.set(key, view)
    while (this.#entries.size > this.#limit) {
      const oldest = this.#entries.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.#entries.delete(oldest)
    }
  }

  delete(key: string): boolean { return this.#entries.delete(key) }

  /** Drops every entry whose key is not in `keys`; returns the number evicted. */
  retainOnly(keys: Iterable<string>): number {
    const live = new Set(keys)
    let evicted = 0
    for (const key of [...this.#entries.keys()]) {
      if (!live.has(key)) { this.#entries.delete(key); evicted += 1 }
    }
    return evicted
  }

  clear(): void { this.#entries.clear() }
}

export const gridViewCache = new GridViewCache()
