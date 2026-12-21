/** SQLite error carrier + classifier shared by the session, facets and ProductRuntime. */
import type { DriverError } from '@dsh-data-center/driver-sdk/wire'

const KINDS: readonly DriverError['kind'][] = [
  'auth', 'permission', 'syntax', 'constraint', 'cancelled', 'timeout', 'disconnect',
  'transient', 'unsupported', 'protocol', 'unknown',
]

export interface SqliteDriverErrorOptions {
  readonly driverCode?: string
  readonly sqlState?: string
  readonly retryable?: boolean
  readonly cause?: unknown
}

/** An error that is already a DriverError, so `classifyError` can return it unchanged. */
export class SqliteDriverError extends Error implements DriverError {
  readonly kind: DriverError['kind']
  readonly driverCode?: string
  readonly sqlState?: string
  readonly retryable: boolean

  constructor(kind: DriverError['kind'], message: string, options: SqliteDriverErrorOptions = {}) {
    super(message)
    this.name = 'SqliteDriverError'
    this.kind = kind
    this.driverCode = options.driverCode
    this.sqlState = options.sqlState
    this.retryable = options.retryable ?? defaultRetryable(kind)
    if (options.cause !== undefined) (this as { cause?: unknown }).cause = options.cause
  }
}

function defaultRetryable(kind: DriverError['kind']): boolean {
  return kind === 'transient' || kind === 'timeout'
}

export function isDriverErrorKind(value: unknown): value is DriverError['kind'] {
  return typeof value === 'string' && (KINDS as readonly string[]).includes(value)
}

export function cancellationError(reason: string): SqliteDriverError {
  return new SqliteDriverError('cancelled', 'The SQLite statement was cancelled.', {
    driverCode: 'SQLITE_INTERRUPT', retryable: false,
  })
}

export function timeoutError(message = 'The SQLite statement timed out.'): SqliteDriverError {
  return new SqliteDriverError('timeout', message, { driverCode: 'SQLITE_INTERRUPT', retryable: true })
}

export function invalidatedSessionError(kind: 'cancelled' | 'timeout'): SqliteDriverError {
  return new SqliteDriverError(kind, `The SQLite session is no longer usable after ${kind === 'timeout' ? 'a timeout' : 'cancellation'}.`, {
    driverCode: 'SQLITE_INTERRUPT', retryable: false,
  })
}

export function sessionClosedError(message = 'The SQLite session is closed.'): SqliteDriverError {
  return new SqliteDriverError('disconnect', message, { driverCode: 'DC_SESSION_CLOSED', retryable: false })
}

export function disconnectedError(message: string, driverCode = 'DC_RUNNER_EXITED'): SqliteDriverError {
  return new SqliteDriverError('disconnect', message, { driverCode, retryable: false })
}

export function noCursorError(): SqliteDriverError {
  return new SqliteDriverError('unsupported', 'No active continuation cursor exists for this SQLite session.', {
    driverCode: 'DC_NO_ACTIVE_CURSOR', retryable: false,
  })
}

export function protocolError(message: string): SqliteDriverError {
  return new SqliteDriverError('protocol', message, { driverCode: 'DC_PROTOCOL', retryable: false })
}

export function unsupportedError(message: string, driverCode = 'DC_UNSUPPORTED'): SqliteDriverError {
  return new SqliteDriverError('unsupported', message, { driverCode, retryable: false })
}

export function objectNotFoundError(name: string): SqliteDriverError {
  return new SqliteDriverError('unknown', `SQLite object "${name}" was not found.`, {
    driverCode: 'SQLITE_NOTFOUND', retryable: false,
  })
}

export function missingDatabaseError(path: string): SqliteDriverError {
  return new SqliteDriverError('disconnect', `SQLite database file does not exist: ${path}`, {
    driverCode: 'SQLITE_CANTOPEN', retryable: false,
  })
}

/** sqlite3.h primary result codes plus the extended codes worth naming in diagnostics. */
const PRIMARY_CODES: Readonly<Record<number, string>> = {
  1: 'SQLITE_ERROR', 3: 'SQLITE_PERM', 4: 'SQLITE_ABORT', 5: 'SQLITE_BUSY', 6: 'SQLITE_LOCKED',
  7: 'SQLITE_NOMEM', 8: 'SQLITE_READONLY', 9: 'SQLITE_INTERRUPT', 10: 'SQLITE_IOERR', 11: 'SQLITE_CORRUPT',
  12: 'SQLITE_NOTFOUND', 13: 'SQLITE_FULL', 14: 'SQLITE_CANTOPEN', 15: 'SQLITE_PROTOCOL', 16: 'SQLITE_EMPTY',
  17: 'SQLITE_SCHEMA', 18: 'SQLITE_TOOBIG', 19: 'SQLITE_CONSTRAINT', 20: 'SQLITE_MISMATCH', 21: 'SQLITE_MISUSE',
  23: 'SQLITE_AUTH', 24: 'SQLITE_FORMAT', 25: 'SQLITE_RANGE', 26: 'SQLITE_NOTADB',
}

