/**
 * Settings-page harness for the browser E2E, bundled by `test/e2e/browser-e2e.ts` and executed in
 * headless Chromium. It mounts the REAL `SettingsView` from source (with the production stylesheet)
 * on a real preferences store, opens "全部限制项", records what the deployment-limit table shows in
 * Chinese, switches the UI language to English through a minimal locale service and records it
 * again, all on `window.__dcSettingsE2e`.
 */
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { SettingsView } from '../../packages/data-center/src/client/workbench/SettingsView.tsx'
import { LIMIT_KEYS, limitMeta } from '../../packages/data-center/src/client/workbench/limit-labels.ts'
import { createPreferencesStore } from '../../packages/data-center/src/client/store/preferencesStore.ts'
import { ensureEnglishDictionary, registerLocale, translate, type LocaleLike } from '../../packages/data-center/src/client/i18n.ts'
import { EN_TEXT_A } from '../../packages/data-center/src/client/i18n-text-a.ts'
import { EN_TEXT_B } from '../../packages/data-center/src/client/i18n-text-b.ts'
import css from '../../packages/data-center/src/client/workbench.css'
import type { AiPolicy, PreferencesView, RuntimeLimitsView } from '../../packages/data-center/src/shared/types.ts'
import type { DriverCatalogView, DriverPackView } from '../../packages/data-center/src/shared/types.ts'

interface RowSnapshot { key: string; label: string; hint: string; shownKey: string; now?: string; cells: string[] }
interface TableSnapshot { headers: string[]; groups: string[]; rows: RowSnapshot[]; commonHints: string[] }

interface SettingsHarnessState {
  done: boolean
  phase: string
  errors: string[]
  checks: Record<string, boolean>
  zh?: TableSnapshot
  en?: TableSnapshot
  driverCalls?: string[]
  settingCalls?: unknown[]
}

const state: SettingsHarnessState = { done: false, phase: 'boot', errors: [], checks: {} }
;(window as unknown as { __dcSettingsE2e: SettingsHarnessState }).__dcSettingsE2e = state
window.addEventListener('error', (event) => { state.errors.push(`error: ${event.message}`) })
window.addEventListener('unhandledrejection', (event) => { state.errors.push(`unhandledrejection: ${String((event as PromiseRejectionEvent).reason)}`) })

const style = document.createElement('style')
style.textContent = css
document.head.appendChild(style)

// A minimal DSH-like locale service: enough for the settings page's language switch to re-render.
let active: 'zh' | 'en' = 'zh'
let revision = 0
const listeners = new Set<() => void>()
const locale: LocaleLike = {
  register: () => () => undefined,
  bind: () => (key, params) => translate(key, active, params),
  getSnapshot: () => ({ active, revision }),
  subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  setLocale: (id) => { active = id === 'zh' ? 'zh' : 'en'; revision += 1; for (const listener of [...listeners]) listener() },
}
registerLocale(locale)

// Real defaults where the readable form matters (durations, sizes); a generic range elsewhere.
const REAL_DEFAULTS: Record<string, number> = {
  'connections.connectTimeoutMs': 15_000, 'query.statementTimeoutMs': 60_000, 'query.runTimeoutMs': 300_000, 'query.maxQueuedRuns': 16, 'query.eventLogTtlMs': 1_800_000,
  'browse.idleMs': 900_000, 'results.maxTotalMb': 16_384, 'tasks.artifactTtlMs': 86_400_000, 'tasks.logBytes': 262_144, 'tasks.artifactMaxMb': 1_024,
}
const limits: Record<string, number> = {}
const ranges: Record<string, { min: number; max: number; defaultValue: number }> = {}
const NUMERIC_KEYS = LIMIT_KEYS.filter((key) => {
  const unit = limitMeta(key).unit
  return unit !== 'boolean' && unit !== 'text'
})
const settings: Record<string, boolean | string> = { 'exports.csvFormulaGuard': true, 'exports.csvNullText': '' }
for (const key of NUMERIC_KEYS) {
  const defaultValue = REAL_DEFAULTS[key] ?? 10
  limits[key] = defaultValue
}
// The two limits the settings page shows above the table, with their deployed ranges.
Object.assign(ranges, {
  'query.statementTimeoutMs': { min: 100, max: 3_600_000, defaultValue: 60_000 },
  'query.runTimeoutMs': { min: 1_000, max: 3_600_000, defaultValue: 300_000 },
})
for (const key of NUMERIC_KEYS) if (ranges[key] === undefined) ranges[key] = { min: 1, max: 1_000, defaultValue: limits[key]! }
let runtime: RuntimeLimitsView = { limits, ranges, settings: { values: settings, source: 'config' }, source: 'config' }
const settingCalls: unknown[] = []

