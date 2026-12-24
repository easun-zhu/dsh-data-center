import type { DriverError } from '@dsh-data-center/driver-sdk/wire'
import type { ErrorCode } from '../shared/api.ts'

/** Stable error carrier. The browser only relies on `code`, `message` and structured `details`. */
export class DomainError extends Error {
  readonly code: ErrorCode
  readonly details: Readonly<Record<string, unknown>>
  constructor(code: ErrorCode, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message)
    this.name = 'DomainError'
    this.code = code
    this.details = details
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const DRIVER_KIND_TO_CODE: Readonly<Record<DriverError['kind'], ErrorCode>> = {
  auth: 'database/driver', permission: 'database/permission-denied', syntax: 'database/driver', constraint: 'database/driver',
  data: 'database/driver',
  cancelled: 'database/cancelled', timeout: 'database/timeout', disconnect: 'database/driver',
  transient: 'database/driver', unsupported: 'database/unsupported', protocol: 'database/driver', 'not-found': 'database/not-found', unknown: 'database/driver',
}

export function driverFailure(error: DriverError, context?: string): DomainError {
  const prefix = context === undefined ? '' : `${context}: `
  return new DomainError(DRIVER_KIND_TO_CODE[error.kind], `${prefix}${error.message}`, {
    kind: error.kind, driverCode: error.driverCode, sqlState: error.sqlState, retryable: error.retryable,
    // Design §12.1: an unsupported feature error carries { featureId, reason } so the UI can explain it.
    ...(error.featureId === undefined ? {} : { featureId: error.featureId, reason: 'unsupported' }),
    ...(error.details === undefined ? {} : { details: error.details }),
  })
}

export function isDomainError(error: unknown, code?: string): error is DomainError {
  return error instanceof DomainError && (code === undefined || error.code === code)
}

export function notFound(entity: string, id: string): DomainError {
  return new DomainError('database/not-found', `${entity} "${id}" was not found.`, { entity, id })
}
