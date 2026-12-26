/**
 * Mounts the db_* tools on every Agent composed under the DBA preset.
 *
 * The tools cannot be a child row of `preset-database-dba`: DSH resolves every preset's children from the
 * agent-preset registry's own location inside the installation (`agentPresets.register` captures the
 * registry's context), and `dsh-app-boot` routes profile-installed packages only for importers inside the
 * profiles tree or a linked root. A profile plugin's subpath therefore never resolves from a preset list,
 * while every shipped `@deepseek-ai/*` child does. So the Host plugin mounts the tools itself on
 * `agent/created`: the preset is bound before that event, the tools register on `agent.ctx` and leave
 * with it, and this plugin's own effect also disposes them when it unloads.
 */
import type { Context } from '@deepseek-ai/cordis'
import { DBA_PRESET } from './preset/persona.ts'
import * as toolsModule from './tools.ts'

/** The Agent surface this module reads; the Host plugin does not depend on `@deepseek-ai/dsh-agent` types. */
export interface AgentLike {
  readonly id?: string
  readonly ctx: { plugin(plugin: unknown, config?: unknown): { dispose(): unknown } }
  readonly session: unknown
}
export interface AgentPresetsLike {
  composedPreset?(agentCtx: unknown): string | undefined
  presetForSession?(session: unknown): string | null | undefined
}
type AgentListener = (payload: { agent: AgentLike }) => void
interface MountContext {
  on(name: string, listener: AgentListener): unknown
  get(name: string): unknown
  effect(register: () => () => void, label?: string): unknown
  logger?: { warn?(message: string): void }
}

/** The preset an Agent runs under: its live preset binding first, then the selection its session log records. */
export function presetOfAgent(presets: AgentPresetsLike | undefined, agent: AgentLike): string | undefined {
  const composed = presets?.composedPreset?.(agent.ctx)
  if (typeof composed === 'string') return composed
  const recorded = presets?.presetForSession?.(agent.session)
  return typeof recorded === 'string' ? recorded : undefined
}

export const agentToolsMount = {
  name: 'dsh-data-center/agent-tools-mount',
  inject: ['agents', 'agentPresets'],
  apply(ctx: Context): void {
    const scope = ctx as unknown as MountContext
    const fibers = new Map<AgentLike, { dispose(): unknown }>()
    const disposeOf = (agent: AgentLike): void => {
      const fiber = fibers.get(agent)
      if (fiber === undefined) return
      fibers.delete(agent)
      void Promise.resolve(fiber.dispose()).catch((error: unknown) => {
        scope.logger?.warn?.(`database: db_* tools dispose failed on agent ${agent.id ?? '?'}: ${String(error)}`)
      })
    }
    scope.on('agent/created', ({ agent }) => {
      const presets = scope.get('agentPresets') as AgentPresetsLike | undefined
      if (presets === undefined) {
        scope.logger?.warn?.('database: agentPresets service unavailable; db_* tools stay unmounted')
        return
      }
      if (presetOfAgent(presets, agent) !== DBA_PRESET) return
      fibers.set(agent, agent.ctx.plugin(toolsModule))
    })
    // The agent's own scope disposes the fiber; only the plugin's unload needs the retained handle.
    scope.on('agent/disposed', ({ agent }) => { fibers.delete(agent) })
    scope.effect(() => () => { for (const agent of [...fibers.keys()]) disposeOf(agent) }, 'database: db_* tools per DBA agent')
  },
}