// The driver registry section talks to the Host's catalog: one built-in pack, one external pack.
// Loading appends a pack, unloading removes it; every answer is the whole catalog, as on the Host.
type Product = DriverPackView['products'][number]
const builtIn: DriverPackView = { id: 'sqlite', version: '1.0.0', label: 'SQLite', products: [{ manifest: { id: 'sqlite', label: { zh: 'SQLite' } } } as unknown as Product] }
const external: DriverPackView = { id: 'custom', version: '0.1.0', label: { zh: '自定义驱动' }, products: [{ manifest: { id: 'custom-db', label: { zh: '自定义库' } } } as unknown as Product], source: { kind: 'node-pack', path: 'E:\\packs\\custom', digest: 'a'.repeat(64) } }
const loaded: DriverPackView = { ...external, id: 'extra', label: 'Extra', source: { kind: 'node-pack', path: 'E:\\packs\\extra', digest: 'b'.repeat(64) } }
let catalog: DriverCatalogView = { apiVersion: 3, packs: [builtIn, external] }
const driverCalls: string[] = []
const api = {
  diagnostics: async () => ({ version: 'test', metrics: { at: 0, openSessions: 0, busySessions: 0, idleSessions: 0, zombieSessions: 0, activeRuns: 0, queuedRuns: 0, resultSources: 0, activeTransactions: 0, taskQueue: 0, generations: [], counters: {} }, config: runtime, drivers: catalog }),
  listDrivers: async () => catalog,
  inspectExternalDriver: async (req: { readonly path: string }) => {
    driverCalls.push(`inspect ${req.path}`)
    return {
      ticket: 'ticket-extra', path: req.path, driverId: 'extra', version: '1.0.0', label: 'Extra',
      contentDigest: 'a'.repeat(64), expiresAt: Date.now() + 60_000,
    }
  },
  loadExternalDriver: async (req: { readonly path: string; readonly ticket: string }) => {
    if (req.ticket !== 'ticket-extra') throw new Error('missing inspection ticket')
    driverCalls.push(`load ${req.path}`)
    catalog = { apiVersion: 3, packs: [...catalog.packs, loaded] }
    return catalog
  },
  unloadExternalDriver: async (req: { readonly driverId: string }) => {
    driverCalls.push(`unload ${req.driverId}`)
    catalog = { apiVersion: 3, packs: catalog.packs.filter((pack) => pack.id !== req.driverId) }
    return catalog
  },
}

