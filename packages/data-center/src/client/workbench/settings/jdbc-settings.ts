/**
 * View model and PREVIEW data source behind the JDBC groups of the 驱动 dialog (design:
 * docs/JDBC驱动接入设计-2026-12-26.md §2–§4). The Host side — `JdbcRegistry`, the RPC routes,
 * `controlState.drivers` persistence and the JVM manager — does not exist yet, so
 * `useJdbcSettings()` runs an in-memory preview store seeded from `jdbc-preview-fixture.ts`:
 * the actions below update that store for the life of the page and nothing reaches the Host
 * (the dialog says so on screen). When the Host ships, the view types stay and the store is
 * replaced by the RPC controller, the way `driver-registry.ts` wraps the catalog RPCs; the
 * fixture goes away with it.
 */
import { useCallback, useSyncExternalStore } from 'react'
import type { LocalizedText } from '@dsh-data-center/driver-sdk/wire'
import { currentUiLocale } from '../../i18n.ts'
import { PREVIEW_JDBC_VIEW } from './jdbc-preview-fixture.ts'

/** One database type the dialog lists: a built-in product (native driver plus optional JDBC) or a user-defined custom one (JDBC only). */
export interface JdbcFamilyView {
  readonly id: string
  readonly label: LocalizedText
  readonly builtIn: boolean
  /** The preset whose catalog / planner / session knowledge JDBC connections reuse (the compatibility mode). */
  readonly presetId: string
  readonly badge?: { readonly code: string; readonly color: string }
  readonly urlTemplate: string
  readonly defaultPort?: number
  readonly driverClasses: readonly string[]
  readonly propertyAllowlist: readonly string[]
  readonly propertyDefaults: Readonly<Record<string, string>>
  /** Preview only: what `inspect` reports for a well-formed JAR path. */
  readonly sample?: JdbcJarCandidate
}

/** A compatibility mode for custom databases: how deep the JDBC connection goes (design §2.2). */
export interface JdbcCompatModeView {
  readonly id: string
  readonly label: LocalizedText
  readonly hint: LocalizedText
  readonly urlTemplate: string
  readonly defaultPort?: number
  readonly propertyAllowlist: readonly string[]
  readonly propertyDefaults: Readonly<Record<string, string>>
  readonly sample?: JdbcJarCandidate
}

export type JdbcDriverStatus = 'ready' | 'needs-confirm' | 'java-missing' | 'disabled'

/** One configured JDBC driver = one `driverId` in the catalog; its connections reference it. */
export interface JdbcDriverView {
  readonly id: string
  readonly familyId: string
  /** The compatibility mode this driver connects with (a built-in family's own preset, or the one the custom database chose). */
  readonly presetId: string
  readonly driverClass: string
  readonly driverVersion: string
  /** The JAR's Implementation-Title (the connector's short name); shown before the version. */
  readonly driverTitle: string
  readonly jars: readonly { readonly path: string; readonly size: number }[]
  readonly urlTemplate: string
  readonly defaultPort?: number
  readonly properties: Readonly<Record<string, string>>
  /** Overrides the global Java runtime for this driver; such a driver gets its own JVM. */
  readonly javaHome?: string
  readonly jvmOptions: readonly string[]
  readonly enabled: boolean
  readonly status: JdbcDriverStatus
}

export interface JavaRuntimeView {
  readonly source: 'setting' | 'driver-override' | 'JAVA_HOME' | 'PATH' | 'common-dir' | 'none'
  readonly javaHome?: string
  readonly version?: string
  readonly vendor?: string
  readonly ok: boolean
  readonly problem?: 'not-found' | 'too-old' | 'no-java-binary'
}

/** The global 「Java 运行时」 settings; per-driver overrides live on the driver. */
export interface JavaSettings {
  readonly mode: 'auto' | 'manual'
  readonly javaHome?: string
  readonly maxHeapMb: number
  readonly idleMinutes: number
}

/** One JVM process = one driver group (design §4.4): the drivers sharing it, its state and footprint. */
export interface JvmProcessView {
  readonly key: string
  readonly driverIds: readonly string[]
  readonly state: 'running' | 'starting' | 'idle'
  readonly pid?: number
  readonly rssMb?: number
}

