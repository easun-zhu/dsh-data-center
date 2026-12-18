/**
 * Host half entry: one Remote service (`ctx.database`) that owns the Domain, the adapter table and the
 * storage domain. The browser half is loaded through package.json `dsh.client`; the DBA preset's tools
 * come in through `./tools`.
 *
 * There is no `/db` command any more (D21): a conversation gets its connections from the workbench
 * (the AI pane binds its primary) or from an `@<connection>` mention picked in the composer, which the
 * browser half turns into `addSessionConnection`. Diagnostics (`controller-open`, `tools-mounted`,
 * `client-catalog`…) still land in the `diagnostics` table, so a trial on the user's machine can be
 * read back from `storages/dsh_data_center/diagnostics/` (M2 finding 22).
 */
import type { Context } from '@deepseek-ai/cordis'
import { DatabaseController } from './remote/index.ts'

export const name = 'dsh-data-center'

export function apply(ctx: Context): void {
  ctx.plugin(DatabaseController)
}

export type { DatabaseController }
