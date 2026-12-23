import type { FeatureDefinition } from '@dsh-data-center/driver-sdk/runtime'
import type { ApiKey } from '../../shared/api.ts'

/**
 * One feature slice's Host contribution: the feature ids it owns, their definitions, the session
 * facet that implements each one and the RPC routes whose Host handlers belong to the slice. A
 * slice is the unit features are added in; the composition root injects the module list into the
 * catalog's FeatureRegistry, so no module registers itself into global mutable state.
 */
export interface FeatureModule {
  /** Stable slice name used by diagnostics and contract tests. */
  readonly slice: string
  readonly features: readonly FeatureDefinition[]
  /** RPC routes implemented by this slice's Host handler; each route has exactly one owner. */
  readonly routes: readonly ApiKey[]
  /** The slice's RPC schemas, owned by `shared/schemas/<slice>.ts` and re-exported publicly. */
  readonly schema: Readonly<Record<string, unknown>>
}
