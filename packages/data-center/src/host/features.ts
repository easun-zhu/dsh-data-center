import { FeatureRegistry, type FeatureDefinition } from '@dsh-data-center/driver-sdk/runtime'

/**
 * Built-in feature slices register here. Feature ids are data, not a TypeScript enum: a new
 * slice registers another definition, and drivers can only declare ids known at registration.
 */
export function createFeatureRegistry(): FeatureRegistry {
  const registry = new FeatureRegistry()
  const definitions: FeatureDefinition[] = [
    { id: 'query.execute', description: 'Execute a single classified statement.' },
    { id: 'query.cancel', description: 'Stop a running statement.'
      , validateLimits: (limits) => limits === undefined || (typeof limits === 'object' && limits !== null && ['protocol', 'destroy-session'].includes((limits as { mode?: string }).mode ?? '')) ? undefined : 'query.cancel limits.mode must be protocol or destroy-session' },
    { id: 'result.continue', description: 'Continue the final autocommit result.',
      validateLimits: (limits) => limits !== undefined && typeof limits === 'object' && limits !== null && ['cursor', 'offset'].includes((limits as { mode?: string }).mode ?? '') ? undefined : 'result.continue limits.mode must be cursor or offset' },
    { id: 'transaction.managed', description: 'Managed transactions on a pinned session.' },
    { id: 'catalog.browse', description: 'Namespaces, objects and descriptions.' },
    { id: 'catalog.ddl', description: 'Original DDL text.' },
    { id: 'catalog.routines', description: 'Routines and source text.' },
    { id: 'catalog.search', description: 'Object-name search.' },
    { id: 'catalog.snapshot', description: 'Normalised structure snapshots.' },
    { id: 'planner.estimated', description: 'Estimated execution plan.' },
    { id: 'planner.analyze', description: 'Actual execution plan for safe reads.' },
    { id: 'session.list', description: 'List server sessions.' },
    { id: 'session.kill', description: 'End another server session.' },
    { id: 'data.edit', description: 'Parameterised insert/update/delete built by the driver.' },
  ]
  for (const definition of definitions) registry.register(definition)
  return registry
}
