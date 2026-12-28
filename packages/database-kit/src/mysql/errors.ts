/**
 * mysql2 / Node network error classification for the MySQL compatibility kernel.
 *
 * Order: an error that already is a DriverError passes through; mysql2's string `code` and the
 * numeric `errno` go through the product table below (one table, two lookup paths); OceanBase's
 * negative codes come next; a SQLSTATE then applies the SDK's shared rule (so a server code the
 * table does not know still gets a class); finally the message text of a code-less client error.
 * `unknown` is reserved for a client error that carries no code at all: a failure with a server
 * code is never `unknown` (an unmapped one is a statement-level `data` error by default).
 */
import type { DriverError, DriverErrorDetails } from '@dsh-data-center/driver-sdk/wire'
import { asDriverError, classifyBySqlState, DriverFault, isDriverError, retryableByKind, type DriverErrorKind } from '@dsh-data-center/driver-sdk/runtime'

export { DriverFault, isDriverError }
export type { DriverErrorKind }

export interface MysqlErrorShape {
  readonly code?: unknown
  readonly errno?: unknown
  readonly sqlState?: unknown
  readonly sqlMessage?: unknown
  readonly message?: unknown
  readonly fatal?: unknown
  readonly syscall?: unknown
}

/** A server error as mysql2 raises it: `code` is the symbolic name of `errno` when mysql2 knows one (the 2xxx client range has none). */
export function mysqlError(code: string | undefined, errno: number, sqlState: string | undefined, sqlMessage: string): Error {
  return Object.assign(new Error(sqlMessage), {
    ...(code === undefined ? {} : { code }), errno, ...(sqlState === undefined ? {} : { sqlState }), sqlMessage, sql: 'SQL',
  })
}

/** A client (Node / mysql2) error without a server code. */
export function clientError(code: string | undefined, message: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), code === undefined ? {} : { code }, extra)
}

/**
 * One table for both lookup paths mysql2 offers: the string `code` and the numeric `errno`. A row lists the
 * codes the server spells out and the errnos that reach us without a code (the 2xxx client range has no
 * names in mysql2). Where the two disagree (an errno only the server knows) the errno keeps its own kind
 * instead of falling through to `unknown`.
 */
