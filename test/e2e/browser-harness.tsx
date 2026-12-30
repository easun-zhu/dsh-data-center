/**
 * Browser E2E harness, bundled by `test/e2e/browser-e2e.ts` and executed in headless Chromium.
 * It provides just enough of DSH's ModuleLoader / Cordis / Remote surface for the REAL built
 * `lib/client.js` and its lazy chunks to run, then records what happened on `window.__dshE2e`.
 * Nothing here re-implements client behaviour: ModuleLoader registrations, scoped
 * `require.async` chunk loading, React mounting, CodeMirror and the control watch are all the
 * production client code.
 */
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import * as ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'

interface HarnessState {
  done: boolean
  phase: string
  errors: string[]
  logs: string[]
  calls: Record<string, number>
  watchCursors: number[]
  checks: Record<string, boolean>
  result?: Record<string, unknown>
}

interface PluginDefinition {
  id: string
  chunk?: string
  factory(require: HarnessRequire): Record<string, unknown>
}

interface HarnessRequire {
  (id: string): unknown
  async(specifier: string, options?: { readonly deps?: readonly string[] }): Promise<unknown>
}

interface RegisteredSlot {
  def: Record<string, unknown>
  component: (...args: never[]) => unknown
}

const state: HarnessState = { done: false, phase: 'boot', errors: [], logs: [], calls: {}, watchCursors: [], checks: {} }
const host = window as unknown as { __dshE2e: HarnessState; __ModuleLoader__?: { load(definition: PluginDefinition): void } }
host.__dshE2e = state

window.addEventListener('error', (event) => { state.errors.push(`error: ${event.message}`) })
window.addEventListener('unhandledrejection', (event) => { state.errors.push(`unhandledrejection: ${String((event as PromiseRejectionEvent).reason)}`) })

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const untilAborted = (signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal.aborted) { resolve(); return }
  signal.addEventListener('abort', () => resolve(), { once: true })
})
const count = (name: string): void => { state.calls[name] = (state.calls[name] ?? 0) + 1 }
const ok = (value: unknown): { ok: true; value: unknown } => ({ ok: true, value })

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const startedAt = performance.now()
  while (!predicate()) {
    if (performance.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await wait(25)
  }
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = src
    script.async = true
    script.onload = () => resolve()
    script.onerror = () => reject(new Error(`failed to load ${src}`))
    document.head.appendChild(script)
  })
}

/* ----------------------------- fake DSH remote ---------------------------- */

const savedTab = {
  id: 'tab-saved', title: 'SELECT old title', text: 'SELECT 1', scriptPath: 'reports/very-long-monthly-settlement-report.sql', dirty: true, createdAt: 1,
}
const workspace = { schemaVersion: 1, tabs: [savedTab], activeTabId: savedTab.id }
const preferences = {
  schemaVersion: 1,
  format: { keywordCase: 'upper', indent: 2 },
  results: { fetchSize: 200, maxRows: 10_000, maxMb: 64, gridStyle: 'grid', zebraStripes: false, fieldAlignment: 'center' },
  historyEnabled: false,
  language: 'zh',
  layout: {},
}
const runtime = { limits: {}, ranges: {}, settings: { values: {}, source: 'config' }, source: 'config' }
const drivers = { apiVersion: 3, packs: [] }
const metrics = {
  at: 0, openSessions: 0, busySessions: 0, idleSessions: 0, zombieSessions: 0, activeRuns: 0, queuedRuns: 0,
  resultSources: 0, activeTransactions: 0, taskQueue: 0, generations: [], counters: {},
}
const policy = {
  schemaVersion: 1, revision: 1, updatedAt: 0,
  allowInsert: false, allowUpdate: false, allowDelete: false, allowCreate: false, allowAlter: false,
  allowDrop: false, allowGrant: false, allowCall: false, allowMaintain: false, allowOther: false,
  confirmBeforeRun: true, confirmNoWhere: true,
}
const bootstrapView = {
  version: 'e2e', connections: [], drivers,
  preferences: { workspace, preferences, runtime }, policy,
  diagnostics: { metrics, config: runtime, drivers, version: 'e2e' },
}

