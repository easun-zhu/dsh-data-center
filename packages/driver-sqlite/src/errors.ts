/**
 * SQLite error factories and the classifier shared by the session, facets and ProductRuntime.
 *
 * Classification order: an error that already is a DriverError passes through; our own `DC_*`
 * codes map directly; a SQLSTATE (when a wrapper supplies one) goes through the SDK's shared
 * rule; node:sqlite's argument errors are data errors; then the SQLite `errcode` table, with the
 * message text refining errcode 1 (SQLITE_ERROR) and `details` filled from the message. A failure
 * that carries any server code is never `unknown`.
 */
import type { DriverError, DriverErrorDetails } from '@dsh-data-center/driver-sdk/wire'
import {
  DriverFault, SidecarReplyError, asDriverError, classifyBySqlState, isDriverErrorKind, retryableByKind,
} from '@dsh-data-center/driver-sdk/runtime'
import type { RunnerErrorPayload } from './protocol.ts'

export { DriverFault }

export function cancellationError(reason: string): DriverFault {
  void reason
  return new DriverFault('cancelled', 'The SQLite statement was cancelled.', {
    driverCode: 'SQLITE_INTERRUPT', retryable: false,
  })
}

export function timeoutError(message = 'The SQLite statement timed out.'): DriverFault {
  return new DriverFault('timeout', message, { driverCode: 'SQLITE_INTERRUPT', retryable: true })
}

export function invalidatedSessionError(kind: 'cancelled' | 'timeout'): DriverFault {
  return new DriverFault(kind, `The SQLite session is no longer usable after ${kind === 'timeout' ? 'a timeout' : 'cancellation'}.`, {
    driverCode: 'SQLITE_INTERRUPT', retryable: false,
  })
}

export function sessionClosedError(message = 'The SQLite session is closed.'): DriverFault {
  return new DriverFault('disconnect', message, { driverCode: 'DC_SESSION_CLOSED', retryable: false })
}

export function disconnectedError(message: string, driverCode = 'DC_RUNNER_EXITED'): DriverFault {
  return new DriverFault('disconnect', message, { driverCode, retryable: false })
}

export function noCursorError(): DriverFault {
  return new DriverFault('unsupported', 'No active continuation cursor exists for this SQLite session.', {
    driverCode: 'DC_NO_ACTIVE_CURSOR', retryable: false,
  })
}

export function protocolError(message: string): DriverFault {
  return new DriverFault('protocol', message, { driverCode: 'DC_PROTOCOL', retryable: false })
}

export function unsupportedError(message: string, driverCode = 'DC_UNSUPPORTED'): DriverFault {
  return new DriverFault('unsupported', message, { driverCode, retryable: false })
}

export function dataError(message: string, driverCode = 'SQLITE_ERROR'): DriverFault {
  return new DriverFault('data', message, { driverCode, retryable: false })
}

export function objectNotFoundError(name: string): DriverFault {
  return new DriverFault('not-found', `SQLite object "${name}" was not found.`, {
    driverCode: 'SQLITE_NOTFOUND', retryable: false,
  })
}

export function missingDatabaseError(path: string): DriverFault {
  return new DriverFault('disconnect', `SQLite database file does not exist: ${path}`, {
    driverCode: 'SQLITE_CANTOPEN', retryable: false,
  })
}

/** An option the product has no counterpart for (`readOnly` begin, another isolation level). */
export function unsupportedTransactionOption(message: string, driverCode: 'DC_TX_READ_ONLY' | 'DC_TX_ISOLATION'): DriverFault {
  return new DriverFault('unsupported', message, { driverCode, retryable: false })
}

/** The failure body of an `ok: false` runner reply, when `error` is one. */
export function runnerErrorPayload(error: unknown): RunnerErrorPayload | undefined {
  if (!(error instanceof SidecarReplyError)) return undefined
  const reply = error.reply as Partial<RunnerErrorPayload>
  const payload: { message: string; code?: string; errcode?: number; errstr?: string } = {
    message: typeof reply.message === 'string' ? reply.message : error.message,
  }
  if (typeof reply.code === 'string') payload.code = reply.code
  if (typeof reply.errcode === 'number') payload.errcode = reply.errcode
  if (typeof reply.errstr === 'string') payload.errstr = reply.errstr
  return payload
}

