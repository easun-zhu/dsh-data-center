/** mysql2 / Node network error classification for the MySQL DriverPack. */
import type { DriverError } from '@dsh-data-center/driver-sdk/wire'

export type DriverErrorKind = DriverError['kind']

const KINDS: ReadonlySet<string> = new Set(['auth', 'permission', 'syntax', 'constraint', 'cancelled', 'timeout', 'disconnect', 'transient', 'unsupported', 'protocol', 'unknown'])
const RETRYABLE: ReadonlySet<DriverErrorKind> = new Set(['timeout', 'transient', 'disconnect'])

/** An error we raise ourselves with an explicit driver classification. */
export class DriverFault extends Error {
  readonly kind: DriverErrorKind
  readonly driverCode?: string
  readonly sqlState?: string
  readonly retryable: boolean

  constructor(kind: DriverErrorKind, message: string, driverCode?: string, sqlState?: string, retryable?: boolean) {
    super(message)
    this.name = 'DriverFault'
    this.kind = kind
    this.driverCode = driverCode
    this.sqlState = sqlState
    this.retryable = retryable ?? RETRYABLE.has(kind)
  }
}

export function isDriverFault(error: unknown): error is DriverFault {
  return error instanceof DriverFault || (error instanceof Error && (error as { name?: string }).name === 'DriverFault' && KINDS.has((error as { kind?: string }).kind ?? ''))
}

export function cancelledFault(message = 'The MySQL statement was cancelled.'): DriverFault {
  return new DriverFault('cancelled', message, 'ER_QUERY_INTERRUPTED')
}

export interface MysqlErrorShape {
  readonly code?: unknown
  readonly errno?: unknown
  readonly sqlState?: unknown
  readonly sqlMessage?: unknown
  readonly message?: unknown
}

export function errorCode(error: unknown): string | undefined {
  const candidate = (error as MysqlErrorShape | null)?.code
  return typeof candidate === 'string' && candidate !== '' ? candidate : undefined
}

export function errorMessage(error: unknown): string {
  const shape = (error ?? {}) as MysqlErrorShape
  if (typeof shape.sqlMessage === 'string' && shape.sqlMessage !== '') return shape.sqlMessage
  if (typeof shape.message === 'string' && shape.message !== '') return shape.message
  return String(error)
}

