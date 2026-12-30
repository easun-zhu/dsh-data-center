/**
 * Cross-mount notification for live result-grid preferences. The settings dialog and workbench are
 * normally backed by one store, but a host shell may mount them in separate client realms. The
 * saved Host response is broadcast with a source token so sibling stores apply it immediately and
 * the saving store does not update itself twice.
 */
import type { ResultsPreferences } from '../shared/types.ts'

export const RESULTS_PREFERENCES_EVENT = 'dsh-data-center:results-preferences'

export function announceResultsPreferences(source: object, results: ResultsPreferences): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  try {
    window.dispatchEvent(new CustomEvent(RESULTS_PREFERENCES_EVENT, { detail: { source, results } }))
  } catch { /* the Host already persisted the value; the next bootstrap reads it again */ }
}

export function subscribeResultsPreferences(
  listener: (source: object, results: ResultsPreferences) => void,
): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => undefined
  const handler = (event: Event): void => {
    const detail = (event as CustomEvent<{ readonly source?: unknown; readonly results?: ResultsPreferences }>).detail
    if (detail === null || typeof detail !== 'object' || detail.source === null || typeof detail.source !== 'object' || detail.results === undefined) return
    listener(detail.source, detail.results)
  }
  window.addEventListener(RESULTS_PREFERENCES_EVENT, handler)
  return () => window.removeEventListener(RESULTS_PREFERENCES_EVENT, handler)
}
