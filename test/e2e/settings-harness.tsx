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
import { subscribeDriverCatalog } from '../../packages/data-center/src/client/driver-catalog-events.ts'
import { productOptions } from '../../packages/data-center/src/client/workbench/ManifestForm.tsx'
import type { AiPolicy, PreferencesPatch, PreferencesView, RuntimeLimitsView } from '../../packages/data-center/src/shared/types.ts'
import type { DriverCatalogView, DriverPackView, JavaRuntimeView, JavaSettings, JdbcDriverInput, JdbcDriverView, JdbcFamilyView, JdbcJarRef, JdbcSettingsView } from '../../packages/data-center/src/shared/types.ts'
import { JDBC_COMPAT_MODES, JDBC_FAMILIES, JDBC_PRESETS } from '../../packages/driver-jdbc/src/presets.ts'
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
const publishedCatalogs: DriverCatalogView[] = []
subscribeDriverCatalog((view) => { publishedCatalogs.push(view) })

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

// The JDBC routes, faked the way the Host's JdbcRegistry answers: families and compatibility modes
// come from the real driver-jdbc presets; four drivers are configured (one needs re-confirmation),
// two JVMs run; tickets are one-time and consumed by save; Java settings persist in memory.
/** A browser-side stand-in digest (the harness is bundled for the page): stable per input, 64 hex characters. */
const jdbcDigest = (input: string): string => {
  let h1 = 0x811c9dc5, h2 = 0x01000193
  for (let i = 0; i < input.length; i++) { const c = input.charCodeAt(i); h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0; h2 = Math.imul(h2 ^ ((c << 5) | (c >> 27)), 0x85ebca6b) >>> 0 }
  return (h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')).repeat(4)
}
const jdbcJar = (path: string) => ({ path, digest: jdbcDigest(path), size: 1024, name: path.split(/[\\/]/).pop() ?? path })
const jdbcDrivers: JdbcDriverView[] = [
  { id: 'jdbc-postgresql-42-7-4', familyId: 'postgres', presetId: 'postgresql', driverClass: 'org.postgresql.Driver', driverVersion: '42.7.4', driverTitle: 'pgjdbc', jars: [jdbcJar('C:\\drivers\\postgresql-42.7.4.jar')], urlTemplate: 'jdbc:postgresql://{host}:{port}/{database}', defaultPort: 5432, properties: {}, jvmOptions: [], enabled: true, createdAt: 0, status: 'ready' },
  { id: 'jdbc-oracle-23-5-0', familyId: 'oracle', presetId: 'oracle', driverClass: 'oracle.jdbc.OracleDriver', driverVersion: '23.5.0', driverTitle: 'ojdbc11', jars: [jdbcJar('C:\\drivers\\ojdbc11.jar'), jdbcJar('C:\\drivers\\xstreams.jar')], urlTemplate: 'jdbc:oracle:thin:@//{host}:{port}/{service}', defaultPort: 1521, properties: {}, javaHome: 'C:\\Program Files\\Java\\jdk-21', jvmOptions: ['-Duser.timezone=UTC'], enabled: true, createdAt: 0, status: 'ready' },
  { id: 'jdbc-custom-dm8-8-1-3', familyId: 'custom-dm8', familyLabel: { zh: '达梦 DM8', en: 'DM8' }, presetId: 'generic', driverClass: 'dm.jdbc.driver.DmDriver', driverVersion: '8.1.3', driverTitle: 'DmJdbcDriver18', jars: [jdbcJar('D:\\jdbc\\DmJdbcDriver18.jar')], urlTemplate: 'jdbc:dm://{host}:{port}', defaultPort: 5236, properties: {}, jvmOptions: [], enabled: true, createdAt: 0, status: 'ready' },
  { id: 'jdbc-custom-tidb-8-4-0', familyId: 'custom-tidb', familyLabel: 'TiDB', presetId: 'mysql', driverClass: 'com.mysql.cj.jdbc.Driver', driverVersion: '8.4.0', driverTitle: 'Connector/J', jars: [jdbcJar('D:\\jdbc\\mysql-connector-j-8.4.0.jar')], urlTemplate: 'jdbc:mysql://{host}:{port}/{database}', defaultPort: 4000, properties: {}, jvmOptions: [], enabled: true, createdAt: 0, status: 'needs-confirm' },
]
// A JDBC driver saved during this run is registered as an ordinary external pack: the next
// listDrivers call (the one the save handler uses to refresh the workbench) answers it.
const savedJdbcPackIds = new Set<string>()
const jdbcPackOf = (driver: JdbcDriverView): DriverPackView => {
  const label = driver.familyLabel ?? { zh: `${driver.driverTitle}（JDBC）`, en: `${driver.driverTitle} (JDBC)` }
  return {
    id: driver.id, version: driver.driverVersion, label: { zh: `${driver.driverTitle}（JDBC）`, en: `${driver.driverTitle} (JDBC)` },
    products: [{ manifest: { id: driver.familyId, label } } as unknown as Product],
    source: { kind: 'jdbc', jars: driver.jars, digest: jdbcDigest(driver.jars.map((jar) => jar.digest).join('\n')), driverClass: driver.driverClass },
  }
}
const savedJdbcPacks = (): DriverPackView[] => jdbcDrivers.filter((driver) => savedJdbcPackIds.has(driver.id)).map(jdbcPackOf)
const driverCatalog = (): DriverCatalogView => ({ apiVersion: 3, packs: [...catalog.packs, ...savedJdbcPacks()] })
const jdbcFamilies: JdbcFamilyView[] = [
  ...JDBC_FAMILIES,
  { id: 'custom-dm8', label: { zh: '达梦 DM8', en: 'DM8' }, builtIn: false, presetId: 'generic', urlTemplate: 'jdbc:dm://{host}:{port}', defaultPort: 5236, driverClasses: ['dm.jdbc.driver.DmDriver'], propertyAllowlist: [], propertyDefaults: {} },
  { id: 'custom-tidb', label: 'TiDB', builtIn: false, presetId: 'mysql', urlTemplate: 'jdbc:mysql://{host}:{port}/{database}', defaultPort: 4000, driverClasses: ['com.mysql.cj.jdbc.Driver'], propertyAllowlist: JDBC_PRESETS.mysql.propertyAllowlist, propertyDefaults: {} },
]
const jdbcJvmKeys: Record<string, string> = { 'jdbc-postgresql-42-7-4': 'postgres|org.postgresql.Driver|42.7.4', 'jdbc-oracle-23-5-0': 'oracle|oracle.jdbc.OracleDriver|23.5.0|jdk-21|tz' }
const jvmRows: Record<string, { pid: number; rssMb: number }> = { 'postgres|org.postgresql.Driver|42.7.4': { pid: 48212, rssMb: 84 }, 'oracle|oracle.jdbc.OracleDriver|23.5.0|jdk-21|tz': { pid: 48300, rssMb: 91 } }
let javaSettings: JavaSettings = { mode: 'auto', maxHeapMb: 512, idleMinutes: 5 }
let javaRuntime: JavaRuntimeView = { source: 'common-dir', javaHome: 'C:\\Program Files\\Eclipse Adoptium\\jdk-17.0.13.11-hotspot', vendor: 'Temurin', version: '17.0.13', ok: true }
const jdbcTickets = new Map<string, { jars: readonly JdbcJarRef[]; driverClass: string; driverVersion: string; driverTitle: string }>()
const jdbcStatus = (driver: JdbcDriverView): JdbcDriverView['status'] => (!driver.enabled ? 'disabled' : driver.status === 'needs-confirm' ? 'needs-confirm' : javaRuntime.ok ? 'ready' : 'java-missing')
const jdbcView = (): JdbcSettingsView => {
  const keys = new Map<string, string[]>()
  for (const [driverId, key] of Object.entries(jdbcJvmKeys)) keys.set(key, [...(keys.get(key) ?? []), driverId])
  // Like the Host: a custom database the saved configurations name is a family of its own.
  const families = [...jdbcFamilies]
  for (const driver of jdbcDrivers) {
    if (families.some((family) => family.id === driver.familyId)) continue
    families.push({ id: driver.familyId, label: driver.familyLabel ?? driver.familyId, builtIn: false, presetId: driver.presetId, urlTemplate: driver.urlTemplate, defaultPort: driver.defaultPort, driverClasses: [driver.driverClass], propertyAllowlist: JDBC_COMPAT_MODES.find((mode) => mode.id === driver.presetId)?.propertyAllowlist ?? [], propertyDefaults: {} })
  }
  return {
    providerInstalled: true, families, compatModes: JDBC_COMPAT_MODES,
    drivers: jdbcDrivers.map((driver) => ({ ...driver, status: jdbcStatus(driver) })), java: javaRuntime, javaSettings,
    jvms: [...keys].filter(([key]) => jvmRows[key] !== undefined).map(([key, driverIds]) => ({ key, driverIds, state: 'running', pid: jvmRows[key]!.pid, rssMb: jvmRows[key]!.rssMb })),
  }
}
const jdbcFamilyOf = (presetId: string, familyId: string): JdbcFamilyView | undefined => jdbcFamilies.find((family) => family.id === familyId) ?? jdbcFamilies.find((family) => family.presetId === presetId)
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
  listDrivers: async () => driverCatalog(),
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
    return driverCatalog()
  },
  unloadExternalDriver: async (req: { readonly driverId: string }) => {
    driverCalls.push(`unload ${req.driverId}`)
    catalog = { apiVersion: 3, packs: catalog.packs.filter((pack) => pack.id !== req.driverId) }
    return driverCatalog()
  },
  jdbcSettings: async () => jdbcView(),
  inspectJdbcDriver: async (req: { readonly jars: readonly string[]; readonly presetId: string }) => {
    const family = jdbcFamilyOf(req.presetId, req.presetId)
    const jars = req.jars.map(jdbcJar)
    const candidate = { driverClass: family?.driverClasses[0] ?? 'fake.Driver', driverVersion: '8.4.0', driverTitle: family?.label === 'PostgreSQL' ? 'pgjdbc' : 'fake-jdbc' }
    const ticket = `jdbc_${jdbcDigest(req.jars.join('|')).slice(0, 24)}`
    const classes = family?.driverClasses.length ? [...family.driverClasses] : [candidate.driverClass]
    const candidates = classes.map((driverClass, index) => ({ id: `class-${index}`, driverClass }))
    const candidateId = candidates[0]!.id
    jdbcTickets.set(ticket, { jars, ...candidate })
    return { ticket, jars, digest: jdbcDigest(jars.map((jar) => jar.digest).join('\n')), ...candidate, classes, candidateId, candidates, expiresAt: Date.now() + 60_000 }
  },
  testJdbcDriver: async (req: { readonly input: JdbcDriverInput; readonly ticket: string; readonly candidateId: string }) => {
    if (!jdbcTickets.has(req.ticket)) throw new Error('no unconsumed inspection ticket')
    if (req.candidateId === '') throw new Error('missing candidate')
    return { ok: true, url: req.input.urlTemplate.replace('{host}', 'localhost').replace('{port}', String(req.input.defaultPort ?? 0)).replace(/\{\w+\}/g, '') }
  },
  saveJdbcDriver: async (req: { readonly input: JdbcDriverInput; readonly ticket: string; readonly candidateId: string }) => {
    const ticket = jdbcTickets.get(req.ticket)
    jdbcTickets.delete(req.ticket)
    if (ticket === undefined) throw new Error('no unconsumed inspection ticket')
    const id = req.input.id ?? `jdbc-mock-${jdbcDrivers.length + 1}`
    const saved: JdbcDriverView = {
      ...req.input, id, familyId: req.input.familyId ?? `family-mock-${jdbcDrivers.length + 1}`,
      familyLabel: req.input.familyLabel, driverClass: ticket.driverClass as string, driverVersion: ticket.driverVersion as string,
      driverTitle: ticket.driverTitle as string, jars: ticket.jars as JdbcDriverView['jars'], enabled: true, createdAt: 0, status: 'ready',
    }
    const index = jdbcDrivers.findIndex((driver) => driver.id === id)
    if (index >= 0) jdbcDrivers[index] = saved
    else jdbcDrivers.push(saved)
    savedJdbcPackIds.add(id)
    return jdbcView()
  },
  unloadJdbcDriver: async (req: { readonly driverId: string }) => {
    const index = jdbcDrivers.findIndex((driver) => driver.id === req.driverId)
    if (index < 0) throw new Error('not found')
    jdbcDrivers.splice(index, 1)
    savedJdbcPackIds.delete(req.driverId)
    return jdbcView()
  },
  setJavaSettings: async (req: { readonly settings: JavaSettings }): Promise<JdbcSettingsView> => {
    javaSettings = req.settings
    const runtime: JavaRuntimeView = req.settings.mode === 'manual'
      ? ((req.settings.javaHome ?? '').trim() === '' ? { source: 'none', ok: false, problem: 'not-found' } : { source: 'setting', javaHome: req.settings.javaHome, vendor: 'Temurin', version: '17.0.13', ok: true })
      : { source: 'common-dir', javaHome: 'C:\\Program Files\\Eclipse Adoptium\\jdk-17.0.13.11-hotspot', vendor: 'Temurin', version: '17.0.13', ok: true }
    javaRuntime = runtime
    return jdbcView()
  },
  testJavaRuntime: async (req: { readonly settings: JavaSettings }): Promise<JavaRuntimeView> => {
    if (req.settings.mode === 'manual') return (req.settings.javaHome ?? '').trim() === '' ? { source: 'none', ok: false, problem: 'not-found' } : { source: 'setting', javaHome: req.settings.javaHome, vendor: 'Temurin', version: '17.0.13', ok: true }
    return { source: 'common-dir', javaHome: 'C:\\Program Files\\Eclipse Adoptium\\jdk-17.0.13.11-hotspot', vendor: 'Temurin', version: '17.0.13', ok: true }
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
let preferenceView: PreferencesView = {
  workspace: { schemaVersion: 1, tabs: [], activeTabId: null }, runtime,
  preferences: {
    schemaVersion: 1, format: { keywordCase: 'upper', indent: 2 },
    results: { fetchSize: 200, maxRows: 100_000, maxMb: 64, gridStyle: 'grid', zebraStripes: false, fieldAlignment: 'center' },
    historyEnabled: true, language: 'zh', layout: {},
  },
}
const savePreferences = async (patch: PreferencesPatch): Promise<PreferencesView> => {
  preferenceView = {
    ...preferenceView,
    preferences: {
      ...preferenceView.preferences,
      results: { ...preferenceView.preferences.results, ...(patch.results ?? {}) },
    },
  }
  return preferenceView
}
const preferences = createPreferencesStore({
  api: {
    getPreferences: unexpected('getPreferences'), aiPolicy: unexpected('aiPolicy'), savePreferences,
    updateAiPolicy: api.updateAiPolicy, updateRuntimeLimits, clearHistory: unexpected('clearHistory'),
  } as unknown as Parameters<typeof createPreferencesStore>[0]['api'],
  workspace: () => ({ schemaVersion: 1, tabs: [], activeTabId: null }),
})
preferences.apply(preferenceView, policy)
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
  const gridStyle = document.querySelector<HTMLSelectElement>('[data-dc-results-grid-style]')!
  state.checks.gridStyleControl = gridStyle.value === 'grid'
    && [...gridStyle.options].map((option) => option.textContent).join('|') === '网格边框|简洁横线|紧凑网格'
  gridStyle.value = 'compact'
  gridStyle.dispatchEvent(new Event('change', { bubbles: true }))
  await waitFor(() => preferences.store.get().prefs?.preferences.results.gridStyle === 'compact', 5_000, 'result grid style saved')
  state.checks.gridStyleSaves = true
  const zebraStripes = document.querySelector<HTMLInputElement>('[data-dc-results-zebra-stripes]')!
  state.checks.zebraStripesControl = !zebraStripes.checked
  zebraStripes.click()
  await waitFor(() => preferences.store.get().prefs?.preferences.results.zebraStripes === true, 5_000, 'zebra stripes saved')
  state.checks.zebraStripesSaves = preferences.store.get().prefs?.preferences.results.gridStyle === 'compact'
  const fieldAlignment = document.querySelector<HTMLSelectElement>('[data-dc-results-field-alignment]')!
  state.checks.fieldAlignmentControl = fieldAlignment.value === 'center'
    && [...fieldAlignment.options].map((option) => option.textContent).join('|') === '居左|居中|居右'
  fieldAlignment.value = 'right'
  fieldAlignment.dispatchEvent(new Event('change', { bubbles: true }))
  await waitFor(() => preferences.store.get().prefs?.preferences.results.fieldAlignment === 'right', 5_000, 'result field alignment saved')
  state.checks.fieldAlignmentSaves = preferences.store.get().prefs?.preferences.results.gridStyle === 'compact'
    && preferences.store.get().prefs?.preferences.results.zebraStripes === true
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
    connected: String(document.querySelector('[data-dc-jdbc-disconnected]') === null),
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
    && document.querySelector('[data-dc-jdbc-disconnected]') === null && jdbcText('[data-dc-jdbc-java-summary]') !== ''
    && document.querySelectorAll('[data-dc-jdbc-add]').length === 7 && document.querySelectorAll('[data-dc-jdbc-unload]').length === 4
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
  // The fake answers at once, so there is no busy state to observe; the result is the evidence.
  await waitFor(() => document.querySelector<HTMLButtonElement>('[data-dc-java-test]')?.disabled === false
    && jdbcText('[data-dc-java-result]').startsWith('Specified directory: Temurin 17.0.13 · C:\\Program Files\\Java\\jdk-21'), 3_000, 'Java test result')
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
  state.jdbcDebug = { ...state.jdbcDebug, resultError: jdbcText('[data-dc-java-result="error"]') }
  state.checks.javaRuntimeDialog = state.checks.javaRuntimeDialog
    && jdbcText('[data-dc-java-result="error"]') === 'No Java found: No Java found (11 or later is required)'
  press('[data-dc-java-reset]')
  await wait(50)
  press('[data-dc-java-save]')
  await waitFor(() => document.querySelector('[data-dc-modal="java-runtime"]') === null, 3_000, 'Java draft saved')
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
    && jdbcText('[data-dc-jdbc-identified]') === `Identified fake-jdbc 8.4.0 · ${identifiedClass}`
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
  state.checks.jdbcAddFlow = state.checks.jdbcAddFlow && addedId !== '' && jdbcText('[data-dc-jdbc-notice]').startsWith('Saved fake-jdbc 8.4.0')
    && jdbcText(`[data-dc-jdbc-driver="${addedId}"] [data-dc-jdbc-driver-name]`) === 'fake-jdbc 8.4.0'
    && jdbcText(`[data-dc-jdbc-driver="${addedId}"] .dc-jdbc-path`) === 'D:\\jdbc\\new.jar +1'

  // Saving a JDBC driver must reach the workbench without a page reload: the settings controller
  // re-reads the ordinary catalog and broadcasts it; the product options built from that catalog
  // contain the new JDBC pack, and the driver-pack table lists it without a node-pack unload button.
  await waitFor(() => document.querySelector(`[data-dc-driver-pack="${addedId}"]`) !== null, 3_000, 'JDBC pack listed in the driver registry')
  const publishedAfterSave = publishedCatalogs.at(-1)
  const mysqlOptions = publishedAfterSave === undefined ? undefined : productOptions(publishedAfterSave).find((group) => group.family === 'mysql')
  state.jdbcDebug = {
    ...state.jdbcDebug, catalogs: String(publishedCatalogs.length),
    announced: String(publishedAfterSave?.packs.some((pack) => pack.id === addedId) ?? false),
    mysqlEntries: String(mysqlOptions?.entries.length ?? 0),
  }
  state.checks.jdbcCatalogAnnounced = publishedAfterSave?.packs.some((pack) => pack.id === addedId && pack.source?.kind === 'jdbc'
      && pack.products.some((product) => product.manifest.id === 'mysql')) === true
    && mysqlOptions?.entries.some((entry) => entry.pack.id === addedId && entry.product.manifest.id === 'mysql') === true
    && document.querySelector(`[data-dc-driver-pack="${addedId}"]`) !== null
    && document.querySelector(`[data-dc-driver-unload="${addedId}"]`) === null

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
  state.jdbcDebug = { ...state.jdbcDebug, customForm: (document.querySelector('[data-dc-modal="jdbc-form"]')?.textContent ?? 'no form').slice(0, 700), customDrivers: String(document.querySelectorAll('[data-dc-jdbc-driver]').length) }
  await waitFor(() => document.querySelectorAll('[data-dc-jdbc-driver]').length === 6 && document.querySelector('[data-dc-modal="jdbc-form"]') === null, 3_000, 'custom database saved')
  const customAddedId = [...document.querySelectorAll<HTMLElement>('[data-dc-jdbc-driver]')].map((row) => row.dataset.dcJdbcDriver ?? '')
    .find((id) => !initialDriverIds.includes(id) && id !== addedId) ?? ''
  const customRow = customAddedId === '' ? null : document.querySelector(`[data-dc-jdbc-driver="${customAddedId}"]`)
  state.checks.jdbcNewCustomFlow = presetRadios.length === 4 && customRow !== null && (customRow.textContent ?? '').includes('Kingbase')
    && jdbcText(`[data-dc-jdbc-driver="${customAddedId}"] [data-dc-jdbc-driver-name]`) === 'pgjdbc 8.4.0'
    && (customRow?.querySelector('.dc-pill:last-of-type')?.textContent === 'PostgreSQL compatible')
    && customRow.querySelector('[data-dc-jdbc-add]') !== null

  // Unload the driver added above behind a confirmation; the family shows "Add" again.
  press(`[data-dc-jdbc-unload="${addedId}"]`)
  await waitFor(() => document.querySelector('[data-dc-confirm-ok]') !== null, 2_000, 'JDBC unload confirmation')
  press('[data-dc-confirm-ok]')
  await waitFor(() => document.querySelector(`[data-dc-jdbc-driver="${addedId}"]`) === null, 3_000, 'JDBC driver unloaded')
  await waitFor(() => document.querySelector(`[data-dc-driver-pack="${addedId}"]`) === null
    && publishedCatalogs.at(-1)?.packs.some((pack) => pack.id === addedId) === false, 3_000, 'JDBC pack removed from the driver registry')
  state.checks.jdbcUnloadFlow = jdbcText('[data-dc-jdbc-notice]').startsWith('Unloaded fake-jdbc 8.4.0')
    && jdbcText(`[data-dc-jdbc-add="${familyId}"]`) === 'Add' && document.querySelectorAll('[data-dc-jdbc-driver]').length === 5
    && publishedCatalogs.at(-1)?.packs.some((pack) => pack.id === addedId) === false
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
  // Debugging aid: what the open JDBC form showed when the run failed.
  const form = document.querySelector('[data-dc-modal="jdbc-form"]')
  if (form !== null) {
    const evidence = form.querySelector('[data-dc-jdbc-identify-problem], [data-dc-jdbc-form-problem], [data-dc-jdbc-identified]')
    state.errors.push(`form: ${evidence?.textContent ?? '(no identify state)'} save-disabled=${document.querySelector<HTMLButtonElement>('[data-dc-jdbc-save]')?.disabled}`)
  }
  state.errors.push(`drivers=${document.querySelectorAll('[data-dc-jdbc-driver]').length} notice=${document.querySelector('[data-dc-jdbc-notice]')?.textContent ?? ''} error=${document.querySelector('[data-dc-jdbc-error]')?.textContent ?? ''}`)
  state.phase = 'failed'
  state.done = true
})
