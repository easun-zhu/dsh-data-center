import type { DriverError } from '@dsh-data-center/driver-sdk/wire'
import { DriverFault, asDriverError, isDriverError } from '@dsh-data-center/driver-sdk/runtime'

export { DriverFault, isDriverError }

interface OracleErrorShape {
  readonly errorNum?: number
  readonly num?: number
  readonly code?: string
  readonly message?: string
}

/** A driver-originated failure that already carries the SDK classification (`kind`, `driverCode`, `retryable`). */
export function fault(kind: DriverError['kind'], code: string, message: string, retryable = false): DriverFault {
  return new DriverFault(kind, message, { driverCode: code, retryable })
}

export function notFoundFault(code: string, message: string): DriverFault {
  return fault('not-found', code, message)
}

/** The structured "this feature / mode does not exist on this product" failure of an unavailable feature path. */
export function featureFault(featureId: string, code: string, message: string): DriverFault {
  return new DriverFault('unsupported', message, { driverCode: code, retryable: false, featureId })
}

export function oraNumber(error: unknown): number | undefined {
  const shape = (error ?? {}) as OracleErrorShape
  if (typeof shape.errorNum === 'number') return shape.errorNum
  if (typeof shape.num === 'number') return shape.num
  const match = /^(?:ORA|PLS|NJS)-(\d+)/i.exec(String(shape.code ?? shape.message ?? ''))
  return match === null ? undefined : Number(match[1])
}

const AUTH = new Set([1017, 28000, 28001, 28002, 28003])
const PERMISSION = new Set([942, 1031, 1039, 4043])
/** ORA-00904 invalid identifier, ORA-02289 sequence does not exist: the object is missing, the session is fine. */
const NOT_FOUND = new Set([904, 2289])
const CONSTRAINT = new Set([1, 2290, 2291, 2292, 2293, 2294, 1400, 12899, 1438, 22905])
const DISCONNECT = new Set([
  3113, 3114, 3135, 12170, 1012, 12541, 12150, 12154, 12505, 12514, 12521, 12528, 12543, 12560, 12564,
])
const TRANSIENT = new Set([54, 60, 4021, 8177, 1555, 30006])

function syntaxNumber(num: number): boolean {
  return num >= 900 && num <= 989 && num !== 942
}

/** Oracle error numbers → the small SDK error vocabulary. No SQL is retried. */
export function classifyOracleError(error: unknown): DriverError {
  const faultError = asDriverError(error)
  if (faultError !== undefined) return faultError
  const shape = (error ?? {}) as OracleErrorShape
  const message = typeof shape.message === 'string' && shape.message !== '' ? shape.message : String(error)
  const code = typeof shape.code === 'string' && shape.code !== '' ? shape.code : undefined
  const num = oraNumber(error)
  const driverCode = code ?? (num === undefined ? undefined : `ORA-${String(num).padStart(5, '0')}`)
  const make = (kind: DriverError['kind'], retryable = false): DriverError => ({
    kind, message, retryable, ...(driverCode === undefined ? {} : { driverCode }),
  })
  if (num !== undefined) {
    if (num === 1013) return make('cancelled')
    if (AUTH.has(num)) return make('auth')
    if (PERMISSION.has(num)) return make('permission')
    if (NOT_FOUND.has(num)) return make('not-found')
    if (CONSTRAINT.has(num)) return make('constraint')
    if (DISCONNECT.has(num)) return make('disconnect')
    if (TRANSIENT.has(num)) return make('transient', true)
    if (syntaxNumber(num)) return make('syntax')
  }
  if (/PLS-00201\b|must be declared/i.test(message)) return make('unsupported')
  if (/^NJS-5\d\d\b/.test(code ?? '') || /^NJS-5\d\d\b/.test(message)) return make('disconnect')
  if (/not connected|connection.*(?:closed|lost|reset)|end-of-file on communication channel/i.test(message)) return make('disconnect')
  // NJS-123: the connection's own call timeout expired (the Host asked for it through timeouts.statementMs).
  if ((code ?? '') !== '' && /^NJS-/i.test(code ?? '') && /timeout/i.test(message)) return make('timeout', true)
  return make('unknown')
}

export function isUnknownIdentifierError(error: unknown): boolean {
  if (isDriverError(error)) return error.kind === 'syntax'
  const num = oraNumber(error)
  if (num !== undefined) return num === 904 || num === 905 || num === 906 || num === 933 || num === 934 || num === 936
  return /ORA-00904|ORA-00905|ORA-00906|ORA-00933|ORA-00934|ORA-00936|PLS-00201/i.test(String((error as { message?: unknown })?.message ?? ''))
}

export function isUnknownStatementError(error: unknown): boolean {
  if (isUnknownIdentifierError(error)) return true
  const classified = classifyOracleError(error)
  return classified.kind === 'syntax' || classified.kind === 'unsupported'
}
