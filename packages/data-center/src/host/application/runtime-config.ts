/**
 * Deployment limits from the workbench settings. Reads the effective runtime config and persists
 * changes through the DSH config editor, which owns the profile patch, schema validation and hot
 * reload. The `runtime` field is volatile, so a saved change applies at the next operation boundary
 * without remounting the plugin; the view this service answers with is read back after the write.
 */
import type { RuntimeLimitsPatch, RuntimeLimitsView } from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import { LimitPatchError, patchRuntimeLimits, runtimeConfigRow, runtimeLimitsView, type RuntimeConfig } from '../config.ts'

/** The slice of DSH's config editor this service uses; the entry identifies this plugin's own row. */
export interface ConfigEditorPort {
  edit(entry: unknown, change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>): Promise<void>
}

export interface ConfigEntrySource {
  /** The Loader entry of this plugin row; undefined when the runtime was not loaded from a profile. */
  entry(): unknown
  /** The profile's config editor; undefined in a Host that does not mount one. */
  editor(): ConfigEditorPort | undefined
}

export class RuntimeConfigService {
  readonly #config: () => RuntimeConfig
  readonly #source: ConfigEntrySource

  constructor(config: () => RuntimeConfig, source: ConfigEntrySource) {
    this.#config = config
    this.#source = source
  }

  view(): RuntimeLimitsView {
    return runtimeLimitsView(this.#config())
  }

  /**
   * Validates the patch against the declared ranges, writes the complete next runtime through the
   * config editor and returns the limits now in effect. Validation failures are `bad-request`; a
   * missing editor or a profile that refuses the write is `config-rejected` (a higher layer may
   * override the row, or the profile changed during the edit).
   */
  async update(patch: RuntimeLimitsPatch): Promise<RuntimeLimitsView> {
    let next: RuntimeConfig
    try {
      next = patchRuntimeLimits(this.#config(), patch)
    } catch (error) {
      if (error instanceof LimitPatchError) throw new DomainError('database/bad-request', error.message, { parameter: 'patch', key: error.key })
      throw error
    }
    const entry = this.#source.entry()
    const editor = this.#source.editor()
    if (entry === undefined || editor === undefined) {
      throw new DomainError('database/config-rejected', 'Runtime limits cannot be saved here: this Host does not expose the DSH config editor for the plugin row.')
    }
    try {
      await editor.edit(entry, (current) => runtimeConfigRow(current, next))
    } catch (error) {
      throw new DomainError('database/config-rejected', `The profile refused the runtime limits: ${error instanceof Error ? error.message : String(error)}`)
    }
    return this.view()
  }
}
