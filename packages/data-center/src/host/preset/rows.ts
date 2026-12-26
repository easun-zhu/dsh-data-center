/**
 * A preset plugin list as the Loader accepts it in memory: the same shape its YAML tag produces, where a
 * `!!js` scalar stays a serialized `{ __jsExpr }` that the Loader evaluates against the child plugin's context.
 */
export interface PresetRow {
  readonly id: string
  readonly name: string
  readonly config?: unknown
  readonly disabled?: boolean | { readonly __jsExpr: string }
  readonly group?: boolean
  readonly isolate?: Readonly<Record<string, true | string>>
}

/** What `agentPresets.register()` takes; the registry's own type is not a dependency of this package. */
export interface PresetDefinitionLike {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly order?: number
  readonly plugins: readonly PresetRow[]
}
