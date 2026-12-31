/**
 * Browser E2E for the client. No browser automation dependency: it drives a local headless
 * Chrome/Edge through the DevTools protocol against pages served over HTTP, and each harness
 * (`browser-harness.tsx`, `grid-harness.tsx`) reports what happened on a `window` key.
 *
 * The shell test serves the real built `packages/data-center/lib/client.js` + package-local
 * `lib/client.*.js`, lets the harness mount the real shell, and asserts that:
 *   - DSH registers the shell in a revisioned combo URL and serves package-local chunks only at
 *     `/plugins/dsh-data-center/client.<name>.js?rev=<artifact revision>`;
 *   - the client loads chunks through the scoped `require.async`, so URLs are never guessed from
 *     `document.currentScript`;
 *   - i18n-en, workbench and editor are fetched lazily and the real Workbench + CodeMirror render;
 *     the result area stays hidden on a fresh tab, opens on a run attempt and closes through its
 *     own button;
 *   - watchControl starts at 0, an invalidation refreshes connections, and an evicted-journal gap
 *     resyncs and resumes at minSeq - 1.
 *
 * The grid test bundles the real `ResultGrid` from source with the production stylesheet and checks
 * the frozen-column geometry after scrolling: the row-number column and the columns up to the
 * freeze boundary keep their places while everything right of it scrolls.
 *
 * The settings test bundles the real `WorkbenchHeader` and `SettingsDialogs` from source with the
 * production stylesheet and drives the dialogs the way a user does: the header entries open one
 * dialog each (Escape and the entry itself close it), "全部限制项" in 高级 describes every deployment
 * limit in Chinese and, after the language switch in 常规, in English (readable names and hints,
 * grouped rows, the config key in small print, durations / sizes in a readable form), the AI dialog
 * groups its twelve switches and saves one, the driver dialog loads and unloads a pack through
 * nested confirmations, and the diagnostics dialog polls while open.
 *
 * The result-pane test bundles the real `ResultPane` (with the builtin result views and a real run
 * store) and checks that a plan delivered for the active tab selects the plan tab: on the first
 * explain, after the user moved to a result tab, and after the plan tab was closed (which must drop
 * the plan, not just hide the tab); and that history / tasks are tabs of the same strip.
 *
 * Skips with an explicit reason when no Chromium-family executable is installed; set
 * DC_E2E_BROWSER to point at one. `npm run test:e2e:browser` builds first.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { CONFIG_RANGES } from '../../packages/data-center/src/host/config.ts'

interface HarnessState {
  done: boolean
  phase: string
  errors: string[]
  logs: string[]
  calls: Record<string, number>
  watchCursors: number[]
  checks: Record<string, boolean>
}

interface GridGeometry {
  scrollLeft: number
  leftOf: Record<string, number>
  headerLeftOf: Record<string, number>
  widthOf: Record<string, number>
}
interface CompletionHarnessState {
  done: boolean
  phase: string
  errors: string[]
  results: Record<string, string[]>
}
interface GridHarnessState {
  done: boolean
  phase: string
  errors: string[]
  checks: Record<string, boolean>
  style?: { readonly attribute?: string; readonly right: string; readonly bottom: string; readonly rightStyle: string; readonly bottomStyle: string }
  geometry?: { readonly pinned: GridGeometry; readonly lifted: GridGeometry }
}

interface SettingsHarnessState {
  done: boolean
  phase: string
  errors: string[]
  checks: Record<string, boolean>
  driverCalls?: string[]
  /** Intermediate readings of the JDBC preview phase, printed with a failed check. */
  jdbcDebug?: Record<string, string>
  zh?: { readonly groups: string[]; readonly rows: ReadonlyArray<{ readonly key: string; readonly label: string; readonly hint: string; readonly shownKey: string }> }
  en?: { readonly groups: string[]; readonly rows: ReadonlyArray<{ readonly key: string; readonly label: string; readonly hint: string; readonly shownKey: string }> }
}

interface ResultPaneHarnessState {
  done: boolean
  phase: string
  errors: string[]
  checks: Record<string, boolean>
  steps: Record<string, { readonly tabs: string[]; readonly selected: string | undefined; readonly planVisible: boolean; readonly planStored: boolean }>
}

interface PartsHarnessState {
  done: boolean
  phase: string
  errors: string[]
  checks: Record<string, boolean>
  txCalls?: string[]
  beginOptions?: unknown
}