const AUTH_CODES: ReadonlySet<string> = new Set([
  'ER_ACCESS_DENIED_ERROR', 'ER_ACCESS_DENIED_NO_PASSWORD_ERROR', 'ER_HOST_NOT_PRIVILEGED',
  'ER_NOT_ALLOWED_COMMAND',
])
const PERMISSION_CODES: ReadonlySet<string> = new Set([
  'ER_DBACCESS_DENIED_ERROR', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR',
  'ER_SPECIFIC_ACCESS_DENIED_ERROR', 'ER_PROCACCESS_DENIED_ERROR', 'ER_KILL_DENIED_ERROR',
  'ER_CANNOT_USER', 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION', 'ER_OPTION_PREVENTS_STATEMENT',
])
const SYNTAX_CODES: ReadonlySet<string> = new Set(['ER_PARSE_ERROR', 'ER_SYNTAX_ERROR', 'ER_EMPTY_QUERY', 'ER_BAD_SQLSTATE'])
const CONSTRAINT_CODES: ReadonlySet<string> = new Set([
  'ER_DUP_ENTRY', 'ER_DUP_ENTRY_WITH_KEY_NAME', 'ER_DUP_UNIQUE', 'ER_NO_REFERENCED_ROW', 'ER_NO_REFERENCED_ROW_2',
  'ER_ROW_IS_REFERENCED', 'ER_ROW_IS_REFERENCED_2', 'ER_BAD_NULL_ERROR', 'ER_DATA_TOO_LONG', 'ER_WARN_DATA_OUT_OF_RANGE',
  'ER_CHECK_CONSTRAINT_VIOLATED', 'ER_CHECK_CONSTRAINT_VIOLATED_2', 'ER_CONSTRAINT_FAILED', 'ER_TRUNCATED_WRONG_VALUE',
  'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', 'ER_DIVISION_BY_ZERO', 'ER_NO_DEFAULT_FOR_FIELD', 'ER_INVALID_JSON_TEXT',
])
const UNSUPPORTED_CODES: ReadonlySet<string> = new Set(['ER_NOT_SUPPORTED_YET', 'ER_UNKNOWN_STORAGE_ENGINE', 'ER_FEATURE_DISABLED'])
const DISCONNECT_CODES: ReadonlySet<string> = new Set([
  'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR', 'PROTOCOL_ENQUEUE_AFTER_QUIT', 'PROTOCOL_ENQUEUE_AFTER_DESTROY',
  'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ECANCELED',
  'ER_SERVER_SHUTDOWN', 'ER_CONNECTION_KILLED',
])
const TIMEOUT_CODES: ReadonlySet<string> = new Set([
  'PROTOCOL_SEQUENCE_TIMEOUT', 'ER_QUERY_TIMEOUT', 'ER_LOCK_WAIT_TIMEOUT', 'ER_NET_READ_INTERRUPTED', 'ER_NET_WRITE_INTERRUPTED',
])
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  'ETIMEDOUT', 'ER_LOCK_DEADLOCK', 'ER_TOO_MANY_USER_CONNECTIONS', 'ER_CON_COUNT_ERROR', 'ER_TOO_MANY_CONNECTIONS',
  'ER_TEMPORARY_ERROR', 'ER_SERVER_OFFLINE_MODE',
])
const UNKNOWN_TABLE_CODES: ReadonlySet<string> = new Set([
  'ER_NO_SUCH_TABLE', 'ER_NO_SUCH_THREAD', 'ER_BAD_FIELD_ERROR', 'ER_BAD_TABLE_ERROR', 'ER_UNKNOWN_TABLE', 'ER_SP_DOES_NOT_EXIST',
])
const TLS_CODES: ReadonlySet<string> = new Set([
  'HANDSHAKE_SSL_ERROR', 'ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA',
])

const ERRNO_KIND: Readonly<Record<number, DriverErrorKind>> = {
  1040: 'transient', 1044: 'permission', 1045: 'auth', 1048: 'constraint', 1049: 'unknown', 1054: 'unknown',
  1062: 'constraint', 1064: 'syntax', 1094: 'unknown', 1095: 'permission', 1105: 'unknown', 1130: 'auth', 1142: 'permission',
  1143: 'permission', 1146: 'unknown', 1149: 'syntax', 1193: 'unknown', 1203: 'transient', 1205: 'timeout', 1213: 'transient',
  1216: 'constraint', 1217: 'constraint', 1227: 'permission', 1235: 'unsupported', 1264: 'constraint', 1286: 'unsupported',
  1289: 'unsupported', 1295: 'unsupported', 1317: 'cancelled', 1370: 'permission', 1406: 'constraint', 1451: 'constraint',
  1452: 'constraint', 1586: 'constraint', 1698: 'auth', 1792: 'permission', 3024: 'timeout', 3819: 'constraint', 4025: 'constraint',
}

const CODE_KIND: ReadonlyMap<string, DriverErrorKind> = (() => {
  const map = new Map<string, DriverErrorKind>()
  for (const code of AUTH_CODES) map.set(code, 'auth')
  for (const code of PERMISSION_CODES) map.set(code, 'permission')
  for (const code of SYNTAX_CODES) map.set(code, 'syntax')
  for (const code of CONSTRAINT_CODES) map.set(code, 'constraint')
  for (const code of UNSUPPORTED_CODES) map.set(code, 'unsupported')
  for (const code of DISCONNECT_CODES) map.set(code, 'disconnect')
  for (const code of TIMEOUT_CODES) map.set(code, 'timeout')
  for (const code of TRANSIENT_CODES) map.set(code, 'transient')
  for (const code of UNKNOWN_TABLE_CODES) map.set(code, 'unknown')
  map.set('ER_QUERY_INTERRUPTED', 'cancelled')
  return map
})()

