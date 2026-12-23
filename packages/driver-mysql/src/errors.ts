/** mysql2 / Node network error classification for the MySQL DriverPack. */
import type { DriverError } from '@dsh-data-center/driver-sdk/wire'
import { asDriverError, defaultRetryable, DriverFault, isDriverError, type DriverErrorKind } from '@dsh-data-center/driver-sdk/runtime'

export { DriverFault, isDriverError }
export type { DriverErrorKind }

/**
 * One table for both lookup paths mysql2 offers: the string `code` and the numeric `errno`. A row lists the
 * codes the server spells out and the errnos that reach us without a code. Where the two disagree
 * (an errno only the server knows) the errno keeps its own kind instead of falling through to `unknown`.
 */
const KIND_TABLE: readonly { readonly kind: DriverErrorKind; readonly codes: readonly string[]; readonly errnos?: readonly number[] }[] = [
  { kind: 'auth', codes: ['ER_ACCESS_DENIED_ERROR', 'ER_ACCESS_DENIED_NO_PASSWORD_ERROR', 'ER_HOST_NOT_PRIVILEGED', 'ER_NOT_ALLOWED_COMMAND'], errnos: [1045, 1130, 1698] },
  { kind: 'permission', codes: [
    'ER_DBACCESS_DENIED_ERROR', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR',
    'ER_SPECIFIC_ACCESS_DENIED_ERROR', 'ER_PROCACCESS_DENIED_ERROR', 'ER_KILL_DENIED_ERROR',
    'ER_CANNOT_USER', 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION', 'ER_OPTION_PREVENTS_STATEMENT',
  ], errnos: [1044, 1095, 1142, 1143, 1227, 1370, 1792] },
  { kind: 'syntax', codes: ['ER_PARSE_ERROR', 'ER_SYNTAX_ERROR', 'ER_EMPTY_QUERY', 'ER_BAD_SQLSTATE'], errnos: [1064, 1149] },
  { kind: 'constraint', codes: [
    'ER_DUP_ENTRY', 'ER_DUP_ENTRY_WITH_KEY_NAME', 'ER_DUP_UNIQUE', 'ER_NO_REFERENCED_ROW', 'ER_NO_REFERENCED_ROW_2',
    'ER_ROW_IS_REFERENCED', 'ER_ROW_IS_REFERENCED_2', 'ER_BAD_NULL_ERROR', 'ER_DATA_TOO_LONG', 'ER_WARN_DATA_OUT_OF_RANGE',
    'ER_CHECK_CONSTRAINT_VIOLATED', 'ER_CHECK_CONSTRAINT_VIOLATED_2', 'ER_CONSTRAINT_FAILED', 'ER_TRUNCATED_WRONG_VALUE',
    'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', 'ER_DIVISION_BY_ZERO', 'ER_NO_DEFAULT_FOR_FIELD', 'ER_INVALID_JSON_TEXT',
  ], errnos: [1048, 1062, 1216, 1217, 1264, 1406, 1451, 1452, 1586, 3819, 4025] },
  { kind: 'unsupported', codes: ['ER_NOT_SUPPORTED_YET', 'ER_UNKNOWN_STORAGE_ENGINE', 'ER_FEATURE_DISABLED'], errnos: [1235, 1286, 1289, 1295] },
  { kind: 'cancelled', codes: ['ER_QUERY_INTERRUPTED'], errnos: [1317] },
  { kind: 'disconnect', codes: [
    'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR', 'PROTOCOL_ENQUEUE_AFTER_QUIT', 'PROTOCOL_ENQUEUE_AFTER_DESTROY',
    'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ECANCELED',
    'ER_SERVER_SHUTDOWN', 'ER_CONNECTION_KILLED',
  ] },
  { kind: 'timeout', codes: ['PROTOCOL_SEQUENCE_TIMEOUT', 'ER_QUERY_TIMEOUT', 'ER_LOCK_WAIT_TIMEOUT', 'ER_NET_READ_INTERRUPTED', 'ER_NET_WRITE_INTERRUPTED'], errnos: [1205, 3024] },
  { kind: 'transient', codes: [
    'ETIMEDOUT', 'ER_LOCK_DEADLOCK', 'ER_TOO_MANY_USER_CONNECTIONS', 'ER_CON_COUNT_ERROR', 'ER_TOO_MANY_CONNECTIONS',
    'ER_TEMPORARY_ERROR', 'ER_SERVER_OFFLINE_MODE',
  ], errnos: [1040, 1203, 1213] },
  { kind: 'not-found', codes: [
    'ER_NO_SUCH_TABLE', 'ER_NO_SUCH_THREAD', 'ER_BAD_FIELD_ERROR', 'ER_BAD_TABLE_ERROR', 'ER_BAD_DB_ERROR', 'ER_UNKNOWN_TABLE', 'ER_SP_DOES_NOT_EXIST',
  ], errnos: [1049, 1054, 1146] },
  { kind: 'unknown', codes: [], errnos: [1094, 1105, 1193] },
]

const CODE_KIND: ReadonlyMap<string, DriverErrorKind> = new Map(KIND_TABLE.flatMap((row) => row.codes.map((code) => [code, row.kind] as const)))
const ERRNO_KIND: ReadonlyMap<number, DriverErrorKind> = new Map(KIND_TABLE.flatMap((row) => (row.errnos ?? []).map((errno) => [errno, row.kind] as const)))

export function cancelledFault(message = 'The MySQL statement was cancelled.'): DriverFault {
  return new DriverFault('cancelled', message, { driverCode: 'ER_QUERY_INTERRUPTED' })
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

function kindOfCode(code: string): DriverErrorKind | undefined {
  const known = CODE_KIND.get(code)
  if (known !== undefined) return known
  if (/SSL|TLS|CERT|HANDSHAKE/.test(code)) return 'protocol'
  return undefined
}

/** Any error → a plain `DriverError`; our own faults pass through, mysql2's codes map through the table above. */
export function classifyMysqlError(error: unknown): DriverError {
  const fault = asDriverError(error)
  if (fault !== undefined) return fault
  const shape = (error ?? {}) as MysqlErrorShape & { errno?: unknown }
  const code = typeof shape.code === 'string' && shape.code !== '' ? shape.code : undefined
  const errno = typeof shape.errno === 'number' ? shape.errno : undefined
  const kind: DriverErrorKind = (code === undefined ? undefined : kindOfCode(code)) ?? (errno === undefined ? undefined : ERRNO_KIND.get(errno)) ?? 'unknown'
  const message = errorMessage(error)
  const driverCode = code ?? (errno === undefined ? undefined : String(errno))
  const sqlState = typeof shape.sqlState === 'string' ? shape.sqlState : undefined
  return {
    kind, message, retryable: defaultRetryable(kind),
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
  const kind = isDriverError(error) ? error.kind : classifyMysqlError(error).kind
  return kind === 'disconnect' || kind === 'protocol'
}

/** Error codes that mean an OceanBase / older server lacks an information_schema view or column. */
export function isIntrospectionUnavailable(error: unknown): boolean {
  const code = errorCode(error) ?? ''
  return ['ER_BAD_TABLE_ERROR', 'ER_NO_SUCH_TABLE', 'ER_UNKNOWN_TABLE', 'ER_BAD_FIELD_ERROR', 'ER_NOT_SUPPORTED_YET', 'ER_SPECIFIC_ACCESS_DENIED_ERROR', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_PARSE_ERROR', 'ER_SYNTAX_ERROR'].includes(code)
}