interface ResultSourceHarnessState {
  done: boolean
  phase: string
  errors: string[]
  checks: Record<string, boolean>
  finalRows: Record<string, string[]>
  visibleIds: string[]
  diagnosticIds: Record<string, string[]>
}

interface ConnectionListHarnessState {
  readonly done: boolean
  readonly phase: string
  readonly errors: string[]
  readonly checks: Record<string, boolean>
  readonly finalOrder: string[]
  readonly layout: string | undefined
}
interface ConnectionRebindHarnessState {
  readonly done: boolean
  readonly phase: string
  readonly errors: string[]
  readonly checks: Record<string, boolean>
  readonly connected: readonly { readonly id: string; readonly revision?: number }[]
  readonly notices: readonly string[]
  readonly targets: readonly string[]
}
interface ResultEditHarnessState {
  readonly done: boolean
  readonly phase: string
  readonly errors: string[]
  readonly checks: Record<string, boolean>
  readonly operations?: unknown
  readonly refreshed?: { readonly tabId: string; readonly scope: string; readonly sql: string | undefined }
  readonly notices: string[]
  readonly operationChecks: Record<string, boolean>
}

interface PageState {
  readonly done: boolean
  readonly phase: string
  readonly errors: string[]
}

interface Route { readonly status: number; readonly type: string; readonly body: string | Buffer }
type ExtraRoutes = (url: URL) => Route | undefined

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const CLIENT_LIB = join(ROOT, 'packages', 'data-center', 'lib')
const SHELL = join(CLIENT_LIB, 'client.js')
const HARNESS = fileURLToPath(new URL('./browser-harness.tsx', import.meta.url))
const GRID_HARNESS = fileURLToPath(new URL('./grid-harness.tsx', import.meta.url))
const COMPLETION_HARNESS = fileURLToPath(new URL('./sql-completion-harness.tsx', import.meta.url))
const SETTINGS_HARNESS = fileURLToPath(new URL('./settings-harness.tsx', import.meta.url))
const RESULT_PANE_HARNESS = fileURLToPath(new URL('./result-pane-harness.tsx', import.meta.url))
const PARTS_HARNESS = fileURLToPath(new URL('./workbench-parts-harness.tsx', import.meta.url))
const RESULT_SOURCE_HARNESS = fileURLToPath(new URL('./result-source-harness.ts', import.meta.url))
const CONNECTION_LIST_HARNESS = fileURLToPath(new URL('./connection-list-harness.tsx', import.meta.url))
const CONNECTION_REBIND_HARNESS = fileURLToPath(new URL('./connection-rebind-harness.tsx', import.meta.url))
const RESULT_EDIT_HARNESS = fileURLToPath(new URL('./result-edit-harness.tsx', import.meta.url))
const SHELL_URL = '/plugins/??dsh-data-center/client.js&rev=e2e-combo'

function findBrowser(): string | undefined {
  const candidates = [
    process.env.DC_E2E_BROWSER,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ]
  return candidates.find((candidate): candidate is string => candidate !== undefined && candidate !== '' && existsSync(candidate))
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface Cdp {
  ready: Promise<void>
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>
  close(): void
}

function connectCdp(url: string): Cdp {
  const socket = new WebSocket(url)
  let nextId = 1
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>()
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as { id?: number; error?: { message: string }; result?: Record<string, unknown> }
    if (typeof message.id !== 'number') return
    const waiter = pending.get(message.id)
    if (waiter === undefined) return
    pending.delete(message.id)
    if (message.error !== undefined) waiter.reject(new Error(message.error.message))
    else waiter.resolve(message.result ?? {})
  })
  const ready = new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true })
    socket.addEventListener('error', () => reject(new Error('DevTools protocol socket failed')), { once: true })
  })
  return {
    ready,
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = nextId
        nextId += 1
        pending.set(id, { resolve, reject })
        socket.send(JSON.stringify({ id, method, params }))
      })
    },
    close() { socket.close() },
  }
}

