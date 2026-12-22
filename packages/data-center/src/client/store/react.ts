/**
 * React bindings for the feature stores. `useStoreSelector` re-renders the caller only when the
 * selected slice changes: the store's snapshots are immutable, so unchanged slices keep their
 * identity and `Object.is` decides. Selectors that build fresh collections should be paired with
 * `isEqual` or wrap the result in `useMemo` on a stable slice.
 */
import { useRef, useSyncExternalStore } from 'react'
import type { StateStore, Store } from './store.ts'

/** Both the bare external store and a `StateStore` (its `.store` member) are accepted. */
function externalOf<S>(store: Store<S> | StateStore<S>): Store<S> {
  return 'getSnapshot' in store ? store : store.store
}

export function useStoreState<S>(store: Store<S> | StateStore<S>): S {
  const external = externalOf(store)
  return useSyncExternalStore(external.subscribe, external.getSnapshot, external.getSnapshot)
}

export function useStoreSelector<S, R>(store: Store<S> | StateStore<S>, selector: (state: S) => R, isEqual: (left: R, right: R) => boolean = Object.is): R {
  const external = externalOf(store)
  const cache = useRef<{ state: S; selector: (state: S) => R; value: R } | undefined>(undefined)
  const getSnapshot = (): R => {
    const state = external.getSnapshot()
    const last = cache.current
    if (last !== undefined && last.state === state && last.selector === selector) return last.value
    const value = selector(state)
    // Equal slices keep the previous value so identity-only changes (a new inline selector) do not re-render.
    const stable = last !== undefined && isEqual(last.value, value) ? last.value : value
    cache.current = { state, selector, value: stable }
    return stable
  }
  return useSyncExternalStore(external.subscribe, getSnapshot, getSnapshot)
}

/** Shallow array equality for selectors that derive a list from a slice. */
export function sameArray<T>(left: readonly T[] | undefined, right: readonly T[]): boolean {
  if (left === right) return true
  if (left === undefined || left.length !== right.length) return false
  return left.every((item, index) => Object.is(item, right[index]))
}

/** Shallow record equality for selectors that derive a keyed map from a slice. */
export function sameKeys<T>(left: Readonly<Record<string, T>> | undefined, right: Readonly<Record<string, T>>): boolean {
  if (left === right) return true
  if (left === undefined) return false
  const keys = Object.keys(right)
  if (Object.keys(left).length !== keys.length) return false
  return keys.every((key) => Object.is(left[key], right[key]))
}
