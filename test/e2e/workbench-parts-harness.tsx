/**
 * Workbench parts harness for the browser E2E (bundled by `test/e2e/browser-e2e.ts`): mounts the
 * REAL `ResultPane` and `TransactionBar` from source with the real stores on a run whose terminal
 * event carries three statements — a `CALL` with two result sets, OUT parameters and server
 * messages; an `INSERT` without a result set; a single-result `SELECT` — and records on
 * `window.__dcPartsE2e` what the v3 result area and the transaction bar show:
 *   - tabs per result set, named by statement once several statements ran; a command-tag card
 *     for the INSERT; the summary line (tag, OUT params) above a grid; the statement's server
 *     messages inline under it (and the fold behind "显示全部 N 条" for a long list); the
 *     statement overview listing the messages; the error card's structure;
 *   - the transaction bar: next-BEGIN options (isolation, read-only) reaching the store, an open
 *     transaction's facts, savepoint creation through the API, and the aborted flag.
 */
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { WorkbenchContext, type WorkbenchContextValue } from '../../packages/data-center/src/client/workbench/bridge.ts'
import { ResultPane } from '../../packages/data-center/src/client/workbench/ResultPane.tsx'
import { TransactionBar } from '../../packages/data-center/src/client/workbench/TransactionBar.tsx'
import { registerBuiltinResultViews } from '../../packages/data-center/src/client/workbench/result-views.tsx'
import { createResultViewRegistry } from '../../packages/data-center/src/client/workbench/resultViewRegistry.ts'
import { appendLog, emptyLog } from '../../packages/data-center/src/client/workbench/event-log.ts'
import type { ResultView } from '../../packages/data-center/src/client/workbench/view-model.ts'
import { targetKey } from '../../packages/data-center/src/client/workbench/helpers.ts'
import { createStateStore } from '../../packages/data-center/src/client/store/store.ts'
import { createRunStore } from '../../packages/data-center/src/client/store/runStore.ts'
import { createTransactionStore } from '../../packages/data-center/src/client/store/transactionStore.ts'
import { createUiStore } from '../../packages/data-center/src/client/store/uiStore.ts'
import css from '../../packages/data-center/src/client/workbench.css'
import type { ColumnMetadata, ResultSetInfo, RunEvent, StatementSummary, TargetScope, TargetSnapshot, TransactionView } from '../../packages/data-center/src/shared/types.ts'

interface PartsHarnessState {
  done: boolean
  phase: string
  errors: string[]
  checks: Record<string, boolean>
  txCalls?: string[]
  beginOptions?: unknown
}

const state: PartsHarnessState = { done: false, phase: 'boot', errors: [], checks: {} }
;(window as unknown as { __dcPartsE2e: PartsHarnessState }).__dcPartsE2e = state
window.addEventListener('error', (event) => { state.errors.push(`error: ${event.message}\n${String((event as ErrorEvent).error?.stack ?? '')}`) })
window.addEventListener('unhandledrejection', (event) => { state.errors.push(`unhandledrejection: ${String((event as PromiseRejectionEvent).reason)}`) })

const style = document.createElement('style')
style.textContent = css
document.head.appendChild(style)

