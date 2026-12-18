/**
 * Driver-error translation for PostgreSQL. The code is stable; SQLSTATE, position and the server's
 * detail/hint go to details. `cancelled` is SQLSTATE 57014 (query_canceled), which is what
 * `pg_cancel_backend` produces (S5).
 */
import { DomainError } from '../../../shared/index.ts'

interface DriverErrorShape {
  code?: string
  message?: string
  errno?: number
  syscall?: string
  address?: string
  port?: number
  severity?: string
  position?: string
  detail?: string
  hint?: string
  routine?: string
  schema?: string
  table?: string
  column?: string
  datatype?: string
  constraint?: string
}

/** Abort sentinel used internally by the race; never escapes the adapter. */
export const ABORTED = Symbol('aborted')

export function mapDriverError(error: unknown): DomainError {
  const shape = (error ?? {}) as DriverErrorShape
  const code = shape.code ?? ''
  const message = shape.message ?? String(error)
  const details = {
    code: code || undefined,
    sqlState: isSqlState(code) ? code : undefined,
    message,
    position: shape.position,
    severity: shape.severity,
    detail: shape.detail,
    hint: shape.hint,
    schema: shape.schema,
    table: shape.table,
    column: shape.column,
    constraint: shape.constraint,
  }
  switch (true) {
    case code === '57014':
      return new DomainError('database/cancelled', 'The statement was cancelled.', details)
    case code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'ECONNRESET' || code === '57P03' || code.startsWith('08'):
      return new DomainError('database/connection-refused', 'The database refused the connection.', details)
    case code === 'ETIMEDOUT':
      return new DomainError('database/timeout', 'The database did not answer in time.', details)
    case code === '28P01' || code === '28000':
      return new DomainError('database/auth-failed', 'The database rejected the credentials.', details)
    // 3D000: the database named in the connection (or in a browse request) does not exist.
    case code === '3D000':
      return new DomainError('database/object-not-found', 'The database does not exist, or the account cannot see it.', details)
    // 42501: insufficient_privilege (connect to a database, read pg_stat_activity queries of others…).
    case code === '42501':
      return new DomainError('database/permission-denied', 'The account lacks a privilege this operation needs.', details)
    case /CERT|SSL|TLS/.test(code) || /self[- ]signed certificate|certificate/i.test(message):
      return new DomainError('database/tls', 'The TLS handshake failed.', details)
    default:
      return new DomainError('database/driver', message, details)
  }
}

/** Five digits or letters: a SQLSTATE, not a Node errno code. */
function isSqlState(code: string): boolean {
  return /^[0-9A-Z]{5}$/.test(code)
}
