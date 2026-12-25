/**
 * Small, presentation-neutral error helpers shared by the v2 client.
 * Every RPC failure is normalised to a `UiError` with a stable code and message.
 */
import type { DriverErrorKind } from '@dsh-data-center/driver-sdk/wire'
import { DatabaseClientError } from './generated-api.ts'

export interface UiError {
  readonly code: string
  readonly message: string
  /** Driver classification of a run / edit failure (`constraint`, `data`, …); see `error-facts.ts`. */
  readonly details?: unknown
  readonly kind?: DriverErrorKind
  readonly driverCode?: string
  readonly sqlState?: string
  /** Host trace id of the failed invocation, when the error crossed the Remote boundary. */
  readonly traceId?: string
}

function traceIdOf(details: unknown): string | undefined {
  if (details === null || typeof details !== 'object') return undefined
  const traceId = (details as { traceId?: unknown }).traceId
  return typeof traceId === 'string' && traceId.length > 0 ? traceId : undefined
}

export function toUiError(error: unknown): UiError {
  if (error instanceof DatabaseClientError) return withTrace({ code: error.code, message: error.message, details: error.details })
  if (error !== null && typeof error === 'object') {
    const record = error as { code?: unknown; message?: unknown; details?: unknown }
    const code = typeof record.code === 'string' && record.code.length > 0 ? record.code : 'client/error'
    const message = typeof record.message === 'string' && record.message.length > 0 ? record.message : String(error)
    return withTrace({ code, message, details: record.details })
  }
  return { code: 'client/error', message: String(error) }
}

function withTrace(error: UiError): UiError {
  const traceId = traceIdOf(error.details)
  return traceId === undefined ? error : { ...error, traceId }
}

/** `database/target-stale` and `target-stale` are the same code for display purposes. */
export function shortCode(error: UiError | undefined | null): string {
  if (error === undefined || error === null) return ''
  return error.code.startsWith('database/') ? error.code.slice('database/'.length) : error.code
}