const unexpected = (name: string) => async (): Promise<never> => { throw new Error(`unexpected api call: ${name}`) }
const updateRuntimeLimits = async (patch: Record<string, number | boolean | string>): Promise<RuntimeLimitsView> => {
  settingCalls.push(patch)
  for (const [key, value] of Object.entries(patch)) {
    if (typeof value === 'number' && ranges[key] !== undefined) limits[key] = value
    else if (typeof value === 'boolean' || typeof value === 'string') settings[key] = value
  }
  runtime = { limits: { ...limits }, ranges: { ...ranges }, settings: { values: { ...settings }, source: 'config' }, source: 'config' }
  return runtime
}
const store = createPreferencesStore({
  api: {
    getPreferences: unexpected('getPreferences'), aiPolicy: unexpected('aiPolicy'), savePreferences: unexpected('savePreferences'),
    updateAiPolicy: unexpected('updateAiPolicy'), updateRuntimeLimits, clearHistory: unexpected('clearHistory'),
  } as unknown as Parameters<typeof createPreferencesStore>[0]['api'],
  workspace: () => ({ schemaVersion: 1, tabs: [], activeTabId: null }),
})
const workspace = { schemaVersion: 1, tabs: [], activeTabId: null }
store.apply(
  { workspace, runtime, preferences: { schemaVersion: 1, format: { keywordCase: 'upper', indent: 2 }, results: { fetchSize: 200, maxRows: 100_000, maxMb: 64 }, historyEnabled: true, language: 'zh', layout: {} } } as PreferencesView,
  { schemaVersion: 1, revision: 1, updatedAt: 0, allowInsert: false, allowUpdate: false, allowDelete: false, allowCreate: false, allowAlter: false, allowDrop: false, allowGrant: false, allowCall: false, allowMaintain: false, allowOther: false, confirmBeforeRun: true, confirmNoWhere: true } as AiPolicy,
)

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const startedAt = performance.now()
  while (!predicate()) {
    if (performance.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await wait(25)
  }
}

function readTable(): TableSnapshot {
  const table = document.querySelector<HTMLElement>('[data-dc-runtime-table]')!
  const rows = [...table.querySelectorAll<HTMLElement>('[data-dc-runtime-row]')].map((row) => ({
    key: row.dataset.dcRuntimeRow ?? '',
    label: row.querySelector('[data-dc-runtime-label]')?.textContent ?? '',
    hint: row.querySelector('.dc-limit-hint')?.textContent ?? '',
    shownKey: row.querySelector('.dc-limit-key')?.textContent ?? '',
    now: row.querySelector('.dc-limit-now')?.textContent ?? undefined,
    cells: [...row.querySelectorAll('td')].slice(2).map((cell) => cell.textContent ?? ''),
  }))
  return {
    headers: [...table.querySelectorAll('thead th')].map((cell) => cell.textContent ?? ''),
    groups: [...table.querySelectorAll('[data-dc-runtime-group]')].map((row) => row.textContent ?? ''),
    rows,
    commonHints: [...document.querySelectorAll('[data-dc-runtime-common] p')].map((line) => line.textContent ?? ''),
  }
}

const byKey = (table: TableSnapshot, key: string): RowSnapshot => table.rows.find((row) => row.key === key) ?? { key: '', label: '', hint: '', shownKey: '', cells: [] }

