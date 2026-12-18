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

/** Every code the Domain may raise (design §11). The UI maps these to locale copy; never parse messages. */
export const ERROR_CODES = Object.freeze({
  connectionNotFound: 'database/connection-not-found',
  connectionNotBound: 'database/connection-not-bound',
  objectNotFound: 'database/object-not-found',
  invalidRequest: 'database/invalid-request',
  splitError: 'database/split-error',
  permissionDenied: 'database/permission-denied',
  connectionRefused: 'database/connection-refused',
  authFailed: 'database/auth-failed',
  tls: 'database/tls',
  timeout: 'database/timeout',
  driver: 'database/driver',
  cancelled: 'database/cancelled',
  policyDenied: 'database/policy-denied',
  writeNotAllowed: 'database/write-not-allowed',
  approvalRequired: 'database/approval-required',
  approvalStale: 'database/approval-stale',
  approvalPolicyNever: 'database/approval-policy-never',
  unsupported: 'database/unsupported',
  versionUnsupported: 'database/version-unsupported',
  resultExpired: 'database/result-expired',
  txNotFound: 'database/tx-not-found',
  txBusy: 'database/tx-busy',
  txNotOwner: 'database/tx-not-owner',
  txUncertain: 'database/tx-uncertain',
  tableNotEditable: 'database/table-not-editable',
  editKeyNull: 'database/edit-key-null',
  editStale: 'database/edit-stale',
  editConflict: 'database/edit-conflict',
  editRollbackFailed: 'database/edit-rollback-failed',
})

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES]

/** A dial failure annotated with the target the adapter actually tried, so the UI can show "127.0.0.1:5432 refused". */
export function atTarget(error: DomainError, target: { readonly host: string; readonly port: number; readonly user: string }): DomainError {
  return new DomainError(error.code, error.message, { ...error.details, host: target.host, port: target.port, user: target.user })
}