/** Yields one invalidation, then an evicted-journal gap so the client must resync and resume at minSeq-1. */
async function* watchControlStream(afterSeq: number, signal: AbortSignal): AsyncGenerator<unknown> {
  state.watchCursors.push(afterSeq)
  if (afterSeq === 0) {
    await wait(150)
    if (signal.aborted) return
    yield { seq: 1, at: Date.now(), kind: 'connection' }
    await wait(150)
    if (signal.aborted) return
    throw Object.assign(new Error('events evicted'), { code: 'database/events-resync-required', details: { minSeq: 5 } })
  }
  await untilAborted(signal)
}

async function* watchTransactionsStream(afterSeq: number, signal: AbortSignal): AsyncGenerator<unknown> {
  count('watchTransactions')
  void afterSeq
  await untilAborted(signal)
}

const handlers: Record<string, (...args: never[]) => unknown> = {
  bootstrap: () => { count('bootstrap'); return ok(bootstrapView) },
  listConnections: () => { count('listConnections'); return ok([]) },
  listConnectionSessions: () => { count('listConnectionSessions'); return ok([]) },
  listTransactions: () => { count('listTransactions'); return ok([]) },
  listTasks: () => { count('listTasks'); return ok({ tasks: [] }) },
  diagnostics: () => { count('diagnostics'); return ok(bootstrapView.diagnostics) },
  watchControl: (afterSeq: number, signal: AbortSignal) => watchControlStream(afterSeq, signal),
  watchTransactions: (afterSeq: number, signal: AbortSignal) => watchTransactionsStream(afterSeq, signal),
} as unknown as Record<string, (...args: never[]) => unknown>

const database = new Proxy(handlers, {
  get(target, property, receiver) {
    if (typeof property === 'string' && !(property in target)) {
      return (..._args: unknown[]) => {
        count(`unexpected:${property}`)
        return { ok: false, error: { code: 'database/internal', message: `e2e fake has no ${property}` } }
      }
    }
    return Reflect.get(target, property, receiver) as unknown
  },
}) as Record<string, (...args: never[]) => unknown>

const remote = {
  database,
  async $mount(_contribution: unknown): Promise<() => Promise<void>> {
    state.logs.push('remote.mount')
    return async () => undefined
  },
}

/* --------------------------- fake DSH Cordis scope ------------------------- */

const registered: RegisteredSlot[] = []
const slots = {
  inject: (_name: string, install: () => unknown) => install(),
  register: (def: Record<string, unknown>, component: (...args: never[]) => unknown) => {
    registered.push({ def, component })
    state.logs.push(`slot:${String(def.name)}`)
    return () => undefined
  },
}
const locale = {
  register: () => () => undefined,
  bind: () => (key: string) => key,
  getSnapshot: () => ({ active: 'zh', revision: 0 }),
  subscribe: () => () => undefined,
  setLocale: () => undefined,
}
const remoteAccess = {
  whenAccess: (_action: string, install: () => Iterator<unknown>) => {
    const iterator = install()
    const step = iterator.next()
    if (step.done !== true) iterator.return?.()
    return () => undefined
  },
}
const services: Record<string, unknown> = {
  slots, locale, remote, remoteAccess,
  // DSH's shared context-menu service: records what the mounted workbench registers through the shell bridge.
  contextMenus: {
    register: (contribution: { id: string; target: string }) => { state.logs.push(`menu:${contribution.target}/${contribution.id}`); return () => undefined },
    open: () => undefined,
    notify: () => undefined,
  },
}
const ctx = {
  get: (name: string) => services[name],
  effect: (fn: () => unknown, label?: string) => { state.logs.push(`effect:${label ?? ''}`); return fn() },
  inject: (_names: readonly string[], callback: (child: unknown) => void) => { callback(ctx); return () => undefined },
  logger: { error: (message: string) => state.errors.push(`logger:${message}`) },
}

/* --------------------------------- runner ---------------------------------- */

