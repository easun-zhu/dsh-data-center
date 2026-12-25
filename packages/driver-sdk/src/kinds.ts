/**
 * Value constants and plain interfaces that both halves of the SDK (and the browser Client through
 * `./cells`) need. This module imports nothing — in particular no zod — so it is safe to evaluate in
 * a browser bundle.
 */

/**
 * Error kinds, ordered from "who" (auth, permission) through "what" (syntax, constraint, data) to
 * "how it ended" (cancelled, timeout, disconnect, transient) and finally the SDK's own buckets.
 *
 * - `syntax`, `constraint`, `data` and `not-found` are statement-level failures: the session stays
 *   usable and the next statement may proceed. `data` is a value/conversion error (SQLSTATE 22*,
 *   `P0001`, ORA-01722 / 01476 / 018xx): the server rejected the value, not the connection.
 * - Only `disconnect` and `protocol` describe a session the core must destroy.
 * - `unknown` is reserved for client-library failures that carry no server code at all; a failure
 *   with a server code must never be classified `unknown`.
 */
export const DRIVER_ERROR_KINDS = ['auth', 'permission', 'syntax', 'constraint', 'data', 'cancelled', 'timeout', 'disconnect',
  'transient', 'unsupported', 'protocol', 'not-found', 'unknown'] as const
export type DriverErrorKind = (typeof DRIVER_ERROR_KINDS)[number]

/** Structured facts the server attached to a failure; every field is optional and product-specific in spelling. */
export interface DriverErrorDetails {
  /** Name of the violated constraint / index (PG `constraint`, MySQL duplicate key, ORA-00001 suffix). */
  readonly constraint?: string
  readonly table?: string
  readonly column?: string
  /** Server hint (PG `hint`), shown verbatim. */
  readonly hint?: string
  /** 1-based character position in the statement when the server reports one (PG `position`, ORA-00933 offset). */
  readonly position?: number
}

export interface DriverError {
  readonly kind: DriverErrorKind
  readonly driverCode?: string
  readonly sqlState?: string
  readonly message: string
  readonly retryable: boolean
  /** Set when the failure is "this feature is not available here"; lets core attach `{ featureId }` without parsing text. */
  readonly featureId?: string
  readonly details?: DriverErrorDetails
}

/**
 * Canonical decimal text accepted on the wire and from edit input. Exponents are bounded by their
 * textual width (not by allocating a value of that magnitude); calculations themselves stay
 * arbitrary-precision and allocation-free in `cells.ts`.
 */
export const DECIMAL_TEXT_PATTERN = /^-?(?:(?:\d+)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d{1,6})?$/
