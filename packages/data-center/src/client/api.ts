/**
 * Small, presentation-neutral error helpers shared by the v2 client.
 * Every RPC failure is normalised to a `UiError` with a stable code and message.
 */
import { DatabaseClientError } from './generated-api.ts'

export interface UiError {
  readonly code: string
  readonly message: string
  readonly details?: unknown
}

export function toUiError(error: unknown): UiError {
  if (error instanceof DatabaseClientError) return { code: error.code, message: error.message, details: error.details }
  if (error !== null && typeof error === 'object') {
    const record = error as { code?: unknown; message?: unknown; details?: unknown }
    const code = typeof record.code === 'string' && record.code.length > 0 ? record.code : 'client/error'
    const message = typeof record.message === 'string' && record.message.length > 0 ? record.message : String(error)
    return { code, message, details: record.details }
  }
  return { code: 'client/error', message: String(error) }
}

/** `database/target-stale` and `target-stale` are the same code for display purposes. */
export function shortCode(error: UiError | undefined | null): string {
  if (error === undefined || error === null) return ''
  return error.code.startsWith('database/') ? error.code.slice('database/'.length) : error.code
}

export function isCode(error: UiError | undefined | null, code: string): boolean {
  return shortCode(error) === code
}

export function isTargetProblem(error: UiError | undefined | null): boolean {
  const code = shortCode(error)
  return code === 'target-stale' || code === 'connection-not-found'
}

export function errorLine(error: UiError): string {
  return `[${error.code}] ${error.message}`
}

export function validationError(message: string): UiError {
  return { code: 'client/validation', message }
}
