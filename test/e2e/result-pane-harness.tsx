/**
 * Result-pane harness for the browser E2E, bundled by `test/e2e/browser-e2e.ts` and executed in
 * headless Chromium. It mounts the REAL `ResultPane` from source (production stylesheet, the real
 * result-view registry with the builtin contributions, a real `createRunStore`) for a SQL tab whose
 * run already has one result, then delivers plans the way `runs.explain()` does and records which
 * tab is selected on `window.__dcResultPaneE2e`:
 *   - the first plan selects the plan tab;
 *   - after the user moves to the result tab, the next plan selects the plan tab again;
 *   - closing the plan tab drops the plan and selects the result tab;
 *   - a plan delivered after that close is selected again (the tab was not left dismissed).
 * Output, history and tasks are the last three tabs of the same strip: selecting one shows its
 * panel while the tab's own result / plan tabs stay listed; its × hides the tab until the editor
 * header's button lists and selects it again, which also opens the hidden area straight onto it.
 */
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { WorkbenchContext, type WorkbenchContextValue } from '../../packages/data-center/src/client/workbench/bridge.ts'
import { ResultPane } from '../../packages/data-center/src/client/workbench/ResultPane.tsx'
import { registerBuiltinResultViews } from '../../packages/data-center/src/client/workbench/result-views.tsx'
import { createResultViewRegistry } from '../../packages/data-center/src/client/workbench/resultViewRegistry.ts'
import { emptyLog } from '../../packages/data-center/src/client/workbench/event-log.ts'
import type { ResultView } from '../../packages/data-center/src/client/workbench/view-model.ts'
import { createStateStore } from '../../packages/data-center/src/client/store/store.ts'
import { createRunStore } from '../../packages/data-center/src/client/store/runStore.ts'
import { createOutputStore } from '../../packages/data-center/src/client/store/outputStore.ts'
import { createUiStore } from '../../packages/data-center/src/client/store/uiStore.ts'
import css from '../../packages/data-center/src/client/workbench.css'
import type { ColumnMetadata, ResultSetInfo } from '../../packages/data-center/src/shared/types.ts'

interface Snapshot { tabs: string[]; selected: string | undefined; planVisible: boolean; planText: string | undefined; planStored: boolean }

interface ResultPaneHarnessState {
  done: boolean
  phase: string
  errors: string[]
  checks: Record<string, boolean>
  steps: Record<string, Snapshot>
}

const state: ResultPaneHarnessState = { done: false, phase: 'boot', errors: [], checks: {}, steps: {} }
;(window as unknown as { __dcResultPaneE2e: ResultPaneHarnessState }).__dcResultPaneE2e = state
window.addEventListener('error', (event) => { state.errors.push(`error: ${event.message}\n${String((event as ErrorEvent).error?.stack ?? '')}`) })
window.addEventListener('unhandledrejection', (event) => { state.errors.push(`unhandledrejection: ${String((event as PromiseRejectionEvent).reason)}`) })

const style = document.createElement('style')
style.textContent = css
document.head.appendChild(style)