async function main(): Promise<void> {
  const definitions = new Map<string, PluginDefinition>()
  const definitionKey = (definition: Pick<PluginDefinition, 'id' | 'chunk'>): string =>
    definition.chunk === undefined ? definition.id : `${definition.id}/${definition.chunk}`
  host.__ModuleLoader__ = {
    load(definition: PluginDefinition) {
      definitions.set(definitionKey(definition), definition)
      state.logs.push(`module:${definitionKey(definition)}`)
    },
  }
  await loadScript('/plugins/??dsh-data-center/client.js&rev=e2e-combo')
  const definition = definitions.get('dsh-data-center')
  if (definition === undefined) throw new Error('client.js did not register through __ModuleLoader__.load')
  const modules: Record<string, unknown> = {
    react: React, 'react/jsx-runtime': jsxRuntime, 'react-dom': ReactDOM, 'react-dom/client': { createRoot },
  }
  const materializedChunks = new Map<string, unknown>()
  const requireFn: HarnessRequire = Object.assign(
    (id: string): unknown => {
      if (!(id in modules)) throw new Error(`the client requested an unexpected external module "${id}"`)
      return modules[id]
    },
    {
      async: async (specifier: string): Promise<unknown> => {
        if (!specifier.startsWith('./')) {
          if (specifier in modules) return modules[specifier]
          throw new Error(`the client requested an unexpected async module "${specifier}"`)
        }
        const fileName = specifier.slice(2)
        if (!/^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/.test(fileName)) {
          throw new Error(`the client requested an invalid package-local chunk "${specifier}"`)
        }
        const key = `dsh-data-center/${fileName}`
        if (materializedChunks.has(key)) return materializedChunks.get(key)
        if (!definitions.has(key)) {
          await loadScript(`/plugins/dsh-data-center/${fileName}?rev=e2e-package`)
        }
        const chunk = definitions.get(key)
        if (chunk === undefined) throw new Error(`${fileName} loaded without registering ${key}`)
        const exports = chunk.factory(requireFn)
        materializedChunks.set(key, exports)
        return exports
      },
    },
  )
  const plugin = definition.factory(requireFn)
  await (plugin.apply as (scope: unknown) => Promise<void>)(ctx)
  state.phase = 'applied'
  const mainSlot = registered.find((entry) => entry.def.name === 'main')
  if (mainSlot === undefined) throw new Error('apply() did not register the main workbench slot')
  const props = typeof mainSlot.def.inject === 'function' ? (mainSlot.def.inject as () => Record<string, unknown>)() : {}
  const root = createRoot(document.getElementById('root')!)
  const mount = (): void => { root.render(React.createElement(mainSlot.component as React.ComponentType<Record<string, unknown>>, props)) }
  mount()

  await waitFor(() => document.querySelector('[data-dc-page]') !== null, 20_000, 'workbench page')
  state.checks.workbenchRendered = true
  const savedCaption = document.querySelector('[data-dc-tab-id="tab-saved"] .dc-tab-title')?.textContent
  const savedStar = document.querySelector('[data-dc-tab-id="tab-saved"] .dc-tab-dirty')?.textContent
  state.checks.savedTabShowsFileName = savedCaption === 'very-long-monthly-settlement-report.sql' && savedStar === '*'
  state.phase = 'workbench'

  const add = document.querySelector<HTMLButtonElement>('[data-dc-editor-add]')
  if (add === null) throw new Error('new SQL tab button was not rendered')
  add.click()
  await waitFor(() => document.querySelector('.cm-editor') !== null, 20_000, 'CodeMirror editor chunk')
  state.checks.editorRendered = true
  const pageText = document.querySelector('[data-dc-page]')?.textContent ?? ''
  const editorAreaText = document.querySelector('[data-dc-editor]')?.textContent ?? ''
  const toolsRow = document.querySelector('[data-dc-toolbar-row="tools"]')
  const executionHint = toolsRow?.querySelector<HTMLElement>('[data-dc-execution-hint]')
  const rollback = toolsRow?.querySelector<HTMLElement>('[data-dc-tx-rollback]')
  state.checks.executionHintOnly = pageText.includes('Ctrl+Enter / Alt+Enter 执行当前语句')
    && !pageText.includes('Ctrl+S 保存脚本') && !pageText.includes('Ctrl+点击表名查看结构')
    && executionHint?.textContent === 'Ctrl+Enter / Alt+Enter 执行当前语句'
    && !editorAreaText.includes('Ctrl+Enter / Alt+Enter 执行当前语句')
    && rollback != null && executionHint != null
    && (rollback.compareDocumentPosition(executionHint) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    && toolsRow?.lastElementChild === executionHint
  const tabsRow = document.querySelector('[data-dc-editor-tabs-row]')
  const save = document.querySelector<HTMLElement>('[data-dc-editor-save]')
  const history = document.querySelector<HTMLElement>('[data-dc-history-toggle]')
  state.checks.editorHeaderOrder = tabsRow?.firstElementChild === add
    && save !== null && history !== null
    && (save!.compareDocumentPosition(history!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    && document.querySelector('.dc-editor-tabs [role="tab"] .dc-tab-title')?.textContent === 'SQL 2'
  const captionStyle = getComputedStyle(document.querySelector<HTMLElement>('.dc-editor-tabs .dc-tab-title')!)
  state.checks.tabTitleWidthCapped = captionStyle.maxWidth === '168px' && captionStyle.overflow === 'hidden' && captionStyle.textOverflow === 'ellipsis'
  for (let index = 0; index < 23; index += 1) add.click()
  await waitFor(() => document.querySelectorAll('.dc-editor-tabs [role="tab"]').length === 8 && document.querySelector('[data-dc-editor-overflow-count]')?.textContent === '17', 10_000, 'capped SQL tabs')
  const tabStrip = document.querySelector<HTMLElement>('.dc-editor-tabs')!
  const activeVisible = tabStrip.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
  state.checks.visibleTabsCapped = document.querySelectorAll('.dc-editor-tabs [role="tab"]').length === 8
    && document.querySelector('[data-dc-editor-overflow-count]')?.textContent === '17'
    && activeVisible?.querySelector('.dc-tab-title')?.textContent === 'SQL 25'
  state.checks.newTabFirstOnFirstPage = tabStrip.querySelector('[role="tab"] .dc-tab-title')?.textContent === 'SQL 25'
    && activeVisible === tabStrip.querySelector('[role="tab"]')
  tabStrip.style.maxWidth = '420px'
  await waitFor(() => new Set([...tabStrip.querySelectorAll<HTMLElement>('[role="tab"]')].map((tab) => Math.round(tab.getBoundingClientRect().top))).size > 1, 5_000, 'wrapped SQL tabs')
  const tabStyle = getComputedStyle(tabStrip)
  state.checks.tabsWrapWithoutHorizontalScroll = tabStyle.flexWrap === 'wrap' && tabStyle.overflowX === 'visible' && tabStrip.scrollWidth <= tabStrip.clientWidth + 1
  tabStrip.style.maxWidth = ''
  const overflowButton = document.querySelector<HTMLButtonElement>('[data-dc-editor-overflow]')
  if (overflowButton === null) throw new Error('the capped tab strip has no overflow button')
  overflowButton.click()
  await waitFor(() => document.querySelector('[data-dc-editor-overflow-menu]') !== null, 5_000, 'hidden tab menu')
  const hiddenItems = [...document.querySelectorAll<HTMLButtonElement>('[data-dc-editor-overflow-item]')]
  state.checks.hiddenTabMenuListsOverflow = hiddenItems.length === 17
    && hiddenItems[0]?.querySelector('[data-dc-editor-overflow-title]')?.textContent === 'SQL 17'
    && hiddenItems[16]?.querySelector('[data-dc-editor-overflow-title]')?.textContent === 'very-long-monthly-settlement-report.sql'
  hiddenItems.find((item) => item.querySelector('[data-dc-editor-overflow-title]')?.textContent === 'SQL 12')?.click()
  await waitFor(() => document.querySelector('[data-dc-editor-overflow-menu]') === null
    && document.querySelector('.dc-editor-tabs [role="tab"][aria-selected="true"] .dc-tab-title')?.textContent === 'SQL 12', 5_000, 'hidden tab selected')
  state.checks.hiddenTabSelectsAndStaysVisible = document.querySelectorAll('.dc-editor-tabs [role="tab"]').length === 8
    && document.querySelector('[data-dc-editor-overflow-count]')?.textContent === '17'
    && document.querySelector('.dc-editor-tabs [role="tab"][aria-selected="true"] .dc-tab-title')?.textContent === 'SQL 12'
  state.phase = 'editor'

  // The header's settings entries open dialogs from a lazy chunk of their own: pressing 诊断 loads
  // client.settings.js through the package-local route and mounts the dialog; Escape closes it.
  const diagnosticsEntry = document.querySelector<HTMLButtonElement>('[data-dc-settings-open="diagnostics"]')
  if (diagnosticsEntry === null) throw new Error('the workbench header has no 诊断 entry')
  diagnosticsEntry.click()
  await waitFor(() => document.querySelector('[data-dc-modal="settings-diagnostics"]') !== null, 20_000, 'settings dialog chunk')
  state.checks.settingsDialogOpened = document.querySelectorAll('[data-dc-settings-open]').length === 5
    && document.querySelector('[data-dc-settings-open="diagnostics"]')?.getAttribute('aria-pressed') === 'true'
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await waitFor(() => document.querySelector('[data-dc-modal-card]') === null, 5_000, 'settings dialog closed')
  state.checks.settingsDialogClosed = true
  state.phase = 'settings'

  // The result area exists only once a tab has something to show: hidden on a fresh tab, with the
  // history / tasks toggles in the editor header. Ctrl+Enter attempts a run; the refusal (the tab
  // has no target) opens the area, and its close button clears the tab so the area disappears.
  state.checks.resultsHiddenWhenEmpty = document.querySelector('[data-dc-results]') === null
  state.checks.overlaysReachableWhenHidden = document.querySelector('[data-dc-editor] [data-dc-history-toggle]') !== null
    && document.querySelector('[data-dc-editor] [data-dc-tasks-toggle]') !== null
  const editorContent = document.querySelector('.cm-content')
  if (editorContent === null) throw new Error('CodeMirror content element was not rendered')
  editorContent.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))
  await waitFor(() => document.querySelector('[data-dc-results] [data-dc-run-error]') !== null, 10_000, 'result area after the Ctrl+Enter run attempt')
  state.checks.resultsShownAfterRun = true
  const closeResults = document.querySelector<HTMLButtonElement>('[data-dc-results-close]')
  if (closeResults === null) throw new Error('the result area has no close button')
  closeResults.click()
  await waitFor(() => document.querySelector('[data-dc-results]') === null, 10_000, 'result area closed')
  state.checks.resultsClosedByIcon = true

  // The connection invalidation refreshes the connection list; the evicted-journal error triggers
  // a full resync and the loop reconnects at minSeq-1 (4).
  await waitFor(() => (state.calls.listConnections ?? 0) >= 1, 10_000, 'invalidation refresh')
  state.checks.invalidationRefreshed = true
  await waitFor(() => state.watchCursors.length >= 2 && state.watchCursors[1] === 4, 10_000, 'watchControl reconnect at minSeq-1')
  state.checks.watchResumedAtMinSeq = true
  await waitFor(() => (state.calls.listTasks ?? 0) >= 1, 10_000, 'resync task refresh')
  state.checks.resyncRefreshed = true
  state.checks.watchStarted = state.watchCursors[0] === 0
  state.checks.dom = document.querySelector('[data-dc-page]') !== null && document.querySelector('.cm-editor') !== null

  // A panel switch: DSH's main slot mounts only the selected panel, so switching away unmounts the
  // workbench. The bundle the shell holds must survive it — the SQL tab comes back and the Host is
  // not bootstrapped again — instead of the old dispose-and-rebootstrap round trip.
  const bootstrapsBefore = state.calls.bootstrap ?? 0
  const tabBefore = document.querySelector('[data-dc-tab-id]')?.getAttribute('data-dc-tab-id') ?? null
  root.render(null)
  await waitFor(() => document.querySelector('[data-dc-page]') === null, 10_000, 'workbench unmounted')
  mount()
  await waitFor(() => document.querySelector('.cm-editor') !== null, 20_000, 'workbench remounted')
  const tabAfter = document.querySelector('[data-dc-tab-id]')?.getAttribute('data-dc-tab-id') ?? null
  state.checks.remountKeptTab = tabBefore !== null && tabBefore === tabAfter
  state.checks.remountSkippedBootstrap = (state.calls.bootstrap ?? 0) === bootstrapsBefore
  state.checks.dom = document.querySelector('[data-dc-page]') !== null && document.querySelector('.cm-editor') !== null

  state.result = {
    calls: { ...state.calls },
    watchCursors: [...state.watchCursors],
    checks: { ...state.checks },
    resources: performance.getEntriesByType('resource').map((entry) => entry.name),
  }
  state.phase = 'done'
  state.done = true
}

void main().catch((error: unknown) => {
  state.errors.push(String(error instanceof Error ? error.stack ?? error.message : error))
  state.phase = 'failed'
  state.done = true
})
