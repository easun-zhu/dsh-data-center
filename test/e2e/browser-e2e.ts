/**
 * Browser E2E for the built client. No browser automation dependency: it serves the real
 * `packages/data-center/lib/client.js` + package-local `lib/client.*.js` over HTTP, drives a local
 * headless Chrome/Edge through the DevTools protocol, and lets the harness in
 * `browser-harness.tsx` mount the real shell. Asserts that:
 *   - DSH registers the shell in a revisioned combo URL and serves package-local chunks only at
 *     `/plugins/dsh-data-center/client.<name>.js?rev=<artifact revision>`;
 *   - the client loads chunks through the scoped `require.async`, so URLs are never guessed from
 *     `document.currentScript`;
 *   - i18n-en, workbench and editor are fetched lazily (exporters stays unloaded) and the real
 *     Workbench + CodeMirror render;
 *   - watchControl starts at 0, an invalidation refreshes connections, and an evicted-journal gap
 *     resyncs and resumes at minSeq - 1.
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

interface HarnessState {
  done: boolean
  phase: string
  errors: string[]
  logs: string[]
  calls: Record<string, number>
  watchCursors: number[]
  checks: Record<string, boolean>
}

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const CLIENT_LIB = join(ROOT, 'packages', 'data-center', 'lib')
const SHELL = join(CLIENT_LIB, 'client.js')
const HARNESS = fileURLToPath(new URL('./browser-harness.tsx', import.meta.url))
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

test('browser E2E: built shell loads versioned lazy chunks and the control watch in a real Chromium page',
  { skip: browser === undefined ? 'no Chromium/Edge executable found; set DC_E2E_BROWSER to run the browser E2E' : false },
  async () => {
    assert.ok(existsSync(SHELL), 'run npm run build (or npm run test:e2e:browser) before the browser E2E')
    const tempDir = mkdtempSync(join(tmpdir(), 'dsh-dc-e2e-'))
    const harnessOut = join(tempDir, 'harness.js')
    let server: ReturnType<typeof createServer> | undefined
    let child: ChildProcess | undefined
    let cdp: Cdp | undefined
    try {
      await build({
        entryPoints: [HARNESS], bundle: true, format: 'iife', platform: 'browser', target: 'es2022', jsx: 'automatic',
        outfile: harnessOut, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent',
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
        if (url.pathname === '/plugins/' && url.search === '??dsh-data-center/client.js&rev=e2e-combo') {
          send(200, 'application/javascript; charset=utf-8', readFileSync(SHELL))
          return
        }
        const chunk = /^\/plugins\/dsh-data-center\/(client\.[a-z0-9-]+\.js)$/.exec(url.pathname)
        if (chunk !== null && url.search === '?rev=e2e-package') {
          const file = join(CLIENT_LIB, chunk[1]!)
          if (existsSync(file)) { send(200, 'application/javascript; charset=utf-8', readFileSync(file)); return }
        }
        if (url.pathname === '/favicon.ico') { send(204, 'image/x-icon', ''); return }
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

      let snapshot: HarnessState | undefined
      const deadline = Date.now() + 45_000
      while (Date.now() < deadline) {
        try {
          const evaluated = await cdp.send('Runtime.evaluate', { expression: 'JSON.stringify(window.__dshE2e ?? null)', returnByValue: true })
          const value = (evaluated.result as { value?: unknown } | undefined)?.value
          if (typeof value === 'string' && value !== 'null') {
            snapshot = JSON.parse(value) as HarnessState
            if (snapshot.done) break
          }
        } catch { /* the execution context may still be starting while the page loads */ }
        await delay(100)
      }
      if (snapshot === undefined) throw new Error(`the harness never reported state; requests so far: ${requests.join(', ')}`)
      assert.deepEqual(snapshot.errors, [], `page errors: ${snapshot.errors.join(' | ')}`)
      assert.equal(snapshot.done, true, `harness did not finish (phase=${snapshot.phase})`)
      assert.equal(snapshot.phase, 'done')
      assert.equal(snapshot.checks.workbenchRendered, true, 'the real Workbench component should render')
      assert.equal(snapshot.checks.editorRendered, true, 'CodeMirror should mount after opening a SQL tab')
      assert.equal(snapshot.checks.dom, true)
      assert.equal(snapshot.checks.watchStarted, true, 'watchControl should start at cursor 0')
      assert.equal(snapshot.checks.invalidationRefreshed, true, 'a connection invalidation should refresh the connection list')
      assert.equal(snapshot.checks.resyncRefreshed, true, 'a resync should refresh tasks as well as connections')
      assert.equal(snapshot.checks.watchResumedAtMinSeq, true, 'an events-resync-required gap should resume at minSeq-1')
      assert.deepEqual(snapshot.watchCursors.slice(0, 2), [0, 4])
      assert.equal(snapshot.checks.remountKeptTab, true, 'a panel switch unmounts the workbench; the shell-held bundle must bring the SQL tab back')
      assert.equal(snapshot.checks.remountSkippedBootstrap, true, 'a remount must reuse the open bundle instead of bootstrapping the Host again')

      assert.ok(requests.includes(SHELL_URL), `the versioned shell URL should be requested: ${requests.join(', ')}`)
      for (const name of ['i18n-en', 'workbench', 'editor']) {
        assert.ok(requests.includes(`/plugins/dsh-data-center/client.${name}.js?rev=e2e-package`),
          `${name} should load through DSH's package-local chunk route: ${requests.join(', ')}`)
      }
      assert.equal(requests.some((url) => url.includes('/client.exporters.js')), false, 'the exporters chunk must stay lazy')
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
      assert.deepEqual(snapshot.logs.filter((line) => line.startsWith('unexpected:')) , [])
    } finally {
      cdp?.close()
      if (child !== undefined) await stopBrowser(child)
      if (server !== undefined) await new Promise<void>((resolve) => server!.close(() => resolve()))
      try { rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* the browser may still hold its profile briefly */ }
    }
  })
