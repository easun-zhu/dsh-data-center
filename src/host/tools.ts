/**
 * Preset-scoped tools entry (`./tools`), mounted only by the `database-dba` preset row (design §5.3):
 * ordinary sessions never see `db_*`. It registers the four tools and the `tools/pre-execute` gate that
 * prepares every call (deny / ask / allow, design D9). There is no slash command any more (D21): a
 * conversation gets its connections from the workbench pane or from an `@<connection>` mention picked in
 * the composer (the browser half calls `addSessionConnection`).
 *
 * The Domain itself lives in the `database` row's bundle; this entry reaches it through
 * `ctx.database.domain` and never links Domain code at runtime (see agent-tools.ts).
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import { AgentToolSet, toolExecOf, type ApprovalLike } from './agent-tools.ts'
import type { DatabaseController } from './remote/index.ts'

export const name = 'dsh-data-center/tools'
export const inject = ['database', 'tools']

export function apply(ctx: Context): void {
  const database = ctx.get('database') as DatabaseController | undefined
  if (database === undefined) {
    ctx.logger?.warn('database tools entry: ctx.database is not mounted; db_* tools stay unavailable')
    return
  }
  const tools = new AgentToolSet({
    database: () => database.domain,
    approval: () => ctx.get('approval') as ApprovalLike | undefined,
  })
  for (const definition of tools.definitions) ctx.tools.register(definition)
  ctx.on('tools/pre-execute', (exec, next) => tools.preExecute(toolExecOf(exec), next))
  ctx.logger?.info(`database tools entry mounted: ${tools.definitions.map((definition) => definition.name).join(', ')}`)
  void database.trace('tools-mounted', tools.definitions.map((definition) => definition.name).join(', '))
}
