/**
 * The one error carrier drivers raise themselves, plus the guards every classifier shares.
 * `ProductRuntime.classifyError` must turn any native library error into a plain `DriverError`; faults raised
 * through `DriverFault` already are one and are recognised by `isDriverError`.
 */
import { DRIVER_ERROR_KINDS, type DriverError, type DriverErrorDetails, type DriverErrorKind } from './kinds.ts'

const KINDS: ReadonlySet<string> = new Set(DRIVER_ERROR_KINDS)

export function isDriverErrorKind(value: unknown): value is DriverErrorKind {
  return typeof value === 'string' && KINDS.has(value)
}

/**
 * Retry defaults are the same for every driver: only `transient` and `timeout` are worth another attempt.
 * A disconnect is never retried automatically (core must re-resolve the connection first).
 */
export function retryableByKind(kind: DriverErrorKind): boolean {
  return kind === 'transient' || kind === 'timeout'
}

/** @deprecated since SDK v3 additions; use `retryableByKind`. Removed with the apiVersion 3 switch. */
export const defaultRetryable = retryableByKind

/* -------------------------------------------------------------------------- */
/* Shared SQLSTATE classification                                             */
/* -------------------------------------------------------------------------- */

/** Two/three-character SQLSTATE class prefixes every SQL product agrees on, in match order. */
const SQLSTATE_CLASSES: readonly (readonly [prefix: string, kind: DriverErrorKind])[] = [
  ['02', 'not-found'],     // no data: missing object
  ['08', 'disconnect'],    // connection exception
  ['0A', 'unsupported'],   // feature not supported
  ['20', 'data'],          // invalid transaction state / still active (non-PG spelling)
  ['21', 'data'],          // cardinality violation
  ['22', 'data'],          // data exception: conversion, range, division by zero
  ['23', 'constraint'],    // integrity constraint violation
  ['24', 'data'],          // invalid cursor state
  ['25', 'data'],          // invalid transaction state (25P02 in_failed_sql_transaction included)
  ['26', 'data'],          // invalid SQL statement name
  ['28', 'auth'],          // invalid authorization specification / invalid password
  ['2D', 'data'],          // invalid transaction termination
  ['34', 'data'],          // invalid cursor name
  ['38', 'data'],          // external routine exception
  ['39', 'data'],          // external routine invocation
  ['3B', 'data'],          // savepoint exception
  ['40', 'transient'],     // transaction rollback: serialization failure, deadlock
  ['42', 'syntax'],        // syntax / access rule (undefined names are refined below)
  ['44', 'data'],          // with check option violation
  ['53', 'transient'],     // insufficient resources
  ['54', 'transient'],     // program limit exceeded (too complex, too many ...)
  ['55', 'transient'],     // object not in prerequisite state (in use, lock not available)
  ['57', 'transient'],     // operator intervention (57014 refined to cancelled below)
  ['58', 'transient'],     // system error
  ['XX', 'unknown'],       // internal error: the server itself failed
]

/** Exact SQLSTATEs whose class default is too coarse. Longest match wins over the class prefixes. */
const SQLSTATE_EXACT: Readonly<Record<string, DriverErrorKind>> = {
  '25001': 'permission',   // active SQL transaction (SET SESSION AUTHORIZATION inside a transaction)
  '25006': 'permission',   // read-only SQL transaction
  '42501': 'permission',   // insufficient privilege
  '42P01': 'not-found',    // undefined table
  '42P02': 'not-found',    // undefined column
  '42704': 'not-found',    // undefined object (type)
  '42883': 'not-found',    // undefined function
  '42804': 'data',         // datatype mismatch (cannot change kind of expression)
  '57P01': 'disconnect',   // admin_shutdown
  '57P02': 'disconnect',   // crash_shutdown
  '57014': 'cancelled',    // query_canceled
  'P0001': 'data',         // raise_exception
}

/**
 * The shared SQLSTATE rule every product classifier applies before its own code table; `overrides`
 * wins for an exact SQLSTATE, then the exact table, then the class prefix. Returns `fallback` when
 * the state is missing or unknown. Drivers pass a `driverCode`-keyed table of their own on top.
 */
export function classifyBySqlState(
  sqlState: string | undefined,
  overrides?: Readonly<Record<string, DriverErrorKind>>,
  fallback: DriverErrorKind = 'unknown',
): DriverErrorKind {
  if (typeof sqlState !== 'string' || sqlState.length < 2) return fallback
  const state = sqlState.toUpperCase()
  const override = overrides?.[state]
  if (override !== undefined) return override
  const exact = SQLSTATE_EXACT[state]
  if (exact !== undefined) return exact
  for (const [prefix, kind] of SQLSTATE_CLASSES) if (state.startsWith(prefix)) return kind
  return fallback
}

/**
 * True when a native error carries a server-side code (SQLSTATE, vendor number, errno, errcode,
 * errorNum). The contract suite refuses `unknown` for such errors: a coded failure always has a class.
 */
export function hasServerCode(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as Record<string, unknown>
  for (const key of ['code', 'errno', 'errcode', 'sqlState', 'sql_state', 'errorNum', 'error_num', 'errorNumber', 'number']) {
    const value = candidate[key]
    if (typeof value === 'number') return true
    if (typeof value === 'string' && value.trim() !== '') return true
  }
  return false
}

export interface DriverFaultOptions {
  readonly driverCode?: string
  readonly sqlState?: string
  /** Defaults to `retryableByKind(kind)`. */
  readonly retryable?: boolean
  readonly featureId?: string
  readonly details?: DriverErrorDetails
  readonly cause?: unknown
}

/** An error that already carries the SDK classification; `isDriverError` is true for it. */
export class DriverFault extends Error implements DriverError {
  readonly kind: DriverErrorKind
  readonly driverCode?: string
  readonly sqlState?: string
  readonly retryable: boolean
  readonly featureId?: string
  readonly details?: DriverErrorDetails

  constructor(kind: DriverErrorKind, message: string, options: DriverFaultOptions = {}) {
    super(message)
    this.name = 'DriverFault'
    this.kind = kind
    if (options.driverCode !== undefined) this.driverCode = options.driverCode
    if (options.sqlState !== undefined) this.sqlState = options.sqlState
    this.retryable = options.retryable ?? retryableByKind(kind)
    if (options.featureId !== undefined) this.featureId = options.featureId
    if (options.details !== undefined) this.details = options.details
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause
  }

  /** The plain wire shape, without the `Error` prototype or stack. */
  toDriverError(): DriverError {
    return {
      kind: this.kind, message: this.message, retryable: this.retryable,
      ...(this.driverCode === undefined ? {} : { driverCode: this.driverCode }),
      ...(this.sqlState === undefined ? {} : { sqlState: this.sqlState }),
      ...(this.featureId === undefined ? {} : { featureId: this.featureId }),
      ...(this.details === undefined ? {} : { details: this.details }),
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
  return { ...source, retryable: typeof source.retryable === 'boolean' ? source.retryable : retryableByKind(source.kind) }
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
