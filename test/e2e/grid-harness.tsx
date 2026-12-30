/**
 * Result-grid harness for the browser E2E, bundled by `test/e2e/browser-e2e.ts` and executed in headless
 * Chromium. It mounts the REAL `ResultGrid` from source (with the production stylesheet) inside a
 * minimal WorkbenchContext, seeds the view cache with a freeze boundary, scrolls the grid sideways and
 * records the sticky-column geometry on `window.__dcGridE2e`.
 */
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { WorkbenchContext, type WorkbenchContextValue } from '../../packages/data-center/src/client/workbench/bridge.ts'
import { ResultGrid } from '../../packages/data-center/src/client/workbench/ResultGrid.tsx'
import { gridViewCache } from '../../packages/data-center/src/client/workbench/grid-views.ts'
import { createStateStore } from '../../packages/data-center/src/client/store/store.ts'
import css from '../../packages/data-center/src/client/workbench.css'
import type { CellValue, ColumnMetadata, ResultSetInfo } from '../../packages/data-center/src/shared/types.ts'

interface Geometry {
  scrollLeft: number
  /** Distance from the scroll container's left edge to each cell of the first data row, by column name. */
  leftOf: Record<string, number>
  /** The same for the header cells. */
  headerLeftOf: Record<string, number>
  /** Cell widths by column name. */
  widthOf: Record<string, number>
}

interface GridHarnessState {
  done: boolean
  phase: string
  errors: string[]
  checks: Record<string, boolean>
  style?: { readonly attribute?: string; readonly right: string; readonly bottom: string; readonly rightStyle: string; readonly bottomStyle: string }
  geometry?: { readonly pinned: Geometry; readonly lifted: Geometry }
}

const state: GridHarnessState = { done: false, phase: 'boot', errors: [], checks: {} }
;(window as unknown as { __dcGridE2e: GridHarnessState }).__dcGridE2e = state
window.addEventListener('error', (event) => { state.errors.push(`error: ${event.message}`) })
window.addEventListener('unhandledrejection', (event) => { state.errors.push(`unhandledrejection: ${String((event as PromiseRejectionEvent).reason)}`) })

const style = document.createElement('style')
style.textContent = css
document.head.appendChild(style)

const COLUMNS = 12
const ROWS = 40
const columns: ColumnMetadata[] = Array.from({ length: COLUMNS }, (_unused, index) =>
  ({ name: `c${index}`, ordinal: index, nativeType: index === 0 ? 'INTEGER' : 'TEXT', logicalType: index === 0 ? 'integer' : 'text', nullable: true, editable: false, generated: false, identity: false }))
const rows: (readonly CellValue[])[] = Array.from({ length: ROWS }, (_unused, row) => columns.map((_column, column) =>
  column === 0 ? { kind: 'number', value: row + 1 } : { kind: 'text', value: `r${row}c${column}` }))
const result: ResultSetInfo = {
  resultId: 'r1' as ResultSetInfo['resultId'], runId: 'run-1' as ResultSetInfo['runId'], statementIndex: 0, resultIndex: 0, columns,
  scope: { connectionId: 'c1', connectionRevision: 1, driverId: 'fake', productId: 'fake', driverVersion: '0', namespace: [], access: 'read-write' }, generationId: 'g1',
  rowCount: ROWS, byteCount: 0, hasMore: false, sourceClosed: true, sourceState: 'closed', truncated: [], createdAt: 0, expiresAt: 0, activeFetch: false,
}

const gridPreferences = createStateStore({
  prefs: { preferences: { results: { gridStyle: 'grid', zebraStripes: false, fieldAlignment: 'center' } } },
})
const context = {
  stores: {
    editor: { store: createStateStore({ tabs: [], activeTabId: null, detailTabs: [], activeDetailId: undefined, detailFocus: undefined, selectedConnectionId: '', hydrated: true }) },
    connections: { store: createStateStore({ connections: [], drivers: { apiVersion: 3, packs: [] } }) },
    preferences: { store: gridPreferences },
  },
  contextMenu: { getTriggerProps: (_target: unknown, extra?: Record<string, unknown>) => extra ?? {} },
} as unknown as WorkbenchContextValue

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const startedAt = performance.now()
  while (!predicate()) {
    if (performance.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await wait(25)
  }
}