async function main(): Promise<void> {
  document.body.style.margin = '0'
  document.body.style.width = '700px'
  // The English source-key dictionary is a package-local chunk in production; the harness serves
  // the same tables in-process through the loader contract.
  ;(globalThis as unknown as { __dshDataCenterRequire: unknown }).__dshDataCenterRequire = {
    async: async (specifier: string) => {
      if (specifier === './client.i18n-en.js') return { EN_TEXT_A, EN_TEXT_B }
      throw new Error(`unexpected chunk request: ${specifier}`)
    },
  }
  await ensureEnglishDictionary()
  const root: Root = createRoot(document.getElementById('root')!)
  root.render(React.createElement('div', { style: { display: 'flex', height: 600 } }, React.createElement(SettingsView, { preferences: store, api })))
  await waitFor(() => document.querySelector('[data-dc-runtime-toggle]') !== null, 10_000, 'settings mount')
  state.phase = 'mounted'

  document.querySelector<HTMLElement>('[data-dc-runtime-toggle]')!.click()
  await waitFor(() => document.querySelector('[data-dc-runtime-table]') !== null, 5_000, 'limits table')
  state.zh = readTable()
  state.phase = 'zh'

  const panel = document.querySelector<HTMLElement>('[data-dc-settings]')!
  const table = document.querySelector<HTMLElement>('[data-dc-runtime-table]')!
  const statement = byKey(state.zh, 'query.statementTimeoutMs')
  state.checks.zhRowsDescribed = state.zh.rows.length === LIMIT_KEYS.length && state.zh.rows.every((row, index) => row.key === LIMIT_KEYS[index] && row.label !== row.key && row.hint !== '' && row.shownKey === row.key)
  state.checks.zhGroups = state.zh.groups.length === 8 && state.zh.groups[0] === '数据库连接' && state.zh.groups[6] === '后台任务' && state.zh.groups[7] === '导出'
  state.checks.zhReadable = statement.label === '单条语句超时（毫秒）' && statement.now === '60 秒' && statement.cells[2] === '60 秒' && statement.cells[1] === '1 小时'
    && byKey(state.zh, 'tasks.logBytes').now === '256 KiB' && byKey(state.zh, 'tasks.artifactMaxMb').now === '1 GB' && byKey(state.zh, 'tasks.artifactTtlMs').now === '1 天'
  state.checks.zhCommonHints = state.zh.commonHints.some((line) => line.startsWith('一条 SQL 最长允许运行的时间'))
  state.checks.tableFitsPanel = table.getBoundingClientRect().width <= panel.getBoundingClientRect().width + 1
  // The two non-numeric deployment settings are real runtime.settings rows, not numeric limits:
  // toggle the switch, edit the NULL text, then reset both through the Host-backed preferences store.
  const settingsInitially = byKey(state.zh, 'exports.csvFormulaGuard').now === '开'
    && byKey(state.zh, 'exports.csvNullText').now === '（空）'
    && document.querySelector<HTMLInputElement>('[data-dc-runtime-setting="exports.csvFormulaGuard"]')?.checked === true
  document.querySelector<HTMLInputElement>('[data-dc-runtime-setting="exports.csvFormulaGuard"]')!.click()
  await waitFor(() => settingCalls.some((call) => (call as Record<string, unknown>)['exports.csvFormulaGuard'] === false)
    && document.querySelector<HTMLInputElement>('[data-dc-runtime-setting="exports.csvFormulaGuard"]')?.checked === false
    && store.store.get().prefs?.runtime.settings.values['exports.csvFormulaGuard'] === false, 5_000, 'CSV guard saved off')
  const nullInput = document.querySelector<HTMLInputElement>('[data-dc-runtime-setting="exports.csvNullText"]')!
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nullInput, 'NULL')
  nullInput.dispatchEvent(new Event('input', { bubbles: true }))
  await wait(50)
  nullInput.focus()
  nullInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  await waitFor(() => settingCalls.some((call) => (call as Record<string, unknown>)['exports.csvNullText'] === 'NULL')
    && store.store.get().prefs?.runtime.settings.values['exports.csvNullText'] === 'NULL', 5_000, 'CSV NULL text saved')
  document.querySelector<HTMLButtonElement>('[data-dc-runtime-reset]')!.click()
  await waitFor(() => store.store.get().prefs?.runtime.settings.values['exports.csvFormulaGuard'] === true
    && store.store.get().prefs?.runtime.settings.values['exports.csvNullText'] === '', 5_000, 'runtime settings reset')
  state.zh = readTable()
  state.settingCalls = settingCalls
  state.checks.zhReadable = state.checks.zhReadable && settingsInitially
    && byKey(state.zh, 'exports.csvFormulaGuard').now === '开' && byKey(state.zh, 'exports.csvNullText').now === '（空）'
    && document.querySelector<HTMLInputElement>('[data-dc-runtime-setting="exports.csvNullText"]')?.value === ''

  const select = document.querySelector<HTMLSelectElement>('[data-dc-ui-language]')!
  state.checks.languageSelectZh = select.value === 'zh'
  select.value = 'en'
  select.dispatchEvent(new Event('change', { bubbles: true }))
  await waitFor(() => byKey(readTable(), 'query.statementTimeoutMs').label === 'Statement timeout (ms)', 5_000, 'English labels')
  state.en = readTable()
  state.phase = 'en'
  state.checks.enRowsDescribed = state.en.rows.length === LIMIT_KEYS.length && state.en.rows.every((row, index) => row.key === LIMIT_KEYS[index] && row.label !== row.key && !/[\u4e00-\u9fff]/.test(row.label + row.hint) && row.shownKey === row.key)
  state.checks.enGroups = state.en.groups.length === 8 && state.en.groups[0] === 'Database connections' && state.en.groups[1] === 'Query execution' && state.en.groups[6] === 'Background tasks' && state.en.groups[7] === 'Export'
  state.checks.enReadable = byKey(state.en, 'query.statementTimeoutMs').now === '60 s' && byKey(state.en, 'tasks.artifactTtlMs').now === '1 d'
  state.checks.enHint = byKey(state.en, 'connections.connectTimeoutMs').hint === 'How long opening a database connection may take before it fails with a connect timeout.'
  state.checks.enCommonHints = state.en.commonHints.some((line) => line.startsWith('The longest one SQL statement may run'))
  state.phase = 'drivers'
  // 驱动包: the catalog lists built-in and external packs; only external ones can be unloaded.
  await waitFor(() => document.querySelectorAll('[data-dc-driver-pack]').length === 2, 5_000, 'driver packs listed')
  state.checks.driverRegistryListed = document.querySelector('[data-dc-driver-unload="custom"]') !== null && document.querySelector('[data-dc-driver-unload="sqlite"]') === null
    && document.querySelector('[data-dc-driver-pack="custom"]')?.getAttribute('data-dc-driver-external') === ''
    && (document.querySelector('[data-dc-driver-registry]')?.textContent ?? '').includes('Driver API version 3 · 1 external pack(s)')
  const typePath = (value: string): void => {
    const input = document.querySelector<HTMLInputElement>('[data-dc-driver-path]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  typePath('E:\\packs\\extra')
  await waitFor(() => document.querySelector<HTMLButtonElement>('[data-dc-driver-load-submit]')?.disabled === false, 2_000, 'load button enabled')
  document.querySelector<HTMLButtonElement>('[data-dc-driver-load-submit]')!.click()
  await waitFor(() => document.querySelector('[data-dc-confirm-ok]') !== null, 2_000, 'load confirmation')
  document.querySelector<HTMLButtonElement>('[data-dc-confirm-ok]')!.click()
  await waitFor(() => document.querySelectorAll('[data-dc-driver-pack]').length === 3, 5_000, 'pack loaded')
  state.checks.driverRegistryLoad = driverCalls.includes('load E:\\packs\\extra') && (document.querySelector('[data-dc-driver-notice]')?.textContent ?? '').includes('Loaded driver pack: E:\\packs\\extra')
    && document.querySelector<HTMLInputElement>('[data-dc-driver-path]')?.value === ''
  document.querySelector<HTMLButtonElement>('[data-dc-driver-unload="extra"]')!.click()
  await waitFor(() => document.querySelector('[data-dc-confirm-ok]') !== null, 2_000, 'unload confirmation')
  document.querySelector<HTMLButtonElement>('[data-dc-confirm-ok]')!.click()
  await waitFor(() => document.querySelectorAll('[data-dc-driver-pack]').length === 2 && document.querySelector('[data-dc-driver-unload="extra"]') === null, 5_000, 'pack unloaded')
  state.checks.driverRegistryUnload = driverCalls.includes('unload extra') && document.querySelector('[data-dc-driver-error]') === null
  state.driverCalls = driverCalls
  state.phase = 'done'
  state.done = true
}

void main().catch((error: unknown) => {
  state.errors.push(String(error instanceof Error ? error.stack ?? error.message : error))
  state.phase = 'failed'
  state.done = true
})
