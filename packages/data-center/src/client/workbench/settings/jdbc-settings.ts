/**
 * Headless controller behind the JDBC groups of the 驱动 dialog (design: docs/JDBC驱动接入设计
 * §2–§4). With the JDBC RPCs on the API object it is the ordinary remote controller: it reads
 * `jdbcSettings()` after every change and routes identify / test load / save / unload / Java
 * settings through the Host (architecture rule R16: this is the controller, the views never call
 * the API). Without those RPCs — the E2E harness, or an older Host — it falls back to an in-memory
 * preview store seeded from `jdbc-preview-fixture.ts`, so the page stays browsable; nothing is
 * saved there and the group says so on screen.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { LocalizedText } from '@dsh-data-center/driver-sdk/wire'
import { toUiError, type UiError } from '../../api.ts'
import { currentUiLocale } from '../../i18n.ts'
import type { JdbcSettingsApi } from '../driver-registry.ts'
import type {
  JdbcDriverCandidateView, JdbcDriverInput, JdbcDriverView, JdbcJarCandidate, JdbcJarRef, JdbcLoadTestView, JdbcSettingsView,
  JavaRuntimeView, JavaSettings,
} from '../../../shared/types.ts'
import { PREVIEW_JDBC_VIEW } from './jdbc-preview-fixture.ts'

type RemoteApi = Required<JdbcSettingsApi>

export interface JdbcSettings {
  readonly view: JdbcSettingsView
  /** The action in flight: `load` · `inspect` · `test-load` · `save` · `remove` · `test-java`. */
  readonly busy: string | undefined
  readonly error: UiError | undefined
  /** True while the in-memory preview stands in for the Host; the group shows its notice then. */
  readonly preview: boolean
  reload(): Promise<void>
  /** Reads the JARs read-only (ServiceLoader entries, manifest); the ticket authorises a later test load and save. */
  inspect(jarPaths: readonly string[], presetId: string, sample: JdbcJarCandidate | undefined): Promise<JdbcDriverCandidateView>
  /** Loads the inspected JARs in a throwaway JVM; nothing is registered. */
  testLoad(input: JdbcDriverInput, ticket: string): Promise<JdbcLoadTestView>
  /** Saves the driver (consuming the ticket) and refreshes the view. */
  save(input: JdbcDriverInput, ticket: string): Promise<JdbcDriverView>
  remove(driverId: string): Promise<void>
  saveJava(settings: JavaSettings): Promise<void>
  /** Detects the runtime the given settings resolve to without saving them. */
  testJava(settings: JavaSettings): Promise<JavaRuntimeView>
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

function remoteApi(api: JdbcSettingsApi | undefined): RemoteApi | undefined {
  if (api === undefined) return undefined
  const names = ['jdbcSettings', 'inspectJdbcDriver', 'testJdbcDriver', 'testJavaRuntime', 'saveJdbcDriver', 'unloadJdbcDriver', 'setJavaSettings'] as const
  return names.every((name) => typeof api[name] === 'function') ? api as RemoteApi : undefined
}

export function useJdbcSettings(api: JdbcSettingsApi | undefined): JdbcSettings {
  const remote = remoteApi(api)
  const preview = usePreviewJdbcSettings()
  const [view, setView] = useState<JdbcSettingsView>()
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<UiError>()
  const reload = useCallback(async (): Promise<void> => {
    if (remote === undefined) return
    setBusy('load')
    try { setView(await remote.jdbcSettings()) } catch (cause) { setError(toUiError(cause)) } finally { setBusy(undefined) }
  }, [remote])
  useEffect(() => {
    if (remote === undefined) return
    setView(undefined); setError(undefined)
    void reload()
  }, [remote, reload])
  const useRemote = useCallback(<T,>(name: string, work: (api: RemoteApi) => Promise<T>, refresh = true): Promise<T> => {
    if (remote === undefined) return Promise.reject(new Error('JDBC settings are not connected to the Host.'))
    setBusy(name); setError(undefined)
    return work(remote).then(async (result) => { if (refresh) setView(await remote.jdbcSettings()); setBusy(undefined); return result })
      .catch((cause) => { setError(toUiError(cause)); setBusy(undefined); throw cause })
  }, [remote])
  if (remote === undefined) return preview
  return {
    view: view ?? { ...PREVIEW_JDBC_VIEW, providerInstalled: false, families: [], compatModes: [], drivers: [], jvms: [] },
    busy, error, preview: false, reload,
    inspect: (jarPaths, presetId, _sample) => useRemote('inspect', (api) => api.inspectJdbcDriver({ jars: [...jarPaths], presetId }), false),
    testLoad: (input, ticket) => useRemote('test-load', (api) => api.testJdbcDriver({ input, ticket }), false),
    save: async (input, ticket) => {
      await useRemote('save', async (api) => { await api.saveJdbcDriver({ input, ticket }) })
      const saved = view?.drivers.find((driver) => driver.jars.some((jar) => input.jars.some((presented) => presented.digest === jar.digest)))
      return saved ?? { ...(input as JdbcDriverView), status: 'ready' }
    },
    remove: async (driverId) => { await useRemote('remove', async (api) => { await api.unloadJdbcDriver({ driverId }) }) },
    saveJava: async (settings) => { await useRemote('save', async (api) => { await api.setJavaSettings({ settings }) }) },
    testJava: (settings) => useRemote('test-java', (api) => api.testJavaRuntime({ settings }), false),
  }
}

