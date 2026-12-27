/**
 * Headless controller behind the JDBC groups of the 驱动 dialog (design: docs/JDBC驱动接入设计
 * §2–§4): the one place the settings views touch the JDBC RPCs (architecture rule R16). It reads
 * `jdbcSettings()` after every change and routes identify → test load → save, unload and the Java
 * settings through the Host, which persists them and registers every saved driver as a pack. With
 * an older Host that lacks the JDBC routes the view says so instead of pretending.
 */
import { useCallback, useEffect, useState } from 'react'
import type { LocalizedText } from '@dsh-data-center/driver-sdk/wire'
import type { DatabaseApi } from '../../generated-api.ts'
import { toUiError, type UiError } from '../../api.ts'
import { currentUiLocale } from '../../i18n.ts'
import { refreshDriverCatalog } from '../../driver-catalog-events.ts'
import type { JdbcSettingsApi } from '../driver-registry.ts'
import type {
  JdbcDriverCandidateView, JdbcDriverInput, JdbcDriverView, JdbcLoadTestView, JdbcSettingsView, JavaRuntimeView, JavaSettings,
} from '../../../shared/types.ts'

export interface JdbcSettings {
  readonly view: JdbcSettingsView
  /** The action in flight: `load` · `inspect` · `test-load` · `save` · `remove` · `test-java`. */
  readonly busy: string | undefined
  readonly error: UiError | undefined
  /** False when the Host is older than the JDBC routes: the groups explain that and do nothing else. */
  readonly connected: boolean
  reload(): Promise<void>
  /** Reads the JARs read-only (ServiceLoader entries, manifest); the ticket authorises a later test load and save. */
  inspect(jarPaths: readonly string[], presetId: string): Promise<JdbcDriverCandidateView>
  /** Loads the inspected JARs in a throwaway JVM; nothing is registered. */
  testLoad(input: JdbcDriverInput, ticket: string, candidateId: string): Promise<JdbcLoadTestView>
  /** Saves the driver (consuming the ticket) and refreshes the view. */
  save(input: JdbcDriverInput, ticket: string, candidateId: string): Promise<JdbcDriverView>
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

const EMPTY_VIEW: JdbcSettingsView = {
  providerInstalled: false, families: [], compatModes: [], drivers: [], java: { source: 'none', ok: false, problem: 'not-found' },
  javaSettings: { mode: 'auto', maxHeapMb: 512, idleMinutes: 5 }, jvms: [],
}
const ROUTES = ['jdbcSettings', 'inspectJdbcDriver', 'testJdbcDriver', 'testJavaRuntime', 'saveJdbcDriver', 'unloadJdbcDriver', 'setJavaSettings'] as const
type RemoteApi = Pick<DatabaseApi, (typeof ROUTES)[number]> & Partial<Pick<DatabaseApi, 'listDrivers'>>

function remoteApi(api: JdbcSettingsApi | undefined): RemoteApi | undefined {
  if (api === undefined) return undefined
  return ROUTES.every((name) => typeof api[name] === 'function') ? api as RemoteApi : undefined
}

/**
 * The workbench product picker reads the ordinary driver catalog, while the JDBC routes answer the
 * JDBC settings view only. After a save / unload registers or removes a pack, read and broadcast
 * the ordinary catalog so the picker and the driver-pack table update without a page reload.
 */
async function publishDriverCatalog(remote: RemoteApi): Promise<void> {
  const listDrivers = remote.listDrivers
  if (typeof listDrivers !== 'function') return
  await refreshDriverCatalog(() => listDrivers.call(remote))
}

export function useJdbcSettings(api: JdbcSettingsApi | undefined): JdbcSettings {
  const remote = remoteApi(api)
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
  /** Runs one mutating call, then re-reads the view (the Host answers every change with the full settings). */
  const run = useCallback(async <T,>(name: string, work: (api: RemoteApi) => Promise<T>, refresh = true): Promise<T> => {
    if (remote === undefined) throw new Error('The Host does not expose the JDBC settings routes.')
    setBusy(name); setError(undefined)
    return work(remote).then(async (result) => { if (refresh) setView(await remote.jdbcSettings()); setBusy(undefined); return result })
      .catch((cause) => { setError(toUiError(cause)); setBusy(undefined); throw cause })
  }, [remote])
  if (remote === undefined) {
    return {
      view: EMPTY_VIEW, busy: undefined, error: undefined, connected: false,
      reload: async () => undefined, inspect: async () => { throw new Error('not connected') }, testLoad: async () => { throw new Error('not connected') },
      save: async () => { throw new Error('not connected') }, remove: async () => undefined, saveJava: async () => undefined, testJava: async () => { throw new Error('not connected') },
    }
  }
  return {
    view: view ?? EMPTY_VIEW, busy, error, connected: true, reload,
    inspect: (jarPaths, presetId) => run('inspect', (api) => api.inspectJdbcDriver({ jars: [...jarPaths], presetId }), false),
    testLoad: (input, ticket, candidateId) => run('test-load', (api) => api.testJdbcDriver({ input, ticket, candidateId }), false),
    save: async (input, ticket, candidateId) => {
      const before = new Set(view?.drivers.map((driver) => driver.id) ?? [])
      setBusy('save'); setError(undefined)
      try {
        const next = await remote.saveJdbcDriver({ input, ticket, candidateId })
        setView(next)
        await publishDriverCatalog(remote)
        const saved = (input.id === undefined ? undefined : next.drivers.find((driver) => driver.id === input.id))
          ?? next.drivers.find((driver) => !before.has(driver.id))
        if (saved === undefined) throw new Error('The saved JDBC driver was not present in the returned settings.')
        return saved
      } catch (cause) {
        setError(toUiError(cause))
        throw cause
      } finally {
        setBusy(undefined)
      }
    },
    remove: async (driverId) => {
      await run('remove', async (api) => { await api.unloadJdbcDriver({ driverId }) })
      await publishDriverCatalog(remote)
    },
    saveJava: async (settings) => { await run('save', async (api) => { await api.setJavaSettings({ settings }) }) },
    testJava: (settings) => run('test-java', (api) => api.testJavaRuntime({ settings }), false),
  }
}