async function stopBrowser(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  child.kill()
  await Promise.race([exited, delay(3000)])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

const browser = findBrowser()
const SKIP = browser === undefined ? 'no Chromium/Edge executable found; set DC_E2E_BROWSER to run the browser E2E' : false

/**
 * Bundles `harness` for the browser, serves it (plus `routes` for anything beyond `/` and
 * `/harness.js`), opens it in headless Chromium and polls `window[stateKey]` until the harness
 * reports `done`. Returns the final state and every request the page made.
 */
async function runInBrowser<S extends PageState>(harness: string, stateKey: string, routes: ExtraRoutes): Promise<{ snapshot: S; requests: string[] }> {
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-dc-e2e-'))
  const harnessOut = join(tempDir, 'harness.js')
  let server: ReturnType<typeof createServer> | undefined
  let child: ChildProcess | undefined
  let cdp: Cdp | undefined
  try {
    await build({
      entryPoints: [harness], bundle: true, format: 'iife', platform: 'browser', target: 'es2022', jsx: 'automatic',
      outfile: harnessOut, define: { 'process.env.NODE_ENV': '"production"' }, loader: { '.css': 'text' }, logLevel: 'silent',
    })
    const requests: string[] = []
    server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      requests.push(url.pathname + url.search)
      const send = (status: number, type: string, body: string | Buffer): void => {
        response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
        response.end(body)
      }
      if (url.pathname === '/' || url.pathname === '/index.html') {
        send(200, 'text/html; charset=utf-8', '<!doctype html><html><head><meta charset="utf-8"><title>dsh-data-center browser E2E</title></head><body><div id="root"></div><script src="/harness.js"></script></body></html>')
        return
      }
      if (url.pathname === '/harness.js') { send(200, 'application/javascript; charset=utf-8', readFileSync(harnessOut)); return }
      if (url.pathname === '/favicon.ico') { send(204, 'image/x-icon', ''); return }
      const route = routes(url)
      if (route !== undefined) { send(route.status, route.type, route.body); return }
      send(404, 'text/plain; charset=utf-8', 'not found')
    })
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject)
      server!.listen(0, '127.0.0.1', () => resolve())
    })
    const port = (server.address() as AddressInfo).port
    child = spawn(browser!, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
      '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--mute-audio',
      '--no-sandbox', '--disable-dev-shm-usage', '--remote-debugging-port=0', `--user-data-dir=${join(tempDir, 'profile')}`,
      '--window-size=1280,900', 'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    const browserWs = await new Promise<string>((resolve, reject) => {
      let buffer = ''
      const timer = setTimeout(() => reject(new Error(`browser did not expose DevTools within 15s: ${buffer.slice(-500)}`)), 15_000)
      child!.stderr!.on('data', (chunk: Buffer) => {
        buffer += chunk.toString()
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffer)
        if (match !== null) { clearTimeout(timer); resolve(match[1]!) }
      })
      child!.once('exit', (code) => { clearTimeout(timer); reject(new Error(`browser exited early (${String(code)}): ${buffer.slice(-500)}`)) })
    })
    const debugOrigin = browserWs.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '')
    const pageUrl = `http://127.0.0.1:${port}/`
    const opened = await fetch(`${debugOrigin}/json/new?${encodeURIComponent(pageUrl)}`, { method: 'PUT' })
    if (!opened.ok) throw new Error(`could not open the E2E page through DevTools: HTTP ${opened.status}`)
    const target = await opened.json() as { webSocketDebuggerUrl?: string }
    if (target.webSocketDebuggerUrl === undefined) throw new Error('DevTools did not return a page WebSocket URL')
    cdp = connectCdp(target.webSocketDebuggerUrl)
    await cdp.ready
    await cdp.send('Runtime.enable')

    let snapshot: S | undefined
    const deadline = Date.now() + 45_000
    while (Date.now() < deadline) {
      try {
        const evaluated = await cdp.send('Runtime.evaluate', { expression: `JSON.stringify(window[${JSON.stringify(stateKey)}] ?? null)`, returnByValue: true })
        const value = (evaluated.result as { value?: unknown } | undefined)?.value
        if (typeof value === 'string' && value !== 'null') {
          snapshot = JSON.parse(value) as S
          if (snapshot.done) break
        }
      } catch { /* the execution context may still be starting while the page loads */ }
      await delay(100)
    }
    if (snapshot === undefined) throw new Error(`the harness never reported state; requests so far: ${requests.join(', ')}`)
    return { snapshot, requests }
  } finally {
    cdp?.close()
    if (child !== undefined) await stopBrowser(child)
    if (server !== undefined) await new Promise<void>((resolve) => server!.close(() => resolve()))
    try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* the browser may still hold its profile briefly */ }
  }
}

