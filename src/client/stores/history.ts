/**
 * Execution history mirror (M4 round 6, D29): the owner's manual runs as the Host keeps them (a ring of
 * the last 500, SQL clipped to 64 KB). The panel pages newest-first with the row key as the cursor;
 * "more" asks for the page after the oldest row held. Only the Host writes rows — a run that just
 * finished shows up on the next load, which the results store triggers after each run.
 */
import type { ErrorInfo, HistoryEntry, HistoryOptions } from '../../shared/index.ts'
import { unwrap, type DatabaseApi } from '../remote/index.ts'
import { toErrorInfo } from './connections.ts'
import { createStore, type Store } from './snapshot.ts'

/** Rows per page (the design's "最近 100 条"). */
export const HISTORY_PAGE = 100

export interface HistoryViewState {
  /** The connection filter: null = every connection. */
  readonly connectionId: string | null
  readonly entries: readonly HistoryEntry[]
  readonly loading: boolean
  readonly error: ErrorInfo | null
  /** Set when the last page was short: nothing older is held. */
  readonly exhausted: boolean
  /** The switch (D29): null before the Host answered, meaning "on". */
  readonly options: HistoryOptions | null
}

export interface HistoryStore extends Store<HistoryViewState> {
  /** (Re)loads the first page for `connectionId` (null = all connections). */
  load(connectionId: string | null): Promise<void>
  /** Appends the next page. */
  more(): Promise<void>
  remove(key: string): Promise<void>
  clear(): Promise<void>
  setEnabled(enabled: boolean): Promise<void>
}

export function createHistoryStore(api: DatabaseApi): HistoryStore {
  const store = createStore<HistoryViewState>({ connectionId: null, entries: [], loading: false, error: null, exhausted: false, options: null })
  /** The load whose answer is awaited; a newer one supersedes it. */
  let token: symbol | null = null
  void (async () => {
    try {
      const options = await unwrap(api.historyOptions())
      store.update((s) => ({ ...s, options }))
    } catch {
      /* The switch stays unknown = on; the panel still loads. */
    }
  })()
  return {
    ...store,
    async load(connectionId) {
      const mine = Symbol(connectionId ?? '*')
      token = mine
      store.update((s) => ({ ...s, connectionId, loading: true, error: null }))
      try {
        const entries = await unwrap(api.listHistory(connectionId, HISTORY_PAGE, null))
        if (token !== mine) return
        store.update((s) => ({ ...s, entries, loading: false, exhausted: entries.length < HISTORY_PAGE }))
      } catch (error) {
        if (token !== mine) return
        store.update((s) => ({ ...s, loading: false, error: toErrorInfo(error) }))
      }
    },
    async more() {
      const { entries, connectionId, loading, exhausted } = store.getSnapshot()
      if (loading || exhausted || entries.length === 0) return
      const mine = Symbol('more')
      token = mine
      store.update((s) => ({ ...s, loading: true }))
      try {
        const page = await unwrap(api.listHistory(connectionId, HISTORY_PAGE, entries[entries.length - 1]!.key))
        if (token !== mine) return
        store.update((s) => ({ ...s, entries: [...s.entries, ...page], loading: false, exhausted: page.length < HISTORY_PAGE }))
      } catch (error) {
        if (token !== mine) return
        store.update((s) => ({ ...s, loading: false, error: toErrorInfo(error) }))
      }
    },
    async remove(key) {
      try {
        await unwrap(api.deleteHistory(key))
        store.update((s) => ({ ...s, entries: s.entries.filter((entry) => entry.key !== key) }))
      } catch (error) {
        store.update((s) => ({ ...s, error: toErrorInfo(error) }))
      }
    },
    async clear() {
      try {
        await unwrap(api.clearHistory())
        store.update((s) => ({ ...s, entries: [], exhausted: true, error: null }))
      } catch (error) {
        store.update((s) => ({ ...s, error: toErrorInfo(error) }))
      }
    },
    async setEnabled(enabled) {
      const previous = store.getSnapshot().options
      store.update((s) => ({ ...s, options: { enabled } }))
      try {
        await unwrap(api.saveHistoryOptions({ enabled }))
      } catch (error) {
        store.update((s) => ({ ...s, options: previous, error: toErrorInfo(error) }))
      }
    },
  }
}
