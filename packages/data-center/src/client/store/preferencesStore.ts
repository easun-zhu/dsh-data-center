/**
 * Preferences, AI policy and layout. All local saves go through one serialised write queue: a write
 * starts only after the previous one settled, failures are reported through `configError` (never
 * masquerading as saved), and the server's response is merged without clobbering the editor's
 * newer workspace document. The settings entry point uses the same store with `load()` instead of
 * the workbench bootstrap, so there is exactly one writer implementation.
 */
import type { AiPolicy, AiPolicySettings, PreferencesPatch, PreferencesView, RuntimeLimitsPatch, RuntimeLimitsView, WorkspaceDocument } from '../../shared/types.ts'
import { toUiError } from '../api.ts'
import type { DatabaseApi } from '../generated-api.ts'
import { t } from '../i18n.ts'
import { announceResultsPreferences, subscribeResultsPreferences } from '../preference-events.ts'
import { createStateStore, type StateStore } from './store.ts'

export interface PreferencesState {
  readonly prefs: PreferencesView | undefined
  readonly policy: AiPolicy | undefined
  readonly layout: Readonly<Record<string, string>>
  readonly layoutReady: boolean
  readonly configError: string | undefined
  readonly saving: boolean
}

export interface PreferencesStore {
  readonly store: StateStore<PreferencesState>
  /** Narrow load for the settings page: preferences + policy only, no workspace/session bootstrap. */
  load(): Promise<void>
  apply(prefs: PreferencesView | undefined, policy: AiPolicy | undefined): void
  /** Sets one layout value and schedules the debounced layout write (once the bootstrap layout was applied). */
  setLayoutValue(key: string, value: string): void
  /** Debounced workspace write (500 ms), built from the editor store at flush time. */
  scheduleWorkspaceSave(): void
  savePatch(patch: PreferencesPatch, failureLabel?: string): Promise<PreferencesView | undefined>
  savePolicy(patch: Partial<AiPolicySettings>): Promise<AiPolicy | undefined>
  /**
   * Writes deployment limits through the Host (DSH config editor); the answered limits replace
   * `prefs.runtime`. Shares the write queue, so a failed save is reported through `configError`.
   */
  saveRuntimeLimits(patch: RuntimeLimitsPatch): Promise<RuntimeLimitsView | undefined>
  clearHistory(): Promise<void>
  clearConfigError(): void
  /** For tests: writes that have not settled yet. */
  pendingWrites(): number
  flush(): void
  dispose(): void
}

const WORKSPACE_DEBOUNCE_MS = 500
const LAYOUT_DEBOUNCE_MS = 350

export interface PreferencesStoreDependencies {
  readonly api: Pick<DatabaseApi, 'getPreferences' | 'aiPolicy' | 'savePreferences' | 'updateAiPolicy' | 'updateRuntimeLimits' | 'clearHistory'>
  readonly workspace: () => WorkspaceDocument
}

