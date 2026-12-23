import type { FeatureModule } from './types.ts'
import { modeLimit } from './limits.ts'

/** Continuation of the final autocommit result through the `continuation` facet. */
export const resultModule: FeatureModule = {
  slice: 'result',
  features: [
    { id: 'result.continue', description: 'Continue the final autocommit result.', facet: 'continuation', validateLimits: modeLimit(['cursor', 'offset'], 'result.continue', true) },
  ],
}
