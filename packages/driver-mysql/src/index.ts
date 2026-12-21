/** Cordis plugin entry for the MySQL / OceanBase-MySQL DriverPack. Registers one contribution. */
import type { DriverRegistrar } from '@dsh-data-center/driver-sdk/runtime'
import { contribution, loadProduct, manifest } from './runtime.ts'

export { contribution, loadProduct, manifest }

export const name = '@dsh-data-center/driver-mysql'
export const inject = ['dataCenterDrivers']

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