const KIND_TABLE: readonly { readonly kind: DriverErrorKind; readonly codes: readonly string[]; readonly errnos?: readonly number[] }[] = [
  {
    kind: 'auth', codes: [
      'ER_ACCESS_DENIED_ERROR', 'ER_ACCESS_DENIED_NO_PASSWORD_ERROR', 'ER_HOST_NOT_PRIVILEGED', 'ER_NOT_ALLOWED_COMMAND',
      'ER_NOT_SUPPORTED_AUTH_MODE', 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED', 'ER_ACCOUNT_HAS_BEEN_LOCKED', 'ER_SECURE_AUTH_REQUIRED_ERROR',
    ], errnos: [1045, 1130, 1698, 1251, 1827, 2049, 2061, 3118],
  },
  {
    kind: 'permission', codes: [
      'ER_DBACCESS_DENIED_ERROR', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR',
      'ER_SPECIFIC_ACCESS_DENIED_ERROR', 'ER_PROCACCESS_DENIED_ERROR', 'ER_KILL_DENIED_ERROR',
      'ER_CANNOT_USER', 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION', 'ER_OPTION_PREVENTS_STATEMENT',
      'ER_NO_PERMISSION_TO_CREATE_USER', 'ER_MUST_CHANGE_PASSWORD', 'ER_USER_LIMIT_REACHED', 'ER_LOCK_ACCESS_DENIED_ERROR',
    ], errnos: [1044, 1095, 1142, 1143, 1211, 1226, 1227, 1290, 1370, 1792, 1820],
  },
  {
    kind: 'syntax', codes: [
      'ER_PARSE_ERROR', 'ER_SYNTAX_ERROR', 'ER_EMPTY_QUERY', 'ER_BAD_SQLSTATE', 'ER_DUP_FIELDNAME', 'ER_UNKNOWN_SYSTEM_VARIABLE',
      'ER_FIELD_SPECIFIED_TWICE', 'ER_WRONG_GROUP_FIELD', 'ER_WRONG_FIELD_WITH_GROUP', 'ER_WRONG_SUM_SELECT', 'ER_MIX_OF_GROUP_FUNC_AND_FIELDS',
      'ER_WRONG_FK_DEF',
    ], errnos: [1055, 1056, 1057, 1060, 1064, 1110, 1140, 1193, 1239],
  },
  {
    kind: 'constraint', codes: [
      'ER_DUP_ENTRY', 'ER_DUP_ENTRY_WITH_KEY_NAME', 'ER_DUP_UNIQUE', 'ER_DUP_KEY', 'ER_NO_REFERENCED_ROW', 'ER_NO_REFERENCED_ROW_2',
      'ER_ROW_IS_REFERENCED', 'ER_ROW_IS_REFERENCED_2', 'ER_BAD_NULL_ERROR', 'ER_CHECK_CONSTRAINT_VIOLATED', 'ER_CHECK_CONSTRAINT_VIOLATED_2',
      'ER_CONSTRAINT_FAILED', 'ER_NO_DEFAULT_FOR_FIELD', 'ER_CANNOT_ADD_FOREIGN', 'ER_SPATIAL_CANT_HAVE_NULL',
    ], errnos: [1022, 1048, 1062, 1169, 1215, 1216, 1217, 1451, 1452, 1557, 1586, 1761, 1762, 3819],
  },
  {
    kind: 'data', codes: [
      'ER_NO_DB_ERROR', 'ER_TABLE_EXISTS_ERROR', 'ER_DATA_TOO_LONG', 'ER_WARN_DATA_OUT_OF_RANGE', 'ER_WARN_DATA_TRUNCATED',
      'ER_TRUNCATED_WRONG_VALUE', 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', 'ER_DIVISION_BY_ZERO', 'ER_INVALID_JSON_TEXT', 'ER_WRONG_VALUE',
      'ER_WRONG_VALUE_FOR_VAR', 'ER_WRONG_TYPE_FOR_VAR', 'ER_WRONG_ARGUMENTS', 'ER_INVALID_USE_OF_NULL', 'ER_NO_TABLES_USED',
      'ER_SUBQUERY_NO_1_ROW', 'ER_ILLEGAL_REFERENCE', 'ER_OPERAND_COLUMNS', 'ER_NET_PACKET_TOO_LARGE', 'ER_TOO_LONG_STRING', 'ER_UNKNOWN_ERROR',
    ], errnos: [1046, 1050, 1096, 1138, 1153, 1162, 1210, 1231, 1232, 1241, 1242, 1247, 1264, 1265, 1292, 1365, 1366, 1406, 1525, 3140, 1105],
  },
  {
    kind: 'unsupported', codes: [
      'ER_NOT_SUPPORTED_YET', 'ER_UNKNOWN_STORAGE_ENGINE', 'ER_FEATURE_DISABLED', 'ER_UNSUPPORTED_PS', 'ER_CLIENT_LOCAL_FILES_DISABLED',
      'HANDSHAKE_NO_SSL_SUPPORT',
    ], errnos: [1235, 1286, 1289, 1295, 3948],
  },
  { kind: 'cancelled', codes: ['ER_QUERY_INTERRUPTED'], errnos: [1317] },
  {
    kind: 'disconnect', codes: [
      'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR', 'PROTOCOL_ENQUEUE_AFTER_QUIT', 'PROTOCOL_ENQUEUE_AFTER_DESTROY',
      'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ECANCELED',
      'ER_SERVER_SHUTDOWN', 'ER_CONNECTION_KILLED', 'ER_CLIENT_INTERACTION_TIMEOUT', 'ER_NET_READ_INTERRUPTED', 'ER_NET_WRITE_INTERRUPTED',
      'ER_NET_READ_ERROR', 'ER_NET_ERROR_ON_WRITE',
    ], errnos: [1020, 1021, 1026, 1027, 1053, 1154, 1156, 1157, 1158, 1160, 2003, 2005, 2006, 2013, 4031],
  },
  { kind: 'timeout', codes: ['PROTOCOL_SEQUENCE_TIMEOUT', 'ER_QUERY_TIMEOUT'], errnos: [3024] },
  {
    kind: 'transient', codes: [
      'ETIMEDOUT', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT', 'ER_TOO_MANY_USER_CONNECTIONS', 'ER_CON_COUNT_ERROR', 'ER_TOO_MANY_CONNECTIONS',
      'ER_TEMPORARY_ERROR', 'ER_SERVER_OFFLINE_MODE',
    ], errnos: [1040, 1203, 1205, 1213, 2002, 3032],
  },
  {
    kind: 'not-found', codes: [
      'ER_NO_SUCH_TABLE', 'ER_NO_SUCH_THREAD', 'ER_BAD_FIELD_ERROR', 'ER_BAD_TABLE_ERROR', 'ER_BAD_DB_ERROR', 'ER_UNKNOWN_TABLE',
      'ER_SP_DOES_NOT_EXIST', 'ER_TRG_DOES_NOT_EXIST', 'ER_EVENT_DOES_NOT_EXIST', 'ER_USER_DOES_NOT_EXIST',
      'ER_CONSTRAINT_NOT_FOUND',
    ], errnos: [1049, 1051, 1054, 1094, 1109, 1146, 1305, 1356, 1539, 3162],
  },
]

