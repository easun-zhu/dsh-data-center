/**
 * Live AI policy mirror (D10): read from storage through the Host; updates go through the Host method
 * so the next prepare sees them at once. Only booleans travel; the revision is Host-owned.
 */
import type { AiPolicy, AiPolicySettings, ErrorInfo } from '../../shared/index.ts'
import { unwrap, type DatabaseApi } from '../remote/index.ts'
import { toErrorInfo } from './connections.ts'
import { createStore, type Store } from './snapshot.ts'

export interface SettingsState {
  readonly policy: AiPolicy | null
  readonly phase: 'idle' | 'loading' | 'ready' | 'error'
  readonly saving: boolean
  readonly savedRevision: number | null
  readonly error: ErrorInfo | null
}

export interface SettingsStore extends Store<SettingsState> {
  load(): Promise<void>
  save(patch: Partial<AiPolicySettings>): Promise<void>
}

export function createSettingsStore(api: DatabaseApi): SettingsStore {
  const store = createStore<SettingsState>({ policy: null, phase: 'idle', saving: false, savedRevision: null, error: null })
  return {
    ...store,
    async load() {
      store.update((s) => ({ ...s, phase: 'loading', error: null }))
      try {
        const policy = await unwrap(api.aiPolicy())
        store.update((s) => ({ ...s, phase: 'ready', policy }))
      } catch (error) {
        store.update((s) => ({ ...s, phase: 'error', error: toErrorInfo(error) }))
      }
    },
    async save(patch) {
      store.update((s) => ({ ...s, saving: true, error: null }))
      try {
        const policy = await unwrap(api.updateAiPolicy(patch))
        store.update((s) => ({ ...s, saving: false, phase: 'ready', policy, savedRevision: policy.revision }))
      } catch (error) {
        store.update((s) => ({ ...s, saving: false, error: toErrorInfo(error) }))
        throw error
      }
    },
  }
}
