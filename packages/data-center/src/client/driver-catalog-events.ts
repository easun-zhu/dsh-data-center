/**
 * Window-level change notification for the Host's driver catalog. Settings and the workbench are
 * separate mounts (and may live in different client chunks), so the loaded / unloaded catalog is
 * broadcast here instead of reaching into the other view's store. The payload is the same full
 * DriverCatalogView every registry RPC answers with.
 */
import type { DriverCatalogView } from '../shared/types.ts'

export const DRIVER_CATALOG_EVENT = 'dsh-data-center:driver-catalog'

export function announceDriverCatalog(view: DriverCatalogView): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  try { window.dispatchEvent(new CustomEvent<DriverCatalogView>(DRIVER_CATALOG_EVENT, { detail: view })) } catch { /* no CustomEvent support */ }
}

/**
 * Re-reads the ordinary driver catalog from the Host and broadcasts it. Some routes (a JDBC
 * driver save / unload) answer with a different view of the change and leave the read to the
 * caller; a failed re-read is swallowed so it can never turn an already persisted change into an
 * error — the next bootstrap will read the catalog again.
 */
export async function refreshDriverCatalog(read: () => Promise<DriverCatalogView>): Promise<void> {
  try { announceDriverCatalog(await read()) } catch { /* the change itself succeeded; the next bootstrap retries the read */ }
}

export function subscribeDriverCatalog(listener: (view: DriverCatalogView) => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => undefined
  const handler = (event: Event): void => {
    const detail = (event as CustomEvent<DriverCatalogView>).detail
    if (detail !== null && typeof detail === 'object' && Array.isArray(detail.packs)) listener(detail)
  }
  window.addEventListener(DRIVER_CATALOG_EVENT, handler)
  return () => window.removeEventListener(DRIVER_CATALOG_EVENT, handler)
}
