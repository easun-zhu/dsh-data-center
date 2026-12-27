/**
 * Cordis entry of the JDBC DriverPack. It registers no product of its own: it hands its
 * `JdbcProvider` to the core's `dataCenterJdbc` slot, and the core registry builds one
 * contribution per saved JDBC driver configuration from it. Only the SDK wire contract is
 * imported here; nothing touches Java until the registry asks.
 */
import type { JdbcProvider } from '@dsh-data-center/driver-sdk/wire'
import { createJdbcProvider } from './provider.ts'

export const name = '@dsh-data-center/driver-jdbc'
export const inject = ['dataCenterJdbc']

/** The slice of the core slot this plugin uses (the contract lives in driver-sdk/wire, the slot type in core). */
export interface JdbcPluginContext {
  effect(callback: () => () => void, label?: string): unknown
  get(name: 'dataCenterJdbc'): { attach(provider: JdbcProvider): () => void } | undefined
}

export function apply(ctx: JdbcPluginContext): void {
  const provider = createJdbcProvider()
  ctx.effect(() => {
    const slot = ctx.get('dataCenterJdbc')
    if (slot === undefined) throw new Error('The dataCenterJdbc service is not available; the dsh-data-center Host must be loaded first.')
    const detach = slot.attach(provider)
    return () => { detach(); void provider.shutdown?.().catch(() => undefined) }
  }, 'driver-jdbc: attach the JDBC provider')
}

export default { name, inject, apply }