test('browser E2E: built shell loads versioned lazy chunks and the control watch in a real Chromium page',
  { skip: SKIP },
  async () => {
    assert.ok(existsSync(SHELL), 'run npm run build (or npm run test:e2e:browser) before the browser E2E')
    const javascript = 'application/javascript; charset=utf-8'
    const { snapshot, requests } = await runInBrowser<HarnessState>(HARNESS, '__dshE2e', (url) => {
      if (url.pathname === '/plugins/' && url.search === '??dsh-data-center/client.js&rev=e2e-combo') return { status: 200, type: javascript, body: readFileSync(SHELL) }
      const chunk = /^\/plugins\/dsh-data-center\/(client\.[a-z0-9-]+\.js)$/.exec(url.pathname)
      if (chunk !== null && url.search === '?rev=e2e-package') {
        const file = join(CLIENT_LIB, chunk[1]!)
        if (existsSync(file)) return { status: 200, type: javascript, body: readFileSync(file) }
      }
      return undefined
    })
    assert.deepEqual(snapshot.errors, [], `page errors: ${snapshot.errors.join(' | ')}`)
    assert.equal(snapshot.phase, 'done')
    assert.equal(snapshot.checks.workbenchRendered, true, 'the real Workbench component should render')
    assert.equal(snapshot.checks.editorRendered, true, 'CodeMirror should mount after opening a SQL tab')
    assert.equal(snapshot.checks.executionHintOnly, true, 'the execution-only hint should sit at the end of the transaction toolbar row')
    assert.equal(snapshot.checks.editorHeaderOrder, true, 'the add button should lead the tab strip, new tabs should open first, and save should precede history')
    assert.equal(snapshot.checks.savedTabShowsFileName, true, 'a restored bound tab should show its real file name and dirty star')
    assert.equal(snapshot.checks.tabTitleWidthCapped, true, 'SQL tab captions should be capped with ellipsis')
    assert.equal(snapshot.checks.visibleTabsCapped, true, 'at most eight editor tabs should be rendered and the active tab must stay visible')
    assert.equal(snapshot.checks.newTabFirstOnFirstPage, true, 'a newly added SQL tab should occupy the first slot on the first page')
    assert.equal(snapshot.checks.tabsWrapWithoutHorizontalScroll, true, 'SQL tabs should wrap inside a narrow strip without a horizontal scrollbar')
    assert.equal(snapshot.checks.hiddenTabMenuListsOverflow, true, 'the down-arrow menu should list every hidden tab in order')
    assert.equal(snapshot.checks.hiddenTabSelectsAndStaysVisible, true, 'selecting a hidden tab should activate it and keep it in the visible set')
    assert.equal(snapshot.checks.resultsHiddenWhenEmpty, true, 'a fresh SQL tab should not show the result area')
    assert.equal(snapshot.checks.overlaysReachableWhenHidden, true, 'history / tasks toggles should live in the editor header while the result area is hidden')
    assert.equal(snapshot.checks.resultsShownAfterRun, true, 'a run attempt should open the result area (its refusal is shown there)')
    assert.equal(snapshot.checks.resultsClosedByIcon, true, 'the result area close button should hide it again')
    assert.equal(snapshot.checks.dom, true)
    assert.equal(snapshot.checks.watchStarted, true, 'watchControl should start at cursor 0')
    assert.equal(snapshot.checks.invalidationRefreshed, true, 'a connection invalidation should refresh the connection list')
    assert.equal(snapshot.checks.resyncRefreshed, true, 'a resync should refresh tasks as well as connections')
    assert.equal(snapshot.checks.watchResumedAtMinSeq, true, 'an events-resync-required gap should resume at minSeq-1')
    assert.deepEqual(snapshot.watchCursors.slice(0, 2), [0, 4])
    assert.equal(snapshot.checks.remountKeptTab, true, 'a panel switch unmounts the workbench; the shell-held bundle must bring the SQL tab back')
    assert.equal(snapshot.checks.remountSkippedBootstrap, true, 'a remount must reuse the open bundle instead of bootstrapping the Host again')
    assert.equal(snapshot.checks.settingsDialogOpened, true, 'a header entry should load the settings chunk and open its dialog')
    assert.equal(snapshot.checks.settingsDialogClosed, true, 'Escape should close the settings dialog')

    assert.ok(requests.includes(SHELL_URL), `the versioned shell URL should be requested: ${requests.join(', ')}`)
    for (const name of ['i18n-en', 'workbench', 'editor', 'settings']) {
      assert.ok(requests.includes(`/plugins/dsh-data-center/client.${name}.js?rev=e2e-package`),
        `${name} should load through DSH's package-local chunk route: ${requests.join(', ')}`)
    }
    assert.equal(requests.some((url) => url.includes('/client-chunks/') || url.includes('/lib/client.')), false,
      'chunks must never be guessed from document.currentScript or loaded from the wrong route')
    assert.ok(requests.includes('/harness.js'))
    assert.ok((snapshot.calls.listConnections ?? 0) >= 2, 'invalidation + resync should refresh connections')
    assert.ok((snapshot.calls.listConnectionSessions ?? 0) >= 1)
    assert.ok((snapshot.calls.listTasks ?? 0) >= 1, 'resync should reload tasks')
    // The shell only bridges DSH's contextMenus service; the mounted workbench chunk registers the
    // contributions (a module shared by both bundles would exist twice with separate state).
    // Each mount owns its contributions (and withdraws them on unmount), so the remount registers them once more.
    const menus = [...new Set(snapshot.logs.filter((line) => line.startsWith('menu:')).map((line) => line.slice(5)))].sort()
    assert.deepEqual(menus, [
      'dcConnection/dsh-data-center.connection', 'dcGridCell/dsh-data-center.gridCell',
      'dcGridColumn/dsh-data-center.gridColumn', 'dcGridRow/dsh-data-center.gridRow',
    ], 'the workbench registers every context-menu family once the service is bridged')
    assert.deepEqual(snapshot.logs.filter((line) => line.startsWith('unexpected:')), [])
  })

