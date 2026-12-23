import type { FeatureModule } from './types.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import * as schema from '../../shared/schemas/planner.ts'

/** Estimated and actual execution plans through the `planner` facet. */
export const plannerModule: FeatureModule = {
  slice: 'planner',
  features: [
    { id: FEATURE_SLICES.planner.estimated, description: 'Estimated execution plan.', facet: 'planner' },
    { id: FEATURE_SLICES.planner.analyze, description: 'Actual execution plan for safe reads.', facet: 'planner' },
  ],
  routes: ['explain'],
  schema,
}
