/**
 * Cordis plugin entry for the MySQL / OceanBase-MySQL DriverPack. Registers one contribution; the
 * product runtime (and with it mysql2) is imported only when a product is loaded, so listing the
 * manifest never loads the database library.
 */
import type { DriverContribution, DriverRegistrar, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { manifest } from './manifest.ts'

export const name = '@dsh-data-center/driver-mysql'
export const inject = ['dataCenterDrivers']

export const contribution: DriverContribution = Object.freeze({
  manifest,
  async load(productId: string): Promise<ProductRuntime> {
    const runtime = await import('./runtime.ts')
    return await runtime.loadProduct(productId)
  },
})

export { manifest }

/** Minimal structural Cordis context: the driver does not import DSH runtime packages. */
export interface MysqlDriverPluginContext {
  effect(execute: () => (() => unknown) | Promise<() => unknown>, label?: string): unknown
  get(service: 'dataCenterDrivers'): DriverRegistrar | undefined
}

export function apply(ctx: MysqlDriverPluginContext): void {
  ctx.effect(() => {
    const registrar = ctx.get('dataCenterDrivers')
    if (registrar === undefined) throw new Error('The dataCenterDrivers service is not available.')
    return registrar.register(contribution)
  }, 'data-center: mysql driver')
}
