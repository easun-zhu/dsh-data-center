/**
 * Deployment configuration. All runtime limits live under one volatile top-level field so the
 * runtime reads the current object at the next operation boundary (without killing active calls).
 */
import Schema from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'
import type { RuntimeLimitsView } from '../shared/types.ts'

export interface RuntimeConfig {
  readonly connections: { readonly connectTimeoutMs: number; readonly closeTimeoutMs: number }
  readonly query: {
    readonly statementTimeoutMs: number
    readonly runTimeoutMs: number
    readonly cancelGraceMs: number
    readonly maxActiveRuns: number
    readonly maxQueuedRuns: number
    readonly queueWaitTimeoutMs: number
    readonly maxSessionsPerConnection: number
    readonly maxOpenSessions: number
    readonly eventLogEntries: number
    readonly eventLogTtlMs: number
  }
  readonly browse: { readonly idleMs: number; readonly maxPinned: number }
  readonly transactions: { readonly idleMs: number }
  readonly results: { readonly ttlMs: number; readonly sourceIdleMs: number; readonly maxTotalMb: number }
  readonly catalog: { readonly listCacheTtlMs: number }
  readonly tasks: {
    readonly maxConcurrent: number
    readonly queueMax: number
    readonly queueWaitTimeoutMs: number
    readonly logBytes: number
    readonly artifactTtlMs: number
    readonly artifactMaxMb: number
    readonly artifactTotalMb: number
  }
}

export const CONFIG_RANGES = {
  'connections.connectTimeoutMs': [1_000, 120_000, 15_000],
  'connections.closeTimeoutMs': [100, 30_000, 3_000],
  'query.statementTimeoutMs': [100, 3_600_000, 60_000],
  'query.runTimeoutMs': [1_000, 3_600_000, 300_000],
  'query.cancelGraceMs': [100, 30_000, 5_000],
  'query.maxActiveRuns': [1, 64, 8],
  'query.maxQueuedRuns': [0, 256, 16],
  'query.queueWaitTimeoutMs': [100, 120_000, 10_000],
  'query.maxSessionsPerConnection': [1, 32, 4],
  'query.maxOpenSessions': [1, 256, 32],
  'query.eventLogEntries': [128, 16_384, 2_048],
  'query.eventLogTtlMs': [60_000, 86_400_000, 1_800_000],
  'browse.idleMs': [60_000, 86_400_000, 900_000],
  'browse.maxPinned': [1, 16, 4],
  'transactions.idleMs': [30_000, 3_600_000, 300_000],
  'results.ttlMs': [60_000, 86_400_000, 1_800_000],
  'results.sourceIdleMs': [30_000, 3_600_000, 300_000],
  'results.maxTotalMb': [32, 65_536, 16_384],
  'catalog.listCacheTtlMs': [0, 3_600_000, 30_000],
  'tasks.maxConcurrent': [1, 16, 2],
  'tasks.queueMax': [0, 256, 16],
  'tasks.queueWaitTimeoutMs': [100, 120_000, 10_000],
  'tasks.logBytes': [16_384, 4_194_304, 262_144],
  'tasks.artifactTtlMs': [60_000, 604_800_000, 86_400_000],
  'tasks.artifactMaxMb': [1, 16_384, 1_024],
  'tasks.artifactTotalMb': [64, 65_536, 5_120],
} as const

type RangeKey = keyof typeof CONFIG_RANGES

function n(key: RangeKey) {
  const [min, max, defaultValue] = CONFIG_RANGES[key]
  return Schema.number().min(min).max(max).default(defaultValue)
}

