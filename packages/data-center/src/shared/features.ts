/**
 * Core feature catalog — the single source of truth for the feature ids this Host knows and the
 * slice each one belongs to. DriverPacks declare these ids in their manifests; Host
 * FeatureModules register their definitions and route ownership; Client gates read the same
 * constants. Pure data: no zod, no Host imports, safe for the browser bundle.
 */
export const FEATURE_SLICES = {
  query: { execute: 'query.execute', cancel: 'query.cancel' },
  result: { continue: 'result.continue' },
  transaction: { managed: 'transaction.managed' },
  catalog: { browse: 'catalog.browse', ddl: 'catalog.ddl', routines: 'catalog.routines', search: 'catalog.search' },
  planner: { estimated: 'planner.estimated', analyze: 'planner.analyze' },
  sessions: { list: 'session.list', kill: 'session.kill' },
  edit: { run: 'data.edit' },
} as const

export type FeatureSliceName = keyof typeof FEATURE_SLICES
export type CoreFeatureId = { [S in FeatureSliceName]: (typeof FEATURE_SLICES)[S][keyof (typeof FEATURE_SLICES)[S]] }[FeatureSliceName]

/** Every known feature id, in slice declaration order. */
export const CORE_FEATURE_IDS: readonly CoreFeatureId[] = Object.freeze(
  (Object.keys(FEATURE_SLICES) as FeatureSliceName[]).flatMap((slice) => Object.values(FEATURE_SLICES[slice]) as CoreFeatureId[]),
)
