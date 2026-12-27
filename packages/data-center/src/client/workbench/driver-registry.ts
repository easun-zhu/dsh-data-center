/**
 * Headless controller behind the 驱动 settings dialog's 驱动包 group: lists the Host's driver
 * catalog, loads a local `node-pack` DriverPack from an absolute directory through the Host's
 * external registry (`validateManifest` runs there; the pack's module-level code is the user's
 * responsibility, which is why the view asks for a trust confirmation first) and unloads a pack
 * that was loaded this way. The Host answers every call with the whole catalog, so the view never
 * patches the list itself. Like `diagnostics.ts`, this is the one place the settings view touches
 * the API client (architecture rule R16).
 */
import { useCallback, useEffect, useState } from 'react'
import type { DriverCatalogView, DriverPackView } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import type { DatabaseApi } from '../generated-api.ts'
import type { LocalizedText } from '@dsh-data-center/driver-sdk/wire'
import { announceDriverCatalog, subscribeDriverCatalog } from '../driver-catalog-events.ts'

export type DriverRegistryApi = Pick<DatabaseApi, 'listDrivers' | 'inspectExternalDriver' | 'loadExternalDriver' | 'unloadExternalDriver'>
/** The JDBC RPCs the 驱动 dialog's JDBC groups use; an API object without them (an older Host) gets the in-memory preview. */
export type JdbcSettingsApi = Partial<Pick<DatabaseApi,
  'jdbcSettings' | 'inspectJdbcDriver' | 'testJdbcDriver' | 'testJavaRuntime' | 'saveJdbcDriver' | 'unloadJdbcDriver' | 'setJavaSettings'>>
/** What the dialog host hands over: the full API client in production; a diagnostics-only object in tests that predate the registry. */
export type SettingsApi = Partial<DriverRegistryApi> & JdbcSettingsApi

export interface DriverRegistry {
  readonly packs: readonly DriverPackView[]
  readonly apiVersion: number | undefined
  readonly loading: boolean
  /** The pack id a load / unload is in flight for (loads use the typed path). */
  readonly busy: string | undefined
  readonly error: UiError | undefined
  /** Inspects a `node-pack` read-only, then loads it with the returned one-time ticket; resolves false when refused. */
  load(path: string): Promise<boolean>
  /** Unregisters an externally loaded pack (its sessions are evicted first); resolves false on refusal. */
  unload(driverId: string): Promise<boolean>
  reload(): Promise<void>
}

/** Packs not mounted by the Host itself: the ones the user added through this section. */
export function externalPacks(packs: readonly DriverPackView[]): readonly DriverPackView[] {
  return packs.filter((pack) => pack.source !== undefined)
}

/** A manifest's localised text in the Chinese-first order the settings dialog shows (no dependency on the workbench helpers). */
export function localised(text: LocalizedText | undefined, fallback: string): string {
  return typeof text === 'string' ? text : text?.zh ?? text?.en ?? fallback
}

export function driverPackLabel(pack: DriverPackView): string {
  return localised(pack.label, pack.id)
}

/** The two RPC steps are one user action: read-only inspect issues the short-lived ticket, then load consumes it. */
export async function inspectAndLoadExternalDriver(
  api: Pick<DatabaseApi, 'inspectExternalDriver' | 'loadExternalDriver'>, path: string,
): Promise<DriverCatalogView> {
  const candidate = await api.inspectExternalDriver({ path })
  return await api.loadExternalDriver({ path: candidate.path, ticket: candidate.ticket })
}

export function useDriverRegistry(settingsApi: SettingsApi | undefined): DriverRegistry {
  const api = settingsApi !== undefined && typeof settingsApi.listDrivers === 'function' && typeof settingsApi.inspectExternalDriver === 'function' && typeof settingsApi.loadExternalDriver === 'function' && typeof settingsApi.unloadExternalDriver === 'function'
    ? settingsApi as DriverRegistryApi
    : undefined
  const [catalog, setCatalog] = useState<DriverCatalogView>()
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<UiError>()
  const available = api !== undefined
  useEffect(() => {
    if (!available) return
    let cancelled = false
    setLoading(true)
    void api!.listDrivers().then((view) => { if (!cancelled) setCatalog(view) })
      .catch((cause) => { if (!cancelled) setError(toUiError(cause)) })
      .finally(() => { if (!cancelled) setLoading(false) })
    // A JDBC driver saved or unloaded in the same dialog changes the ordinary catalog too; the
    // settings controller reads it again and broadcasts it here, so the 驱动包 table stays current.
    const unsubscribe = subscribeDriverCatalog((view) => { if (!cancelled) { setCatalog(view); setError(undefined) } })
    return () => { cancelled = true; unsubscribe() }
  }, [api, available])
  const apply = (view: DriverCatalogView): void => { setCatalog(view); setError(undefined); announceDriverCatalog(view) }
  const load = useCallback(async (path: string): Promise<boolean> => {
    if (api === undefined) return false
    setBusy(path); setError(undefined)
    try {
      apply(await inspectAndLoadExternalDriver(api, path))
      return true
    }
    catch (cause) { setError(toUiError(cause)); return false }
    finally { setBusy(undefined) }
  }, [api])
  const unload = useCallback(async (driverId: string): Promise<boolean> => {
    if (api === undefined) return false
    setBusy(driverId); setError(undefined)
    try { apply(await api.unloadExternalDriver({ driverId })); return true }
    catch (cause) { setError(toUiError(cause)); return false }
    finally { setBusy(undefined) }
  }, [api])
  const reload = useCallback(async (): Promise<void> => {
    if (api === undefined) return
    setLoading(true)
    try { apply(await api.listDrivers()) } catch (cause) { setError(toUiError(cause)) } finally { setLoading(false) }
  }, [api])
  return { packs: catalog?.packs ?? [], apiVersion: catalog?.apiVersion, loading, busy, error, load, unload, reload }
}