const CODE_KIND: ReadonlyMap<string, DriverErrorKind> = new Map(KIND_TABLE.flatMap((row) => row.codes.map((code) => [code, row.kind] as const)))
const ERRNO_KIND: ReadonlyMap<number, DriverErrorKind> = new Map(KIND_TABLE.flatMap((row) => (row.errnos ?? []).map((errno) => [errno, row.kind] as const)))

/**
 * OceanBase reports its own negative error numbers through the MySQL error packet. The packet's errno
 * field is 16 bits, so a negative code reaches us either as the two's-complement value (`-4012` → 61524)
 * or already negative; both spellings are recognised. Codes not listed here fall back to the SQLSTATE
 * the error object carries, then to the message text, and finally to `data`: never `unknown`.
 */
const OB_CODES: Readonly<Record<number, readonly [DriverErrorKind, string]>> = {
  [-4012]: ['timeout', 'OB_TIMEOUT'],
  [-5065]: ['cancelled', 'OB_QUERY_INTERRUPTED'],
  [-4014]: ['disconnect', 'OB_CONNECT_ERROR'],
  [-5066]: ['disconnect', 'OB_SESSION_INTERRUPTED'],
  [-4025]: ['transient', 'OB_DEADLOCK'],
  [-5024]: ['transient', 'OB_LOCK_WAIT_TIMEOUT'],
}
/** OceanBase's internal error numbers live in this range; libuv's own negative errnos (ECONNREFUSED -4078 …) are outside it. */
const OB_RANGE: readonly [number, number] = [-5999, -4000]

/**
 * SQLSTATE overrides for the SDK baseline: MySQL's 42S02 / 42S22 are name lookups, not syntax;
 * HY000 carries no class. Only consulted for codes the table above does not know.
 */
const SQLSTATE_OVERRIDES: Readonly<Record<string, DriverErrorKind>> = {
  '42S02': 'not-found', '42S22': 'not-found', '3D000': 'not-found', '42000': 'syntax',
}

export function cancelledFault(message = 'The MySQL statement was cancelled.'): DriverFault {
  return new DriverFault('cancelled', message, { driverCode: 'ER_QUERY_INTERRUPTED' })
}

export function errorCode(error: unknown): string | undefined {
  const candidate = (error as MysqlErrorShape | null)?.code
  return typeof candidate === 'string' && candidate !== '' ? candidate : undefined
}