test('browser E2E: frozen result-grid columns stay put while the columns right of them scroll',
  { skip: SKIP },
  async () => {
    assert.ok(existsSync(join(ROOT, 'packages', 'driver-sdk', 'lib', 'cells.js')), 'run npm run build (or npm run test:e2e:browser) before the browser E2E')
    const { snapshot, requests } = await runInBrowser<GridHarnessState>(GRID_HARNESS, '__dcGridE2e', () => undefined)
    assert.deepEqual(snapshot.errors, [], `page errors: ${snapshot.errors.join(' | ')}`)
    assert.equal(snapshot.phase, 'done')
    assert.ok(requests.includes('/harness.js'))
    const expected = ['cellBorders', 'columnDragCached', 'columnDragDoesNotSort', 'columnDragReorders', 'columnDragResets', 'columnDropIndicator', 'columnGhostGuides', 'columnGhostRemoved', 'columnGhostVisible', 'fieldAlignmentDefaultCenter', 'fieldAlignmentLiveRight', 'frozenClasses', 'frozenColumnsStay', 'gridStyleApplied', 'liftedNothingFrozen', 'liftedScrolled', 'liveStyleSync', 'restScrolls', 'rowDragCached', 'rowDragDoesNotSort', 'rowDragReorders', 'rowDragResets', 'rowDropIndicator', 'rowGhostGuides', 'rowGhostRemoved', 'rowGhostVisible', 'rowNumberFrozen', 'scrolled', 'zebraCombined']
    assert.deepEqual(Object.keys(snapshot.checks).sort(), expected, 'every geometry check ran')
    for (const name of expected) assert.equal(snapshot.checks[name], true, `${name}: ${JSON.stringify({ geometry: snapshot.geometry, style: snapshot.style })}`)
  })

test('browser E2E: SQL column completion keeps lower-case prefixes case-insensitive after the first character',
  { skip: SKIP },
  async () => {
    const { snapshot } = await runInBrowser<CompletionHarnessState>(COMPLETION_HARNESS, '__dcCompletionE2e', () => undefined)
    assert.deepEqual(snapshot.errors, [], `page errors: ${snapshot.errors.join(' | ')}`)
    assert.equal(snapshot.phase, 'done')
    assert.ok(snapshot.results.afterU?.includes('USER_ID'), JSON.stringify(snapshot.results))
    assert.ok(snapshot.results.afterUS?.includes('USER_ID'), JSON.stringify(snapshot.results))
    assert.ok(snapshot.results.popupAfterUS?.some((item) => item.includes('USER_ID')), JSON.stringify(snapshot.results))
    assert.deepEqual(snapshot.results.userIdApply, ['USER_ID'], 'accepting the lower-case match inserts the real upper-case column')
    assert.ok(snapshot.results.afterI?.includes('ID'), JSON.stringify(snapshot.results))
    assert.ok(snapshot.results.afterID?.includes('ID'), JSON.stringify(snapshot.results))
    assert.ok(snapshot.results.asyncAfterID?.includes('ID'), JSON.stringify(snapshot.results))
    assert.ok(snapshot.results.builtInAfterU?.includes('USER_ID'), JSON.stringify(snapshot.results))
    assert.ok(snapshot.results.builtInAfterUS?.includes('USER_ID'), JSON.stringify(snapshot.results))
    assert.ok(snapshot.results.builtInAfterID?.includes('ID'), JSON.stringify(snapshot.results))
  })

