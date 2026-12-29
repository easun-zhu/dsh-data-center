/**
 * Errors of the `driver-jdbc` bundle. Two layers:
 *
 * - `DriverFault` constructors for the session's own failures (closed session, protocol, unsupported);
 * - `classifyJdbcError`, the runtime's `classifyError`: a bridge reply (`SidecarReplyError` carrying
 *   `{ className, sqlState, vendorCode, message }`) is classified by exception class name, SQLSTATE
 *   (the SDK's shared table) and the preset's vendor-code table (design §6.4). A bridge transport
 *   failure is a `disconnect` / `timeout` of the JVM, never a statement failure.
 *
 * Errors thrown towards the core registry carry an RPC error code (`JdbcError`); the registry maps
 * anything that is not its own `DomainError` onto `database/driver-load-failed`.
 */
import { asDriverError, classifyBySqlState, DriverFault, SidecarReplyError, type DriverError, type DriverErrorKind } from '@dsh-data-center/driver-sdk/runtime'
import type { DriverErrorDetails } from '@dsh-data-center/driver-sdk/wire'
import type { JdbcPresetId } from './presets.ts'
import type { BridgeError } from './protocol.ts'
import { nativeErrorRefinement } from './native-errors.ts'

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

// ---- the session's own failures ------------------------------------------------------------------------

export function cancellationError(reason: string): DriverFault {
  return new DriverFault('cancelled', `The JDBC statement was cancelled (${reason}).`, { driverCode: 'DC_CANCELLED' })
}

export function timeoutError(message = 'The JDBC statement timed out.'): DriverFault {
  return new DriverFault('timeout', message, { driverCode: 'DC_TIMEOUT' })
}

export function sessionClosedError(message = 'The JDBC session is closed.'): DriverFault {
  return new DriverFault('unsupported', message, { driverCode: 'DC_SESSION_CLOSED', retryable: false })
}

export function disconnectedError(message: string, driverCode = 'DC_SIDECAR_EXIT'): DriverFault {
  return new DriverFault('disconnect', message, { driverCode })
}

export function noCursorError(): DriverFault {
  return new DriverFault('unsupported', 'The statement has no open cursor.', { driverCode: 'DC_NO_ACTIVE_CURSOR', retryable: false })
}

export function protocolError(message: string): DriverFault {
  return new DriverFault('protocol', message, { driverCode: 'DC_PROTOCOL', retryable: false })
}

export function unsupportedError(message: string, driverCode = 'DC_UNSUPPORTED'): DriverFault {
  return new DriverFault('unsupported', message, { driverCode, retryable: false })
}

export function dataError(message: string, driverCode = 'DC_JDBC_DATA'): DriverFault {
  return new DriverFault('data', message, { driverCode, retryable: false })
}

export function objectNotFoundError(name: string): DriverFault {
  return new DriverFault('not-found', `Object "${name}" was not found.`, { driverCode: 'DC_OBJECT_NOT_FOUND', retryable: false, details: { table: name } })
}

export function unsupportedTransactionOption(message: string, driverCode: 'DC_TX_READ_ONLY' | 'DC_TX_ISOLATION'): DriverFault {
  return new DriverFault('unsupported', message, { driverCode, retryable: false })
}

// ---- classification of bridge failures ------------------------------------------------------------------

interface ReplyShape {
  readonly className?: string
  readonly sqlState?: string | null
  readonly vendorCode?: number
  readonly message?: string
}

