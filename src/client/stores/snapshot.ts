/**
 * Minimal snapshot store (design §12): plain data in, immutable snapshots out, React reads through
 * `useSyncExternalStore`. Stores mirror the Host; they never decide anything the Host decides.
 */
import { useSyncExternalStore } from 'react'

export interface Store<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
  /** Replaces the snapshot; listeners are notified once, synchronously. */
  set(next: T): void
  update(fn: (previous: T) => T): void
}

export function createStore<T>(initial: T): Store<T> {
  let current = initial
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const listener of listeners) listener() }
  return {
    getSnapshot: () => current,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    set: (next) => { current = next; notify() },
    update: (fn) => { const next = fn(current); if (next !== current) { current = next; notify() } },
  }
}

export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}