export interface JdbcSettingsView {
  readonly families: readonly JdbcFamilyView[]
  readonly compatModes: readonly JdbcCompatModeView[]
  readonly drivers: readonly JdbcDriverView[]
  readonly java: JavaRuntimeView
  readonly javaSettings: JavaSettings
  readonly jvms: readonly JvmProcessView[]
}

/** What the read-only JAR inspection reports: the ServiceLoader entries and the implementation version. */
export interface JdbcJarCandidate {
  readonly driverClass: string
  readonly driverVersion: string
  readonly title: string
  readonly classes: readonly string[]
}
export interface JdbcInspectResult {
  readonly ok: boolean
  readonly candidate?: JdbcJarCandidate
  readonly problem?: 'empty' | 'not-jar' | 'not-found' | 'ambiguous'
}
export interface JdbcLoadTestResult {
  readonly ok: boolean
  readonly url?: string
  readonly problem?: string
}

/** What the add / edit / new-custom forms submit. */
export interface JdbcDriverInput {
  readonly id?: string
  readonly familyId: string
  /** Set by the new-custom-database form: creates the family together with its first driver. */
  readonly familyLabel?: LocalizedText
  readonly presetId: string
  readonly driverClass: string
  readonly driverVersion: string
  readonly driverTitle: string
  readonly jars: readonly string[]
  readonly urlTemplate: string
  readonly defaultPort?: number
  readonly properties: Readonly<Record<string, string>>
  readonly javaHome?: string
  readonly jvmOptions: readonly string[]
}

export interface JdbcSettings {
  readonly view: JdbcSettingsView
  /** The action in flight: `inspect` · `test-load` · `save` · `remove` · `test-java`. */
  readonly busy: string | undefined
  /** Reads the JARs read-only (zip entries and ServiceLoader files); never loads driver classes. */
  inspect(jarPaths: readonly string[], sample: JdbcJarCandidate | undefined): Promise<JdbcInspectResult>
  /** Loads the driver in a throwaway JVM after the trust confirmation; nothing is saved. */
  testLoad(input: JdbcDriverInput): Promise<JdbcLoadTestResult>
  save(input: JdbcDriverInput): Promise<JdbcDriverView>
  remove(driverId: string): Promise<void>
  saveJava(settings: JavaSettings): Promise<void>
  /** Runs the detection for the given directory, or the automatic detection when omitted. */
  testJava(javaHome: string | undefined): Promise<JavaRuntimeView>
}

/** A manifest-style text in the active UI language (Chinese, then English, then any). */
export function jdbcText(text: LocalizedText | undefined, fallback = ''): string {
  if (text === undefined) return fallback
  if (typeof text === 'string') return text
  return text[currentUiLocale()] ?? text.zh ?? text.en ?? Object.values(text)[0] ?? fallback
}

/** 「pgjdbc 42.7.4」: the connector's short name and version. */
export function jdbcDriverName(driver: JdbcDriverView): string {
  return `${driver.driverTitle} ${driver.driverVersion}`.trim()
}

/** Renders a URL template with sample values, for the load-test message. */
export function renderJdbcUrl(template: string, port: number | undefined): string {
  return template
    .replace(/\{host\}/g, 'localhost')
    .replace(/\{port\}/g, port !== undefined ? String(port) : 'port')
    .replace(/\{(database|db|service|sid)\}/g, '')
    .replace(/\{(\w+)\}/g, '<$1>')
}

export function parseJdbcProperties(text: string): Record<string, string> {
  const properties: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const equals = trimmed.indexOf('=')
    if (equals <= 0) continue
    properties[trimmed.slice(0, equals).trim()] = trimmed.slice(equals + 1).trim()
  }
  return properties
}

export function formatJdbcProperties(properties: Readonly<Record<string, string>>): string {
  return Object.entries(properties).map(([key, value]) => `${key}=${value}`).join('\n')
}

// ---- The in-memory preview store (replaced by the RPC controller when the Host ships) ----------