test('browser E2E: the workbench header opens the five settings dialogs; the limits table describes every deployment limit in Chinese and English',
  { skip: SKIP },
  async () => {
    assert.ok(existsSync(SHELL), 'run npm run build (or npm run test:e2e:browser) before the browser E2E')
    const { snapshot, requests } = await runInBrowser<SettingsHarnessState>(SETTINGS_HARNESS, '__dcSettingsE2e', () => undefined)
    assert.deepEqual(snapshot.errors, [], `page errors: ${snapshot.errors.join(' | ')}`)
    assert.equal(snapshot.phase, 'done')
    assert.ok(requests.includes('/harness.js'))
    const expected = ['advancedOpens', 'aiPolicyGroups', 'aiPolicySaves', 'diagnosticsPolls', 'dialogRetitlesOnSwitch', 'driverRegistryListed', 'driverRegistryLoad', 'driverRegistryUnload',
      'enCommonHints', 'enGroups', 'enHint', 'enReadable', 'enRowsDescribed', 'entryTogglesClosed', 'escapeCloses', 'fieldAlignmentControl', 'fieldAlignmentSaves', 'gridStyleControl', 'gridStyleSaves', 'headerEntries', 'headerRetitlesOnSwitch', 'javaRuntimeDialog', 'javaRuntimeSaves',
      'jdbcAddFlow', 'jdbcCatalogAnnounced', 'jdbcNewCustomFlow', 'jdbcTableListed', 'jdbcUnloadFlow', 'languageSelectZh',
      'nestedConfirmOnTop', 'noDialogBeforePress', 'pathPickers', 'tableFitsDialog', 'zebraStripesControl', 'zebraStripesSaves', 'zhCommonHints', 'zhGroups', 'zhReadable', 'zhRowsDescribed']
    assert.deepEqual(Object.keys(snapshot.checks).sort(), expected, 'every settings check ran')
    for (const name of expected) assert.equal(snapshot.checks[name], true, `${name}: ${JSON.stringify({ zh: snapshot.zh?.groups, en: snapshot.en?.groups, jdbc: snapshot.jdbcDebug })}`)
    assert.deepEqual(snapshot.driverCalls, ['inspect E:\\packs\\extra', 'load E:\\packs\\extra', 'unload extra'], 'the registry section inspects, then loads with the one-time ticket and unloads through the Host')
    const keys = Object.keys(CONFIG_RANGES)
    assert.equal(snapshot.zh?.rows.length, keys.length, 'every CONFIG_RANGES key gets a row')
    for (const [index, key] of keys.entries()) {
      assert.equal(snapshot.zh?.rows[index]?.key, key)
      assert.equal(snapshot.zh?.rows[index]?.shownKey, key, 'the config key stays on screen in small print')
      assert.notEqual(snapshot.zh?.rows[index]?.label, key, `${key} must show a description, not the config key`)
      assert.notEqual(snapshot.en?.rows[index]?.label, key)
    }
  })

