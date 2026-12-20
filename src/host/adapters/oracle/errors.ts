/**
 * Driver-error translation for Oracle. The ORA number is the stable code; the message goes to details.
 * Numbers are from the Oracle Database error reference; the 12xxx family is the listener's.
 * oracledb 6 hands the number as `errorNum` (and `code` 'ORA-00942'); older shapes put it in `num`.
 */
import { DomainError } from '../../../shared/index.ts'

interface DriverErrorShape {
  readonly message?: string
  readonly num?: number
  readonly errorNum?: number
  readonly code?: string
  readonly offset?: number
}

/** ORA numbers that mean "the listener refused, does not know the service, or is not there". */
const CONNECTION_REFUSED = new Set([12150, 12154, 12505, 12514, 12521, 12528, 12541, 12543, 12560, 12564])
/** ORA numbers for a bad, locked or expired account. */
const AUTH_FAILED = new Set([1017, 28000, 28001, 28002, 28003])

export function oraNumber(error: unknown): number | undefined {
  const shape = (error ?? {}) as DriverErrorShape
  if (typeof shape.errorNum === 'number') return shape.errorNum
  if (typeof shape.num === 'number') return shape.num
  const match = /^(?:ORA|NJS)-(\d+)/.exec(String(shape.code ?? ''))
  return match === null ? undefined : Number(match[1])
}

export function mapDriverError(error: unknown): DomainError {
  if (error instanceof DomainError) return error
  const shape = (error ?? {}) as DriverErrorShape
  const num = oraNumber(error)
  const message = shape.message ?? (error instanceof Error ? error.message : String(error))
  const code = typeof shape.code === 'string' && shape.code !== '' ? shape.code : num === undefined ? undefined : `ORA-${String(num).padStart(5, '0')}`
  const details = { code, num, message, offset: shape.offset }
  if (num === 1013) return new DomainError('database/cancelled', 'The statement was cancelled.', details)
  if (num === 12170) return new DomainError('database/timeout', 'The connection attempt timed out.', details)
  if (CONNECTION_REFUSED.has(num ?? 0)) return new DomainError('database/connection-refused', 'The database listener refused or did not answer.', details)
  // NJS-5xx: the driver could not reach the listener at all (NJS-503 "connection … could not be established").
  const driverCode = String(shape.code ?? '')
  if (driverCode === 'NJS-500') return new DomainError('database/timeout', 'The connection attempt timed out.', details)
  if (/^NJS-5\d\d$/.test(driverCode)) return new DomainError('database/connection-refused', 'The database listener refused or did not answer.', details)
  if (AUTH_FAILED.has(num ?? 0)) return new DomainError('database/auth-failed', 'The database rejected the credentials.', details)
  // ORA-00942 "table or view does not exist" is also what an invisible object answers: same as elsewhere.
  if (num === 942) return new DomainError('database/object-not-found', 'The object does not exist, or the account cannot see it.', details)
  // ORA-01031 insufficient privileges, and the dictionary views an unprivileged account may not read.
  if (num === 1031 || /insufficient privileges|no SELECT privilege/i.test(message)) return new DomainError('database/permission-denied', 'The account lacks a privilege this operation needs.', details)
  return new DomainError('database/driver', message, details)
}

/** Abort sentinel used internally by the race; never escapes the adapter. */
export const ABORTED = Symbol('aborted')
