/** Product-runtime profile consumed by the shared mysql2 session kernel. */
import type { DeclaredFeature, JsonObject } from '@dsh-data-center/driver-sdk/wire'

export interface MysqlServerCheck {
  /** One read-only probe; the first row is compared case-insensitively with `expected`. */
  readonly sql: string
  readonly column: string
  readonly expected: string
  readonly message: string
}

export interface MysqlProductProfile {
  readonly productId: string
  readonly label: string
  readonly description: string
  readonly defaultOptions: JsonObject
  /** MySQL gates EXPLAIN ANALYZE by version; products with their own version line probe it instead. */
  readonly analyzeGate:
    | { readonly kind: 'version'; readonly minimum: readonly [number, number, number] }
    | { readonly kind: 'probe' }
  /**
   * How the session bounds a statement from `timeouts.statementMs`: `max_execution_time` uses
   * milliseconds and covers top-level SELECTs; `ob_query_timeout` uses microseconds and is
   * best-effort. A refusal leaves the Host timer as the only bound.
   */
  readonly statementTimeout: 'max_execution_time' | 'ob_query_timeout' | 'none'
  readonly features: Readonly<Record<string, DeclaredFeature>>
  /** Validated after the connection opens and before any user SQL can run. */
  readonly serverCheck?: MysqlServerCheck
}