function kindOfCode(code: string): DriverErrorKind | undefined {
  const known = CODE_KIND.get(code)
  if (known !== undefined) return known
  if (/SSL|TLS|CERT|HANDSHAKE/.test(code)) return 'protocol'
  return undefined
}

export function classifyMysqlError(error: unknown): DriverError {
  if (isDriverFault(error)) {
    return {
      kind: error.kind, message: error.message, retryable: error.retryable,
      ...(error.driverCode === undefined ? {} : { driverCode: error.driverCode }),
      ...(error.sqlState === undefined ? {} : { sqlState: error.sqlState }),
    }
  }
  if (typeof error === 'object' && error !== null) {
    const maybe = error as { kind?: unknown; message?: unknown; driverCode?: unknown; sqlState?: unknown; retryable?: unknown }
    if (typeof maybe.kind === 'string' && KINDS.has(maybe.kind) && typeof maybe.message === 'string' && maybe.driverCode !== undefined) {
      return {
        kind: maybe.kind as DriverErrorKind, message: maybe.message,
        retryable: typeof maybe.retryable === 'boolean' ? maybe.retryable : RETRYABLE.has(maybe.kind as DriverErrorKind),
        ...(typeof maybe.driverCode === 'string' ? { driverCode: maybe.driverCode } : {}),
        ...(typeof maybe.sqlState === 'string' ? { sqlState: maybe.sqlState } : {}),
      }
    }
  }
  const shape = (error ?? {}) as MysqlErrorShape & { errno?: unknown }
  const code = typeof shape.code === 'string' && shape.code !== '' ? shape.code : undefined
  const errno = typeof shape.errno === 'number' ? shape.errno : undefined
  const kind: DriverErrorKind = (code === undefined ? undefined : kindOfCode(code)) ?? (errno === undefined ? undefined : ERRNO_KIND[errno]) ?? 'unknown'
  const message = errorMessage(error)
  const driverCode = code ?? (errno === undefined ? undefined : String(errno))
  const sqlState = typeof shape.sqlState === 'string' ? shape.sqlState : undefined
  return {
    kind, message, retryable: RETRYABLE.has(kind),
    ...(driverCode === undefined ? {} : { driverCode }),
    ...(sqlState === undefined ? {} : { sqlState }),
  }
}

export function isUnsupportedPreparedError(error: unknown): boolean {
  return errorCode(error) === 'ER_UNSUPPORTED_PS' || (error as { errno?: unknown } | null)?.errno === 1295
}

export function isWrapRefusal(error: unknown): boolean {
  const code = errorCode(error)
  return code === 'ER_PARSE_ERROR' || code === 'ER_SYNTAX_ERROR' || code === 'ER_WRONG_USAGE'
}

export function isConnectionFatal(error: unknown): boolean {
  if (isDriverFault(error)) return error.kind === 'disconnect' || error.kind === 'protocol'
  const kind = classifyMysqlError(error).kind
  return kind === 'disconnect' || kind === 'protocol'
}

/** Error codes that mean an OceanBase / older server lacks an information_schema view or column. */
export function isIntrospectionUnavailable(error: unknown): boolean {
  const code = errorCode(error) ?? ''
  return ['ER_BAD_TABLE_ERROR', 'ER_NO_SUCH_TABLE', 'ER_UNKNOWN_TABLE', 'ER_BAD_FIELD_ERROR', 'ER_NOT_SUPPORTED_YET', 'ER_SPECIFIC_ACCESS_DENIED_ERROR', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_PARSE_ERROR', 'ER_SYNTAX_ERROR'].includes(code)
}
