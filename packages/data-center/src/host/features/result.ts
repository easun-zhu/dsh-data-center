import type { FeatureModule } from './types.ts'
import { modeLimit } from './limits.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import * as schema from '../../shared/schemas/result.ts'

/** Continuation of the final autocommit result through the `continuation` facet. */
export const resultModule: FeatureModule = {
  slice: 'result',
  features: [
    { id: FEATURE_SLICES.result.continue, description: 'Continue the final autocommit result.', facet: 'continuation', validateLimits: modeLimit(['cursor', 'offset'], FEATURE_SLICES.result.continue, true) },
  ],
  routes: ['resultPage', 'fetchMore', 'releaseResult', 'releaseRunResults'],
  schema,
}
