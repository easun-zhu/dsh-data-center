/** Cordis entry for the dedicated native OceanBase DriverPack. */
import type { DriverContribution, DriverRegistrar, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { manifest } from './manifest.ts'

export const name = '@dsh-data-center/driver-oceanbase'
export const inject = ['dataCenterDrivers']

export const contribution: DriverContribution = Object.freeze({
  manifest,
  async load(productId: string): Promise<ProductRuntime> {
    const runtime = await import('./runtime.ts')
    return await runtime.loadProduct(productId)
  },
})

export { manifest }

export interface OceanBaseDriverPluginContext {
  effect(execute: () => (() => unknown) | Promise<() => unknown>, label?: string): unknown
  get(service: 'dataCenterDrivers'): DriverRegistrar | undefined
}

export function apply(ctx: OceanBaseDriverPluginContext): void {
  ctx.effect(() => {
    const registrar = ctx.get('dataCenterDrivers')
    if (registrar === undefined) throw new Error('The dataCenterDrivers service is not available.')
    return registrar.register(contribution)
  }, 'data-center: oceanbase driver')
}
