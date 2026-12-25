/**
 * DriverError translation for PostgreSQL server errors (SQLSTATE) and Node socket / TLS failures.
 * The kind comes from the SDK's shared SQLSTATE table plus a small PostgreSQL overlay; the server's
 * `hint` / `column` / `constraint` / `table` / `position` fields ride along in `details`.
 * No DSH runtime import.
 */
import type { DriverError, DriverErrorDetails, DriverErrorKind } from '@dsh-data-center/driver-sdk/wire'
import { DriverFault, classifyBySqlState, isDriverError, retryableByKind } from '@dsh-data-center/driver-sdk/runtime'

/** Exact SQLSTATEs whose shared-table answer is too coarse for PostgreSQL. */
const PG_EXACT: Readonly<Record<string, DriverErrorKind>> = {
  '08P01': 'syntax',     // protocol_violation: a malformed message the server rejected; the connection survives
  '3D000': 'not-found',  // invalid_catalog_name: the database does not exist
  '3F000': 'not-found',  // invalid_schema_name
  '42703': 'not-found',  // undefined_column
  '25P03': 'disconnect', // idle_in_transaction_session_timeout: FATAL, the backend is gone
  '25P04': 'disconnect', // transaction_timeout (PG17+): FATAL, the backend is gone
  '57P04': 'disconnect', // database_dropped: the server ended the session
  '57P05': 'disconnect', // idle_session_timeout: the server ended the session
  '57P03': 'transient',  // cannot_connect_now: the server is starting up
  'P0002': 'not-found',  // no_data_found
  'P0003': 'data',       // too_many_rows
  'P0004': 'constraint', // assertion_failure
}

/** SQLSTATE classes the shared table leaves to its fallback. */
const PG_CLASSES: readonly (readonly [prefix: string, kind: DriverErrorKind])[] = [
  ['0B', 'data'],       // invalid_transaction_initiation
  ['2B', 'data'],       // invalid_transaction_termination
  ['HV', 'data'],       // FDW error
  ['HW', 'data'],       // external routine exception
  ['P0', 'data'],       // PL/pgSQL raise_exception
  ['XX', 'transient'],  // internal_error: the server itself failed; the session usually survives
]

const DISCONNECT_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
  'ENETDOWN', 'EHOSTDOWN', 'ERR_SOCKET_CLOSED', 'UND_ERR_SOCKET', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE',
])
const TLS_CODES: ReadonlySet<string> = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_TLS_HANDSHAKE_TIMEOUT', 'ERR_SSL_WRONG_VERSION_NUMBER',
])
const TLS_CODE_PREFIXES = /^(?:ERR_TLS|ERR_SSL|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_VERIFY)/
const TLS_MESSAGE = /SSL|TLS|handshake|certificate|self[- ]signed/i
const DISCONNECT_MESSAGE = /connection (?:terminated|error|ended)|not queryable|server closed the connection|socket/i

export function isSqlState(code: string): boolean { return /^[0-9A-Z]{5}$/.test(code) }

/** True when a failure means "TLS could not be established" (what `ssl: prefer` falls back from). */
export function isTlsFailure(error: unknown): boolean {
  const shape = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>
  const code = typeof shape.code === 'string' ? shape.code : ''
  if (TLS_CODES.has(code) || TLS_CODE_PREFIXES.test(code)) return true
  if (TLS_MESSAGE.test(String(shape.message ?? ''))) return true
  // A handshake the peer reset looks like a plain socket error until the message is read.
  return code === 'ECONNRESET' || code === 'EPIPE' || code === 'ERR_SOCKET_CLOSED' || code === 'ERR_STREAM_PREMATURE_CLOSE'
}

/** The structured facts a pg error object carries; absent fields stay absent. */
export function pgErrorDetails(shape: Record<string, unknown>): DriverErrorDetails | undefined {
  const details: Record<string, string | number> = {}
  const stringField = (key: keyof DriverErrorDetails): void => {
    const value = shape[key]
    if (typeof value === 'string' && value !== '') details[key] = value
  }
  stringField('hint')
  stringField('column')
  stringField('constraint')
  stringField('table')
  const position = typeof shape.position === 'string' ? Number(shape.position) : shape.position
  if (typeof position === 'number' && Number.isInteger(position) && position > 0) details.position = position
  return Object.keys(details).length === 0 ? undefined : (details as DriverErrorDetails)
}