const TAB = 'tab-1'
const RUN = 'run-1'
const unused = async (): Promise<never> => { throw new Error('unexpected call') }
const ui = createUiStore()
const tab = { id: TAB, title: 'q', text: 'SELECT 1', createdAt: 0 }
const editor = {
  store: createStateStore({ tabs: [tab], activeTabId: TAB, detailTabs: [], activeDetailId: undefined, detailFocus: undefined, selectedConnectionId: '', hydrated: true }),
  tabOf: () => tab, selectionOf: () => ({ from: 0, to: 0 }), openSqlInTab: () => undefined,
}
const runs = createRunStore({
  api: { startRun: unused, watchRun: unused, runStatus: unused, cancelRun: unused, explain: unused } as unknown as Parameters<typeof createRunStore>[0]['api'],
  editor: editor as unknown as Parameters<typeof createRunStore>[0]['editor'],
  drivers: () => ({ apiVersion: 3, packs: [] }) as never,
  connections: () => [],
  connect: async () => false,
  snapshotOf: () => undefined,
  results: { register: () => undefined, loadRun: unused, releaseRun: () => undefined },
  transactions: { ensureManualTransaction: unused, beginOptionsFor: () => undefined },
  runOptions: () => ({}),
  ui,
})
const column: ColumnMetadata = { name: 'n', ordinal: 0, nativeType: 'INT', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false }
const info: ResultSetInfo = {
  resultId: 'res-1' as ResultSetInfo['resultId'], runId: RUN as ResultSetInfo['runId'], statementIndex: 0, resultIndex: 0, columns: [column],
  scope: { connectionId: 'c1', connectionRevision: 1, driverId: 'fake', productId: 'fake', driverVersion: '0', namespace: [], access: 'read-write' }, generationId: 'g1',
  rowCount: 2, byteCount: 0, hasMore: false, sourceClosed: true, sourceState: 'closed', truncated: [], createdAt: 0, expiresAt: 0, activeFetch: false,
}
const RESULTS: readonly ResultView[] = [{ info, rows: [[{ kind: 'text', value: 'a' }], [{ kind: 'text', value: 'b' }]] }]
const results = {
  store: createStateStore<{ fetching: Readonly<Record<string, boolean>> }>({ fetching: {} }),
  resultsOfRun: (runId: string | undefined) => (runId === RUN ? RESULTS : []),
  fetchMore: () => undefined, fetchAll: async () => undefined, releaseResult: async () => undefined,
}
const resultViews = createResultViewRegistry()
registerBuiltinResultViews(resultViews)

const context = {
  stores: {
    editor,
    runs,
  results,
  ui,
  preferences: { store: createStateStore({ layout: { resultsShare: '0.45' }, layoutReady: true }), setLayoutValue: () => undefined },
  output: createOutputStore({ describe: () => undefined }),
    tasks: {
      store: createStateStore<{ tasks: readonly unknown[]; error: string | undefined }>({ tasks: [], error: undefined }),
      startExport: async () => undefined, getTask: async () => { throw new Error('unused') }, reload: async () => undefined,
      cancelTask: async () => undefined, downloadArtifact: async () => undefined, deleteArtifact: async () => undefined,
    },
    connections: { store: createStateStore({ connections: [], drivers: { apiVersion: 3, packs: [] }, sessions: {} }) },
    catalog: { store: createStateStore<{ snapshots: Readonly<Record<string, unknown>> }>({ snapshots: {} }), snapshotOf: () => undefined, ensureSnapshot: async () => undefined },
  },
  resultViews,
  contextMenu: { getTriggerProps: (_target: unknown, extra?: Record<string, unknown>) => extra ?? {} },
  ai: { quoteText: () => undefined },
  commands: { history: { list: async () => ({ items: [], nextBefore: undefined }), remove: async () => undefined } },
} as unknown as WorkbenchContextValue

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const startedAt = performance.now()
  while (!predicate()) {
    if (performance.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await wait(25)
  }
}

const tabs = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-dc-results] [role="tab"]')]
const kindOf = (element: HTMLElement): string => element.querySelector('[data-dc-result-kind]')?.getAttribute('data-dc-result-kind') ?? '?'
const selectedTab = (): HTMLElement | undefined => tabs().find((element) => element.getAttribute('aria-selected') === 'true')
const clickTab = (kind: string): void => {
  const element = tabs().find((candidate) => kindOf(candidate) === kind)
  if (element === undefined) throw new Error(`no ${kind} tab`)
  element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
}
const selectedKind = (): string | undefined => { const selected = selectedTab(); return selected === undefined ? undefined : kindOf(selected) }
/** The tab's own result / plan tabs plus the fixed output, history and tasks tabs. */
const FIXED_TABS = 3

function snapshot(): Snapshot {
  const selected = selectedTab()
  const planTab = tabs().find((element) => kindOf(element) === 'plan')
  return {
    tabs: tabs().map((element) => element.textContent ?? ''),
    selected: selected === undefined ? undefined : kindOf(selected),
    planVisible: planTab !== undefined,
    planText: document.querySelector('[data-dc-plan-view] [data-dc-plan-text]')?.textContent ?? undefined,
    planStored: runs.store.get().plans[TAB] !== undefined,
  }
}

