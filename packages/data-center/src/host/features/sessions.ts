import type { FeatureModule } from './types.ts'

/** Server-session listing and termination through the `sessions` facet. */
export const sessionsModule: FeatureModule = {
  slice: 'sessions',
  features: [
    { id: 'session.list', description: 'List server sessions.', facet: 'sessions' },
    { id: 'session.kill', description: 'End another server session.', facet: 'sessions' },
  ],
}
