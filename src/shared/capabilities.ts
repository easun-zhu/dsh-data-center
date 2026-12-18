/**
 * Capabilities (design §7, D13): the UI and the tools only ever trust `EffectiveCapabilities`,
 * the facts probed on a live connection. Static capabilities are a coding-time constraint only.
 */
import type { StringEscapes } from './categories.ts'
import type { Engine, Flavor } from './contracts.ts'

export interface ProductRef {
  readonly key: string
  readonly engine: Engine
  readonly flavor: Flavor
  readonly displayName: string
  readonly minimumVersion: string
}

/** What an engine can do in theory. Used only to constrain code paths; never shown to users as fact. */
export interface StaticCapabilities {
  readonly objects: boolean
  readonly sessions: boolean
  readonly planner: 'none' | 'estimated' | 'actual'
  readonly transactions: boolean
  readonly routines: boolean
}

/** What this connection can do right now. */
export interface EffectiveCapabilities {
  readonly product: ProductRef
  readonly version: string
  /** Below the floor, or a product/flavor outside the target set: version-sensitive features are off. */
  readonly supported: boolean
  readonly stringEscapes: StringEscapes
  readonly readOnly: boolean
  /** EXPLAIN ANALYZE (MySQL ≥ 8.0.18; PostgreSQL always). */
  readonly explainAnalyze: boolean
  readonly planner: 'none' | 'estimated' | 'actual'
  readonly sessions: boolean
}
