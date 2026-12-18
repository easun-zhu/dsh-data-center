/**
 * Stable domain error codes start with `database/` and are mapped to RemoteError
 * at the transport boundary. Driver text belongs in details, never in the code.
 */
export class DomainError extends Error {
  readonly code: string
  readonly details: Readonly<Record<string, unknown>>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'DomainError'
    this.code = code
    this.details = Object.freeze({ ...details })
  }
}
