/** Cordis plugin entry: registers the manifest and lazily loads the pg-backed runtime. */
import type { DriverContribution, DriverRegistrar, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { manifest } from './manifest.ts'

export const name = '@dsh-data-center/driver-postgres'
export const inject = ['dataCenterDrivers']

export interface DriverPluginContext {
  get(name: 'dataCenterDrivers'): DriverRegistrar | undefined
  effect(execute: () => Promise<() => Promise<void>>): unknown
}

export const contribution: DriverContribution = {
  manifest,
  async load(productId: string): Promise<ProductRuntime> {
    if (productId !== 'postgres') throw new Error(`PostgreSQL DriverPack does not provide product "${productId}".`)
    const { createPostgresProductRuntime } = await import('./runtime.ts')
    return createPostgresProductRuntime()
  },
}

export function apply(ctx: DriverPluginContext): void {
  ctx.effect(() => {
    const registrar = ctx.get('dataCenterDrivers')
    if (registrar === undefined) throw new Error('The dataCenterDrivers service is not available.')
    return registrar.register(contribution)
  })
}

export { manifest }
