/**
 * The one error carrier drivers raise themselves, plus the guards every classifier shares.
 * `ProductRuntime.classifyError` must turn any native library error into a plain `DriverError`; faults raised
 * through `DriverFault` already are one and are recognised by `isDriverError`.
 */
import { DRIVER_ERROR_KINDS, type DriverError, type DriverErrorKind } from './kinds.ts'

const KINDS: ReadonlySet<string> = new Set(DRIVER_ERROR_KINDS)

export function isDriverErrorKind(value: unknown): value is DriverErrorKind {
  return typeof value === 'string' && KINDS.has(value)
}

/**
 * Retry defaults are the same for every driver: only `transient` and `timeout` are worth another attempt.
 * A disconnect is never retried automatically (core must re-resolve the connection first).
 */
export function defaultRetryable(kind: DriverErrorKind): boolean {
  return kind === 'transient' || kind === 'timeout'
}

export interface DriverFaultOptions {
  readonly driverCode?: string
  readonly sqlState?: string
  /** Defaults to `defaultRetryable(kind)`. */
  readonly retryable?: boolean
  readonly featureId?: string
  readonly cause?: unknown
}

/** An error that already carries the SDK classification; `isDriverError` is true for it. */
export class DriverFault extends Error implements DriverError {
  readonly kind: DriverErrorKind
  readonly driverCode?: string
  readonly sqlState?: string
  readonly retryable: boolean
  readonly featureId?: string

  constructor(kind: DriverErrorKind, message: string, options: DriverFaultOptions = {}) {
    super(message)
    this.name = 'DriverFault'
    this.kind = kind
    if (options.driverCode !== undefined) this.driverCode = options.driverCode
    if (options.sqlState !== undefined) this.sqlState = options.sqlState
    this.retryable = options.retryable ?? defaultRetryable(kind)
    if (options.featureId !== undefined) this.featureId = options.featureId
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause
  }

  /** The plain wire shape, without the `Error` prototype or stack. */
  toDriverError(): DriverError {
    return {
      kind: this.kind, message: this.message, retryable: this.retryable,
      ...(this.driverCode === undefined ? {} : { driverCode: this.driverCode }),
      ...(this.sqlState === undefined ? {} : { sqlState: this.sqlState }),
      ...(this.featureId === undefined ? {} : { featureId: this.featureId }),
    }
  }
}

/**
 * Structural guard over `DRIVER_ERROR_KINDS`: our own `DriverFault`, or any object that already looks like a
 * `DriverError` (a known `kind` and a string `message`). Retryability is normalised when absent.
 */
export function isDriverError(value: unknown): value is DriverError {
  if (value instanceof DriverFault) return true
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { kind?: unknown; message?: unknown; retryable?: unknown }
  return isDriverErrorKind(candidate.kind) && typeof candidate.message === 'string'
}

/** The `DriverError` carried by `value`, or undefined when it is not one. */
export function asDriverError(value: unknown): DriverError | undefined {
  if (value instanceof DriverFault) return value.toDriverError()
  if (!isDriverError(value)) return undefined
  const source = value as DriverError
  return { ...source, retryable: typeof source.retryable === 'boolean' ? source.retryable : defaultRetryable(source.kind) }
}

/** The structured "this feature does not exist here" failure every unavailable feature path must raise. */
export function unsupportedFeature(featureId: string, message = `The feature "${featureId}" is not available on this target.`): DriverFault {
  return new DriverFault('unsupported', message, { driverCode: 'DC_FEATURE_UNSUPPORTED', featureId })
}

export function cancelledFault(message = 'The operation was cancelled.'): DriverFault {
  return new DriverFault('cancelled', message, { driverCode: 'DC_CANCELLED' })
}

export function timeoutFault(message: string): DriverFault {
  return new DriverFault('timeout', message, { driverCode: 'DC_TIMEOUT' })
}