export const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = Object.freeze({
  connections: Object.freeze({
    connectTimeoutMs: CONFIG_RANGES['connections.connectTimeoutMs'][2], closeTimeoutMs: CONFIG_RANGES['connections.closeTimeoutMs'][2],
  }),
  query: Object.freeze({
    statementTimeoutMs: CONFIG_RANGES['query.statementTimeoutMs'][2], runTimeoutMs: CONFIG_RANGES['query.runTimeoutMs'][2],
    cancelGraceMs: CONFIG_RANGES['query.cancelGraceMs'][2], maxActiveRuns: CONFIG_RANGES['query.maxActiveRuns'][2],
    maxQueuedRuns: CONFIG_RANGES['query.maxQueuedRuns'][2], queueWaitTimeoutMs: CONFIG_RANGES['query.queueWaitTimeoutMs'][2],
    maxSessionsPerConnection: CONFIG_RANGES['query.maxSessionsPerConnection'][2], maxOpenSessions: CONFIG_RANGES['query.maxOpenSessions'][2],
    eventLogEntries: CONFIG_RANGES['query.eventLogEntries'][2], eventLogTtlMs: CONFIG_RANGES['query.eventLogTtlMs'][2],
  }),
  browse: Object.freeze({ idleMs: CONFIG_RANGES['browse.idleMs'][2], maxPinned: CONFIG_RANGES['browse.maxPinned'][2] }),
  transactions: Object.freeze({ idleMs: CONFIG_RANGES['transactions.idleMs'][2] }),
  results: Object.freeze({
    ttlMs: CONFIG_RANGES['results.ttlMs'][2], sourceIdleMs: CONFIG_RANGES['results.sourceIdleMs'][2],
    maxTotalMb: CONFIG_RANGES['results.maxTotalMb'][2],
  }),
  catalog: Object.freeze({ listCacheTtlMs: CONFIG_RANGES['catalog.listCacheTtlMs'][2] }),
  tasks: Object.freeze({
    maxConcurrent: CONFIG_RANGES['tasks.maxConcurrent'][2], queueMax: CONFIG_RANGES['tasks.queueMax'][2],
    queueWaitTimeoutMs: CONFIG_RANGES['tasks.queueWaitTimeoutMs'][2], logBytes: CONFIG_RANGES['tasks.logBytes'][2],
    artifactTtlMs: CONFIG_RANGES['tasks.artifactTtlMs'][2], artifactMaxMb: CONFIG_RANGES['tasks.artifactMaxMb'][2],
    artifactTotalMb: CONFIG_RANGES['tasks.artifactTotalMb'][2],
  }),
})

export const RuntimeConfigSchema = Schema.object({
  connections: Schema.object({ connectTimeoutMs: n('connections.connectTimeoutMs'), closeTimeoutMs: n('connections.closeTimeoutMs') }),
  query: Schema.object({
    statementTimeoutMs: n('query.statementTimeoutMs'), runTimeoutMs: n('query.runTimeoutMs'), cancelGraceMs: n('query.cancelGraceMs'),
    maxActiveRuns: n('query.maxActiveRuns'), maxQueuedRuns: n('query.maxQueuedRuns'), queueWaitTimeoutMs: n('query.queueWaitTimeoutMs'),
    maxSessionsPerConnection: n('query.maxSessionsPerConnection'), maxOpenSessions: n('query.maxOpenSessions'),
    eventLogEntries: n('query.eventLogEntries'), eventLogTtlMs: n('query.eventLogTtlMs'),
  }),
  browse: Schema.object({ idleMs: n('browse.idleMs'), maxPinned: n('browse.maxPinned') }),
  transactions: Schema.object({ idleMs: n('transactions.idleMs') }),
  results: Schema.object({ ttlMs: n('results.ttlMs'), sourceIdleMs: n('results.sourceIdleMs'), maxTotalMb: n('results.maxTotalMb') }),
  catalog: Schema.object({ listCacheTtlMs: n('catalog.listCacheTtlMs') }),
  tasks: Schema.object({
    maxConcurrent: n('tasks.maxConcurrent'), queueMax: n('tasks.queueMax'), queueWaitTimeoutMs: n('tasks.queueWaitTimeoutMs'),
    logBytes: n('tasks.logBytes'), artifactTtlMs: n('tasks.artifactTtlMs'), artifactMaxMb: n('tasks.artifactMaxMb'), artifactTotalMb: n('tasks.artifactTotalMb'),
  }),
})

export interface Config {
  readonly runtime: Volatile<RuntimeConfig>
}

export const Config: Schema<Config> = Schema.object({
  runtime: RuntimeConfigSchema.default(DEFAULT_RUNTIME_CONFIG).volatile(),
})