const EXTENDED_CODES: Readonly<Record<number, string>> = {
  275: 'SQLITE_CONSTRAINT_CHECK', 531: 'SQLITE_CONSTRAINT_COMMITHOOK', 787: 'SQLITE_CONSTRAINT_FOREIGNKEY',
  1043: 'SQLITE_CONSTRAINT_FUNCTION', 1299: 'SQLITE_CONSTRAINT_NOTNULL', 1555: 'SQLITE_CONSTRAINT_PRIMARYKEY',
  1811: 'SQLITE_CONSTRAINT_TRIGGER', 2067: 'SQLITE_CONSTRAINT_UNIQUE', 2323: 'SQLITE_CONSTRAINT_VTAB',
  2579: 'SQLITE_CONSTRAINT_ROWID', 2835: 'SQLITE_CONSTRAINT_PINNED', 3091: 'SQLITE_CONSTRAINT_DATATYPE',
  516: 'SQLITE_ABORT_ROLLBACK', 261: 'SQLITE_BUSY_RECOVERY', 517: 'SQLITE_BUSY_SNAPSHOT', 773: 'SQLITE_BUSY_TIMEOUT',
  262: 'SQLITE_LOCKED_SHAREDCACHE', 518: 'SQLITE_LOCKED_VTAB', 264: 'SQLITE_READONLY_RECOVERY',
  520: 'SQLITE_READONLY_CANTLOCK', 776: 'SQLITE_READONLY_ROLLBACK', 1032: 'SQLITE_READONLY_DBMOVED',
  1288: 'SQLITE_READONLY_CANTINIT', 1544: 'SQLITE_READONLY_DIRECTORY',
}

function sqliteCodeName(errcode: number): string | undefined {
  return EXTENDED_CODES[errcode] ?? PRIMARY_CODES[errcode & 0xff]
}

interface ErrorShape {
  readonly kind?: unknown
  readonly message?: unknown
  readonly code?: unknown
  readonly errcode?: unknown
  readonly errstr?: unknown
  readonly driverCode?: unknown
  readonly sqlState?: unknown
  readonly retryable?: unknown
  readonly name?: unknown
}

function shapeOf(error: unknown): ErrorShape {
  if (typeof error === 'object' && error !== null) return error as ErrorShape
  return {}
}

function textOf(error: unknown, shape: ErrorShape): string {
  if (typeof shape.message === 'string') return shape.message
  if (typeof error === 'string') return error
  if (error === undefined || error === null) return 'Unknown SQLite error.'
  try { return String(error) } catch { return 'Unknown SQLite error.' }
}

function numericCode(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  return undefined
}