/** Scrolls the grid sideways by 400px and measures where every cell of the first data row ended up. */
async function measure(): Promise<Geometry> {
  await waitFor(() => document.querySelector('[data-dc-grid-virtual] tbody tr[data-dc-row]') !== null, 10_000, 'grid rows')
  const container = document.querySelector<HTMLElement>('[data-dc-grid-virtual]')!
  container.scrollLeft = 400
  container.dispatchEvent(new Event('scroll'))
  await wait(50)
  const origin = container.getBoundingClientRect().left
  const leftOf: Record<string, number> = {}
  const headerLeftOf: Record<string, number> = {}
  const widthOf: Record<string, number> = {}
  for (const cell of document.querySelectorAll<HTMLElement>('[data-dc-row="0"] [data-dc-column]')) leftOf[cell.dataset.dcColumn!] = Math.round(cell.getBoundingClientRect().left - origin)
  for (const cell of document.querySelectorAll<HTMLElement>('thead th[data-dc-column]')) { headerLeftOf[cell.dataset.dcColumn!] = Math.round(cell.getBoundingClientRect().left - origin); widthOf[cell.dataset.dcColumn!] = Math.round(cell.getBoundingClientRect().width) }
  const rowHeader = document.querySelector<HTMLElement>('[data-dc-row="0"] [data-dc-grid-col="0"]')!
  const headerCorner = document.querySelector<HTMLElement>('thead th[aria-colindex="1"]')!
  return { scrollLeft: container.scrollLeft, leftOf: { ...leftOf, '#': Math.round(rowHeader.getBoundingClientRect().left - origin) }, headerLeftOf: { ...headerLeftOf, '#': Math.round(headerCorner.getBoundingClientRect().left - origin) }, widthOf }
}

let root: Root | undefined
async function mount(pinnedThrough: string | undefined, hidden: readonly string[]): Promise<void> {
  root?.unmount()
  root = createRoot(document.getElementById('root')!)
  gridViewCache.set('r1', { sort: [], filters: [], hidden, widths: {}, ...(pinnedThrough === undefined ? {} : { pinnedThrough }) })
  root.render(React.createElement(WorkbenchContext.Provider, { value: context },
    React.createElement('div', { style: { width: 600, height: 320, display: 'flex', flexDirection: 'column' } },
      React.createElement(ResultGrid, { result, rows, busy: false, fetching: false, tabKey: 'tab-1', onFetchMore: () => undefined, onFetchAll: async () => undefined }))))
  await waitFor(() => document.querySelector('[data-dc-grid-virtual] tbody tr[data-dc-row]') !== null, 10_000, 'grid mount')
}

