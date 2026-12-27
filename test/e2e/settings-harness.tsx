/**
 * Settings-dialogs harness for the browser E2E, bundled by `test/e2e/browser-e2e.ts` and executed
 * in headless Chromium. It mounts the REAL `WorkbenchHeader` and `SettingsDialogs` from source
 * (with the production stylesheet) on a real preferences store, opens 「高级」 through the header
 * button, expands "全部限制项" and records what the deployment-limit table shows in Chinese,
 * switches the UI language to English through the 「常规」 dialog's selector (a minimal locale
 * service) and records the table again, then exercises the AI, driver (catalog plus the JDBC
 * preview groups and their two dialogs) and diagnostics dialogs.
 * Everything lands on `window.__dcSettingsE2e`.
 */
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { SettingsDialogs } from '../../packages/data-center/src/client/workbench/settings/SettingsDialogs.tsx'
import { WorkbenchHeader } from '../../packages/data-center/src/client/workbench/WorkbenchHeader.tsx'
import { WorkbenchContext, type WorkbenchContextValue } from '../../packages/data-center/src/client/workbench/bridge.ts'
import { LIMIT_KEYS, limitMeta } from '../../packages/data-center/src/client/workbench/limit-labels.ts'
import { createPreferencesStore } from '../../packages/data-center/src/client/store/preferencesStore.ts'
import { createUiStore } from '../../packages/data-center/src/client/store/uiStore.ts'
import { ensureEnglishDictionary, registerLocale, translate, type LocaleLike } from '../../packages/data-center/src/client/i18n.ts'
import { EN_TEXT_A } from '../../packages/data-center/src/client/i18n-text-a.ts'
import { EN_TEXT_B } from '../../packages/data-center/src/client/i18n-text-b.ts'
import css from '../../packages/data-center/src/client/workbench.css'
import type { AiPolicy, PreferencesView, RuntimeLimitsView } from '../../packages/data-center/src/shared/types.ts'
import type { DriverCatalogView, DriverPackView } from '../../packages/data-center/src/shared/types.ts'
import { PRESET_CAPABILITIES_DEFAULTS } from '../../packages/data-center/src/shared/preset-capabilities.ts'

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
  headerEntries?: string[]
  titles?: Record<string, string>
  /** Intermediate readings of the JDBC preview phase, for the failure message. */
  jdbcDebug?: Record<string, string>
}

const state: SettingsHarnessState = { done: false, phase: 'boot', errors: [], checks: {} }
;(window as unknown as { __dcSettingsE2e: SettingsHarnessState }).__dcSettingsE2e = state
window.addEventListener('error', (event) => { state.errors.push(`error: ${event.message}`) })
window.addEventListener('unhandledrejection', (event) => { state.errors.push(`unhandledrejection: ${String((event as PromiseRejectionEvent).reason)}`) })

const style = document.createElement('style')
style.textContent = css
document.head.appendChild(style)

// The DSH Desktop preload exposes two narrow bridges on the application document: the OS folder
// chooser and the host-path resolver for files picked through an <input type="file">. The harness
// stands in for both so the picker buttons render and settle like they do inside the Desktop app.
let nextPickedDirectory = 'C:\\Program Files\\Java\\jdk-21'
;(globalThis as unknown as { __DSH_DIRECTORY_PICKER__: unknown }).__DSH_DIRECTORY_PICKER__ = { pick: async () => nextPickedDirectory }
;(globalThis as unknown as { __DSH_HOST_PATHS__: unknown }).__DSH_HOST_PATHS__ = { pathFor: (file: File) => `D:\\jdbc\\${file.name}` }

// A minimal DSH-like locale service: enough for the settings dialog's language switch to re-render.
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
// The two limits the dialog shows above the table, with their deployed ranges.
Object.assign(ranges, {
  'query.statementTimeoutMs': { min: 100, max: 3_600_000, defaultValue: 60_000 },
  'query.runTimeoutMs': { min: 1_000, max: 3_600_000, defaultValue: 300_000 },
})
for (const key of NUMERIC_KEYS) if (ranges[key] === undefined) ranges[key] = { min: 1, max: 1_000, defaultValue: limits[key]! }
let runtime: RuntimeLimitsView = { limits, ranges, settings: { values: settings, source: 'config' }, source: 'config' }
const settingCalls: unknown[] = []

