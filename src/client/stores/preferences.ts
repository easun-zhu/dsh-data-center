/**
 * Workbench preferences mirror (M4 round 4, D31): the formatter options, loaded once when the workbench
 * opens and saved on every change. Defaults until the Host answers; a Host that cannot be reached leaves
 * the defaults in place — formatting works regardless, the options just do not persist.
 */
import type { FormatPreferences } from '../../shared/index.ts'
import { unwrap, type DatabaseApi } from '../remote/index.ts'
import { createStore, type Store } from './snapshot.ts'

export const DEFAULT_FORMAT: FormatPreferences = Object.freeze({ keywordCase: 'upper', indent: 2 })

export interface PreferencesState {
  readonly format: FormatPreferences
  readonly phase: 'idle' | 'loading' | 'ready' | 'error'
}

export interface PreferencesStore extends Store<PreferencesState> {
  load(): Promise<void>
  /** Applies a change at once and saves it; a failed save keeps the change in memory for this session. */
  saveFormat(patch: Partial<FormatPreferences>): Promise<void>
}

type PreferencesApi = Pick<DatabaseApi, 'formatOptions' | 'saveFormatOptions'>

export function createPreferencesStore(api: PreferencesApi): PreferencesStore {
  const store = createStore<PreferencesState>({ format: DEFAULT_FORMAT, phase: 'idle' })
  return {
    ...store,
    async load() {
      store.update((s) => ({ ...s, phase: 'loading' }))
      try {
        const saved = await unwrap(api.formatOptions())
        store.update((s) => ({ ...s, format: saved ?? s.format, phase: 'ready' }))
      } catch {
        store.update((s) => ({ ...s, phase: 'error' }))
      }
    },
    async saveFormat(patch) {
      const next = { ...store.getSnapshot().format, ...patch }
      store.update((s) => ({ ...s, format: next }))
      try {
        await unwrap(api.saveFormatOptions(next))
      } catch {
        // The options stay as chosen for this session; the next change tries again.
      }
    },
  }
}