/** A driver-raised failure: an `Error` that already is the plain `DriverError` (`isDriverError` is true for it). */
export function makeDriverError(
  kind: DriverError['kind'], message: string,
  extra: {
    readonly driverCode?: string; readonly sqlState?: string; readonly retryable?: boolean; readonly featureId?: string
    readonly details?: DriverErrorDetails; readonly cause?: unknown
  } = {},
): DriverFault {
  return new DriverFault(kind, message, extra)
}

export const cancelledError = (): DriverFault =>
  makeDriverError('cancelled', 'The statement was cancelled.', { driverCode: 'DC_CANCELLED', retryable: false })

/** `57014` is the user's cancel, but also the server enforcing statement_timeout / lock_timeout. */
function kindForCancelled(message: string): DriverErrorKind { return /statement timeout|lock timeout/i.test(message) ? 'timeout' : 'cancelled' }

/** The kind of a server SQLSTATE: shared exact table → PG exact → shared classes → PG classes → `data`. */
export function kindForSqlState(code: string, message = ''): DriverErrorKind {
  if (code === '57014') return kindForCancelled(message)
  const shared = classifyBySqlState(code, PG_EXACT, 'unknown' as DriverErrorKind)
  if (shared !== 'unknown') return shared
  const own = PG_CLASSES.find(([prefix]) => code.startsWith(prefix))
  // A SQLSTATE the tables do not know is still a statement the server rejected; the session is intact.
  return own?.[1] ?? 'data'
}

/**
 * The fault a driver path throws: an error that already is a `DriverError` passes through untouched
 * (a `DriverFault` keeps its class and stack); anything else becomes a `DriverFault` whose cause is
 * the native error.
 */
export function classifyFault(error: unknown): DriverError {
  if (isDriverError(error)) return error
  if (error === undefined || error === null) return new DriverFault('unknown', String(error), { retryable: retryableByKind('unknown') })
  const shape = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>
  const rawCode = typeof shape.code === 'string' ? shape.code : typeof shape.code === 'number' ? String(shape.code) : undefined
  const code = rawCode !== undefined && rawCode !== '' ? rawCode : undefined
  const message = typeof shape.message === 'string' && shape.message !== '' ? shape.message : String(error)
  const name = typeof shape.name === 'string' ? shape.name : ''
  const details = pgErrorDetails(shape)
  const fault = (kind: DriverErrorKind, extra: { readonly driverCode?: string; readonly sqlState?: string; readonly retryable?: boolean } = {}): DriverFault =>
    makeDriverError(kind, message, { ...extra, ...(details === undefined ? {} : { details }), cause: error })

  if (code !== undefined && isSqlState(code)) {
    return fault(kindForSqlState(code, message), { driverCode: code, sqlState: code })
  }
  if (code !== undefined) {
    if (code === 'ETIMEDOUT') return fault('timeout', { driverCode: code, retryable: true })
    if (DISCONNECT_CODES.has(code)) return fault('disconnect', { driverCode: code })
    if (TLS_CODES.has(code) || TLS_CODE_PREFIXES.test(code)) return fault('disconnect', { driverCode: code })
  }
  if (name === 'AbortError' || code === 'ABORT_ERR') return fault('cancelled', { driverCode: code ?? 'ABORT_ERR', retryable: false })
  if (name === 'TimeoutError' || /timeout exceeded|timed out|timeout/i.test(message)) return fault('timeout', { ...(code === undefined ? {} : { driverCode: code }), retryable: true })
  if (DISCONNECT_MESSAGE.test(message) || TLS_MESSAGE.test(message)) return fault('disconnect', { ...(code === undefined ? {} : { driverCode: code }) })
  return fault('unknown', { ...(code === undefined ? {} : { driverCode: code }), retryable: retryableByKind('unknown') })
}

/** `ProductRuntime.classifyError`: the plain wire shape (no `Error` prototype), as the SDK contract asks. */
export function classifyError(error: unknown): DriverError {
  const classified = classifyFault(error)
  return classified instanceof DriverFault ? classified.toDriverError() : classified
}
