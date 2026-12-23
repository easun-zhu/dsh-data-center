import type { FeatureModule } from './types.ts'
import { modeLimit } from './limits.ts'

/** Statement execution on the session base methods (`execute`, `cancel`); no facet involved. */
export const queryModule: FeatureModule = {
  slice: 'query',
  features: [
    { id: 'query.execute', description: 'Execute a single classified statement.', required: true },
    { id: 'query.cancel', description: 'Stop a running statement.', required: true, validateLimits: modeLimit(['protocol', 'destroy-session'], 'query.cancel') },
  ],
}
