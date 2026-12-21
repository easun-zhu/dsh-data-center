/**
 * Workbench preferences mirror (M4 round 4, D31): the formatter options, since M4 round 13 the AI
 * pane's Workspace choice, and since M4 round 14 the result-set options (每次取回 and the per-result
 * budget), loaded once when the workbench opens and saved on every change. Defaults until the Host
 * answers; a Host that cannot be reached leaves the defaults in place — formatting, 新对话 and 续取 work
 * regardless, the options just do not persist.
 */
import { RESULTS_DEFAULTS, type AiPreferences, type FormatPreferences, type ResultsPreferences } from '../../shared/index.ts'
import { unwrap, type DatabaseApi } from '../remote/index.ts'
import { createStore, type Store } from './snapshot.ts'

export const DEFAULT_FORMAT: FormatPreferences = Object.freeze({ keywordCase: 'upper', indent: 2 })
/** Follow the main view's current Workspace (M2 finding 19). */
export const DEFAULT_AI: AiPreferences = Object.freeze({ workspaceId: '' })
/** 每次取回 200 行, a result of up to 10 万行 / 64 MB (user decision 2026-12-21). */
export const DEFAULT_RESULTS: ResultsPreferences = RESULTS_DEFAULTS

export interface PreferencesState {
  readonly format: FormatPreferences
  readonly ai: AiPreferences
  readonly results: ResultsPreferences
  readonly phase: 'idle' | 'loading' | 'ready' | 'error'
}

export interface PreferencesStore extends Store<PreferencesState> {
  load(): Promise<void>
  /** Applies a change at once and saves it; a failed save keeps the change in memory for this session. */
  saveFormat(patch: Partial<FormatPreferences>): Promise<void>
  saveAi(patch: Partial<AiPreferences>): Promise<void>
  saveResults(patch: Partial<ResultsPreferences>): Promise<void>
}

type PreferencesApi = Pick<DatabaseApi, 'formatOptions' | 'saveFormatOptions' | 'aiOptions' | 'saveAiOptions' | 'resultsOptions' | 'saveResultsOptions'>

export function createPreferencesStore(api: PreferencesApi): PreferencesStore {
  const store = createStore<PreferencesState>({ format: DEFAULT_FORMAT, ai: DEFAULT_AI, results: DEFAULT_RESULTS, phase: 'idle' })
  return {
    ...store,
    async load() {
      store.update((s) => ({ ...s, phase: 'loading' }))
      try {
        const [format, ai, results] = await Promise.all([unwrap(api.formatOptions()), unwrap(api.aiOptions()), unwrap(api.resultsOptions())])
        store.update((s) => ({ ...s, format: format ?? s.format, ai: ai ?? s.ai, results: results ?? s.results, phase: 'ready' }))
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
    async saveAi(patch) {
      const next = { ...store.getSnapshot().ai, ...patch }
      store.update((s) => ({ ...s, ai: next }))
      try {
        await unwrap(api.saveAiOptions(next))
      } catch {
        // As above: the choice holds for this session; the next change tries again.
      }
    },
    async saveResults(patch) {
      const next = { ...store.getSnapshot().results, ...patch }
      store.update((s) => ({ ...s, results: next }))
      try {
        await unwrap(api.saveResultsOptions(next))
      } catch {
        // As above: the values hold for this session; the next change tries again.
      }
    },
  }
}