const TAB = 'tab-1'
const RUN = 'run-1'
const unused = async (): Promise<never> => { throw new Error('unexpected call') }
const scope: TargetScope = { connectionId: 'c1', connectionRevision: 1, driverId: 'fake', productId: 'fake', driverVersion: '0', namespace: [], access: 'read-write' }
const target = { connectionId: 'c1', expectedRevision: 1 }
const tab = { id: TAB, title: 'SQL 1', text: 'CALL MULTI()', targetRef: target, createdAt: 0 }
const ui = createUiStore()
const editor = {
  store: createStateStore({ tabs: [tab], activeTabId: TAB, detailTabs: [], activeDetailId: undefined, detailFocus: undefined, selectedConnectionId: 'c1', hydrated: true }),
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
const txCalls: string[] = []
let savepoints: readonly string[] = []
const transactionView = (overrides: Partial<TransactionView> = {}): TransactionView => ({
  id: 'tx_1' as TransactionView['id'], owner: { kind: 'tab', id: TAB }, target: scope, generationId: 'g1', traceId: 'tr_test_trace_0001',
  state: 'active', inTransaction: true, statementCount: 2, aborted: false, isolation: 'read-committed', readOnly: true, savepoints, busy: false,
  createdAt: 1, lastUsedAt: 1, idleExpiresAt: 2, ...overrides,
})
const transactions = createTransactionStore({
  api: {
    beginTransaction: unused, commitTransaction: unused, rollbackTransaction: unused, listTransactions: async () => transactions.store.get().transactions, watchTransactions: unused,
    savepointTransaction: async (req: { readonly name: string }) => { txCalls.push(`savepoint ${req.name}`); savepoints = [...savepoints, req.name]; return transactionView() },
    rollbackToSavepoint: async (req: { readonly name: string }) => { txCalls.push(`rollbackTo ${req.name}`); savepoints = savepoints.slice(0, savepoints.indexOf(req.name) + 1); return transactionView() },
  } as never,
  ui, onError: () => undefined,
})
transactions.store.update((current) => ({ ...current, manualTabs: { ...current.manualTabs, [TAB]: true } }))

const column: ColumnMetadata = { name: 'n', ordinal: 0, nativeType: 'INT', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false }
const info = (resultId: string, statementIndex: number, resultIndex: number): ResultSetInfo => ({
  resultId: resultId as ResultSetInfo['resultId'], runId: RUN as ResultSetInfo['runId'], statementIndex, resultIndex, columns: [column], scope, generationId: 'g1',
  commandTag: 'CALL', rowCount: 1, byteCount: 0, hasMore: false, sourceClosed: true, sourceState: 'closed', truncated: [], createdAt: 0, expiresAt: 0, activeFetch: false,
})
const RESULTS: readonly ResultView[] = [
  { info: info('r1', 0, 0), rows: [[{ kind: 'int64', value: '1' }]] },
  { info: info('r2', 0, 1), rows: [[{ kind: 'int64', value: '2' }]] },
  { info: info('r3', 2, 0), rows: [[{ kind: 'int64', value: '1' }]] },
]
const results = {
  store: createStateStore<{ fetching: Readonly<Record<string, boolean>> }>({ fetching: {} }),
  resultsOfRun: (runId: string | undefined) => (runId === RUN ? RESULTS : []),
  fetchMore: () => undefined, fetchAll: async () => undefined, releaseResult: async () => undefined,
}
const diagnostics = [
  { eventId: 'run:s0:d0', level: 'notice' as const, message: 'notice one' },
  { eventId: 'run:s0:d1', level: 'warning' as const, code: 'W1', sqlState: '01000', message: 'warning one' },
]
/** More than the inline limit: the INSERT card folds them behind "显示全部 N 条". */
const manyDiagnostics = Array.from({ length: 12 }, (_, index) => ({ eventId: `run:s1:d${String(index)}`, level: 'info' as const, message: `bulk load row ${String(index)}` }))
const statements: readonly StatementSummary[] = [
  { index: 0, sql: 'CALL MULTI()', category: 'call', risk: 'write', status: 'completed', resultId: 'r1' as never, resultIds: ['r1', 'r2'] as never, commandTag: 'CALL',
    outParams: { p_total: { kind: 'int64', value: '120' }, p_name: { kind: 'text', value: 'x' } }, diagnostics, rowCount: 2, durationMs: 5 },
  { index: 1, sql: 'INSERT INTO t VALUES (1),(2),(3)', category: 'insert', risk: 'write', status: 'completed', commandTag: 'INSERT 0 3', affectedRows: 3, changedRows: 2, rowCount: 0, durationMs: 3, diagnostics: manyDiagnostics },
  { index: 2, sql: 'SELECT 1 AS n', category: 'read', risk: 'read', status: 'completed', resultId: 'r3' as never, resultIds: ['r3'] as never, commandTag: 'SELECT 1', rowCount: 1, durationMs: 1 },
]
const terminal: RunEvent = { type: 'run/terminal', seq: 10, runId: RUN as never, at: 0, traceId: 'tr_test_trace_0001', state: 'completed', leaseDisposition: 'released', resultIds: ['r1', 'r2', 'r3'] as never, statements }
runs.store.set({ runs: { [TAB]: { runId: RUN as never, state: 'completed', log: appendLog(emptyLog<RunEvent>(), terminal), terminal: terminal as Extract<RunEvent, { type: 'run/terminal' }>, error: undefined } }, busy: {}, busySince: {}, errors: {}, plans: {}, historyTick: 0, stopOnError: true })

const capabilities = {
  driverId: 'fake', productId: 'fake', productLabel: { zh: 'Fake' }, driverVersion: '0', serverVersion: '1', versionSupported: true,
  facts: { readOnlyEnforcement: 'server', stringEscapes: 'standard' },
  features: {
    'query.execute': { state: 'supported' }, 'result.continue': { state: 'supported' }, 'catalog.browse': { state: 'supported' },
    'transaction.managed': { state: 'supported', limits: { isolations: ['read-committed', 'serializable'], savepoints: true, readOnlyBegin: true } },
  },
  probedAt: 0,
}
const snapshot: TargetSnapshot = { scope, generationId: 'g1', connectionName: 'db', capabilities: capabilities as unknown as TargetSnapshot['capabilities'], catalogEpoch: 0 }
const catalog = {
  store: createStateStore<{ snapshots: Readonly<Record<string, TargetSnapshot>> }>({ snapshots: { [targetKey(target)]: snapshot } }),
  snapshotOf: () => snapshot, ensureSnapshot: async () => snapshot, invalidate: () => undefined,
}
const connections = { store: createStateStore({ connections: [], drivers: { apiVersion: 3, packs: [] }, sessions: {} }) }
const resultViews = createResultViewRegistry()
registerBuiltinResultViews(resultViews)
const context = {
  stores: {
    editor, runs, results, ui, transactions, connections, catalog,
    preferences: { store: createStateStore({ layout: { resultsShare: '0.45' }, layoutReady: true, prefs: undefined }), setLayoutValue: () => undefined },
    tasks: {
      store: createStateStore<{ tasks: readonly unknown[]; error: string | undefined }>({ tasks: [], error: undefined }),
      startExport: async () => undefined, getTask: async () => { throw new Error('unused') }, reload: async () => undefined,
      cancelTask: async () => undefined, downloadArtifact: async () => undefined, deleteArtifact: async () => undefined,
    },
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
const selected = (): string | undefined => { const element = tabs().find((candidate) => candidate.getAttribute('aria-selected') === 'true'); return element === undefined ? undefined : kindOf(element) }
const clickKind = (kind: string, nth = 0): void => {
  const element = tabs().filter((candidate) => kindOf(candidate) === kind)[nth]
  if (element === undefined) throw new Error(`no ${kind} tab #${String(nth)}`)
  element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
}
const text = (selector: string): string => document.querySelector(selector)?.textContent ?? ''
const setValue = (selector: string, value: string): void => {
  const element = document.querySelector<HTMLInputElement | HTMLSelectElement>(selector)!
  Object.getOwnPropertyDescriptor(element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(element, value)
  element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
}

async function main(): Promise<void> {
  document.body.style.margin = '0'
  const root: Root = createRoot(document.getElementById('root')!)
  root.render(React.createElement(WorkbenchContext.Provider, { value: context },
    React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
      React.createElement('div', { style: { display: 'flex', flexDirection: 'column', height: 360, width: 900 } }, React.createElement(ResultPane)),
      React.createElement('div', { style: { display: 'flex', flexDirection: 'column', width: 900 } }, React.createElement(TransactionBar, { tabId: TAB })))))
  await waitFor(() => tabs().length === 7, 10_000, 'result tabs')
  const kinds = tabs().map(kindOf).join(',')
  const labels = tabs().slice(0, 4).map((element) => element.querySelector('[data-dc-result-kind]')?.textContent ?? '')
  // Tabs follow statement order: the INSERT card sits between the CALL's sets and the SELECT.
  state.checks.multiResultTabs = kinds === 'data,data,status,data,messages,history,tasks'
    && labels[0] === '语句 1 · 结果 1' && labels[1] === '语句 1 · 结果 2' && labels[2] === 'INSERT 0 3' && labels[3] === '语句 3'
  state.checks.summaryLine = selected() === 'data' && text('[data-dc-result-summary]').includes('CALL') && text('[data-dc-result-summary]').includes('p_total = 120')
    && document.querySelector('[data-dc-grid-virtual]') !== null
  // The statement's server messages show inline under the summary, before the grid; no tab to switch to.
  const inline = document.querySelector('[data-dc-result-panel] [data-dc-diagnostics]')
  state.checks.inlineDiagnostics = inline !== null && inline.getAttribute('data-dc-diagnostics-count') === '2' && inline.getAttribute('data-dc-diagnostics-warnings') === '1'
    && text('[data-dc-diagnostics-head]').includes('⚠ 1 · 2 条服务器消息')
    && [...document.querySelectorAll('[data-dc-result-panel] [data-dc-diagnostic]')].map((row) => `${row.getAttribute('data-dc-diagnostic')}:${row.textContent ?? ''}`).join('|') === 'notice:提示notice one|warning:⚠ 警告W1 01000warning one'
    && document.querySelector('[data-dc-diagnostics-link]') === null && document.querySelector('[data-dc-diagnostics-toggle]') === null
  state.phase = 'tabs'

  clickKind('status')
  await waitFor(() => document.querySelector('[data-dc-status-card]') !== null, 5_000, 'status card')
  const card = text('[data-dc-status-card]')
  state.checks.statusCard = text('[data-dc-status-tag]') === 'INSERT 0 3' && card.includes('影响 3 行') && card.includes('实际变更 2 行') && document.querySelector('[data-dc-status-sql]') !== null
    && document.querySelector('[data-dc-out-params]') === null
  // A long list folds: the first ten messages, the rest behind "显示全部 N 条"; the toggle expands and collapses in place.
  const statusDiagnostics = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-dc-status-card] [data-dc-diagnostic]')]
  state.checks.diagnosticsFold = statusDiagnostics().length === 10 && text('[data-dc-status-card] [data-dc-diagnostics-toggle]') === '显示全部 12 条'
    && text('[data-dc-status-card]').includes('bulk load row 9') && !text('[data-dc-status-card]').includes('bulk load row 10')
  document.querySelector<HTMLButtonElement>('[data-dc-status-card] [data-dc-diagnostics-toggle]')!.click()
  await waitFor(() => statusDiagnostics().length === 12, 2_000, 'folded messages expanded')
  state.checks.diagnosticsExpand = statusDiagnostics().length === 12 && text('[data-dc-status-card]').includes('bulk load row 11') && text('[data-dc-status-card] [data-dc-diagnostics-toggle]') === '收起'

  clickKind('data', 1)
  await waitFor(() => document.querySelector('[data-dc-result="r2"]') !== null, 5_000, 'second result set grid')
  state.checks.secondSetSummaryHasOutParams = text('[data-dc-result-summary]').includes('p_name = x')

  clickKind('messages')
  await waitFor(() => document.querySelector('[data-dc-messages]') !== null, 5_000, 'statement overview')
  const overviewRows = document.querySelectorAll('[data-dc-messages] tbody tr').length
  const overview = text('[data-dc-messages]')
  state.checks.statementOverview = overviewRows === 3 && overview.includes('命令标签') && overview.includes('OUT 参数 / 消息') && overview.includes('INSERT 0 3') && overview.includes('p_total = 120')
    && document.querySelectorAll('[data-dc-messages] [data-dc-diagnostic]').length === 14
    && overview.includes('⚠ 警告: warning one') && overview.includes('提示: notice one') && overview.includes('信息: bulk load row 11')

  clickKind('data', 0)
  await waitFor(() => document.querySelector('[data-dc-result-panel] [data-dc-diagnostics]') !== null, 5_000, 'inline messages back on the first result')
  state.phase = 'error'

  runs.setTabError(TAB, { code: 'database/driver', message: 'duplicate key value violates unique constraint "orders_pkey"', kind: 'constraint', driverCode: '23505', sqlState: '23505',
    details: { constraint: 'orders_pkey', table: 'orders', hint: 'Key (no)=(1) already exists.' } })
  await waitFor(() => document.querySelector('[data-dc-run-error][data-dc-error-kind="constraint"]') !== null, 5_000, 'error card')
  const card2 = text('[data-dc-run-error]')
  state.checks.errorCard = card2.includes('[database/driver] duplicate key value violates unique constraint "orders_pkey"') && card2.includes('(23505) [23505]')
    && card2.includes('约束冲突') && card2.includes('约束：orders_pkey') && card2.includes('位置：orders') && card2.includes('提示：Key (no)=(1) already exists.')
  runs.setTabError(TAB, undefined)
  await waitFor(() => document.querySelector('[data-dc-run-error]') === null, 2_000, 'error cleared')
  state.phase = 'transaction'

  // Transaction bar, no open transaction: the next BEGIN's options.
  await waitFor(() => document.querySelector('[data-dc-tx-bar]') !== null && document.querySelector('[data-dc-tx-isolation-pick]') !== null, 5_000, 'transaction bar')
  const options = [...document.querySelectorAll<HTMLOptionElement>('[data-dc-tx-isolation-pick] option')].map((option) => option.textContent)
  state.checks.txBarBeginOptions = options.join(',') === '服务器默认,读已提交,串行化' && document.querySelector('[data-dc-tx-read-only-pick] input') !== null
    && document.querySelector('[data-dc-tx-savepoint-add]') === null
  setValue('[data-dc-tx-isolation-pick]', 'serializable')
  document.querySelector<HTMLInputElement>('[data-dc-tx-read-only-pick] input')!.click()
  await waitFor(() => transactions.beginOptionsFor(TAB)?.isolation === 'serializable', 2_000, 'begin options stored')
  state.beginOptions = transactions.beginOptionsFor(TAB)
  state.checks.txBarBeginOptionsStored = JSON.stringify(state.beginOptions) === JSON.stringify({ isolation: 'serializable', readOnly: true })

  // An open transaction: facts, savepoint creation, aborted flag.
  transactions.store.update((current) => ({ ...current, transactions: [transactionView()] }))
  await waitFor(() => document.querySelector('[data-dc-tx-open]') !== null, 5_000, 'open transaction')
  const openBar = text('[data-dc-tx-bar]')
  state.checks.txBarOpenFacts = openBar.includes('隔离：读已提交') && openBar.includes('只读') && openBar.includes('2 条语句') && openBar.includes('（还没有）')
    && document.querySelector('[data-dc-tx-isolation-pick]') === null
  document.querySelector<HTMLButtonElement>('[data-dc-tx-savepoint-add]')!.click()
  await waitFor(() => document.querySelector('[data-dc-tx-savepoint-form] input') !== null, 2_000, 'savepoint form')
  setValue('[data-dc-tx-savepoint-form] input', 'sp1')
  document.querySelector<HTMLButtonElement>('[data-dc-tx-savepoint-ok]')!.click()
  await waitFor(() => document.querySelector('[data-dc-tx-savepoint="sp1"]') !== null, 5_000, 'savepoint listed')
  state.checks.txBarSavepoint = txCalls.join(',') === 'savepoint sp1' && document.querySelector('[data-dc-tx-no-savepoint]') === null
  transactions.store.update((current) => ({ ...current, transactions: [transactionView({ aborted: true })] }))
  await waitFor(() => document.querySelector('[data-dc-tx-aborted-flag]') !== null, 5_000, 'aborted flag')
  state.checks.txBarAborted = document.querySelector('[data-dc-tx-bar][data-dc-tx-aborted]') !== null && text('[data-dc-tx-aborted-flag]').includes('已中止')
  state.txCalls = txCalls
  state.phase = 'done'
  state.done = true
}

void main().catch((error: unknown) => {
  state.errors.push(String(error instanceof Error ? error.stack ?? error.message : error))
  state.phase = 'failed'
  state.done = true
})
