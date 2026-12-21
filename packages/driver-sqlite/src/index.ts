/**
 * Cordis entry for the first-party SQLite DriverPack. Only the dataCenterDrivers registry channel
 * is used; no DSH runtime package is imported here.
 */
import type { DriverRegistrar } from '@dsh-data-center/driver-sdk/wire'
import { contribution } from './manifest.ts'

export {
  authoring, contribution, featureDeclarations, featureDeclarations as features, manifest, productManifest,
  probeFeatureStates, statementCategories, keywords,
} from './manifest.ts'
export { createSqliteRuntime, sqliteRuntime } from './runtime.ts'
export { buildEditPlan, createEditFacet } from './edit.ts'
export { classifyError, SqliteDriverError } from './errors.ts'
export { sqliteDialect, quoteIdentifier, literal } from './dialect.ts'
export { sqliteValueCodec, logicalTypeForNativeType } from './values.ts'

export interface DriverPackContext {
  effect<T>(callback: () => T): T
  get(name: 'dataCenterDrivers'): DriverRegistrar
}

export const name = '@dsh-data-center/driver-sqlite'
export const inject = ['dataCenterDrivers']

export function apply(ctx: DriverPackContext): void {
  ctx.effect(() => ctx.get('dataCenterDrivers').register(contribution))
}

const plugin = { name, inject, apply }
export default plugin