/** The store update `runs.explain()` ends with: a fresh plan under `at: Date.now()`. */
function deliverPlan(text: string, at: number): void {
  runs.store.update((current) => ({ ...current, plans: { ...current.plans, [TAB]: { text, at } } }))
}

async function main(): Promise<void> {
  document.body.style.margin = '0'
  runs.store.update((current) => ({ ...current, runs: { ...current.runs, [TAB]: { runId: RUN as never, state: 'completed', log: emptyLog(), terminal: undefined } } }))
  const root: Root = createRoot(document.getElementById('root')!)
  root.render(React.createElement(WorkbenchContext.Provider, { value: context },
    React.createElement('div', { style: { display: 'flex', flexDirection: 'column', height: 420, width: 900 } }, React.createElement(ResultPane))))
  await waitFor(() => tabs().length === 1 + FIXED_TABS && selectedKind() === 'data', 10_000, 'result tab')
  state.steps.initial = snapshot()
  state.checks.resultSelectedInitially = state.steps.initial.selected === 'data' && state.steps.initial.tabs.length === 1 + FIXED_TABS

  deliverPlan('plan-one', 1)
  await waitFor(() => selectedTab() !== undefined && kindOf(selectedTab()!) === 'plan', 5_000, 'plan tab selected after the first explain')
  await waitFor(() => document.querySelector('[data-dc-plan-view] [data-dc-plan-text]')?.textContent === 'plan-one', 5_000, 'plan panel')
  state.steps.firstPlan = snapshot()
  state.checks.firstPlanSelected = state.steps.firstPlan.tabs.length === 2 + FIXED_TABS && state.steps.firstPlan.planText === 'plan-one'

  // The user moves to the result tab: the plan stays available but is no longer selected.
  const resultTab = tabs().find((element) => kindOf(element) === 'data')
  resultTab!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
  await waitFor(() => selectedTab() !== undefined && kindOf(selectedTab()!) === 'data', 5_000, 'result tab reselected')
  state.steps.afterUserPick = snapshot()
  state.checks.userPickKept = state.steps.afterUserPick.selected === 'data' && state.steps.afterUserPick.planVisible

  deliverPlan('plan-two', 2)
  await waitFor(() => document.querySelector('[data-dc-plan-view] [data-dc-plan-text]')?.textContent === 'plan-two', 5_000, 'second plan panel')
  state.steps.secondPlan = snapshot()
  state.checks.secondPlanSelected = state.steps.secondPlan.selected === 'plan'

  // Closing the plan tab drops the plan from the store (not merely hiding the tab) and shows the result.
  const closePlan = tabs().find((element) => kindOf(element) === 'plan')!.querySelector<HTMLButtonElement>('.dc-tab-close')
  if (closePlan === null) throw new Error('the plan tab has no close button')
  closePlan.click()
  await waitFor(() => runs.store.get().plans[TAB] === undefined, 5_000, 'plan dropped on close')
  state.steps.closed = snapshot()
  state.checks.closeDropsPlan = !state.steps.closed.planVisible && !state.steps.closed.planStored && state.steps.closed.selected === 'data'

  deliverPlan('plan-three', 3)
  await waitFor(() => document.querySelector('[data-dc-plan-view] [data-dc-plan-text]')?.textContent === 'plan-three', 5_000, 'third plan panel')
  state.steps.thirdPlan = snapshot()
  state.checks.planAfterCloseSelected = state.steps.thirdPlan.selected === 'plan' && state.steps.thirdPlan.tabs.length === 2 + FIXED_TABS

  // Output, history and tasks sit at the end of the same strip; selecting one keeps the result / plan tabs listed.
  state.checks.stripListsFixedTabs = tabs().map(kindOf).join(',') === 'data,plan,output,history,tasks'
  clickTab('history')
  await waitFor(() => document.querySelector('[data-dc-results] [data-dc-history]') !== null, 5_000, 'history panel')
  state.checks.historyTabShowsPanel = selectedTab() !== undefined && kindOf(selectedTab()!) === 'history' && tabs().length === 5
    && document.querySelector('[data-dc-results] [data-dc-export]') === null
  clickTab('tasks')
  await waitFor(() => document.querySelector('[data-dc-results] [data-dc-tasks]') !== null, 5_000, 'tasks panel')
  state.checks.tasksTabShowsPanel = selectedTab() !== undefined && kindOf(selectedTab()!) === 'tasks' && document.querySelector('[data-dc-results] [data-dc-history]') === null
  clickTab('output')
  await waitFor(() => document.querySelector('[data-dc-results] [data-dc-output]') !== null, 5_000, 'output panel')
  state.checks.outputTabShowsPanel = selectedTab() !== undefined && kindOf(selectedTab()!) === 'output' && document.querySelector('[data-dc-results] [data-dc-tasks]') === null
  clickTab('data')
  await waitFor(() => document.querySelector('[data-dc-results] [data-dc-grid-virtual]') !== null, 5_000, 'result grid back')
  state.checks.resultTabReturns = document.querySelector('[data-dc-results] [data-dc-tasks]') === null && kindOf(selectedTab()!) === 'data'

  // The fixed tabs close with their own × like result tabs: a closed tab leaves the strip, and the
  // header button lists and selects it again (a second press only collapses the view).
  clickTab('history')
  await waitFor(() => document.querySelector('[data-dc-results] [data-dc-history]') !== null, 5_000, 'history panel again')
  const closeHistory = tabs().find((element) => kindOf(element) === 'history')!.querySelector<HTMLButtonElement>('.dc-tab-close')
  if (closeHistory === null) throw new Error('the history tab has no close button')
  closeHistory.click()
  await waitFor(() => document.querySelector('[data-dc-results] [data-dc-history]') === null, 5_000, 'history panel gone after close')
  state.checks.historyCloseHidesTab = tabs().map(kindOf).join(',') === 'data,plan,output,tasks' && selectedKind() === 'data'
  ui.toggleOverlay('history')
  await waitFor(() => document.querySelector('[data-dc-results] [data-dc-history]') !== null, 5_000, 'history reopened from the header button')
  state.checks.headerButtonRelistsClosedTab = tabs().map(kindOf).join(',') === 'data,plan,output,history,tasks' && selectedKind() === 'history'
  ui.toggleOverlay('history')
  await waitFor(() => document.querySelector('[data-dc-results] [data-dc-history]') === null, 5_000, 'history collapsed again')
  state.checks.headerButtonCollapses = tabs().map(kindOf).join(',') === 'data,plan,output,history,tasks' && selectedKind() === 'data'
  const closeTasks = tabs().find((element) => kindOf(element) === 'tasks')!.querySelector<HTMLButtonElement>('.dc-tab-close')
  if (closeTasks === null) throw new Error('the tasks tab has no close button')
  closeTasks.click()
  await waitFor(() => tabs().map(kindOf).join(',') === 'data,plan,output,history', 5_000, 'tasks tab hidden')
  state.checks.tasksCloseHidesTab = selectedKind() === 'data'

  // A closed tab is still reopenable from the header while the area itself is hidden.
  runs.clear(TAB)
  await waitFor(() => document.querySelector('[data-dc-results]') === null, 5_000, 'area hidden after clear')
  ui.toggleOverlay('tasks')
  await waitFor(() => document.querySelector('[data-dc-results] [data-dc-tasks]') !== null, 5_000, 'area reopened on tasks')
  state.checks.headerToggleOpensHiddenArea = tabs().map(kindOf).join(',') === 'output,history,tasks' && selectedKind() === 'tasks'
  ui.toggleOverlay('tasks')
  await waitFor(() => document.querySelector('[data-dc-results]') === null, 5_000, 'area hidden after toggle off')
  state.checks.headerToggleCloses = true
  state.phase = 'done'
  state.done = true
}

void main().catch((error: unknown) => {
  state.errors.push(String(error instanceof Error ? error.stack ?? error.message : error))
  state.phase = 'failed'
  state.done = true
})