function stringCode(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function result(kind: DriverError['kind'], message: string, retryable: boolean, driverCode?: string, sqlState?: string): DriverError {
  return {
    kind, message, retryable,
    ...(driverCode === undefined ? {} : { driverCode }),
    ...(sqlState === undefined ? {} : { sqlState }),
  }
}

/** Map SQLite numeric/extended result codes and error text into the SDK's DriverError kinds. */
export function classifyError(error: unknown): DriverError {
  if (error instanceof SqliteDriverError) {
    return result(error.kind, error.message, error.retryable, error.driverCode, error.sqlState)
  }
  const shape = shapeOf(error)
  const message = textOf(error, shape)
  const code = stringCode(shape.code)
  const name = stringCode(shape.name)
  if (isDriverErrorKind(shape.kind)) {
    return result(shape.kind, message, typeof shape.retryable === 'boolean' ? shape.retryable : defaultRetryable(shape.kind),
      stringCode(shape.driverCode) ?? code, stringCode(shape.sqlState))
  }

  // Non-SQLite carriers thrown by our own abort/close/client plumbing.
  if (name === 'TimeoutError' || code === 'ERR_TIMEOUT' || code === 'DC_TIMEOUT') return result('timeout', message, true, 'SQLITE_INTERRUPT')
  if (name === 'AbortError' || code === 'ABORT_ERR' || code === 'DC_CANCELLED' || code === 'DC_SESSION_CANCELLED') {
    return result(code === 'DC_TIMEOUT' ? 'timeout' : 'cancelled', message, false, 'SQLITE_INTERRUPT')
  }
  if (code === 'DC_NO_ACTIVE_CURSOR' || code === 'DC_CURSOR_CLOSED' || code === 'DC_EDIT_NO_ROW_IDENTITY' || code === 'DC_NO_RESULT_SET') {
    return result('unsupported', message, false, code)
  }
  if (code === 'DC_SESSION_CLOSED' || code === 'DC_RUNNER_EXITED' || code === 'DC_RUNNER_CLOSED' || code === 'DC_RUNNER_ERROR' || code === 'DC_RUNNER_SEND') {
    return result('disconnect', message, false, code)
  }
  if (code === 'DC_PROTOCOL') return result('protocol', message, false, code)

  const errcode = numericCode(shape.errcode)
  if (errcode !== undefined) {
    const primary = errcode & 0xff
    const driverCode = sqliteCodeName(errcode) ?? stringCode(shape.driverCode) ?? code
    switch (primary) {
      case 1:
        return classifyMessage(message) ?? result('unknown', message, false, driverCode ?? 'SQLITE_ERROR')
      case 3: return result('permission', message, false, driverCode ?? 'SQLITE_PERM')
      case 4:
        return errcode === 516
          ? result('transient', message, true, driverCode)
          : result('cancelled', message, false, driverCode ?? 'SQLITE_ABORT')
      case 5: case 6: return result('transient', message, true, driverCode)
      case 7: return result('transient', message, true, driverCode)
      case 8: return result('permission', message, false, driverCode ?? 'SQLITE_READONLY')
      case 9: return result('cancelled', message, false, driverCode ?? 'SQLITE_INTERRUPT')
      case 10: return result('disconnect', message, false, driverCode ?? 'SQLITE_IOERR')
      case 11: return result('unknown', message, false, driverCode ?? 'SQLITE_CORRUPT')
      case 13: return result('transient', message, false, driverCode ?? 'SQLITE_FULL')
      case 14: case 15: return result('disconnect', message, false, driverCode ?? 'SQLITE_CANTOPEN')
      case 19: return result('constraint', message, false, driverCode ?? 'SQLITE_CONSTRAINT')
      case 23: return result('auth', message, false, driverCode ?? 'SQLITE_AUTH')
      case 26: return result('disconnect', message, false, driverCode ?? 'SQLITE_NOTADB')
      default:
        return classifyMessage(message) ?? result('unknown', message, false, driverCode)
    }
  }

  return classifyMessage(message, code) ?? result('unknown', message, false, stringCode(shape.driverCode) ?? code, stringCode(shape.sqlState))
}

function classifyMessage(message: string, code?: string): DriverError | undefined {
  const lower = message.toLowerCase()
  if (/syntax error|incomplete input|unrecognized token|parser stack overflow/.test(lower)) {
    return result('syntax', message, false, 'SQLITE_ERROR')
  }
  if (/readonly|read-only|attempt to write a readonly|not authorized|permission denied/.test(lower)) {
    return result('permission', message, false, 'SQLITE_READONLY')
  }
  if (/constraint failed|unique constraint|not null constraint|foreign key constraint|check constraint|primary key constraint|datatype mismatch.*constraint/.test(lower)) {
    return result('constraint', message, false, 'SQLITE_CONSTRAINT')
  }
  if (/interrupted|cancelled|canceled|\baborted\b/.test(lower) && !/transaction/.test(lower)) {
    return result('cancelled', message, false, 'SQLITE_INTERRUPT')
  }
  if (/database is locked|database table is locked|database schema is locked|sqlite_busy|sqlite_locked|\bis busy\b|\bbusy\b/.test(lower)) {
    return result('transient', message, true, 'SQLITE_BUSY')
  }
  if (/timed out|timeout/.test(lower)) return result('timeout', message, true, 'SQLITE_INTERRUPT')
  if (/unable to open database file|could not open|connection (?:is )?closed|session is closed|runner (?:process )?(?:exited|closed|lost)|disk i\/o error|sqlite_ioerr|not a database/.test(lower)) {
    return result('disconnect', message, false, 'SQLITE_CANTOPEN')
  }
  if (code === 'ERR_SQLITE_ERROR') return undefined
  return undefined
}