export function createPreferencesStore(deps: PreferencesStoreDependencies): PreferencesStore {
  const state = createStateStore<PreferencesState>({ prefs: undefined, policy: undefined, layout: {}, layoutReady: false, configError: undefined, saving: false })
  const eventSource = {}
  const unsubscribePreferences = subscribeResultsPreferences((source, results) => {
    if (source === eventSource) return
    state.update((current) => current.prefs === undefined ? current : {
      ...current,
      prefs: {
        ...current.prefs,
        preferences: { ...current.prefs.preferences, results: { ...results } },
      },
    })
  })
  let chain: Promise<unknown> = Promise.resolve()
  let pending = 0
  let workspaceTimer: ReturnType<typeof setTimeout> | undefined
  let layoutTimer: ReturnType<typeof setTimeout> | undefined

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    pending += 1
    state.update((current) => (current.saving ? current : { ...current, saving: true }))
    const run = async (): Promise<T> => task()
    const result = chain.then(run, run)
    chain = result.catch(() => undefined)
    return result.finally(() => {
      pending -= 1
      if (pending === 0) state.update((current) => (current.saving ? { ...current, saving: false } : current))
    })
  }
  const fail = (label: string, cause: unknown): void => {
    state.update((current) => ({ ...current, configError: t('{label}：{message}', { label, message: toUiError(cause).message }) }))
  }
  /** Host responses carry the workspace as the Host saw it; the editor store's document is newer while typing. */
  const mergePrefs = (next: PreferencesView): PreferencesView => ({ ...next, workspace: deps.workspace() })

  const write = (patch: PreferencesPatch, label: string): Promise<PreferencesView | undefined> => enqueue(async () => {
    try {
      const next = await deps.api.savePreferences(patch)
      state.update((current) => ({ ...current, prefs: mergePrefs(next), configError: undefined }))
      announceResultsPreferences(eventSource, next.preferences.results)
      return next
    } catch (cause) {
      fail(label, cause)
      return undefined
    }
  })
  const scheduleLayoutSave = (): void => {
    if (layoutTimer !== undefined) clearTimeout(layoutTimer)
    layoutTimer = setTimeout(() => {
      layoutTimer = undefined
      void write({ layout: state.get().layout }, t('布局保存失败'))
    }, LAYOUT_DEBOUNCE_MS)
  }

  return {
    store: state,
    load: async () => {
      try {
        const [prefs, policy] = await Promise.all([deps.api.getPreferences(), deps.api.aiPolicy()])
        state.update((current) => ({ ...current, prefs, policy, configError: undefined }))
      } catch (cause) {
        fail(t('设置读取失败'), cause)
      }
    },
    apply: (prefs, policy) => {
      state.update((current) => ({ ...current, prefs, policy, layout: { ...(prefs?.preferences.layout ?? {}) }, layoutReady: true, configError: undefined }))
    },
    setLayoutValue: (key, value) => {
      const changed = state.update((current) => {
        if (current.layout[key] === value) return current
        return { ...current, layout: { ...current.layout, [key]: value } }
      })
      if (changed && state.get().layoutReady) scheduleLayoutSave()
    },
    scheduleWorkspaceSave: () => {
      if (workspaceTimer !== undefined) clearTimeout(workspaceTimer)
      workspaceTimer = setTimeout(() => {
        workspaceTimer = undefined
        void write({ workspace: deps.workspace() }, t('工作区保存失败'))
      }, WORKSPACE_DEBOUNCE_MS)
    },
    savePatch: (patch, failureLabel = t('设置保存失败')) => write(patch, failureLabel),
    savePolicy: (patch) => enqueue(async () => {
      try {
        const current = state.get().policy
        if (current === undefined) return undefined
        const policy = await deps.api.updateAiPolicy(patch, current.revision)
        state.update((current) => ({ ...current, policy, configError: undefined }))
        return policy
      } catch (cause) {
        fail(t('策略保存失败'), cause)
        return undefined
      }
    }),
    saveRuntimeLimits: (patch) => enqueue(async () => {
      try {
        const runtime = await deps.api.updateRuntimeLimits(patch)
        state.update((current) => ({ ...current, configError: undefined, ...(current.prefs === undefined ? {} : { prefs: mergePrefs({ ...current.prefs, runtime }) }) }))
        return runtime
      } catch (cause) {
        fail(t('运行限制保存失败'), cause)
        return undefined
      }
    }),
    clearHistory: async () => {
      try { await deps.api.clearHistory() } catch (cause) {
        fail(t('清空历史失败'), cause)
        throw cause
      }
    },
    clearConfigError: () => { state.update((current) => (current.configError === undefined ? current : { ...current, configError: undefined })) },
    pendingWrites: () => pending,
    /** Page hide: write both debounced drafts now instead of waiting for their timers. */
    flush: () => {
      if (workspaceTimer !== undefined) { clearTimeout(workspaceTimer); workspaceTimer = undefined; void write({ workspace: deps.workspace() }, t('工作区保存失败')) }
      if (layoutTimer !== undefined) { clearTimeout(layoutTimer); layoutTimer = undefined; void write({ layout: state.get().layout }, t('布局保存失败')) }
    },
    dispose: () => {
      if (workspaceTimer !== undefined) clearTimeout(workspaceTimer)
      if (layoutTimer !== undefined) clearTimeout(layoutTimer)
      unsubscribePreferences()
    },
  }
}

/** Layout key remembering the AI conversation bound to a connection (`ai.session.<connectionId>`). */
export function aiSessionLayoutKey(connectionId: string): string {
  return `ai.session.${connectionId}`
}
