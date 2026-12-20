/**
 * "Open this object" requests (M4 round 6, D28): the connection list's search results live outside the
 * connection's detail tab, and the detail's selection (database → table / routine → section) is local
 * state of a component that may already be mounted. So a search hit files a request here; the detail
 * of that connection consumes it on mount and whenever a new one arrives, then clears it. One request
 * at a time: a second request replaces the first.
 */
import type { ObjectHitKind } from '../../shared/index.ts'
import { createStore, type Store } from './snapshot.ts'

export type DetailSection = 'data' | 'columns' | 'indexes' | 'foreignKeys' | 'ddl' | 'tables' | 'routines' | 'sessions'

export interface DetailRequest {
  readonly connectionId: string
  readonly database: string
  readonly schema?: string
  /** A table or view to open (its detail tab); absent for a routine. */
  readonly table?: { readonly name: string; readonly kind: 'table' | 'view' }
  /** A procedure or function to open; absent for a table. */
  readonly routine?: { readonly name: string; readonly kind: Extract<ObjectHitKind, 'procedure' | 'function'> }
  /** The section the detail lands on; the detail's own default when absent. */
  readonly section?: DetailSection
}

export interface DetailRequestState {
  readonly pending: DetailRequest | null
}

export interface DetailRequestStore extends Store<DetailRequestState> {
  request(request: DetailRequest): void
  /** Takes the pending request away (the detail that applied it calls this). */
  consume(): DetailRequest | null
}

export function createDetailRequestStore(): DetailRequestStore {
  const store = createStore<DetailRequestState>({ pending: null })
  return {
    ...store,
    request(request) { store.update(() => ({ pending: request })) },
    consume() {
      const { pending } = store.getSnapshot()
      if (pending !== null) store.update(() => ({ pending: null }))
      return pending
    },
  }
}
