import type { FeatureModule } from './types.ts'

/** Estimated and actual execution plans through the `planner` facet. */
export const plannerModule: FeatureModule = {
  slice: 'planner',
  features: [
    { id: 'planner.estimated', description: 'Estimated execution plan.', facet: 'planner' },
    { id: 'planner.analyze', description: 'Actual execution plan for safe reads.', facet: 'planner' },
  ],
}