// ---- The in-memory preview store (no Host on the other end: the E2E harness, or an older Host) ----

interface PreviewState { readonly view: JdbcSettingsView; readonly busy: string | undefined }
const DETECTED_JAVA: JavaRuntimeView = PREVIEW_JDBC_VIEW.java
let previewState: PreviewState = { view: PREVIEW_JDBC_VIEW, busy: undefined }
const listeners = new Set<() => void>()
const emit = (): void => { for (const listener of [...listeners]) listener() }
const subscribe = (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const getSnapshot = (): PreviewState => previewState
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const setBusy = (busy: string | undefined): void => { previewState = { ...previewState, busy }; emit() }
const patchView = (patch: Partial<JdbcSettingsView>): void => { previewState = { ...previewState, view: { ...previewState.view, ...patch } }; emit() }
const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
const manualJava = (javaHome: string): JavaRuntimeView => {
  const directory = javaHome.trim()
  return directory === ''
    ? { source: 'none', ok: false, problem: 'not-found' }
    : { source: 'setting', javaHome: directory, vendor: 'Temurin', version: '17.0.13', ok: true }
}
/** A stand-in digest: the preview never runs the bytes, but the shape must be the Host's. */
const previewDigest = (path: string): string => {
  let hash = 0x811c9dc5
  for (let index = 0; index < path.length; index++) hash = Math.imul(hash ^ path.charCodeAt(index), 0x01000193) >>> 0
  return hash.toString(16).padStart(8, '0').repeat(8)
}
const previewJars = (paths: readonly string[]): JdbcJarRef[] => paths.map((path) => {
  const name = path.split(/[\\/]/).pop() ?? path
  return { path, digest: previewDigest(path), size: 0, name }
})

function usePreviewJdbcSettings(): JdbcSettings {
  const { view, busy } = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const inspect = useCallback(async (jarPaths: readonly string[], _presetId: string, sample: JdbcJarCandidate | undefined) => {
    setBusy('inspect')
    await pause(350)
    setBusy(undefined)
    const jars = jarPaths.map((path) => path.trim()).filter((path) => path !== '')
    if (jars.length === 0) throw new Error('inspect:empty')
    if (jars.some((path) => !/\.jar$/i.test(path))) throw new Error('inspect:not-jar')
    if (sample === undefined) throw new Error('inspect:not-found')
    const refs = previewJars(jars)
    return {
      ticket: `preview-${slug(refs.map((jar) => jar.digest).join(''))}`, jars: refs, digest: previewDigest(refs.map((jar) => jar.digest).join('')),
      driverClass: sample.driverClass, driverVersion: sample.driverVersion, driverTitle: sample.title, classes: sample.classes, expiresAt: Number.MAX_SAFE_INTEGER,
    }
  }, [])
  const testLoad = useCallback(async (input: JdbcDriverInput): Promise<JdbcLoadTestView> => {
    setBusy('test-load')
    await pause(700)
    setBusy(undefined)
    return { ok: true, url: renderJdbcUrl(input.urlTemplate, input.defaultPort) }
  }, [])
  const save = useCallback(async (input: JdbcDriverInput): Promise<JdbcDriverView> => {
    const id = input.id ?? `jdbc-${input.familyId}-${slug(input.driverVersion) || 'x'}`
    const driver: JdbcDriverView = {
      id, familyId: input.familyId, ...(input.familyLabel === undefined ? {} : { familyLabel: input.familyLabel }), presetId: input.presetId,
      driverClass: input.driverClass, driverVersion: input.driverVersion, driverTitle: input.driverTitle,
      jars: input.jars, urlTemplate: input.urlTemplate, ...(input.defaultPort === undefined ? {} : { defaultPort: input.defaultPort }),
      properties: input.properties, ...(input.javaHome === undefined ? {} : { javaHome: input.javaHome }), jvmOptions: input.jvmOptions,
      enabled: true, createdAt: 0, status: 'ready',
    }
    const current = previewState.view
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
    const current = previewState.view
    const drivers = current.drivers.filter((candidate) => candidate.id !== driverId)
    patchView({
      drivers,
      jvms: current.jvms.filter((jvm) => !jvm.driverIds.includes(driverId)),
      families: current.families.filter((family) => family.builtIn || drivers.some((driver) => driver.familyId === family.id)),
    })
  }, [])
  const saveJava = useCallback(async (settings: JavaSettings): Promise<void> => {
    patchView({ javaSettings: settings, java: settings.mode === 'auto' ? DETECTED_JAVA : manualJava(settings.javaHome ?? '') })
  }, [])
  const testJava = useCallback(async (settings: JavaSettings): Promise<JavaRuntimeView> => {
    setBusy('test-java')
    await pause(600)
    setBusy(undefined)
    const java = settings.mode === 'auto' ? DETECTED_JAVA : manualJava(settings.javaHome ?? '')
    patchView({ java })
    return java
  }, [])
  const reload = useCallback(async (): Promise<void> => undefined, [])
  return { view, busy, error: undefined, preview: true, reload, inspect, testLoad, save, remove, saveJava, testJava }
}
