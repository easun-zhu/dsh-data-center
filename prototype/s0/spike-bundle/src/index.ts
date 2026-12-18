/**
 * S0 spike Host half: a Typert Remote service (SRC mode: the Gateway reads the @Remote
 * markers) plus a subpath tool entry mounted by the second patch row.
 */
import type { Context } from '@deepseek-ai/cordis'
import { SpikeService } from './service.ts'

export const name = 'dsh-data-center-s0-spike'

export function apply(ctx: Context): void {
  ctx.plugin(SpikeService)
}
