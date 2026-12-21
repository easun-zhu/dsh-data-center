/**
 * Pane geometry the user drags (design §4 splitters, M4 round 13): the connection list's width and
 * collapse, and the results pane's share of the work area's height. Held in memory for the session like
 * the AI pane's width (M2); the Host's `preferences.layout` slot is where these would persist later.
 */
import { createStore, type Store } from './snapshot.ts'

export const CONNECTIONS_WIDTH = { min: 160, default: 240, max: 560 } as const
/** The collapsed connection list is a rail, like the AI pane's. */
export const CONNECTIONS_RAIL_WIDTH = 36
/** The results pane's height as a share of the work area's height (flex-basis), so it keeps its proportion when the window resizes. */
export const RESULTS_SHARE = { min: 0.15, default: 0.45, max: 0.85 } as const

export interface LayoutState {
  readonly connectionsWidth: number
  readonly connectionsCollapsed: boolean
  readonly resultsShare: number
}

export interface LayoutStore extends Store<LayoutState> {
  setConnectionsWidth(px: number): void
  setConnectionsCollapsed(collapsed: boolean): void
  setResultsShare(share: number): void
}

export function createLayoutStore(): LayoutStore {
  const store = createStore<LayoutState>({
    connectionsWidth: CONNECTIONS_WIDTH.default, connectionsCollapsed: false, resultsShare: RESULTS_SHARE.default,
  })
  return {
    ...store,
    setConnectionsWidth(px) {
      if (!Number.isFinite(px)) return
      const width = Math.min(CONNECTIONS_WIDTH.max, Math.max(CONNECTIONS_WIDTH.min, Math.round(px)))
      store.update((s) => (s.connectionsWidth === width ? s : { ...s, connectionsWidth: width }))
    },
    setConnectionsCollapsed(collapsed) { store.update((s) => (s.connectionsCollapsed === collapsed ? s : { ...s, connectionsCollapsed: collapsed })) },
    setResultsShare(share) {
      if (!Number.isFinite(share)) return
      const next = Math.min(RESULTS_SHARE.max, Math.max(RESULTS_SHARE.min, share))
      store.update((s) => (s.resultsShare === next ? s : { ...s, resultsShare: next }))
    },
  }
}