interface PreviewState {
  readonly view: JdbcSettingsView
  readonly busy: string | undefined
}
const DETECTED_JAVA: JavaRuntimeView = PREVIEW_JDBC_VIEW.java
let preview: PreviewState = { view: PREVIEW_JDBC_VIEW, busy: undefined }
const listeners = new Set<() => void>()
const emit = (): void => { for (const listener of [...listeners]) listener() }
const subscribe = (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const getSnapshot = (): PreviewState => preview
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const setBusy = (busy: string | undefined): void => { preview = { ...preview, busy }; emit() }
const patchView = (patch: Partial<JdbcSettingsView>): void => { preview = { ...preview, view: { ...preview.view, ...patch } }; emit() }
const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
const manualJava = (javaHome: string): JavaRuntimeView => {
  const directory = javaHome.trim()
  return directory === ''
    ? { source: 'none', ok: false, problem: 'not-found' }
    : { source: 'setting', javaHome: directory, vendor: 'Temurin', version: '17.0.13', ok: true }
}

export function useJdbcSettings(): JdbcSettings {
  const { view, busy } = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const inspect = useCallback(async (jarPaths: readonly string[], sample: JdbcJarCandidate | undefined): Promise<JdbcInspectResult> => {
    setBusy('inspect')
    await pause(350)
    setBusy(undefined)
    const jars = jarPaths.map((path) => path.trim()).filter((path) => path !== '')
    if (jars.length === 0) return { ok: false, problem: 'empty' }
    if (jars.some((path) => !/\.jar$/i.test(path))) return { ok: false, problem: 'not-jar' }
    if (sample === undefined) return { ok: false, problem: 'not-found' }
    return { ok: true, candidate: sample }
  }, [])
  const testLoad = useCallback(async (input: JdbcDriverInput): Promise<JdbcLoadTestResult> => {
    setBusy('test-load')
    await pause(700)
    setBusy(undefined)
    return { ok: true, url: renderJdbcUrl(input.urlTemplate, input.defaultPort) }
  }, [])
  const save = useCallback(async (input: JdbcDriverInput): Promise<JdbcDriverView> => {
    const id = input.id ?? `jdbc-${input.familyId}-${slug(input.driverVersion) || 'x'}`
    const driver: JdbcDriverView = {
      id, familyId: input.familyId, presetId: input.presetId, driverClass: input.driverClass, driverVersion: input.driverVersion, driverTitle: input.driverTitle,
      jars: input.jars.map((path) => ({ path, size: 0 })), urlTemplate: input.urlTemplate, defaultPort: input.defaultPort,
      properties: input.properties, javaHome: input.javaHome, jvmOptions: input.jvmOptions, enabled: true, status: 'ready',
    }
    const current = preview.view
    const families = input.familyLabel === undefined || current.families.some((family) => family.id === input.familyId)
      ? current.families
      : [...current.families, {
        id: input.familyId, label: input.familyLabel, builtIn: false, presetId: input.presetId, urlTemplate: input.urlTemplate, defaultPort: input.defaultPort,
        driverClasses: [input.driverClass], propertyAllowlist: current.compatModes.find((mode) => mode.id === input.presetId)?.propertyAllowlist ?? [], propertyDefaults: {},
      }]
    patchView({ families, drivers: [...current.drivers.filter((candidate) => candidate.id !== id), driver] })
    return driver
  }, [])
  const remove = useCallback(async (driverId: string): Promise<void> => {
    const current = preview.view
    const drivers = current.drivers.filter((candidate) => candidate.id !== driverId)
    patchView({
      drivers,
      jvms: current.jvms.filter((jvm) => !jvm.driverIds.includes(driverId)),
      // A custom database exists through its drivers; a built-in family stays listed when empty.
      families: current.families.filter((family) => family.builtIn || drivers.some((driver) => driver.familyId === family.id)),
    })
  }, [])
  const saveJava = useCallback(async (settings: JavaSettings): Promise<void> => {
    patchView({ javaSettings: settings, java: settings.mode === 'auto' ? DETECTED_JAVA : manualJava(settings.javaHome ?? '') })
  }, [])
  const testJava = useCallback(async (javaHome: string | undefined): Promise<JavaRuntimeView> => {
    setBusy('test-java')
    await pause(600)
    setBusy(undefined)
    const java = javaHome === undefined ? DETECTED_JAVA : manualJava(javaHome)
    patchView({ java })
    return java
  }, [])
  return { view, busy, inspect, testLoad, save, remove, saveJava, testJava }
}