async function main(): Promise<void> {
  document.body.style.margin = '0'
  await mount('c2', [])
  const pinned = await measure()
  state.phase = 'pinned'
  const table = document.querySelector<HTMLElement>('table.dc-grid-table')!
  const firstCell = document.querySelector<HTMLElement>('[data-dc-row="0"] .dc-grid-td')!
  const computed = getComputedStyle(firstCell)
  state.style = { attribute: table.dataset.dcGridStyle, right: computed.borderRightWidth, bottom: computed.borderBottomWidth, rightStyle: computed.borderRightStyle, bottomStyle: computed.borderBottomStyle }
  state.checks.gridStyleApplied = table.dataset.dcGridStyle === 'grid'
  state.checks.cellBorders = computed.borderRightWidth !== '0px' && computed.borderBottomWidth !== '0px'
  const numberCell = document.querySelector<HTMLElement>('[data-dc-row="0"] [data-dc-column="c0"]')!
  const textCell = document.querySelector<HTMLElement>('[data-dc-row="0"] [data-dc-column="c1"]')!
  state.checks.fieldAlignmentDefaultCenter = table.dataset.dcGridAlignment === 'center'
    && getComputedStyle(numberCell).textAlign === 'center'
    && getComputedStyle(textCell).textAlign === 'center'
  // Expected: the row-number column and c0..c2 keep their places; c3 (first scrolling column) moved left by the scroll.
  const leading = 52
  const frozenExpected = (name: string): number => leading + Array.from({ length: Number(name.slice(1)) }, (_unused, index) => pinned.widthOf[`c${index}`]!).reduce((sum, width) => sum + width, 0)
  state.checks.scrolled = pinned.scrollLeft === 400
  state.checks.rowNumberFrozen = pinned.leftOf['#'] === 0 && pinned.headerLeftOf['#'] === 0
  state.checks.frozenColumnsStay = ['c0', 'c1', 'c2'].every((name) => pinned.leftOf[name] === frozenExpected(name) && pinned.headerLeftOf[name] === frozenExpected(name))
  const c3Static = leading + ['c0', 'c1', 'c2'].reduce((sum, name) => sum + pinned.widthOf[name]!, 0)
  state.checks.restScrolls = pinned.leftOf['c3'] === c3Static - 400 && pinned.headerLeftOf['c3'] === c3Static - 400
  state.checks.frozenClasses = document.querySelectorAll('[data-dc-grid-pinned]').length > 0 && document.querySelectorAll('.dc-grid-pin-edge').length > 0

  // Hiding the boundary column lifts the freeze: nothing stays put any more.
  await mount('c2', ['c2'])
  const lifted = await measure()
  state.phase = 'lifted'
  state.checks.liftedScrolled = lifted.scrollLeft === 400
  state.checks.liftedNothingFrozen = lifted.leftOf['#'] === -400 && lifted.leftOf['c0'] === 52 - 400

  // The zebra-stripe switch is independent: it applies live on top of a non-bordered layout.
  gridPreferences.update((current) => ({
    ...current,
    prefs: { preferences: { results: { ...current.prefs.preferences.results, gridStyle: 'clean', zebraStripes: true, fieldAlignment: 'right' } } },
  }))
  await waitFor(() => {
    const current = document.querySelector<HTMLElement>('table.dc-grid-table')
    return current?.dataset.dcGridStyle === 'clean' && current.hasAttribute('data-dc-grid-zebra') && current.dataset.dcGridAlignment === 'right'
  }, 5_000, 'live clean + zebra style + right alignment')
  const cleanTable = document.querySelector<HTMLElement>('table.dc-grid-table')!
  const normalCell = document.querySelector<HTMLElement>('[data-dc-row="0"] .dc-grid-td')!
  const stripedCell = document.querySelector<HTMLElement>('[data-dc-row="1"] .dc-grid-td')!
  state.checks.liveStyleSync = cleanTable.dataset.dcGridStyle === 'clean' && cleanTable.hasAttribute('data-dc-grid-zebra')
  state.checks.fieldAlignmentLiveRight = cleanTable.dataset.dcGridAlignment === 'right'
    && getComputedStyle(normalCell).textAlign === 'right'
    && getComputedStyle(document.querySelector<HTMLElement>('[data-dc-row="0"] [data-dc-column="c1"]')!).textAlign === 'right'
  state.checks.zebraCombined = getComputedStyle(normalCell).backgroundColor !== getComputedStyle(stripedCell).backgroundColor
    && getComputedStyle(normalCell).borderRightWidth === '0px'
  state.geometry = { pinned, lifted }
  state.phase = 'done'
  state.done = true
}

void main().catch((error: unknown) => {
  state.errors.push(String(error instanceof Error ? error.stack ?? error.message : error))
  state.phase = 'failed'
  state.done = true
})
