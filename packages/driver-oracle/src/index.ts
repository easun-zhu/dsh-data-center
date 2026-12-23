/**
 * Cordis entry of the first-party Oracle DriverPack. It only registers a contribution through
 * the driver registry service; no DSH runtime package is imported and node-oracledb is loaded
 * lazily by `load(productId)`.
 */
import type { DriverContribution, DriverRegistrar } from '@dsh-data-center/driver-sdk/runtime'
import { oracleManifest, ORACLE_PRODUCT_IDS } from './manifest.ts'

export const name = 'dc-driver-oracle'
export const inject = ['dataCenterDrivers'] as const

export const contribution: DriverContribution = {
  manifest: oracleManifest,
  async load(productId: string): Promise<unknown> {
    if (!(ORACLE_PRODUCT_IDS as readonly string[]).includes(productId)) {
      throw new Error(`The Oracle DriverPack has no product "${productId}".`)
    }
    const { createOracleRuntime } = await import('./runtime.ts')
    return createOracleRuntime(productId)
  },
}

/** Minimal structural view of the Cordis context this plugin needs. */
export interface DriverPluginContext {
  effect(execute: () => Promise<() => Promise<void>>, label?: string): unknown
  get(service: 'dataCenterDrivers'): DriverRegistrar
}

export function apply(ctx: DriverPluginContext): void {
  ctx.effect(() => ctx.get('dataCenterDrivers').register(contribution), 'dc-driver-oracle: register driver')
}

export default { name, inject, apply }