export function errorErrno(error: unknown): number | undefined {
  const candidate = (error as MysqlErrorShape | null)?.errno
  return typeof candidate === 'number' && Number.isFinite(candidate) ? Math.trunc(candidate) : undefined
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
  if (/SSL|TLS|CERT|HANDSHAKE|EPROTO/.test(code)) return 'protocol'
  return undefined
}

/** The errno as the server meant it: a 16-bit two's-complement OceanBase code becomes negative again. */
export function normalizedErrno(errno: number): number {
  return errno >= 0x8000 && errno <= 0xffff ? errno - 0x10000 : errno
}

/**
 * Structured facts from the server's message: the violated key (`Duplicate entry 'x' for key 't.PRIMARY'`),
 * the failing foreign key (`CONSTRAINT \`fk\` FOREIGN KEY (\`a\`) REFERENCES \`p\` (\`id\`)`), the unknown
 * column / table / savepoint. Every field is optional and only present when the message spells it out.
 */
export function errorDetails(errno: number | undefined, message: string): DriverErrorDetails | undefined {
  if (errno === undefined) return undefined
  switch (errno) {
    case 1062: case 1586: case 1169: case 1022: case 1761: case 1762: {
      // `for key 't.PRIMARY'` (8.0.19+ qualifies the index with its table); older servers name the index only.
      const match = /for key '(.+)'$/i.exec(message)
      const key = match?.[1]
      if (key === undefined || key === '') return undefined
      const dot = key.lastIndexOf('.')
      if (dot < 0) return { constraint: unquote(key) }
      const constraint = unquote(key.slice(dot + 1))
      const table = unquote(key.slice(0, dot))
      return { constraint, ...(table === '' ? {} : { table }) }
    }
    case 1452: case 1451: case 1216: case 1217: {
      const child = /^(?:Cannot add or update a child row|Cannot delete or update a parent row|Cannot add or update|Cannot delete or update)[^`]*`([^`]+)`\.`([^`]+)`/.exec(message)
      const constraint = /CONSTRAINT `([^`]+)` FOREIGN KEY \(([^)]*)\) REFERENCES `([^`]+)`(?:\.`([^`]+)`)? \(([^)]*)\)/i.exec(message)
      const details: { table?: string; constraint?: string; column?: string } = {}
      if (child?.[1] !== undefined && child[2] !== undefined) details.table = child[2]
      if (constraint?.[1] !== undefined) details.constraint = constraint[1]
      if (constraint?.[2] !== undefined) {
        const column = unquote(constraint[2].split(',')[0] ?? '')
        if (column !== '') details.column = column
      }
      return Object.keys(details).length === 0 ? undefined : details
    }
    case 1054: {
      const match = /^Unknown column '(.+?)' in '/i.exec(message)
      const name = match?.[1]
      if (name === undefined) return undefined
      const dot = name.lastIndexOf('.')
      return dot < 0 ? { column: unquote(name) } : { table: unquote(name.slice(0, dot)), column: unquote(name.slice(dot + 1)) }
    }
    case 1146: case 1049: case 1051: case 1109: {
      const match = /^(?:Table|Unknown database|Database|Unknown table) '([^']+)'/i.exec(message)
      const name = match?.[1]
      if (name === undefined) return undefined
      const dot = name.indexOf('.')
      return dot < 0 ? { table: unquote(name) } : { table: unquote(name.slice(dot + 1)) }
    }
    case 1048: {
      const match = /^Column '(.+?)' cannot be null/i.exec(message)
      return match?.[1] === undefined ? undefined : { column: unquote(match[1]) }
    }
    case 3819: {
      const match = /(?:constraint|CHECK) '([^']+)'/i.exec(message)
      return match?.[1] === undefined ? undefined : { constraint: unquote(match[1]) }
    }
    case 1060: {
      const match = /^Duplicate column name '(.+?)'/i.exec(message)
      return match?.[1] === undefined ? undefined : { column: unquote(match[1]) }
    }
    case 1305: case 1356: case 1539: {
      // `SAVEPOINT sp1 does not exist` (unquoted) and `Trigger 'trg' does not exist`.
      const match = /^(?:SAVEPOINT|PROCEDURE|FUNCTION|TRIGGER|EVENT)\s+'?([^ ']+)'?\s+does not exist/i.exec(message)
      return match?.[1] === undefined ? undefined : { constraint: unquote(match[1]) }
    }
    default:
      return undefined
  }
}

