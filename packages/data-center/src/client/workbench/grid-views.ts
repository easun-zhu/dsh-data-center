/**
 * Local grid views (sort / filters / hidden columns / manual widths) keyed by Host result id.
 * Bounded LRU: switching between many results never grows without limit, and results that were
 * released, cleared or whose tab closed are evicted explicitly by the result store's retention hook.
 */
export interface SortKey { readonly column: string; readonly direction: 'asc' | 'desc' }
export interface FilterRule { readonly column: string; readonly op: string; readonly value: string }
export interface GridViewState {
  readonly sort: readonly SortKey[]
  readonly filters: readonly FilterRule[]
  readonly hidden: readonly string[]
  readonly widths: Readonly<Record<string, number>>
}

export const DEFAULT_GRID_LIMIT = 48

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
