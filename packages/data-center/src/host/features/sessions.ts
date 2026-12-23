import type { FeatureModule } from './types.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import * as schema from '../../shared/schemas/sessions.ts'

/** Server-session listing and termination through the `sessions` facet. */
export const sessionsModule: FeatureModule = {
  slice: 'sessions',
  features: [
    { id: FEATURE_SLICES.sessions.list, description: 'List server sessions.', facet: 'sessions' },
    { id: FEATURE_SLICES.sessions.kill, description: 'End another server session.', facet: 'sessions' },
  ],
  routes: ['listServerSessions', 'killServerSession'],
  schema,
}
