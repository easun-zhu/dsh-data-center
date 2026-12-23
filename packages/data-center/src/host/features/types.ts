import type { FeatureDefinition } from '@dsh-data-center/driver-sdk/runtime'

/**
 * One feature slice's Host contribution: the feature ids it owns, their definitions and the
 * session facet that implements each one. A slice is the unit features are added in; the
 * composition root injects the module list into the catalog's FeatureRegistry, so no module
 * registers itself into global mutable state.
 */
export interface FeatureModule {
  /** Stable slice name used by diagnostics and contract tests. */
  readonly slice: string
  readonly features: readonly FeatureDefinition[]
}
