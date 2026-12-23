/**
 * Cordis entry for the first-party SQLite DriverPack. Only the dataCenterDrivers registry channel
 * is used; no DSH runtime package is imported here. Only manifest data is re-exported: the product
 * runtime lives behind `contribution.load()` so importing this entry never touches node:sqlite.
 */
import type { DriverRegistrar } from '@dsh-data-center/driver-sdk/wire'
import { contribution } from './manifest.ts'

export { authoring, contribution, featureDeclarations, manifest, productManifest, statementCategories, keywords } from './manifest.ts'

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