test('browser E2E: the result pane selects a delivered plan tab and lists history / tasks as tabs of the same strip',
  { skip: SKIP },
  async () => {
    assert.ok(existsSync(SHELL), 'run npm run build (or npm run test:e2e:browser) before the browser E2E')
    const { snapshot, requests } = await runInBrowser<ResultPaneHarnessState>(RESULT_PANE_HARNESS, '__dcResultPaneE2e', () => undefined)
    assert.deepEqual(snapshot.errors, [], `page errors: ${snapshot.errors.join(' | ')}`)
    assert.equal(snapshot.phase, 'done')
    assert.ok(requests.includes('/harness.js'))
    const expected = ['actualPlanDisabledWithReason', 'actualPlanLoaded', 'closeDropsPlan', 'estimatedPlanDefault', 'firstPlanSelected',
      'headerButtonCollapses', 'headerButtonRelistsClosedTab', 'headerToggleCloses', 'headerToggleOpensHiddenArea',
      'historyCloseHidesTab', 'historyTabShowsPanel', 'planAfterCloseSelected', 'resultSelectedInitially', 'resultTabReturns', 'rowViewerCatalogComment', 'secondPlanSelected', 'stripListsFixedTabs',
      'tasksCloseHidesTab', 'tasksTabShowsPanel', 'userPickKept']
    assert.deepEqual(Object.keys(snapshot.checks).sort(), expected, 'every result-pane check ran')
    for (const name of expected) assert.equal(snapshot.checks[name], true, `${name}: ${JSON.stringify(snapshot.steps)}`)
  })

test('browser E2E: connection cards render as cards, drag sorting persists and Alt+Arrow moves the focused card',
  { skip: SKIP },
  async () => {
    const { snapshot } = await runInBrowser<ConnectionListHarnessState>(CONNECTION_LIST_HARNESS, '__dcConnectionListE2e', () => undefined)
    assert.deepEqual(snapshot.errors, [], `page errors: ${snapshot.errors.join(' | ')}`)
    assert.equal(snapshot.phase, 'done')
    const expected = ['cardStyle', 'cardsRendered', 'dragLayoutPersisted', 'dragMoved', 'dragStateCleared', 'dragStateVisible', 'environmentAccent',
      'keyboardFocusKept', 'keyboardLayoutPersisted', 'keyboardMoved', 'selectedCard']
    assert.deepEqual(Object.keys(snapshot.checks).sort(), expected, 'every connection-card check ran')
    for (const name of expected) assert.equal(snapshot.checks[name], true, name)
    assert.deepEqual(snapshot.finalOrder, ['alpha', 'gamma', 'beta'])
    assert.equal(snapshot.layout, JSON.stringify(snapshot.finalOrder))
  })

test('browser E2E: the SQL editor connection dropdown automatically rebinds the active tab and keeps sidebar selection non-destructive',
  { skip: SKIP },
  async () => {
    const { snapshot } = await runInBrowser<ConnectionRebindHarnessState>(CONNECTION_REBIND_HARNESS, '__dcConnectionRebindE2e', () => undefined)
    assert.deepEqual(snapshot.errors, [], `page errors: ${snapshot.errors.join(' | ')}`)
    assert.equal(snapshot.phase, 'done')
    const expected = ['autoRebind', 'connectedRevision', 'dropdownResolvesPrompt', 'noStalePrompt', 'notice', 'pickerSynced', 'sidebarLeavesTabBound', 'sidebarShowsPrompt']
    assert.deepEqual(Object.keys(snapshot.checks).sort(), expected)
    for (const name of expected) assert.equal(snapshot.checks[name], true, `${name}: ${JSON.stringify(snapshot)}`)
    assert.equal(snapshot.targets.length, 3)
    assert.ok(snapshot.targets.every((target) => target.endsWith(':beta@3')), JSON.stringify(snapshot.targets))
  })

