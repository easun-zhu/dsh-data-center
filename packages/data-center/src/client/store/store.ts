/**
 * Minimal external-store primitive behind every feature store: one immutable snapshot, change
 * notifications, and identity-preserving updates (an update that returns the current object notifies
 * nobody, so polling or re-fetching unchanged data never re-renders the tree).
 */
export interface Store<S> {
  readonly getSnapshot: () => S
  readonly subscribe: (listener: () => void) => () => void
}

export interface StateStore<S> {
  readonly store: Store<S>
  get(): S
  /** Replaces the snapshot unless the value is identical to the current one. */
  set(next: S): boolean
  /** Derives the next snapshot; returning the current object is a no-op. */
  update(reducer: (current: S) => S): boolean
  readonly listenerCount: () => number
}

export function createStateStore<S>(initial: S): StateStore<S> {
  let current = initial
  const listeners = new Set<() => void>()
  const commit = (next: S): boolean => {
    if (Object.is(next, current)) return false
    current = next
    for (const listener of [...listeners]) listener()
    return true
  }
  return {
    store: {
      getSnapshot: () => current,
      subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    },
    get: () => current,
    set: (next) => commit(next),
    update: (reducer) => commit(reducer(current)),
    listenerCount: () => listeners.size,
  }
}

/** Shallow record equality (same keys, `Object.is` values). */
export function sameRecord<T>(left: Readonly<Record<string, T>> | undefined, right: Readonly<Record<string, T>>): boolean {
  if (left === right) return true
  if (left === undefined) return false
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) if (!Object.is(left[key], right[key])) return false
  return true
}

/** Returns `current` when it is shallowly equal to `next`, so unchanged slices keep their identity. */
export function retainRecord<T>(current: Readonly<Record<string, T>> | undefined, next: Readonly<Record<string, T>>): Readonly<Record<string, T>> {
  return sameRecord(current, next) ? current! : next
}

export function retainArray<T>(current: readonly T[] | undefined, next: readonly T[]): readonly T[] {
  if (current === next) return current
  if (current !== undefined && current.length === next.length && current.every((item, index) => Object.is(item, next[index]))) return current
  return next
}

export function withoutKeys<T>(record: Readonly<Record<string, T>>, drop: (key: string) => boolean): Readonly<Record<string, T>> {
  let changed = false
  const next: Record<string, T> = {}
  for (const [key, value] of Object.entries(record)) {
    if (drop(key)) { changed = true; continue }
    next[key] = value
  }
  return changed ? next : record
}

export function withKey<T>(record: Readonly<Record<string, T>>, key: string, value: T): Readonly<Record<string, T>> {
  return Object.is(record[key], value) ? record : { ...record, [key]: value }
}

export function withoutKey<T>(record: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

/** Monotonic per-key sequence tokens: a late response for an older token is dropped by its writer. */
export class Sequence {
  readonly #tokens = new Map<string, number>()

  /** Starts a new attempt for `key` and returns its token. */
  begin(key: string): number {
    const token = (this.#tokens.get(key) ?? 0) + 1
    this.#tokens.set(key, token)
    return token
  }

  current(key: string): number { return this.#tokens.get(key) ?? 0 }

  isCurrent(key: string, token: number): boolean { return this.#tokens.get(key) === token }

  /** Invalidates in-flight attempts for `key` without starting a new one. */
  invalidate(key: string): void { this.begin(key) }

  clear(): void { this.#tokens.clear() }
}

/** Minimal listener set for store-to-store notifications wired by the composer (never module globals). */
export type Listener<T> = (value: T) => void

export interface Emitter<T> {
  readonly listen: (listener: Listener<T>) => () => void
  readonly emit: (value: T) => void
  readonly size: () => number
}

export function createEmitter<T>(): Emitter<T> {
  const listeners = new Set<Listener<T>>()
  return {
    listen: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    emit: (value) => { for (const listener of [...listeners]) listener(value) },
    size: () => listeners.size,
  }
}
