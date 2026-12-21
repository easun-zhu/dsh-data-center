/**
 * Driver-error translation for SQLite. The runner reports SQLite's numeric result code (`errcode`, the
 * extended code) with the server text; the Domain only keeps a stable code.
 */
import { DomainError } from '../../../shared/index.ts'
import { SqliteRunnerError } from './process.ts'

interface FailureShape {
  readonly errcode?: number
  readonly code?: string
  readonly message?: string
}

/** SQLite's primary result codes (sqlite3.h): the extended code keeps them in the low byte. */
const SQLITE_ERROR = 1, SQLITE_BUSY = 5, SQLITE_READONLY = 8, SQLITE_CORRUPT = 11, SQLITE_CANTOPEN = 14, SQLITE_NOTFOUND = 12

export function mapDriverError(error: unknown, target?: { readonly path: string }): DomainError {
  if (error instanceof DomainError) return error
  const shape = (error ?? {}) as FailureShape
  const message = shape.message ?? (error instanceof Error ? error.message : String(error))
  const primary = typeof shape.errcode === 'number' ? shape.errcode & 0xff : undefined
  const details = { code: shape.code, errcode: shape.errcode, message, ...(target === undefined ? {} : { path: target.path }) }
  switch (primary) {
    // A kept statement that is gone (closed, exhausted, or lost with a replaced runner) — 续取 is over for that result.
    case undefined:
      return shape.code === 'DC_CURSOR_CLOSED'
        ? new DomainError('database/result-source-closed', 'The result\'s source is closed; run the query again to fetch more rows.', details)
        : new DomainError('database/driver', message, details)
    case SQLITE_CANTOPEN:
      return new DomainError('database/connection-refused', 'The SQLite database file could not be opened.', details)
    case SQLITE_READONLY:
      return new DomainError('database/permission-denied', 'The database was opened read-only; writes are refused.', details)
    case SQLITE_BUSY:
      return new DomainError('database/timeout', 'The database file is locked by another connection.', details)
    case SQLITE_NOTFOUND:
      return new DomainError('database/object-not-found', 'The object was not found.', details)
    case SQLITE_CORRUPT:
      return new DomainError('database/driver', 'The database file is corrupt.', details)
    case SQLITE_ERROR:
    default:
      return new DomainError('database/driver', message, details)
  }
}

/** `error` as thrown by the runner client, mapped; other errors pass through. */
export function mapRunnerError(error: unknown, target?: { readonly path: string }): DomainError {
  if (error instanceof DomainError) return error
  if (error instanceof SqliteRunnerError) return mapDriverError(error, target)
  return mapDriverError(error, target)
}

/** Abort sentinel used internally by the race; never escapes the adapter. */
export const ABORTED = Symbol('aborted')
