import type { HistoryList, HistoryListRequest, PreferencesPatch, PreferencesView } from '../../shared/types.ts'
import { runtimeLimitsView, type RuntimeConfig } from '../config.ts'
import type { HistoryRepository, WorkspaceRepository } from '../storage/repositories.ts'

export class PreferencesService {
  readonly #workspace: WorkspaceRepository
  readonly #history: HistoryRepository
  readonly #config: () => RuntimeConfig
  #writes: Promise<void> = Promise.resolve()
  constructor(workspace: WorkspaceRepository, history: HistoryRepository, config: () => RuntimeConfig) {
    this.#workspace = workspace; this.#history = history; this.#config = config
  }
  get(): PreferencesView {
    return { workspace: this.#workspace.document(), preferences: this.#workspace.preferences(), runtime: runtimeLimitsView(this.#config()) }
  }
  async save(patch: PreferencesPatch): Promise<PreferencesView> {
    const work = async (): Promise<void> => {
      if (patch.workspace !== undefined) await this.#workspace.saveDocument(patch.workspace)
      const current = this.#workspace.preferences()
      if (patch.format !== undefined || patch.results !== undefined || patch.historyEnabled !== undefined || patch.language !== undefined || patch.layout !== undefined) {
        await this.#workspace.savePreferences({
          ...current,
          format: { ...current.format, ...(patch.format ?? {}) },
          results: { ...current.results, ...(patch.results ?? {}) },
          historyEnabled: patch.historyEnabled ?? current.historyEnabled,
          language: patch.language ?? current.language,
          layout: patch.layout ?? current.layout,
        })
      }
    }
    const next = this.#writes.catch(() => undefined).then(work)
    this.#writes = next.catch(() => undefined)
    await next
    return this.get()
  }
  listHistory(request: HistoryListRequest): HistoryList { return this.#history.list(request) }
  /** User history is the user's: one entry may be removed without touching the rest or the audit log. */
  async deleteHistory(id: string): Promise<void> { await this.#history.delete(id) }
  async clearHistory(): Promise<void> { await this.#history.clear() }
  async flush(): Promise<void> { await this.#writes }
}
