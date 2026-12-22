/**
 * React bridge for the workbench's locale state. The DSH locale runtime bumps its snapshot revision
 * on a language switch (and when dictionaries arrive), so a component that reads the module-level
 * `t()` must subscribe to that revision to render the new copy without a reload.
 */
import { useSyncExternalStore } from 'react'
import { getUiLocaleRevision, subscribeUiLocale } from './i18n.ts'

/** Re-render the calling component whenever the active DSH locale (or dictionary revision) changes. */
export function useUiLocaleRevision(): number {
  return useSyncExternalStore(subscribeUiLocale, getUiLocaleRevision, getUiLocaleRevision)
}