/**
 * A runner failure as the classifier sees it: the reply's codes plus the stage it occurred in.
 * Only the open stage may end the session on `SQLITE_CANTOPEN`; the same code raised by an
 * `ATTACH` statement is a data error because the database stays open.
 */
export function runnerFailure(error: unknown, stage: 'open' | 'statement'): unknown {
  const payload = runnerErrorPayload(error)
  if (payload === undefined) return error
  const carrier = Object.assign(new Error(payload.message), { stage })
  const record = carrier as Error & { code?: string; errcode?: number; errstr?: string }
  if (payload.code !== undefined) record.code = payload.code
  if (payload.errcode !== undefined) record.errcode = payload.errcode
  if (payload.errstr !== undefined) record.errstr = payload.errstr
  return carrier
}

/** A failure of a request sent after the database opened (the database stays open). */
export function statementFailure(error: unknown): unknown {
  return runnerFailure(error, 'statement')
}

/** The open request failed: classified by the same table without the statement stage. */
export function openFailure(error: unknown, fallback: DriverFault): DriverFault {
  const classified = classifyError(runnerFailure(error, 'open'))
  if (classified.kind === 'unknown') return fallback
  return new DriverFault(classified.kind, classified.message, {
    driverCode: classified.driverCode, sqlState: classified.sqlState, retryable: classified.retryable,
    ...(classified.details === undefined ? {} : { details: classified.details }),
    ...(classified.featureId === undefined ? {} : { featureId: classified.featureId }),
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

/**
 * SQLSTATE overrides for the SDK baseline. SQLite reports no SQLSTATE; these apply only when a
 * wrapper supplies one on top of the native error.
 */
const SQLSTATE_OVERRIDES: Readonly<Record<string, DriverError['kind']>> = {
  // SQLite's own extended result codes are sometimes surfaced as five-digit states (2067, 1299, 1555, 787, 275).
  '2067': 'constraint', '1299': 'constraint', '1555': 'constraint', '787': 'constraint', '275': 'constraint',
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
  readonly stage?: unknown
  readonly reply?: unknown
}

function shapeOf(error: unknown): ErrorShape {
  if (typeof error !== 'object' || error === null) return {}
  const shape = error as ErrorShape
  // A sidecar reply error carries the runner's codes in `reply`; read them as if they were the error's own.
  const reply = shape.reply
  if (typeof reply === 'object' && reply !== null) return { ...(reply as ErrorShape), ...shape, reply: undefined }
  return shape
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

function result(kind: DriverError['kind'], message: string, retryable: boolean, driverCode?: string, sqlState?: string, details?: DriverErrorDetails): DriverError {
  return {
    kind, message, retryable,
    ...(driverCode === undefined ? {} : { driverCode }),
    ...(sqlState === undefined ? {} : { sqlState }),
    ...(details === undefined ? {} : { details }),
  }
}

/** `UNIQUE constraint failed: p.u, p.v` → constraint `p.u, p.v`, table `p`; `CHECK constraint failed: <expr>` → the expression. */
function constraintDetails(message: string): DriverErrorDetails | undefined {
  const match = /^(UNIQUE|NOT NULL|CHECK|PRIMARY KEY|FOREIGN KEY) constraint failed(?::\s*(.+))?$/i.exec(message.trim())
  if (match === null) return undefined
  const target = match[2]?.trim()
  if (target === undefined || target === '') return undefined
  const details: { constraint?: string; table?: string; column?: string } = { constraint: target }
  const parts = target.split(',').map((part) => part.trim()).filter((part) => part.length > 0)
  const qualified = parts.map((part) => /^(\w+)\.(\w+)$/.exec(part)).filter((entry) => entry !== null) as RegExpExecArray[]
  const tables = new Set(qualified.map((entry) => entry[1]!))
  if (tables.size === 1 && qualified.length === parts.length) {
    details.table = [...tables][0]
    if (parts.length === 1) details.column = qualified[0]![2]
  }
  return details
}

function notFoundDetails(message: string): DriverErrorDetails {
  const lower = message.toLowerCase()
  const column = /^no such column:\s*(?:(\w+)\.)?("?[\w]+"?)/i.exec(lower)
  if (column !== null) {
    const name = column[2]!.replaceAll('"', '')
    return column[1] !== undefined ? { table: column[1], column: name } : { column: name }
  }
  const table = /^no such (?:table|view|index|trigger|function|procedure):\s*("?[\w]+"?)/i.exec(lower)
  if (table !== null) return { table: table[1]!.replaceAll('"', '') }
  return {}
}

/** Map SQLite numeric/extended result codes and error text into the SDK's DriverError kinds. */
export function classifyError(error: unknown): DriverError {
  const fault = asDriverError(error)
  if (fault !== undefined) return fault
  const shape = shapeOf(error)
  const message = textOf(error, shape)
  const code = stringCode(shape.code)
  const name = stringCode(shape.name)
  if (isDriverErrorKind(shape.kind)) {
    return result(shape.kind, message, typeof shape.retryable === 'boolean' ? shape.retryable : retryableByKind(shape.kind),
      stringCode(shape.driverCode) ?? code, stringCode(shape.sqlState))
  }

  // Non-SQLite carriers thrown by our own abort/close/client plumbing.
  if (name === 'TimeoutError' || code === 'ERR_TIMEOUT' || code === 'DC_TIMEOUT') return result('timeout', message, true, 'SQLITE_INTERRUPT')
  if (name === 'AbortError' || code === 'ABORT_ERR' || code === 'DC_CANCELLED' || code === 'DC_SESSION_CANCELLED') {
    return result(code === 'DC_TIMEOUT' ? 'timeout' : 'cancelled', message, false, 'SQLITE_INTERRUPT')
  }
  if (code === 'DC_NO_ACTIVE_CURSOR' || code === 'DC_CURSOR_CLOSED' || code === 'DC_EDIT_NO_ROW_IDENTITY' || code === 'DC_NO_RESULT_SET'
    || code === 'DC_SAVEPOINT_NAME') {
    return result('unsupported', message, false, code)
  }
  if (code === 'DC_SQL_BOUNDARY') return result('syntax', message, false, 'SQLITE_ERROR')
  if (code === 'DC_MULTI_STATEMENT' || code === 'DC_OPAQUE_PARAMETER' || code === 'DC_TX_READ_ONLY' || code === 'DC_TX_ISOLATION') {
    return result('unsupported', message, false, code)
  }
  if (code === 'DC_INT64_RANGE' || code === 'DC_BAD_PARAM' || code === 'DC_BAD_CELL' || code === 'DC_EMPTY_STATEMENT') {
    return result('data', message, false, code)
  }
  if (code === 'DC_SESSION_CLOSED' || code === 'DC_RUNNER_EXITED' || code === 'DC_RUNNER_CLOSED' || code === 'DC_RUNNER_ERROR' || code === 'DC_RUNNER_SEND'
    || code === 'DC_SIDECAR_CLOSED' || code === 'DC_SIDECAR_SPAWN' || code === 'DC_SIDECAR_ERROR' || code === 'DC_SIDECAR_EXIT' || code === 'DC_SIDECAR_SEND' || code === 'DC_SIDECAR_IDLE') {
    return result('disconnect', message, false, code)
  }
  if (code === 'DC_PROTOCOL' || code === 'DC_SIDECAR_FRAME' || code === 'DC_SIDECAR_NOT_STARTED') return result('protocol', message, false, code)

  // SQLSTATE baseline (only when a wrapper attaches one; node:sqlite never does).
  const sqlState = stringCode(shape.sqlState)
  if (sqlState !== undefined) {
    const byState = classifyBySqlState(sqlState, SQLSTATE_OVERRIDES, undefined)
    if (byState !== undefined) return result(byState, message, retryableByKind(byState), code, sqlState)
  }

  // node:sqlite's own argument errors carry a Node code, not an errcode: the value or the binding
  // was wrong, never the connection.
  if (code === 'ERR_INVALID_ARG_VALUE' && /int64|too large to bind/i.test(message)) return result('data', message, false, 'DC_INT64_RANGE')
  if (code === 'ERR_INVALID_ARG_VALUE' || code === 'ERR_INVALID_ARG_TYPE' || code === 'ERR_OUT_OF_RANGE') return result('data', message, false, code)
  if (code === 'ERR_INVALID_STATE') {
    return /not open|finalized|closed/i.test(message)
      ? result('disconnect', message, false, code)
      : result('data', message, false, code)
  }

  const errcode = numericCode(shape.errcode)
  if (errcode !== undefined) {
    const primary = errcode & 0xff
    const driverCode = sqliteCodeName(errcode) ?? code
    const statement = shape.stage === 'statement'
    switch (primary) {
      case 1:
        return classifyMessage(message) ?? result('data', message, false, driverCode ?? 'SQLITE_ERROR')
      case 3: return result('permission', message, false, driverCode ?? 'SQLITE_PERM')
      case 4:
        return errcode === 516
          ? result('transient', message, true, driverCode)
          : result('cancelled', message, false, driverCode ?? 'SQLITE_ABORT')
      case 5: case 6: return result('transient', message, true, driverCode)
      case 7: case 10: case 11: return result('disconnect', message, false, driverCode)
      case 8: return result('permission', message, false, driverCode ?? 'SQLITE_READONLY')
      case 9: return result('cancelled', message, false, driverCode ?? 'SQLITE_INTERRUPT')
      case 12: return result('not-found', message, false, driverCode ?? 'SQLITE_NOTFOUND')
      case 13: return result('transient', message, false, driverCode ?? 'SQLITE_FULL')
      // `SQLITE_CANTOPEN` / `SQLITE_PROTOCOL` end the session only while opening; an ATTACH statement
      // raising the same code leaves the database open, so it is a data error.
      case 14: case 15:
        return statement ? result('data', message, false, driverCode ?? 'SQLITE_CANTOPEN') : result('disconnect', message, false, driverCode ?? 'SQLITE_CANTOPEN')
      case 19: return result('constraint', message, false, driverCode ?? 'SQLITE_CONSTRAINT', undefined, constraintDetails(message))
      case 20: return result('constraint', message, false, driverCode ?? 'SQLITE_MISMATCH')
      case 21: return result('protocol', message, false, driverCode ?? 'SQLITE_MISUSE')
      case 23: return result('auth', message, false, driverCode ?? 'SQLITE_AUTH')
      case 25: return result('syntax', message, false, driverCode ?? 'SQLITE_RANGE')
      case 26: return result('disconnect', message, false, driverCode ?? 'SQLITE_NOTADB')
      default:
        return classifyMessage(message) ?? result('data', message, false, driverCode)
    }
  }

  // A coded failure without an errcode (node:sqlite argument errors, our own carriers) is a data
  // error; only a code-less error is `unknown`.
  return classifyMessage(message) ?? (code === undefined
    ? result('unknown', message, false, stringCode(shape.driverCode), sqlState)
    : result('data', message, false, stringCode(shape.driverCode) ?? code, sqlState))
}

function classifyMessage(message: string): DriverError | undefined {
  const lower = message.toLowerCase()
  if (/^no such (?:table|column|function|index|view|trigger|procedure)\b|has no column named/.test(lower)) {
    return result('not-found', message, false, 'SQLITE_ERROR', undefined, notFoundDetails(message))
  }
  if (/syntax error|incomplete input|unrecognized token|parser stack overflow/.test(lower)) {
    return result('syntax', message, false, 'SQLITE_ERROR')
  }
  if (/readonly|read-only|attempt to write a readonly|not authorized|permission denied/.test(lower)) {
    return result('permission', message, false, 'SQLITE_READONLY')
  }
  if (/constraint failed|unique constraint|not null constraint|foreign key constraint|check constraint|primary key constraint|datatype mismatch.*constraint/.test(lower)) {
    return result('constraint', message, false, 'SQLITE_CONSTRAINT', undefined, constraintDetails(message))
  }
  if (/interrupted|cancelled|canceled|\baborted\b/.test(lower) && !/transaction/.test(lower)) {
    return result('cancelled', message, false, 'SQLITE_INTERRUPT')
  }
  if (/database is locked|database table is locked|database schema is locked|sqlite_busy|sqlite_locked|\bis busy\b|\bbusy\b/.test(lower)) {
    return result('transient', message, true, 'SQLITE_BUSY')
  }
  if (/timed out|timeout/.test(lower)) return result('timeout', message, true, 'SQLITE_INTERRUPT')
  if (/unable to open database file|could not open|connection (?:is )?closed|session is closed|runner (?:process )?(?:exited|closed|lost)|disk i\/o error|sqlite_ioerr|not a database|database is not open|disk i\/o/.test(lower)) {
    return result('disconnect', message, false, 'SQLITE_CANTOPEN')
  }
  return undefined
}