// The driver registry talks to the Host's catalog: one built-in pack, one external pack.
// Loading appends a pack, unloading removes it; every answer is the whole catalog, as on the Host.
type Product = DriverPackView['products'][number]
const builtIn: DriverPackView = { id: 'sqlite', version: '1.0.0', label: 'SQLite', products: [{ manifest: { id: 'sqlite', label: { zh: 'SQLite' } } } as unknown as Product] }
const external: DriverPackView = { id: 'custom', version: '0.1.0', label: { zh: '自定义驱动' }, products: [{ manifest: { id: 'custom-db', label: { zh: '自定义库' } } } as unknown as Product], source: { kind: 'node-pack', path: 'E:\\packs\\custom', digest: 'a'.repeat(64) } }
const loaded: DriverPackView = { ...external, id: 'extra', label: 'Extra', source: { kind: 'node-pack', path: 'E:\\packs\\extra', digest: 'b'.repeat(64) } }
let catalog: DriverCatalogView = { apiVersion: 3, packs: [builtIn, external] }
const driverCalls: string[] = []
let diagnosticsCalls = 0
let policy: AiPolicy = {
  schemaVersion: 1, revision: 1, updatedAt: 0, allowInsert: false, allowUpdate: false, allowDelete: false, allowCreate: false, allowAlter: false, allowDrop: false,
  allowGrant: false, allowCall: false, allowMaintain: false, allowOther: false, confirmBeforeRun: true, confirmNoWhere: true, presetCapabilities: PRESET_CAPABILITIES_DEFAULTS,
}
const api = {
  diagnostics: async () => {
    diagnosticsCalls += 1
    return { version: 'test', metrics: { at: 0, openSessions: 1, busySessions: 0, idleSessions: 1, zombieSessions: 0, activeRuns: 0, queuedRuns: 0, resultSources: 0, activeTransactions: 0, taskQueue: 0, generations: [], counters: {} }, config: runtime, drivers: catalog }
  },
  updateAiPolicy: async (patch: Record<string, unknown>, revision: number) => {
    policy = { ...policy, ...patch, revision: revision + 1 } as AiPolicy
    return policy
  },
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
const preferences = createPreferencesStore({
  api: {
    getPreferences: unexpected('getPreferences'), aiPolicy: unexpected('aiPolicy'), savePreferences: unexpected('savePreferences'),
    updateAiPolicy: api.updateAiPolicy, updateRuntimeLimits, clearHistory: unexpected('clearHistory'),
  } as unknown as Parameters<typeof createPreferencesStore>[0]['api'],
  workspace: () => ({ schemaVersion: 1, tabs: [], activeTabId: null }),
})
preferences.apply(
  { workspace: { schemaVersion: 1, tabs: [], activeTabId: null }, runtime, preferences: { schemaVersion: 1, format: { keywordCase: 'upper', indent: 2 }, results: { fetchSize: 200, maxRows: 100_000, maxMb: 64 }, historyEnabled: true, language: 'zh', layout: {} } } as PreferencesView,
  policy,
)
const ui = createUiStore()
const translator = registerLocale(locale)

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

const modal = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-dc-modal-card]')
const press = (selector: string): void => {
  const element = document.querySelector<HTMLButtonElement>(selector)
  if (element === null) throw new Error(`no element for ${selector}`)
  element.click()
}
const escape = async (): Promise<void> => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await waitFor(() => modal() === null, 5_000, 'dialog closed by Escape')
}
// A dialog opened from a dialog: Escape closes only the top card; the outer one stays.
const cards = (): number => document.querySelectorAll('[data-dc-modal-card]').length
const escapeTop = async (): Promise<void> => {
  const before = cards()
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await waitFor(() => cards() === before - 1, 5_000, 'top dialog closed by Escape')
}
const setTextarea = (selector: string, value: string): void => {
  const element = document.querySelector<HTMLTextAreaElement>(selector)
  if (element === null) throw new Error(`no textarea for ${selector}`)
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(element, value)
  element.dispatchEvent(new Event('input', { bubbles: true }))
}
const setInput = (selector: string, value: string): void => {
  const element = document.querySelector<HTMLInputElement>(selector)
  if (element === null) throw new Error(`no input for ${selector}`)
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(element, value)
  element.dispatchEvent(new Event('input', { bubbles: true }))
}
const open = async (section: string): Promise<void> => {
  press(`[data-dc-settings-open="${section}"]`)
  await waitFor(() => document.querySelector(`[data-dc-modal="settings-${section}"]`) !== null, 5_000, `${section} dialog`)
}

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
  // The header reads only `stores.ui` from the workbench context.
  const context = { stores: { ui } } as unknown as WorkbenchContextValue
  root.render(React.createElement(WorkbenchContext.Provider, { value: context },
    React.createElement('div', { style: { display: 'flex', height: 600, flexDirection: 'column' } },
      React.createElement(WorkbenchHeader),
      React.createElement(SettingsDialogs, { ui, preferences, locale: { translator, service: locale }, api }))))
  await waitFor(() => document.querySelectorAll('[data-dc-settings-open]').length === 5, 10_000, 'header entries')
  state.phase = 'mounted'

  // The header lists the five entries in order and opens the matching dialog; the overlay carries the section id.
  state.headerEntries = [...document.querySelectorAll<HTMLElement>('[data-dc-settings-open]')].map((button) => button.dataset.dcSettingsOpen ?? '')
  state.checks.headerEntries = JSON.stringify(state.headerEntries) === JSON.stringify(['general', 'ai', 'drivers', 'advanced', 'diagnostics'])
  state.checks.noDialogBeforePress = modal() === null
  state.titles = {}
  await open('advanced')
  state.titles.advanced = modal()?.querySelector('.dc-modal-title')?.textContent ?? ''
  state.checks.advancedOpens = state.titles.advanced === '高级设置'
    && document.querySelector('[data-dc-settings-open="advanced"]')?.getAttribute('aria-pressed') === 'true'
    && document.querySelector('[data-dc-settings-open="general"]')?.getAttribute('aria-pressed') === 'false'
  state.phase = 'advanced-zh'

  press('[data-dc-runtime-toggle]')
  await waitFor(() => document.querySelector('[data-dc-runtime-table]') !== null, 5_000, 'limits table')
  state.zh = readTable()

  const table = document.querySelector<HTMLElement>('[data-dc-runtime-table]')!
  const card = modal()!
  const statement = byKey(state.zh, 'query.statementTimeoutMs')
  state.checks.zhRowsDescribed = state.zh.rows.length === LIMIT_KEYS.length && state.zh.rows.every((row, index) => row.key === LIMIT_KEYS[index] && row.label !== row.key && row.hint !== '' && row.shownKey === row.key)
  state.checks.zhGroups = state.zh.groups.length === 8 && state.zh.groups[0] === '数据库连接' && state.zh.groups[6] === '后台任务' && state.zh.groups[7] === '导出'
  state.checks.zhReadable = statement.label === '单条语句超时（毫秒）' && statement.now === '60 秒' && statement.cells[2] === '60 秒' && statement.cells[1] === '1 小时'
    && byKey(state.zh, 'tasks.logBytes').now === '256 KiB' && byKey(state.zh, 'tasks.artifactMaxMb').now === '1 GB' && byKey(state.zh, 'tasks.artifactTtlMs').now === '1 天'
  state.checks.zhCommonHints = state.zh.commonHints.some((line) => line.startsWith('一条 SQL 最长允许运行的时间'))
  state.checks.tableFitsDialog = table.getBoundingClientRect().width <= card.getBoundingClientRect().width + 1
  // The two non-numeric deployment settings are real runtime.settings rows, not numeric limits:
  // toggle the switch, edit the NULL text, then reset both through the Host-backed preferences store.
  const settingsInitially = byKey(state.zh, 'exports.csvFormulaGuard').now === '开'
    && byKey(state.zh, 'exports.csvNullText').now === '（空）'
    && document.querySelector<HTMLInputElement>('[data-dc-runtime-setting="exports.csvFormulaGuard"]')?.checked === true
  document.querySelector<HTMLInputElement>('[data-dc-runtime-setting="exports.csvFormulaGuard"]')!.click()
  await waitFor(() => settingCalls.some((call) => (call as Record<string, unknown>)['exports.csvFormulaGuard'] === false)
    && document.querySelector<HTMLInputElement>('[data-dc-runtime-setting="exports.csvFormulaGuard"]')?.checked === false
    && preferences.store.get().prefs?.runtime.settings.values['exports.csvFormulaGuard'] === false, 5_000, 'CSV guard saved off')
  const nullInput = document.querySelector<HTMLInputElement>('[data-dc-runtime-setting="exports.csvNullText"]')!
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nullInput, 'NULL')
  nullInput.dispatchEvent(new Event('input', { bubbles: true }))
  await wait(50)
  nullInput.focus()
  nullInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  await waitFor(() => settingCalls.some((call) => (call as Record<string, unknown>)['exports.csvNullText'] === 'NULL')
    && preferences.store.get().prefs?.runtime.settings.values['exports.csvNullText'] === 'NULL', 5_000, 'CSV NULL text saved')
  press('[data-dc-runtime-reset]')
  await waitFor(() => preferences.store.get().prefs?.runtime.settings.values['exports.csvFormulaGuard'] === true
    && preferences.store.get().prefs?.runtime.settings.values['exports.csvNullText'] === '', 5_000, 'runtime settings reset')
  state.zh = readTable()
  state.settingCalls = settingCalls
  state.checks.zhReadable = state.checks.zhReadable && settingsInitially
    && byKey(state.zh, 'exports.csvFormulaGuard').now === '开' && byKey(state.zh, 'exports.csvNullText').now === '（空）'
    && document.querySelector<HTMLInputElement>('[data-dc-runtime-setting="exports.csvNullText"]')?.value === ''

  // Escape closes; pressing the open dialog's own entry toggles it closed as well.
  await escape()
  state.checks.escapeCloses = modal() === null && ui.store.get().settings === undefined
  await open('advanced')
  press('[data-dc-settings-open="advanced"]')
  await waitFor(() => modal() === null, 5_000, 'advanced toggled closed')
  state.checks.entryTogglesClosed = true

  // 常规: the language switch lives here; the open dialog re-titles on the locale switch.
  await open('general')
  state.titles.general = modal()?.querySelector('.dc-modal-title')?.textContent ?? ''
  const select = document.querySelector<HTMLSelectElement>('[data-dc-ui-language]')!
  state.checks.languageSelectZh = select.value === 'zh' && state.titles.general === '常规设置'
  select.value = 'en'
  select.dispatchEvent(new Event('change', { bubbles: true }))
  await waitFor(() => modal()?.querySelector('.dc-modal-title')?.textContent === 'General settings', 5_000, 'English dialog title')
  state.checks.dialogRetitlesOnSwitch = true
  state.checks.headerRetitlesOnSwitch = document.querySelector('[data-dc-settings-open="advanced"]')?.textContent === 'Advanced'
  await escape()
  state.phase = 'advanced-en'
  await open('advanced')
  press('[data-dc-runtime-toggle]')
  await waitFor(() => document.querySelector('[data-dc-runtime-table]') !== null, 5_000, 'English limits table')
  await waitFor(() => byKey(readTable(), 'query.statementTimeoutMs').label === 'Statement timeout (ms)', 5_000, 'English labels')
  state.en = readTable()
  state.checks.enRowsDescribed = state.en.rows.length === LIMIT_KEYS.length && state.en.rows.every((row, index) => row.key === LIMIT_KEYS[index] && row.label !== row.key && !/[\u4e00-\u9fff]/.test(row.label + row.hint) && row.shownKey === row.key)
  state.checks.enGroups = state.en.groups.length === 8 && state.en.groups[0] === 'Database connections' && state.en.groups[1] === 'Query execution' && state.en.groups[6] === 'Background tasks' && state.en.groups[7] === 'Export'
  state.checks.enReadable = byKey(state.en, 'query.statementTimeoutMs').now === '60 s' && byKey(state.en, 'tasks.artifactTtlMs').now === '1 d'
  state.checks.enHint = byKey(state.en, 'connections.connectTimeoutMs').hint === 'How long opening a database connection may take before it fails with a connect timeout.'
  state.checks.enCommonHints = state.en.commonHints.some((line) => line.startsWith('The longest one SQL statement may run'))
  await escape()

  // AI policy: four switch groups (3 + 3 + 4 + 2) and the eleven preset capabilities; a toggle saves through the policy.
  state.phase = 'ai'
  await open('ai')
  const switches = document.querySelectorAll('[data-dc-policy-switch]')
  const groups = [...document.querySelectorAll('[data-dc-settings-group^="policy-"] h4')].map((heading) => heading.textContent ?? '')
  state.checks.aiPolicyGroups = switches.length === 12 && groups.join('|') === 'Writing data|Schema changes|Maintenance and privileges|Approval rules'
    && document.querySelectorAll('[data-dc-preset-capability]').length === 11
    && modal()?.querySelector('.dc-modal-title')?.textContent === 'AI execution policy'
  ;(document.querySelector<HTMLInputElement>('[data-dc-policy-switch="allowInsert"]'))!.click()
  await waitFor(() => preferences.store.get().policy?.allowInsert === true, 5_000, 'policy switch saved')
  state.checks.aiPolicySaves = true
  await escape()

  // 驱动: the catalog lists built-in and external packs; only external ones can be unloaded.
  state.phase = 'drivers'
  await open('drivers')
  await waitFor(() => document.querySelectorAll('[data-dc-driver-pack]').length === 2, 5_000, 'driver packs listed')
  state.checks.driverRegistryListed = document.querySelector('[data-dc-driver-unload="custom"]') !== null && document.querySelector('[data-dc-driver-unload="sqlite"]') === null
    && document.querySelector('[data-dc-driver-pack="custom"]')?.getAttribute('data-dc-driver-external') === ''
    && (document.querySelector('[data-dc-driver-registry]')?.textContent ?? '').includes('Driver API version 3 · 1 external pack(s)')
  const typePath = (value: string): void => {
    const input = document.querySelector<HTMLInputElement>('[data-dc-driver-path]')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  // The pack directory can be browsed for: the chooser's answer lands in the input.
  nextPickedDirectory = 'E:\\packs\\via-picker'
  press('[data-dc-driver-registry] [data-dc-path-pick="directory"]')
  await waitFor(() => document.querySelector<HTMLInputElement>('[data-dc-driver-path]')?.value === 'E:\\packs\\via-picker', 2_000, 'browsed pack directory')
  state.checks.pathPickers = document.querySelector('[data-dc-driver-registry] [data-dc-path-pick="directory"]')?.textContent === 'Browse…'
  typePath('E:\\packs\\extra')
  await waitFor(() => document.querySelector<HTMLButtonElement>('[data-dc-driver-load-submit]')?.disabled === false, 2_000, 'load button enabled')
  document.querySelector<HTMLButtonElement>('[data-dc-driver-load-submit]')!.click()
  await waitFor(() => document.querySelector('[data-dc-confirm-ok]') !== null, 2_000, 'load confirmation')
  state.checks.nestedConfirmOnTop = (() => { const cards = document.querySelectorAll('[data-dc-modal-card]'); return cards.length === 2 && cards[1]?.querySelector('[data-dc-confirm-ok]') !== null })()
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

  // JDBC preview (in-memory until the Host's JdbcRegistry ships): families with their drivers and
  // status, the Java runtime dialog (manual directory, test, Java-missing ripple, reset), the add
  // form (identify → test load → save), the new-custom-database form and unload behind a confirmation.
  state.phase = 'jdbc'
  await waitFor(() => document.querySelectorAll('[data-dc-jdbc-family]').length >= 5, 5_000, 'JDBC families listed')
  const jdbcText = (selector: string): string => document.querySelector(selector)?.textContent ?? ''
  const jdbcTable = document.querySelector('[data-dc-jdbc-table]')!
  const initialDriverIds = [...document.querySelectorAll<HTMLElement>('[data-dc-jdbc-driver]')].map((row) => row.dataset.dcJdbcDriver ?? '')
  state.jdbcDebug = {
    ...state.jdbcDebug,
    drivers: String(initialDriverIds.length),
    heads: [...jdbcTable.querySelectorAll('thead th')].map((cell) => cell.textContent).join('|'),
    preview: jdbcText('[data-dc-jdbc-preview]'),
    adds: String(document.querySelectorAll('[data-dc-jdbc-add]').length),
    unloads: String(document.querySelectorAll('[data-dc-jdbc-unload]').length),
    needsConfirm: jdbcText('[data-dc-jdbc-status="needs-confirm"]'),
    ready: String(document.querySelectorAll('[data-dc-jdbc-status="ready"]').length),
    summary: jdbcText('[data-dc-jdbc-summary]'),
    javaSummary: jdbcText('[data-dc-jdbc-java-summary]'),
    javaStatus: jdbcText('[data-dc-jdbc-java-status]'),
    groupTitle: jdbcText('[data-dc-settings-group="jdbc"] h4'),
  }
  state.checks.jdbcTableListed = document.querySelectorAll('[data-dc-jdbc-driver]').length === 4
    && [...jdbcTable.querySelectorAll('thead th')].map((cell) => cell.textContent).join('|') === 'Database|Native|JDBC driver|Status|'
    && jdbcText('[data-dc-jdbc-preview]') === 'Preview: JDBC support is not implemented yet; changes here are not saved.'
    && document.querySelectorAll('[data-dc-jdbc-add]').length === 5 && document.querySelectorAll('[data-dc-jdbc-unload]').length === 4
    && jdbcText('[data-dc-jdbc-status="needs-confirm"]') === 'Needs re-confirmation' && document.querySelectorAll('[data-dc-jdbc-status="ready"]').length === 3
    && jdbcText('[data-dc-jdbc-summary]') === '4 JDBC driver(s) configured · 2 JVM(s) running'
    && jdbcText('[data-dc-jdbc-java-summary]') === '2 JVM(s) running · 175 MB in total'
    && jdbcText('[data-dc-jdbc-java-status]').startsWith('common install directory: Temurin 17.0.13 · C:\\Program Files\\Eclipse Adoptium\\')
    && jdbcText('[data-dc-settings-group="jdbc"] h4') === 'JDBC drivers (by database)'
  press('[data-dc-jdbc-java-open]')
  await waitFor(() => document.querySelector('[data-dc-modal="java-runtime"]') !== null, 2_000, 'Java runtime dialog')
  press('[data-dc-java-mode="manual"]')
  await wait(50)
  nextPickedDirectory = 'C:\\Program Files\\Java\\jdk-21'
  press('[data-dc-modal="java-runtime"] [data-dc-path-pick="directory"]')
  await waitFor(() => document.querySelector<HTMLInputElement>('[data-dc-java-field="javaHome"]')?.value === 'C:\\Program Files\\Java\\jdk-21', 2_000, 'browsed Java directory')
  press('[data-dc-java-test]')
  // The picked directory already reads as a found Java; the test itself shows by the button re-enabling.
  await waitFor(() => document.querySelector<HTMLButtonElement>('[data-dc-java-test]')?.disabled === true, 2_000, 'Java test started')
  await waitFor(() => document.querySelector<HTMLButtonElement>('[data-dc-java-test]')?.disabled === false && document.querySelector('[data-dc-java-result="ok"]') !== null, 3_000, 'Java test result')
  state.jdbcDebug = {
    ...state.jdbcDebug,
    title: jdbcText('[data-dc-modal="java-runtime"] .dc-modal-title'),
    jvmRows: String(document.querySelectorAll('[data-dc-jvm-row]').length),
    jvmRow1: jdbcText('[data-dc-jvm-row="1"]'),
    maxHeap: document.querySelector<HTMLInputElement>('[data-dc-java-field="maxHeapMb"]')?.value ?? '?',
    idle: document.querySelector<HTMLInputElement>('[data-dc-java-field="idleMinutes"]')?.value ?? '?',
    result: jdbcText('[data-dc-java-result]'),
  }
  state.checks.javaRuntimeDialog = jdbcText('[data-dc-modal="java-runtime"] .dc-modal-title') === 'Java runtime'
    && document.querySelectorAll('[data-dc-jvm-row]').length === 2
    && jdbcText('[data-dc-jvm-row="1"]') === '#2ojdbc11 23.5.0Running91 MB48300'
    && document.querySelector<HTMLInputElement>('[data-dc-java-field="maxHeapMb"]')?.value === '512'
    && document.querySelector<HTMLInputElement>('[data-dc-java-field="idleMinutes"]')?.value === '5'
    && jdbcText('[data-dc-java-result]') === 'Specified directory: Temurin 17.0.13 · C:\\Program Files\\Java\\jdk-21'
  // An empty directory means no Java: every ready driver in the table behind the dialog reads "Java missing".
  setInput('[data-dc-java-field="javaHome"]', '')
  await wait(50)
  press('[data-dc-java-test]')
  await waitFor(() => document.querySelector('[data-dc-java-result="error"]') !== null, 3_000, 'Java test failure')
  state.jdbcDebug = { ...state.jdbcDebug, javaMissing: String(document.querySelectorAll('[data-dc-jdbc-status="java-missing"]').length), resultError: jdbcText('[data-dc-java-result="error"]') }
  state.checks.javaRuntimeDialog = state.checks.javaRuntimeDialog && document.querySelectorAll('[data-dc-jdbc-status="java-missing"]').length === 3
    && jdbcText('[data-dc-java-result="error"]') === 'No Java found: No Java found (11 or later is required)'
  press('[data-dc-java-reset]')
  await waitFor(() => document.querySelector('[data-dc-jdbc-status="java-missing"]') === null, 3_000, 'Java reset to auto-detect')
  await escapeTop()
  state.checks.javaRuntimeSaves = jdbcText('[data-dc-jdbc-java-status]').startsWith('common install directory: Temurin 17.0.13') && document.querySelector('[data-dc-modal="java-runtime"]') === null

  // Add a JDBC driver to the first family (the one without a driver yet): identify, test load, save.
  const emptyFamily = [...document.querySelectorAll<HTMLElement>('[data-dc-jdbc-add]')].find((button) => button.textContent === 'Add')
  if (emptyFamily === undefined) throw new Error('no family without a JDBC driver')
  const familyId = emptyFamily.dataset.dcJdbcAdd ?? ''
  emptyFamily.click()
  await waitFor(() => document.querySelector('[data-dc-modal="jdbc-form"]') !== null, 2_000, 'add JDBC form')
  // The JARs come from the file chooser: two files picked at once become two lines of host paths.
  press('[data-dc-modal="jdbc-form"] [data-dc-path-pick="files"]')
  await waitFor(() => document.querySelector('[data-dc-path-input="files"]') !== null, 2_000, 'file chooser input')
  const chooser = document.querySelector<HTMLInputElement>('[data-dc-path-input="files"]')!
  const transfer = new DataTransfer()
  transfer.items.add(new File(['x'], 'new.jar', { type: 'application/java-archive' }))
  transfer.items.add(new File(['x'], 'extra.jar', { type: 'application/java-archive' }))
  chooser.files = transfer.files
  chooser.dispatchEvent(new Event('change', { bubbles: true }))
  await waitFor(() => document.querySelector<HTMLTextAreaElement>('[data-dc-jdbc-field="jars"]')?.value === 'D:\\jdbc\\new.jar\nD:\\jdbc\\extra.jar', 2_000, 'chosen JAR paths')
  state.checks.pathPickers = state.checks.pathPickers && document.querySelector('[data-dc-path-input="files"]') === null
    && document.querySelector('[data-dc-modal="jdbc-form"] [data-dc-path-pick="files"]')?.textContent === 'Choose files…'
  press('[data-dc-jdbc-identify]')
  await waitFor(() => document.querySelector('[data-dc-jdbc-identified]') !== null, 3_000, 'driver identified')
  const identifiedClass = document.querySelector('[data-dc-jdbc-identified]')?.getAttribute('data-dc-jdbc-identified') ?? ''
  state.checks.jdbcAddFlow = jdbcText('[data-dc-modal="jdbc-form"] .dc-modal-title') === 'Add JDBC driver — MySQL'
    && jdbcText('[data-dc-jdbc-identified]') === `Identified Connector/J 8.4.0 · ${identifiedClass}`
    && identifiedClass === 'com.mysql.cj.jdbc.Driver'
    && document.querySelectorAll('[data-dc-jdbc-field="driverClass"] option').length === 2
    && document.querySelector<HTMLInputElement>('[data-dc-jdbc-field="urlTemplate"]')?.value === 'jdbc:mysql://{host}:{port}/{database}'
    && document.querySelector<HTMLInputElement>('[data-dc-jdbc-field="port"]')?.value === '3306'
    && document.querySelector<HTMLButtonElement>('[data-dc-jdbc-save]')?.disabled === false
  press('[data-dc-jdbc-test-load]')
  await waitFor(() => document.querySelector('[data-dc-jdbc-load-result="ok"]') !== null, 3_000, 'load test result')
  press('[data-dc-jdbc-save]')
  await waitFor(() => document.querySelectorAll('[data-dc-jdbc-driver]').length === 5 && document.querySelector('[data-dc-modal="jdbc-form"]') === null, 3_000, 'JDBC driver saved')
  const addedId = [...document.querySelectorAll<HTMLElement>('[data-dc-jdbc-driver]')].map((row) => row.dataset.dcJdbcDriver ?? '').find((id) => !initialDriverIds.includes(id)) ?? ''
  state.checks.jdbcAddFlow = state.checks.jdbcAddFlow && addedId !== '' && jdbcText('[data-dc-jdbc-notice]').startsWith('Saved Connector/J 8.4.0')
    && jdbcText(`[data-dc-jdbc-driver="${addedId}"] [data-dc-jdbc-driver-name]`) === 'Connector/J 8.4.0'
    && jdbcText(`[data-dc-jdbc-driver="${addedId}"] .dc-jdbc-path`) === 'D:\\jdbc\\new.jar +1'

  // New custom database on the third compatibility mode: the preset fills the template and the allowlist; the family appears with its driver.
  press('[data-dc-jdbc-new]')
  await waitFor(() => document.querySelector('[data-dc-modal="jdbc-form"]') !== null, 2_000, 'new custom database form')
  const presetRadios = document.querySelectorAll<HTMLElement>('[data-dc-jdbc-preset]')
  presetRadios[2]?.click()
  await wait(50)
  setInput('[data-dc-jdbc-field="label"]', 'Kingbase')
  setTextarea('[data-dc-jdbc-field="jars"]', 'C:\\drivers\\kingbase8.jar')
  await wait(50)
  press('[data-dc-jdbc-identify]')
  await waitFor(() => document.querySelector('[data-dc-jdbc-identified]') !== null, 3_000, 'custom driver identified')
  press('[data-dc-jdbc-save]')
  await waitFor(() => document.querySelectorAll('[data-dc-jdbc-driver]').length === 6 && document.querySelector('[data-dc-modal="jdbc-form"]') === null, 3_000, 'custom database saved')
  state.checks.jdbcNewCustomFlow = presetRadios.length === 4 && jdbcText('[data-dc-jdbc-family="custom-kingbase"] td') === 'Kingbase'
    && jdbcText('[data-dc-jdbc-family="custom-kingbase"] [data-dc-jdbc-driver-name]') === 'pgjdbc 42.7.4'
    && document.querySelector('[data-dc-jdbc-family="custom-kingbase"] .dc-pill:last-of-type')?.textContent === 'PostgreSQL compatible'
    && document.querySelector('[data-dc-jdbc-family="custom-kingbase"] [data-dc-jdbc-add]') !== null

  // Unload the driver added above behind a confirmation; the family shows "Add" again.
  press(`[data-dc-jdbc-unload="${addedId}"]`)
  await waitFor(() => document.querySelector('[data-dc-confirm-ok]') !== null, 2_000, 'JDBC unload confirmation')
  press('[data-dc-confirm-ok]')
  await waitFor(() => document.querySelector(`[data-dc-jdbc-driver="${addedId}"]`) === null, 3_000, 'JDBC driver unloaded')
  state.checks.jdbcUnloadFlow = jdbcText('[data-dc-jdbc-notice]').startsWith('Unloaded Connector/J 8.4.0')
    && jdbcText(`[data-dc-jdbc-add="${familyId}"]`) === 'Add' && document.querySelectorAll('[data-dc-jdbc-driver]').length === 5
  await escape()

  // 诊断: polls while open; the last snapshot stays after close.
  state.phase = 'diagnostics'
  const before = diagnosticsCalls
  await open('diagnostics')
  await waitFor(() => document.querySelectorAll('[data-dc-diag-metric]').length === 10 && (document.querySelector('[data-dc-diagnostics-drivers]')?.textContent ?? '').includes('custom'), 5_000, 'diagnostics snapshot')
  state.checks.diagnosticsPolls = diagnosticsCalls > before && modal()?.querySelector('.dc-modal-title')?.textContent === 'Runtime status'
  await escape()
  state.phase = 'done'
  state.done = true
}

void main().catch((error: unknown) => {
  state.errors.push(String(error instanceof Error ? error.stack ?? error.message : error))
  state.phase = 'failed'
  state.done = true
})