export function runtimeOf(config: Config | undefined): RuntimeConfig {
  const value = config?.runtime as unknown
  if (value !== null && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
    return (value as { get(): RuntimeConfig }).get()
  }
  return (value as RuntimeConfig | undefined) ?? DEFAULT_RUNTIME_CONFIG
}

export function runtimeLimitsView(config: RuntimeConfig = DEFAULT_RUNTIME_CONFIG): RuntimeLimitsView {
  const limits: Record<string, number> = {}
  const ranges: Record<string, { min: number; max: number; defaultValue: number }> = {}
  for (const [key, [min, max, defaultValue]] of Object.entries(CONFIG_RANGES)) {
    const [group, field] = key.split('.') as [keyof RuntimeConfig, string]
    const value = (config[group] as unknown as Record<string, number>)[field]
    limits[key] = value
    ranges[key] = { min, max, defaultValue }
  }
  return Object.freeze({ limits, ranges, source: 'config' as const })
}

const RANGE_LOOKUP: Readonly<Record<string, readonly [min: number, max: number, defaultValue: number]>> = CONFIG_RANGES

/** A limit patch that names an unknown key or leaves its declared range; the message is shown to the user. */
export class LimitPatchError extends Error {
  readonly key: string
  constructor(message: string, key: string) {
    super(message)
    this.name = 'LimitPatchError'
    this.key = key
  }
}

function limitAt(config: RuntimeConfig, key: string): number | undefined {
  const [group, field] = key.split('.') as [string, string]
  return (config[group as keyof RuntimeConfig] as unknown as Record<string, number> | undefined)?.[field]
}

/**
 * Applies a flat `group.field` → value patch onto a runtime config and returns the frozen result
 * (the same object when nothing changes). Unknown keys and values outside the declared range are
 * refused before anything is written.
 */
export function patchRuntimeLimits(config: RuntimeConfig, patch: Readonly<Record<string, number>>): RuntimeConfig {
  const groups = new Map<string, Record<string, number>>()
  for (const [group, fields] of Object.entries(config)) groups.set(group, { ...(fields as Record<string, number>) })
  let changed = false
  for (const [key, value] of Object.entries(patch)) {
    const range = RANGE_LOOKUP[key]
    if (range === undefined) throw new LimitPatchError(`Unknown runtime limit "${key}".`, key)
    if (!Number.isInteger(value)) throw new LimitPatchError(`Runtime limit "${key}" must be an integer, got ${value}.`, key)
    const [min, max] = range
    if (value < min || value > max) throw new LimitPatchError(`Runtime limit "${key}" must be between ${min} and ${max}, got ${value}.`, key)
    const [group, field] = key.split('.') as [string, string]
    const fields = groups.get(group)
    if (fields === undefined || !(field in fields)) throw new Error(`Runtime limit "${key}" is declared but missing from the runtime config.`)
    if (fields[field] === value) continue
    fields[field] = value
    changed = true
  }
  if (!changed) return config
  return Object.freeze(Object.fromEntries([...groups].map(([group, fields]) => [group, Object.freeze(fields)]))) as unknown as RuntimeConfig
}

/** The runtime config as the plain nested object a profile patch stores (no shared frozen objects). */
export function runtimeLimitsRecord(config: RuntimeConfig): Record<string, Record<string, number>> {
  return Object.fromEntries(Object.entries(config).map(([group, fields]) => [group, { ...(fields as Record<string, number>) }]))
}

/** True when every declared limit sits at its default. */
export function isDefaultRuntimeConfig(config: RuntimeConfig): boolean {
  return Object.entries(RANGE_LOOKUP).every(([key, range]) => limitAt(config, key) === range[2])
}

/**
 * The raw row config to persist for the next runtime limits: the current row config with `runtime`
 * replaced by the full next values. A runtime entirely at its defaults drops the override instead,
 * which makes the DSH config editor remove the row's config (and the row itself) from the profile patch.
 */
export function runtimeConfigRow(current: Record<string, unknown>, next: RuntimeConfig): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...current }
  if (isDefaultRuntimeConfig(next)) delete merged.runtime
  else merged.runtime = runtimeLimitsRecord(next)
  return merged
}
