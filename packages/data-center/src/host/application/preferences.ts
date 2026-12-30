import type { HistoryList, HistoryListRequest, PreferencesPatch, PreferencesView } from '../../shared/types.ts'
import { runtimeLimitsView, type RuntimeConfig } from '../config.ts'
import type { HistoryRepository, WorkspaceRepository } from '../storage/repositories.ts'

export class PreferencesService {
  readonly #workspace: WorkspaceRepository
  readonly #history: HistoryRepository
  readonly #config: () => RuntimeConfig
  constructor(workspace: WorkspaceRepository, history: HistoryRepository, config: () => RuntimeConfig) {
    this.#workspace = workspace; this.#history = history; this.#config = config
  }
  get(): PreferencesView {
    return { workspace: this.#workspace.document(), preferences: this.#workspace.preferences(), runtime: runtimeLimitsView(this.#config()) }
  }
  async save(patch: PreferencesPatch): Promise<PreferencesView> {
    const state = this.#workspace.state()
    const current = this.#workspace.preferences()
    const changesPreferences = patch.format !== undefined || patch.results !== undefined || patch.historyEnabled !== undefined
      || patch.language !== undefined || patch.layout !== undefined || patch.scriptsFolder !== undefined
    await this.#workspace.update({
      ...(patch.workspace === undefined ? {} : {
        document: { expectedRevision: state.document.revision, value: patch.workspace },
      }),
      ...(!changesPreferences ? {} : {
        preferences: {
          expectedRevision: state.preferences.revision,
          value: {
            ...current,
            format: { ...current.format, ...(patch.format ?? {}) },
            results: { ...current.results, ...(patch.results ?? {}) },
            historyEnabled: patch.historyEnabled ?? current.historyEnabled,
            language: patch.language ?? current.language,
            layout: patch.layout ?? current.layout,
            // An absent key keeps the current folder; `null` clears it (undefined drops out of the persisted JSON).
            scriptsFolder: patch.scriptsFolder === undefined ? current.scriptsFolder : patch.scriptsFolder ?? undefined,
          },
        },
      }),
    })
    return this.get()
  }
  listHistory(request: HistoryListRequest): HistoryList { return this.#history.list(request) }
  /** User history is the user's: one entry may be removed without touching the rest or the audit log. */
  async deleteHistory(id: string): Promise<void> { await this.#history.delete(id) }
  async clearHistory(): Promise<void> { await this.#history.clear() }
  async flush(): Promise<void> { await this.#workspace.flush() }
}
