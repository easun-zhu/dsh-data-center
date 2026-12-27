/**
 * Errors the `driver-jdbc` bundle throws: ordinary `Error`s carrying the RPC error code the core
 * registry is expected to surface (the registry wraps anything that is not its own `DomainError`
 * into `database/driver-load-failed`, so these codes are informational for its log lines).
 */
export type JdbcErrorCode = 'database/bad-request' | 'database/unsupported' | 'database/driver-load-failed' | 'database/not-found'

export interface JdbcError extends Error {
  code: JdbcErrorCode
  details?: Readonly<Record<string, unknown>>
}

export function jdbcError(code: JdbcErrorCode, message: string, details?: Readonly<Record<string, unknown>>): JdbcError {
  const error = new Error(message) as JdbcError
  error.name = 'JdbcError'
  error.code = code
  if (details !== undefined) error.details = details
  return error
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