function unquote(name: string): string {
  return name.startsWith('`') && name.endsWith('`') && name.length >= 2 ? name.slice(1, -1) : name
}

/** The kind of a server code the tables do not know, read from the message text. */
function kindByMessage(message: string): DriverErrorKind | undefined {
  const lower = message.toLowerCase()
  if (/\btimed? ?out|timeout\b/.test(lower) && !/lock wait/.test(lower)) return 'timeout'
  if (/query execution was interrupted|query interrupted|interrupted by user/.test(lower)) return 'cancelled'
  if (/connection (?:lost|closed|reset)|server has gone away|server closed the connection/.test(lower)) return 'disconnect'
  if (/access denied|command denied|not allowed|privilege|permission/.test(lower)) return 'permission'
  if (/doesn't exist|not found|unknown table|unknown column|does not exist/.test(lower)) return 'not-found'
  if (/syntax/.test(lower)) return 'syntax'
  if (/deadlock|lock wait/.test(lower)) return 'transient'
  return undefined
}

/**
 * OceanBase refuses `KILL QUERY` inside a transaction with the server's own 1235 ("not supported"
 * wording); the refusal is an operational restriction of the session, not a missing feature, so it is
 * reported as `permission` when the text says so. Documented as pending verification on a live tenant.
 */
function obKillInTransaction(errno: number | undefined, message: string): boolean {
  return errno === 1235 && /\bkill\b[\s\S]*\btransaction\b|\btransaction\b[\s\S]*\bkill\b/i.test(message)
}

/** Any error → a plain `DriverError`; our own faults pass through, mysql2's codes map through the table above. */
export function classifyMysqlError(error: unknown): DriverError {
  const fault = asDriverError(error)
  if (fault !== undefined) return fault
  const shape = (error ?? {}) as MysqlErrorShape
  const code = typeof shape.code === 'string' && shape.code !== '' ? shape.code : undefined
  const rawErrno = typeof shape.errno === 'number' && Number.isFinite(shape.errno) ? Math.trunc(shape.errno) : undefined
  const errno = rawErrno === undefined ? undefined : normalizedErrno(rawErrno)
  const message = errorMessage(error)
  const sqlState = typeof shape.sqlState === 'string' && shape.sqlState !== '' ? shape.sqlState : undefined

  // 1. The product tables: symbolic code first, then the errno (the 2xxx client range has no names). OceanBase's
  //    message-spelled refusal of KILL inside a transaction outranks the generic "not supported" wording of 1235.
  let kind: DriverErrorKind | undefined = obKillInTransaction(errno, message) ? 'permission' : code === undefined ? undefined : kindOfCode(code)
  let driverCode: string | undefined = code
  if (kind === undefined && errno !== undefined) {
    kind = ERRNO_KIND.get(errno)
    if (kind === undefined && errno < 0 && errno >= OB_RANGE[0] && errno <= OB_RANGE[1]) {
      // OceanBase's own numbers; the wire spelling (16-bit two's complement) was normalised above.
      const ob = OB_CODES[errno]
      if (ob !== undefined) { kind = ob[0]; driverCode = ob[1] }
    }
    if (kind !== undefined && driverCode === undefined) driverCode = String(rawErrno)
  }
  // 2. A server code the tables do not know: the SQLSTATE class decides, then the message, then `data`.
  if (kind === undefined && errno !== undefined) {
    if (sqlState !== undefined) {
      const byState = classifyBySqlState(sqlState, SQLSTATE_OVERRIDES)
      if (byState !== 'unknown') kind = byState
    }
    if (kind === undefined) kind = kindByMessage(message)
    if (kind === undefined) kind = errno >= 2000 && errno < 3000 ? 'disconnect' : 'data'
    if (driverCode === undefined) driverCode = String(rawErrno)
  }
  // 3. mysql2's own client errors without a server code: transport words mean a dead session, otherwise unknown.
  if (kind === undefined) kind = kindOfClientMessage(message)
  if (kind === undefined) kind = 'unknown'

  const details = errorDetails(errno, message)
  return {
    kind, message, retryable: retryableByKind(kind),
    ...(driverCode === undefined ? {} : { driverCode }),
    ...(sqlState === undefined ? {} : { sqlState }),
    ...(details === undefined ? {} : { details }),
  }
}

/**
 * The kind of a MySQL server errno for callers that have the vendor code but no mysql2 error
 * object (the JDBC bridge reports `SQLException.getErrorCode()`): the product table first, then
 * the shared SQLSTATE rule, then the message, then `data` (a server that answered with a code
 * never means `unknown`). `undefined` only when neither a code nor a SQLSTATE/message says anything.
 */
export function kindForMysqlError(errno: number | undefined, sqlState?: string, message = ''): DriverErrorKind | undefined {
  const normalized = errno === undefined ? undefined : normalizedErrno(errno)
  if (obKillInTransaction(normalized, message)) return 'permission'
  if (normalized !== undefined) {
    let kind = ERRNO_KIND.get(normalized)
    if (kind === undefined && normalized < 0 && normalized >= OB_RANGE[0] && normalized <= OB_RANGE[1]) {
      const ob = OB_CODES[normalized]
      if (ob !== undefined) kind = ob[0]
    }
    if (kind !== undefined) return kind
  }
  if (sqlState !== undefined && sqlState !== '') {
    const byState = classifyBySqlState(sqlState, SQLSTATE_OVERRIDES)
    if (byState !== 'unknown') return byState
  }
  const byMessage = kindByMessage(message)
  if (byMessage !== undefined) return byMessage
  if (normalized !== undefined) return normalized >= 2000 && normalized < 3000 ? 'disconnect' : 'data'
  return undefined
}

/** A code-less mysql2 / Node error: only transport evidence is read; everything else stays `unknown`. */
function kindOfClientMessage(message: string): DriverErrorKind | undefined {
  const lower = message.toLowerCase()
  if (/connection (?:is )?closed|closed state|connection lost|enqueue after fatal|socket has been ended|socket hang up|server closed the connection/.test(lower)) return 'disconnect'
  if (/handshake|ssl|tls/.test(lower)) return 'protocol'
  return undefined
}

export function isUnsupportedPreparedError(error: unknown): boolean {
  return errorCode(error) === 'ER_UNSUPPORTED_PS' || errorErrno(error) === 1295
}

/**
 * The server refused the *wrapper* (`SELECT * FROM (<sql>) AS dc_page LIMIT n+1`), not the statement:
 * a derived table cannot carry every clause (locking reads, INTO, procedural syntax) and some
 * statements (SHOW, EXECUTE, a CTE MySQL will not nest) only fail once wrapped. These codes mean
 * "run the original statement uncapped"; the original's own error is classified normally afterwards.
 */
const WRAP_REFUSAL_ERRNOS: ReadonlySet<number> = new Set([
  1064, 1149, 1221, // parse / syntax / wrong usage: the derived-table form is not valid for this statement
  1060, 1248, 1234, 3954, // duplicate column names in the derived table, missing alias, an option that cannot be nested, INTO
  1146, 1054, 1046, 1049, 1051, 1109, 1305, // missing table / column / database / savepoint: the original gives the clean message
  1210, 1235, 1193, 1105, // wrong arguments, not supported yet, unknown system variable, unknown error
])
/** The same codes by mysql2's symbolic name, for an error object that carries no errno. */
const WRAP_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'ER_PARSE_ERROR', 'ER_SYNTAX_ERROR', 'ER_WRONG_USAGE', 'ER_DUP_FIELDNAME', 'ER_DERIVED_MUST_HAVE_ALIAS', 'ER_CANT_USE_OPTION_HERE',
  'ER_MISPLACED_INTO', 'ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR', 'ER_NO_DB_ERROR', 'ER_BAD_DB_ERROR', 'ER_BAD_TABLE_ERROR',
  'ER_UNKNOWN_TABLE', 'ER_SP_DOES_NOT_EXIST', 'ER_WRONG_ARGUMENTS', 'ER_NOT_SUPPORTED_YET', 'ER_UNKNOWN_SYSTEM_VARIABLE', 'ER_UNKNOWN_ERROR',
])

