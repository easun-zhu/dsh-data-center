/**
 * Startup/装载期 defaults only (design §9): values that need no UI and never change at runtime. The
 * live AI policy is NOT here — it lives in storage/policy through PolicyService (D10).
 */
import type { ExecutionLimits } from '../shared/index.ts'

export const DEFAULT_LIMITS: Readonly<ExecutionLimits> = Object.freeze({
  maxRows: 1000,
  maxCellBytes: 2048,
  queryTimeoutMs: 60_000,
  txIdleMs: 300_000,
})

export interface StartupConfig {
  readonly execution: ExecutionLimits
  readonly ai: { readonly workspaceId: string }
}

export const STARTUP_DEFAULTS: Readonly<StartupConfig> = Object.freeze({
  execution: DEFAULT_LIMITS,
  ai: Object.freeze({ workspaceId: '' }),
})

/** Unknown or malformed entries fall back to the defaults; only positive integers are accepted. */
export function resolveLimits(overrides: Partial<Record<keyof ExecutionLimits, unknown>> | undefined): Readonly<ExecutionLimits> {
  const next = { ...DEFAULT_LIMITS }
  for (const key of Object.keys(next) as (keyof ExecutionLimits)[]) {
    const value = overrides?.[key]
    if (Number.isSafeInteger(value) && (value as number) > 0) next[key] = value as never
  }
  return Object.freeze(next)
}
