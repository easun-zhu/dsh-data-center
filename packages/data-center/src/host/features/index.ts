/**
 * Host feature slices. Feature ids are data, not a TypeScript enum: a new slice is a new module in
 * this directory whose definitions enter the composition root's module list. Drivers can only
 * declare ids known at registration time, and every id listed here has a consumer in this core.
 */
import { FeatureRegistry } from '@dsh-data-center/driver-sdk/runtime'
import type { FeatureModule } from './types.ts'
import { queryModule } from './query.ts'
import { resultModule } from './result.ts'
import { transactionModule } from './transactions.ts'
import { catalogModule } from './catalog.ts'
import { plannerModule } from './planner.ts'
import { sessionsModule } from './sessions.ts'
import { editModule } from './edit.ts'

export type { FeatureModule } from './types.ts'
export { queryModule } from './query.ts'
export { resultModule } from './result.ts'
export { transactionModule } from './transactions.ts'
export { catalogModule } from './catalog.ts'
export { plannerModule } from './planner.ts'
export { sessionsModule } from './sessions.ts'
export { editModule } from './edit.ts'

/** Complete Host contribution list, injected by the composition root (never self-registered). */
export const FEATURE_MODULES: readonly FeatureModule[] = Object.freeze([
  queryModule, resultModule, transactionModule, catalogModule, plannerModule, sessionsModule, editModule,
])

/** One closed registry per DriverCatalog, built from the injected module list. */
export function createFeatureRegistry(modules: readonly FeatureModule[] = FEATURE_MODULES): FeatureRegistry {
  const registry = new FeatureRegistry()
  for (const module of modules) for (const definition of module.features) registry.register(definition)
  return registry
}