export function isWrapRefusal(error: unknown): boolean {
  const errno = errorErrno(error)
  if (errno !== undefined) return WRAP_REFUSAL_ERRNOS.has(normalizedErrno(errno))
  const code = errorCode(error)
  return code !== undefined && WRAP_REFUSAL_CODES.has(code)
}

/**
 * A refusal caused only by the derived-table wrapper's own shape (duplicate derived column names,
 * missing alias, an option that cannot be nested, unsupported wrapper syntax). These must become
 * explicit `unsupported`; re-running the original would remove the row bound. Lookup / statement
 * errors (missing table, unknown column, a real parse error) are rethrown unchanged instead.
 */
const WRAP_UNSUPPORTED_ERRNOS: ReadonlySet<number> = new Set([1060, 1210, 1221, 1234, 1235, 1248, 3954])
const WRAP_UNSUPPORTED_CODES: ReadonlySet<string> = new Set([
  'ER_DUP_FIELDNAME', 'ER_WRONG_USAGE', 'ER_WRONG_ARGUMENTS', 'ER_CANT_USE_OPTION_HERE', 'ER_NOT_SUPPORTED_YET',
  'ER_DERIVED_MUST_HAVE_ALIAS', 'ER_MISPLACED_INTO',
])

export function isWrapUnsupported(error: unknown): boolean {
  const errno = errorErrno(error)
  if (errno !== undefined) return WRAP_UNSUPPORTED_ERRNOS.has(normalizedErrno(errno))
  const code = errorCode(error)
  return code !== undefined && WRAP_UNSUPPORTED_CODES.has(code)
}

