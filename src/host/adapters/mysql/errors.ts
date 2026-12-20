/**
 * Driver-error translation for the MySQL family. The code is stable; the vendor text goes to details.
 * `cancelled` is the runner's own state: S5 showed a killed SLEEP() returns 1 and BENCHMARK() returns 0,
 * so an absent error never proves the statement ran to completion.
 */
import { DomainError } from '../../../shared/index.ts'

interface DriverErrorShape {
  code?: string
  errno?: number
  sqlState?: string
  sqlMessage?: string
  message?: string
}

export function mapDriverError(error: unknown): DomainError {
  const shape = (error ?? {}) as DriverErrorShape
  const code = shape.code ?? ''
  const message = shape.sqlMessage ?? shape.message ?? String(error)
  const details = { code: code || undefined, sqlState: shape.sqlState, errno: shape.errno, message }
  switch (true) {
    case code === 'ER_QUERY_INTERRUPTED' || code === 'ER_QUERY_TIMEOUT':
      return new DomainError('database/cancelled', 'The statement was interrupted.', details)
    case code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EHOSTUNREACH' || code === 'EPIPE':
      return new DomainError('database/connection-refused', 'The database refused the connection.', details)
    case code === 'ETIMEDOUT' || code === 'PROTOCOL_SEQUENCE_TIMEOUT':
      return new DomainError('database/timeout', 'The database did not answer in time.', details)
    // ER_ACCESS_DENIED_NO_PASSWORD_ERROR (1698): the account uses an auth plugin that refuses passwords
    // outright (auth_socket) — the classic sign of the wrong server instance or port (M0 UI round 2).
    case code === 'ER_ACCESS_DENIED_ERROR' || code === 'ER_DBACCESS_DENIED_ERROR' || code === 'ER_ACCESS_DENIED_NO_PASSWORD_ERROR':
      return new DomainError('database/auth-failed', 'The database rejected the credentials.', details)
    // ER_NO_SUCH_THREAD (1094): KILL named a session that is gone already (M3).
    case code === 'ER_NO_SUCH_THREAD':
      return new DomainError('database/object-not-found', 'The session no longer exists.', details)
    case /SSL|CERT|HANDSHAKE/.test(code):
      return new DomainError('database/tls', 'The TLS handshake failed.', details)
    default:
      return new DomainError('database/driver', message, details)
  }
}

/** Abort sentinel used internally by the race; never escapes the adapter. */
export const ABORTED = Symbol('aborted')