// SQLTransactionRollbackException is a serialization/deadlock class, not a timeout: let the
// product's own vendor/SQLSTATE table classify it (MySQL 1213, Oracle ORA-00060, PG 40001/40P01).
const TIMEOUT_CLASSES = new Set(['SQLTimeoutException', 'MySQLTimeoutException'])
/** SQLSTATEs beyond the shared table that every non-PostgreSQL server agrees on (H2, MySQL, SQLite-JDBC, …). */
const JDBC_SQLSTATE: Readonly<Record<string, DriverErrorKind>> = {
  '42S02': 'not-found', // base table or view not found
  '42S03': 'not-found', // index not found
  '42S22': 'not-found', // column not found
  '42S21': 'not-found', // column already exists (an ALTER that names a missing shape)
  '23000': 'constraint', // integrity constraint violation (generic spelling)
  '23505': 'constraint',
  '23503': 'constraint',
  '08000': 'disconnect', '08003': 'disconnect', '08006': 'disconnect', '08001': 'disconnect', '08S01': 'disconnect',
  '40001': 'transient', 'HYT00': 'timeout', 'HYT01': 'timeout', '70100': 'cancelled',
}
const CLASS_KINDS: Readonly<Record<string, DriverErrorKind>> = {
  cancelled: 'cancelled',
  SQLSyntaxErrorException: 'syntax',
  SQLDataException: 'data',
  SQLIntegrityConstraintViolationException: 'constraint',
  SQLInvalidAuthorizationSpecException: 'auth',
  SQLPermissionErrorException: 'permission',
  SQLFeatureNotSupportedException: 'unsupported',
  SQLNonTransientConnectionException: 'disconnect',
  SQLTransientConnectionException: 'transient',
  SQLRecoverableException: 'disconnect',
  SQLTransactionRollbackException: 'transient',
  SQLTransientException: 'transient',
  noDriver: 'unsupported',
  noSession: 'disconnect',
  protocol: 'protocol',
  budget: 'data',
  data: 'data',
}

/** MySQL Connector/J errno → kind; SQLSTATE alone leaves `ER_DUP_ENTRY` (1062) at class 23 (constraint) but loses not-found. */
const MYSQL_ERRNO: Readonly<Record<number, DriverErrorKind>> = {
  1044: 'permission', 1045: 'auth', 1049: 'not-found', 1054: 'not-found', 1062: 'constraint', 1064: 'syntax', 1086: 'syntax',
  1142: 'permission', 1146: 'not-found', 1213: 'transient', 1205: 'timeout', 1040: 'transient', 1053: 'disconnect', 1317: 'cancelled',
}

/** Oracle ORA numbers the SQLSTATE cannot tell apart (ojdbc reports SQLSTATE 23000 for integrity, 42000 for most others). */
const ORACLE_CODES: Readonly<Record<number, DriverErrorKind>> = {
  1: 'constraint', 1400: 'constraint', 2291: 'constraint', 2292: 'constraint', 904: 'not-found', 942: 'not-found', 918: 'not-found',
  1013: 'cancelled', 1017: 'auth', 1045: 'permission', 1031: 'permission', 12203: 'disconnect', 12505: 'disconnect', 17002: 'disconnect',
  12541: 'disconnect', 28000: 'auth', 60: 'transient', 8177: 'transient',
}

function replyOf(error: unknown): ReplyShape | undefined {
  if (!(error instanceof SidecarReplyError)) return undefined
  const reply = error.reply as ReplyShape
  return { className: reply.className, sqlState: reply.sqlState, vendorCode: reply.vendorCode, message: error.message }
}

function detailsOf(message: string, preset: JdbcPresetId): DriverErrorDetails | undefined {
  const details: { position?: number; constraint?: string; table?: string; column?: string } = {}
  const position = /(?:at character|at position|position)\s+(\d+)/i.exec(message)
  if (position !== null) details.position = Number(position[1])
  const oracleLike = preset === 'oracle' || preset === 'oceanbase-oracle'
  const constraint = preset === 'postgresql' ? /constraint "([^"]+)"/.exec(message) : oracleLike ? /\(ORA-\d+\)/.exec(message) && /\((\w+\.[\w#$]+)\)/.exec(message) : /for key '([^']+)'/i.exec(message) ?? /on constraint '([^']+)'/i.exec(message)
  if (constraint !== null && constraint[1] !== undefined) details.constraint = constraint[1]
  const table = /(?:relation|table|view|sequence) "([^"]+)"/i.exec(message) ?? /Table '([^']+)' doesn't exist/i.exec(message) ?? /(?:table|view) ([\w.]+) (?:does not exist|not found)/i.exec(message)
  if (table !== null && table[1] !== undefined) details.table = table[1].split('.').pop()
  const column = /column "([^"]+)"/i.exec(message) ?? /Unknown column '([^']+)'/i.exec(message) ?? /invalid identifier\b.*?\b([\w#$]+)\b/i.exec(message)
  if (column !== null && column[1] !== undefined) details.column = column[1].split('.').pop()
  return Object.keys(details).length === 0 ? undefined : details
}

function result(kind: DriverErrorKind, message: string, driverCode: string | undefined, sqlState: string | undefined, details: DriverErrorDetails | undefined): DriverError {
  return {
    kind, message, retryable: kind === 'transient' || kind === 'timeout',
    ...(driverCode === undefined ? {} : { driverCode }), ...(sqlState === undefined ? {} : { sqlState }), ...(details === undefined ? {} : { details }),
  }
}