export function isConnectionFatal(error: unknown): boolean {
  const kind = isDriverError(error) ? error.kind : classifyMysqlError(error).kind
  return kind === 'disconnect' || kind === 'protocol'
}

/** Error codes that mean an OceanBase / older server lacks an information_schema view or column. */
export function isIntrospectionUnavailable(error: unknown): boolean {
  const code = errorCode(error) ?? ''
  if (['ER_BAD_TABLE_ERROR', 'ER_NO_SUCH_TABLE', 'ER_UNKNOWN_TABLE', 'ER_BAD_FIELD_ERROR', 'ER_NOT_SUPPORTED_YET', 'ER_SPECIFIC_ACCESS_DENIED_ERROR', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_PARSE_ERROR', 'ER_SYNTAX_ERROR'].includes(code)) return true
  const errno = errorErrno(error)
  return errno !== undefined && [1051, 1146, 1109, 1054, 1235, 1227, 1142, 1044, 1064, 1149].includes(normalizedErrno(errno))
}

/** True when the failure is a TLS handshake problem, so a `prefer` connection may retry in plaintext. */
export function isTlsHandshakeFailure(error: unknown): boolean {
  const code = errorCode(error)
  if (code === 'HANDSHAKE_NO_SSL_SUPPORT' || code === 'HANDSHAKE_SSL_ERROR' || code === 'HANDSHAKE_INSECURE_DATA' || code === 'HANDSHAKE_UNKNOWN_ERROR') return true
  if (code === undefined) return false
  return /^(?:EPROTO|ERR_TLS_|ERR_SSL_)/.test(code)
}
