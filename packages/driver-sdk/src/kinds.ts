/**
 * Value constants and plain interfaces that both halves of the SDK (and the browser Client through
 * `./cells`) need. This module imports nothing — in particular no zod — so it is safe to evaluate in
 * a browser bundle.
 */

/**
 * `not-found` is an ordinary data error (missing table/column/sequence): the session stays usable.
 * Only `disconnect` and `protocol` describe a session the core must destroy; drivers must classify
 * exhaustively so `unknown` stays rare.
 */
export const DRIVER_ERROR_KINDS = ['auth', 'permission', 'syntax', 'constraint', 'cancelled', 'timeout', 'disconnect',
  'transient', 'unsupported', 'protocol', 'not-found', 'unknown'] as const
export type DriverErrorKind = (typeof DRIVER_ERROR_KINDS)[number]

export interface DriverError {
  readonly kind: DriverErrorKind
  readonly driverCode?: string
  readonly sqlState?: string
  readonly message: string
  readonly retryable: boolean
  /** Set when the failure is "this feature is not available here"; lets core attach `{ featureId }` without parsing text. */
  readonly featureId?: string
}
