import type { Context } from '@deepseek-ai/cordis'
import { AgentToolSet, toolExecOf, type ToolExecLike } from './agent-tools.ts'
import type { RuntimeKernel } from './kernel.ts'

export const name = 'dsh-data-center/tools'
export const inject = ['database', 'tools']

export function apply(ctx: Context): void {
  const database = (ctx as unknown as { get(name: string): unknown }).get('database') as { kernel?: Promise<RuntimeKernel> } | undefined
  if (database?.kernel === undefined) {
    ;(ctx as unknown as { logger?: { warn?(message: string): void } }).logger?.warn?.('database tools entry: ctx.database is not mounted; db_* tools stay unavailable')
    return
  }
  const tools = new AgentToolSet({ kernel: () => database.kernel! })
  const registry = (ctx as unknown as { tools: { register(definition: unknown): unknown } }).tools
  for (const definition of tools.definitions) registry.register(definition)
  ;(ctx as unknown as { on(name: string, listener: (exec: unknown, next: () => Promise<unknown>) => Promise<unknown>): void }).on('tools/pre-execute', (exec, next) => tools.preExecute(toolExecOf(exec as never), next as never))
  ;(ctx as unknown as { logger?: { info?(message: string): void } }).logger?.info?.('database tools entry mounted: db_inspect, db_read, db_explain, db_execute')
}