/**
 * A bridge reply → the SDK's error kinds: cancelled / timeout by exception class (and ORA-01013),
 * then the shared SQLSTATE table, then the preset's vendor-code table, then the class family, else
 * `unknown`. A transport failure (the JVM exited, a frame did not arrive) is a disconnect / timeout.
 */
export function classifyJdbcError(error: unknown, preset: JdbcPresetId = 'generic'): DriverError {
  const classified = asDriverError(error)
  if (classified !== undefined) return classified
  const reply = replyOf(error)
  if (reply !== undefined) {
    const className = reply.className ?? ''
    const message = reply.message ?? 'The JDBC bridge reported a failure.'
    if (className === 'cancelled') return result('cancelled', message, 'cancelled', undefined, undefined)
    const vendorCode = typeof reply.vendorCode === 'number' && reply.vendorCode !== 0 ? reply.vendorCode : undefined
    const oracleLike = preset === 'oracle' || preset === 'oceanbase-oracle'
    const mysqlLike = preset === 'mysql' || preset === 'oceanbase-mysql'
    if (TIMEOUT_CLASSES.has(className) || (oracleLike && vendorCode === 1013)) return result('timeout', message, className, reply.sqlState ?? undefined, undefined)
    const sqlState = typeof reply.sqlState === 'string' && reply.sqlState !== '' ? reply.sqlState : undefined
    // A preset that reuses a native pack reads its reply through that pack's own tables first.
    const native = nativeErrorRefinement(preset, { sqlState: reply.sqlState, vendorCode: vendorCode, message })
    if (native.kind !== undefined && native.kind !== 'unknown') return result(native.kind, message, vendorCode === undefined ? className : `${className}:${vendorCode}`, sqlState, native.details ?? detailsOf(message, preset))
    // MySQL and Oracle spell most failures with a handful of SQLSTATEs; their own numbers are the finer fact and win.
    const vendorTable = mysqlLike ? MYSQL_ERRNO : oracleLike ? ORACLE_CODES : undefined
    const byVendor = vendorCode !== undefined && vendorTable !== undefined ? vendorTable[vendorCode] : undefined
    if (byVendor !== undefined) return result(byVendor, message, String(vendorCode), sqlState, detailsOf(message, preset))
    const byState = classifyBySqlState(sqlState, JDBC_SQLSTATE, 'unknown')
    if (byState !== 'unknown') return result(byState, message, vendorCode === undefined ? className : `${className}:${vendorCode}`, sqlState, detailsOf(message, preset))
    const byClass = CLASS_KINDS[className.replace(/^jdbc\./, '')] ?? (className.startsWith('SQL') && className.endsWith('Exception') ? 'unknown' : CLASS_KINDS[className])
    return result(byClass ?? 'unknown', message, vendorCode === undefined ? className : `${className}:${vendorCode}`, sqlState, detailsOf(message, preset))
  }
  const code = typeof error === 'object' && error !== null ? (error as { driverCode?: unknown }).driverCode : undefined
  const message = errorMessage(error)
  if (code === 'DC_SIDECAR_TIMEOUT' || code === 'DC_TIMEOUT') return result('timeout', message, 'DC_SIDECAR_TIMEOUT', undefined, undefined)
  if (code === 'DC_JDBC_JAVA_MISSING' || code === 'DC_JDBC_BRIDGE_MISSING' || code === 'DC_JDBC_BRIDGE_VERSION' || code === 'DC_JDBC_BRIDGE_DRIVER') return result('unsupported', message, String(code), undefined, undefined)
  if (code === 'DC_CANCELLED' || (error instanceof Error && error.name === 'AbortError')) return result('cancelled', message, 'DC_CANCELLED', undefined, undefined)
  if (code === 'DC_NO_ACTIVE_CURSOR' || code === 'DC_SESSION_CLOSED' || code === 'DC_PROTOCOL') return result('unsupported', message, String(code), undefined, undefined)
  return result('disconnect', message, typeof code === 'string' ? code : 'DC_SIDECAR_EXIT', undefined, undefined)
}

/** The error payload of a bridge failure, for callers that need the raw facts (the connect stage). */
export function bridgeErrorOf(error: unknown): BridgeError | undefined {
  if (!(error instanceof SidecarReplyError)) return undefined
  return error.reply as unknown as BridgeError
}
