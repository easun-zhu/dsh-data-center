/**
 * Registers the workbench preset with the agent-preset registry from the saved switches and re-registers it
 * whenever they change. A re-registration is a new preset generation: the next agent composed under the
 * preset takes it at once, so a new conversation sees a switch without a restart, while an open conversation
 * keeps its composition until it is reopened (a started turn fixes a session's preset; `agentPresets.select`
 * refuses it). The static YAML row is gone on purpose: a preset's children resolve from the installation,
 * where this profile package is unreachable, and the list has to follow the policy anyway.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { RuntimeKernel } from '../kernel.ts'
import { buildPresetDefinition } from './capabilities.ts'
import { DBA_PRESET } from './persona.ts'
import type { PresetDefinitionLike } from './rows.ts'

interface RegistryLike { register(definition: PresetDefinitionLike): Promise<() => Promise<void>> }
export interface RegistrarScope {
  get(name: string): unknown
  effect(register: () => () => void, label?: string): unknown
  logger?: { info?(message: string): void; warn?(message: string): void; error?(message: string): void }
}
/** What the plugin's own effect disposer can reach before the registration is ready. */
export interface RegistrarLifecycle {
  disposed: boolean
  stop?: () => void
  /** Resolves once every scheduled re-registration has settled; for tests and orderly shutdown. */
  settled?: () => Promise<void>
  drain?: () => Promise<void>
}
export type RegistrarLog = (level: 'info' | 'warn', message: string) => void

export const databasePreset = {
  name: 'dsh-data-center/preset',
  inject: ['agentPresets', 'database'],
  apply(ctx: Context): void {
    const scope = ctx as unknown as RegistrarScope
    const lifecycle: RegistrarLifecycle = { disposed: false }
    scope.effect(() => () => {
      lifecycle.disposed = true
      lifecycle.stop?.()
      void lifecycle.drain?.()
    }, 'database: workbench preset registration')
    const log: RegistrarLog = (level, message) => { scope.logger?.[level]?.(message) }
    void registerFromPolicy(scope, lifecycle, log).catch((error: unknown) => {
      scope.logger?.error?.(`database: preset ${DBA_PRESET} not registered: ${String(error)}`)
    })
  },
}

/**
 * The registration lifecycle, apart from the plugin object so tests can drive it without cordis. Policy writes
 * are serialized: each run re-reads the saved switches and replaces the registration only when the mounted
 * rows would differ, so an unrelated policy change costs nothing.
 */
export async function registerFromPolicy(scope: RegistrarScope, lifecycle: RegistrarLifecycle, log: RegistrarLog = () => undefined): Promise<void> {
  const registry = scope.get('agentPresets') as RegistryLike | undefined
  const database = scope.get('database') as { kernel: Promise<RuntimeKernel> } | undefined
  if (registry === undefined || database === undefined) throw new Error('agentPresets or the database service is not mounted')
  const kernel = await database.kernel
  let unregister: (() => Promise<void>) | undefined
  let mounted = ''
  let queue: Promise<void> = Promise.resolve()
  const apply = async (): Promise<void> => {
    if (lifecycle.disposed) return
    const policy = await kernel.policy.get()
    const definition = buildPresetDefinition(policy.presetCapabilities)
    const fingerprint = JSON.stringify(definition.plugins)
    if (unregister !== undefined && fingerprint === mounted) return
    const previous = unregister
    unregister = undefined
    if (previous !== undefined) await previous()
    if (lifecycle.disposed) return
    unregister = await registry.register(definition)
    mounted = fingerprint
    log('info', `database: preset ${DBA_PRESET} registered (${definition.plugins.length} plugin rows)`)
  }
  const schedule = (): void => {
    queue = queue.then(apply).catch((error: unknown) => { log('warn', `database: preset ${DBA_PRESET} re-registration failed: ${String(error)}`) })
  }
  lifecycle.stop = kernel.policy.subscribe(() => schedule())
  lifecycle.settled = () => queue
  lifecycle.drain = async () => { await queue; const current = unregister; unregister = undefined; await current?.() }
  if (!lifecycle.disposed) schedule()
}
