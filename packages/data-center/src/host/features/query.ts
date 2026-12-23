import type { FeatureModule } from './types.ts'
import { modeLimit } from './limits.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import * as schema from '../../shared/schemas/query.ts'

/** Statement execution on the session base methods (`execute`, `cancel`); no facet involved. */
export const queryModule: FeatureModule = {
  slice: 'query',
  features: [
    { id: FEATURE_SLICES.query.execute, description: 'Execute a single classified statement.', required: true },
    { id: FEATURE_SLICES.query.cancel, description: 'Stop a running statement.', required: true, validateLimits: modeLimit(['protocol', 'destroy-session'], FEATURE_SLICES.query.cancel) },
  ],
  routes: ['startRun', 'watchRun', 'runStatus', 'cancelRun'],
  schema,
}
