/**
 * The error vocabulary shared by Host and Client. This module is deliberately free of zod so the
 * browser bundle can import it as a value (shared/api.ts and schemas.ts are types-only there).
 */
export const ERROR_CODES = [
  'database/bad-request', 'database/not-found', 'database/permission-denied', 'database/internal',
  'database/busy', 'database/timeout', 'database/cancelled', 'database/driver',
  'database/driver-unavailable', 'database/driver-api-incompatible', 'database/driver-manifest-invalid',
  'database/product-not-found', 'database/target-stale', 'database/connection-not-found',
  'database/credentials-api-incompatible', 'database/secret-missing', 'database/unsupported',
  'database/feature-unavailable', 'database/approval-required', 'database/approval-stale',
  'database/policy-denied', 'database/tx-busy', 'database/tx-lost', 'database/events-resync-required', 'database/edit-conflict',
  'database/result-source-closed', 'database/result-busy', 'database/result-not-found', 'database/run-not-found',
  'database/task-not-found', 'database/artifact-not-found', 'database/artifact-expired', 'database/artifact-quota',
  'database/invalid-connection', 'database/already-exists', 'database/shutdown',
  'database/row-key-required', 'database/row-key-invalid', 'database/revision-conflict',
  'database/config-rejected', 'database/driver-load-failed',
] as const

export type ErrorCode = (typeof ERROR_CODES)[number]

const KNOWN: ReadonlySet<string> = new Set(ERROR_CODES)

/** The Host only ever emits declared codes; the Client still tolerates an unknown code from a newer Host. */
export function isKnownErrorCode(code: unknown): code is ErrorCode {
  return typeof code === 'string' && KNOWN.has(code)
}
