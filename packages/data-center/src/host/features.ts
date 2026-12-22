import { FeatureRegistry, type FeatureDefinition } from '@dsh-data-center/driver-sdk/runtime'

/** A `limits.mode` constraint: absent limits are fine, a present object must name one of the modes. */
function modeLimit(modes: readonly string[], feature: string): NonNullable<FeatureDefinition['validateLimits']> {
  return (limits) => {
    if (limits === undefined) return undefined
    const mode = limits !== null && typeof limits === 'object' && !Array.isArray(limits) ? (limits as { mode?: unknown }).mode : undefined
    return typeof mode === 'string' && modes.includes(mode) ? undefined : `${feature} limits.mode must be one of ${modes.join(', ')}`
  }
}

/**
 * Built-in feature slices register here. Feature ids are data, not a TypeScript enum: a new slice
 * registers another definition, and drivers can only declare ids known at registration. Every id
 * listed has a consumer in this core; an id without one is not registered (no placeholder promises).
 */
export function createFeatureRegistry(): FeatureRegistry {
  const registry = new FeatureRegistry()
  const definitions: FeatureDefinition[] = [
    { id: 'query.execute', description: 'Execute a single classified statement.' },
    { id: 'query.cancel', description: 'Stop a running statement.', validateLimits: modeLimit(['protocol', 'destroy-session'], 'query.cancel') },
    { id: 'result.continue', description: 'Continue the final autocommit result.', validateLimits: (limits) => limits === undefined ? 'result.continue needs limits.mode' : modeLimit(['cursor', 'offset'], 'result.continue')(limits) },
    { id: 'transaction.managed', description: 'Managed transactions on a pinned session.' },
    { id: 'catalog.browse', description: 'Namespaces, objects and descriptions.' },
    { id: 'catalog.ddl', description: 'Original DDL text.' },
    { id: 'catalog.routines', description: 'Routines and source text.' },
    { id: 'catalog.search', description: 'Object-name search.' },
    { id: 'planner.estimated', description: 'Estimated execution plan.' },
    { id: 'planner.analyze', description: 'Actual execution plan for safe reads.' },
    { id: 'session.list', description: 'List server sessions.' },
    { id: 'session.kill', description: 'End another server session.' },
    { id: 'data.edit', description: 'Parameterised insert/update/delete built by the driver.' },
  ]
  for (const definition of definitions) registry.register(definition)
  return registry
}