test('browser E2E: result-set row actions add, edit and confirm-delete one row at a time and refresh the query',
  { skip: SKIP },
  async () => {
    const { snapshot } = await runInBrowser<ResultEditHarnessState>(RESULT_EDIT_HARNESS, '__dcResultEditE2e', () => undefined)
    assert.deepEqual(snapshot.errors, [], `page errors: ${snapshot.errors.join(' | ')}`)
    assert.equal(snapshot.phase, 'done')
    for (const name of [
      'addButtonEnabled', 'oldEditorButtonRemoved', 'insertModalOpened', 'editRowEnabled', 'editModalOpened',
      'editDescriptionLoaded', 'editChanged', 'deleteRowEnabled', 'deleteConfirmationOpened', 'deleteConfirmed',
      'refreshedEachTime', 'noticesExact', 'operationLogs',
    ]) {
      assert.equal(snapshot.checks[name], true, name)
    }
    assert.deepEqual(snapshot.operations, {
      insert: [{ kind: 'insert', values: { name: { kind: 'text', value: 'new-row' } } }],
      update: [{
        kind: 'update', key: { id: { kind: 'int64', value: '1' } }, values: { name: { kind: 'text', value: 'new-a' } },
        expected: { id: { kind: 'int64', value: '1' }, name: { kind: 'text', value: 'old-a' } },
      }],
      delete: [{
        kind: 'delete', key: { id: { kind: 'int64', value: '2' } },
        expected: { id: { kind: 'int64', value: '2' }, name: { kind: 'text', value: 'old-b' } },
      }],
    })
    assert.deepEqual(Object.keys(snapshot.operationChecks).sort(), [
      'deleteCompleteLog', 'deleteElapsedTicks', 'deleteInline', 'deleteQueryRunning',
      'editCompleteLog', 'editElapsedTicks', 'editInline', 'editQueryRunning',
      'insertCompleteLog', 'insertElapsedTicks', 'insertInline', 'insertQueryRunning',
    ])
    assert.ok(Object.values(snapshot.operationChecks).every(Boolean), JSON.stringify(snapshot.operationChecks))
    assert.equal(snapshot.notices.length, 3)
    assert.match(snapshot.notices[0] ?? '', /^已新增一行，影响 1 行；修改语句耗时 .+，查询耗时 .+，总耗时 .+，结果已刷新。$/)
    assert.match(snapshot.notices[1] ?? '', /^已保存当前行修改，影响 1 行；修改语句耗时 .+，查询耗时 .+，总耗时 .+，结果已刷新。$/)
    assert.match(snapshot.notices[2] ?? '', /^已删除当前行，影响 1 行；修改语句耗时 .+，查询耗时 .+，总耗时 .+，结果已刷新。$/)
  })

test('browser E2E: the real result store adopts a dynamic next() sibling, pages both sets and keeps a shared Host message once per result view',
  { skip: SKIP },
  async () => {
    const { snapshot, requests } = await runInBrowser<ResultSourceHarnessState>(RESULT_SOURCE_HARNESS, '__dcResultSourceE2e', () => undefined)
    assert.deepEqual(snapshot.errors, [], `page errors: ${snapshot.errors.join(' | ')}`)
    assert.equal(snapshot.phase, 'done')
    assert.ok(requests.includes('/harness.js'))
    const expected = ['dynamicSiblingRegistered', 'expectedCalls', 'firstSiblingStillOpen', 'noDuplicateDiagnostics', 'noFetchStuck', 'sharedDiagnosticOnEachView', 'siblingPagedToEnd']
    assert.deepEqual(Object.keys(snapshot.checks).sort(), expected)
    for (const name of expected) assert.equal(snapshot.checks[name], true, `${name}: ${JSON.stringify(snapshot)}`)
    assert.deepEqual(snapshot.visibleIds, ['r1', 'r2'])
    assert.deepEqual(snapshot.finalRows, { r1: ['1', '2'], r2: ['10', '11'] })
    assert.deepEqual(snapshot.diagnosticIds, { r1: ['run-1:s0:d0'], r2: ['run-1:s0:d0'] })
  })

test('browser E2E: the v3 result area shows per-statement result tabs, a command-tag card, summary lines, inline server messages (folded when long), the overview and structured error cards; the transaction bar drives begin options and savepoints',
  { skip: SKIP },
  async () => {
    assert.ok(existsSync(SHELL), 'run npm run build (or npm run test:e2e:browser) before the browser E2E')
    const { snapshot } = await runInBrowser<PartsHarnessState>(PARTS_HARNESS, '__dcPartsE2e', () => undefined)
    assert.deepEqual(snapshot.errors, [], `page errors: ${snapshot.errors.join(' | ')}`)
    assert.equal(snapshot.phase, 'done')
    const expected = ['diagnosticsExpand', 'diagnosticsFold', 'errorCard', 'inlineDiagnostics', 'multiResultTabs', 'secondSetSummaryHasOutParams', 'statementOverview', 'statusCard', 'summaryLine',
      'txBarAborted', 'txBarBeginOptions', 'txBarBeginOptionsStored', 'txBarOpenFacts', 'txBarSavepoint']
    assert.deepEqual(Object.keys(snapshot.checks).sort(), expected, 'every workbench-parts check ran')
    for (const name of expected) assert.equal(snapshot.checks[name], true, `${name}`)
    assert.deepEqual(snapshot.txCalls, ['savepoint sp1'], 'savepoints go through the transaction API')
    assert.deepEqual(snapshot.beginOptions, { isolation: 'serializable', readOnly: true }, 'the bar stores the next BEGIN options')
  })
