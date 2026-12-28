/** Oracle-family error classification shared by native and JDBC connections. */
import type { DriverError, DriverErrorDetails } from '@dsh-data-center/driver-sdk/wire'
import { DriverFault, asDriverError, isDriverError, retryableByKind } from '@dsh-data-center/driver-sdk/runtime'

export { DriverFault, isDriverError }

interface OracleErrorShape {
  readonly errorNum?: number
  readonly num?: number
  readonly code?: string
  readonly message?: string
  /** node-oracledb: 0-based character offset of the failing token in the statement. */
  readonly offset?: number
  readonly isRecoverable?: boolean
}

/** A driver-originated failure that already carries the SDK classification (`kind`, `driverCode`, `retryable`). */
export function fault(kind: DriverError['kind'], code: string, message: string, retryable = false, details?: DriverErrorDetails): DriverFault {
  return new DriverFault(kind, message, { driverCode: code, retryable, ...(details === undefined ? {} : { details }) })
}

export function notFoundFault(code: string, message: string): DriverFault {
  return fault('not-found', code, message)
}

/** The structured "this feature / mode does not exist on this product" failure of an unavailable feature path. */
export function featureFault(featureId: string, code: string, message: string): DriverFault {
  return new DriverFault('unsupported', message, { driverCode: code, retryable: false, featureId })
}

/** The server error number (ORA-xxxxx / PLS-xxxxx): `errorNum` when node-oracledb set it, else parsed out of `code` / `message`. */
export function oraNumber(error: unknown): number | undefined {
  const shape = (error ?? {}) as OracleErrorShape
  if (typeof shape.errorNum === 'number') return shape.errorNum
  if (typeof shape.num === 'number') return shape.num
  const match = /\b(?:ORA|PLS)-(\d+)/i.exec(String(shape.code ?? shape.message ?? ''))
  return match === null ? undefined : Number(match[1])
}

/** The node-oracledb client code (`NJS-123`, `DPI-1067`) of a failure, when it carries one. */
export function njsCode(error: unknown): string | undefined {
  const shape = (error ?? {}) as OracleErrorShape
  const code = typeof shape.code === 'string' ? shape.code.trim().toUpperCase() : ''
  if (/^(?:NJS|DPI)-\d+$/.test(code)) return code
  const match = /\b((?:NJS|DPI)-\d+)\b/i.exec(String(shape.message ?? ''))
  return match === null ? undefined : match[1]!.toUpperCase()
}

/* -------------------------------------------------------------------------- */
/* Kind tables                                                                 */
/* -------------------------------------------------------------------------- */

const AUTH = new Set([1017, 28000, 28001, 28002, 28003])
const PERMISSION = new Set([1031, 1039, 1456])
/** Objects the account cannot see or that are not there; the session itself is fine. */
const NOT_FOUND = new Set([904, 942, 1918, 2289, 4043, 4080, 1435])
/** Integrity violations (ORA-00001 / 01400 / 02290–02292 …) and the DDL name conflict ORA-00955. */
const CONSTRAINT = new Set([1, 955, 1400, 1408, 2266, 2267, 2290, 2291, 2292, 2293, 2294, 2300, 2436, 12899, 1438, 22905])
/** The connection is gone: end-of-file, TNS / listener errors, shutdown. */
const DISCONNECT = new Set([
  3113, 3114, 3135, 12170, 1012, 1034, 1089, 12541, 12150, 12154, 12505, 12514, 12521, 12528, 12543, 12560, 12564, 12571, 12638, 12161, 28547,
])
/** Worth another attempt: locks, deadlocks, snapshot too old, serialization, server resources. */
const TRANSIENT = new Set([54, 60, 2049, 4021, 8177, 1555, 30006, 4030, 4031])
/** Exact codes whose number range is too coarse. */
const EXACT: Readonly<Record<number, DriverError['kind']>> = Object.freeze({
  1013: 'cancelled',
  1086: 'data',       // savepoint never established (a failed ROLLBACK TO)
  1453: 'data',       // SET TRANSACTION must be the first statement of the transaction
  1456: 'permission', // DML inside a READ ONLY transaction
  4063: 'data',       // view has errors
  4098: 'data',       // trigger is invalid and failed re-validation
})

/**
 * The kind of an ORA / PLS number. Every coded failure has a class — the final `data` is the
 * statement-level bucket the server's own ranges (01xxx / 014xx / 017xx / 018xx / 019xx / 065xx)
 * belong to when no finer rule names it.
 */
export function kindForOracleNumber(num: number): DriverError['kind'] {
  if (EXACT[num] !== undefined) return EXACT[num]!
  if (AUTH.has(num)) return 'auth'
  if (PERMISSION.has(num)) return 'permission'
  if (NOT_FOUND.has(num)) return 'not-found'
  if (CONSTRAINT.has(num)) return 'constraint'
  if (DISCONNECT.has(num)) return 'disconnect'
  if (TRANSIENT.has(num)) return 'transient'
  if (num >= 900 && num <= 999) return 'syntax'           // invalid SQL: missing keyword, bad statement, …
  if (num >= 600 && num <= 699) return 'transient'         // internal errors: the server itself failed
  if (num === 7445) return 'transient'                      // exception encountered: core dumped
  if (num >= 12100 && num <= 12599) return 'disconnect'     // Oracle Net / TNS family (ORA-12xxx outside it are other errors)
  if (num >= 1400 && num <= 1499) return 'data'             // value / conversion errors, SELECT INTO, ROWID, precision
  if (num >= 1700 && num <= 1799) return 'data'             // bind variable names, number conversion (01722)
  if (num >= 1800 && num <= 1899) return 'data'             // date / time conversion
  if (num >= 1900 && num <= 1999) return 'data'
  if (num >= 4000 && num <= 4099) return 'data'             // PL/SQL units at run time
  if (num >= 6500 && num <= 6599) return 'data'             // PL/SQL: ORA-06500 … 06549 and compilation ORA-06550
  if (num >= 20000 && num <= 20999) return 'data'           // RAISE_APPLICATION_ERROR
  if (num >= 1000 && num <= 1099) return 'data'             // 01086 savepoint, 01092 shutdown not allowed, …
  return 'data'
}

const CLIENT_TIMEOUT = new Set(['NJS-040', 'NJS-123', 'NJS-510', 'DPI-1067'])
const CLIENT_DISCONNECT = new Set(['NJS-000', 'NJS-500', 'NJS-502', 'NJS-503', 'NJS-504', 'NJS-505'])

/** The kind of a node-oracledb client failure (`NJS-…` / `DPI-…`): timeouts, dead connections, refused requests. */
export function kindForClientCode(code: string, message: string): DriverError['kind'] {
  if (CLIENT_TIMEOUT.has(code)) return 'timeout'
  // NJS-045 means the optional Thick binary could not be loaded. Retrying the same request can
  // never succeed: this installation/mode is unsupported, not a transient network condition.
  if (code === 'NJS-045') return 'unsupported'
  if (CLIENT_DISCONNECT.has(code)) return 'disconnect'
  if (/^NJS-5\d\d$/.test(code)) return 'disconnect'
  if (/timeout|timed out/i.test(message)) return 'timeout'
  if (/not connected|connection.*(?:closed|lost|reset|terminated)|end-of-file on communication channel|could not be established/i.test(message)) return 'disconnect'
  // NJS-0xx / NJS-1xx / NJS-4xx / NJS-9xx: the driver refused the request itself (bind count, parameter value, …).
  return 'data'
}

/* -------------------------------------------------------------------------- */
/* Details                                                                     */
/* -------------------------------------------------------------------------- */

const IDENTIFIER = String.raw`(?:"((?:""|[^"])+)"|([A-Za-z_][\w$#]*))`
/** `"DC"."T"."C"` */
const QUALIFIED = new RegExp(String.raw`${IDENTIFIER}\.${IDENTIFIER}\.${IDENTIFIER}`)
/** 23ai: `unique constraint (DC.SYS_C009128) violated on table DC.T columns (ID)` */
const UNIQUE_23 = new RegExp(String.raw`unique constraint \(${IDENTIFIER}\.${IDENTIFIER}\) violated on table ${IDENTIFIER}\.${IDENTIFIER} columns \(([^)]*)\)`, 'i')
/** ORA-00001 / 02290 / 02291 / 02292 …: `… constraint (DC.NAME) violated …` */
const NAMED_CONSTRAINT = new RegExp(String.raw`(?:unique|integrity|check) constraint \(${IDENTIFIER}\.${IDENTIFIER}\)`, 'i')
const TOO_LARGE = new RegExp(String.raw`value too large for column ${IDENTIFIER}\.${IDENTIFIER}\.${IDENTIFIER}`, 'i')
/** ORA-00904 / PLS-00201: `"T"."C": invalid identifier` (up to two leading qualifiers are skipped). */
const INVALID_IDENTIFIER = new RegExp(String.raw`^(?:ORA|PLS)-\d+:\s*(?:${IDENTIFIER}\.){0,2}(?:"((?:""|[^"])*)"|([A-Za-z_][\w$#]*)): invalid identifier`, 'i')
const COLUMN_MISSING = new RegExp(String.raw`column ["']?([\w$#]+)["']? (?:does not exist|not found)`, 'i')

/** Group `quotedGroup` of an identifier match (the quoted form), or the plain form in the next group (upper-cased as Oracle stores it). */
function identifierOf(match: RegExpMatchArray, quotedGroup: number): string | undefined {
  const quoted = match[quotedGroup]
  if (quoted !== undefined) return quoted.replaceAll('""', '"')
  const plain = match[quotedGroup + 1]
  return plain === undefined ? undefined : plain.toUpperCase()
}

/**
 * Constraint name → table, remembered while `describe()` reads a table's constraints. ORA-02290 /
 * 02291 messages name the constraint only, so the table is filled in from here for tables the
 * account has described in this process (older servers spell ORA-00001 without the table too).
 */
const constraintTables = new Map<string, string>()
const CONSTRAINT_TABLE_CACHE_LIMIT = 2000
const constraintKey = (constraint: string, owner?: string): string => `${owner === undefined ? '*' : owner.toUpperCase()}\u0000${constraint.toUpperCase()}`

export function rememberConstraintTable(constraint: string, table: string, owner?: string): void {
  if (constraintTables.size >= CONSTRAINT_TABLE_CACHE_LIMIT) constraintTables.clear()
  constraintTables.set(constraintKey(constraint, owner), table)
}

/**
 * The table a constraint name was last seen on (through `describe`), or undefined. Owner-qualified
 * lookups never borrow another schema's same-named constraint. The wildcard is retained for callers
 * that only have a name (and for older fake dictionaries).
 */
export function constraintTable(constraint: string | undefined, owner?: string): string | undefined {
  if (constraint === undefined) return undefined
  if (owner === undefined) return constraintTables.get(constraintKey(constraint))
  return constraintTables.get(constraintKey(constraint, owner)) ?? constraintTables.get(constraintKey(constraint))
}

/**
 * Facts a server message carries: the 1-based `position` (node-oracledb's 0-based `offset`), and
 * the constraint / table / column the message names, plus a hint where one helps.
 */
export function oracleErrorDetails(num: number | undefined, message: string, offset: unknown): DriverErrorDetails | undefined {
  const details: Record<string, string | number> = {}
  if (typeof offset === 'number' && Number.isInteger(offset) && offset >= 0 && offset + 1 > 0) details.position = offset + 1
  const put = (key: 'constraint' | 'table' | 'column' | 'hint', value: string | undefined): void => {
    if (value !== undefined && value !== '' && details[key] === undefined) details[key] = value
  }
  if (num !== undefined) {
    switch (num) {
      case 1: {
        const extended = UNIQUE_23.exec(message)
        const plain = extended === null ? NAMED_CONSTRAINT.exec(message) : extended
        const constraint = plain === null ? undefined : identifierOf(plain, extended === null ? 3 : 3)
        const owner = plain === null ? undefined : identifierOf(plain, 1)
        put('constraint', constraint)
        if (extended !== null) {
          put('table', identifierOf(extended, 7))
          const columns = extended[9]!.split(',').map((column) => column.trim().toUpperCase()).filter((column) => column !== '')
          if (columns.length === 1) put('column', columns[0])
        }
        put('table', constraintTable(constraint, owner))
        break
      }
      case 2290: case 2291: case 2292: case 2266: case 2267: case 2300: case 2436: case 2293: case 2294: {
        const match = NAMED_CONSTRAINT.exec(message)
        const constraint = match === null ? undefined : identifierOf(match, 3)
        const owner = match === null ? undefined : identifierOf(match, 1)
        put('constraint', constraint)
        put('table', constraintTable(constraint, owner))
        break
      }
      case 1400: {
        const match = QUALIFIED.exec(message)
        if (match !== null) { put('table', identifierOf(match, 3)); put('column', identifierOf(match, 5)) }
        break
      }
      case 12899: {
        const match = TOO_LARGE.exec(message)
        if (match !== null) { put('table', identifierOf(match, 3)); put('column', identifierOf(match, 5)) }
        break
      }
      case 904: {
        const match = INVALID_IDENTIFIER.exec(message.trim())
        if (match !== null) put('column', identifierOf(match, 3))
        break
      }
      case 1918: {
        const match = COLUMN_MISSING.exec(message)
        if (match !== null) put('column', match[1])
        break
      }
      case 1438: put('hint', 'The value has more digits than the column allows (NUMBER precision).'); break
      case 1456: put('hint', 'The transaction was begun READ ONLY; end it before writing.'); break
      case 1453: put('hint', 'SET TRANSACTION must be the first statement of the transaction.'); break
      case 1086: put('hint', 'Roll back to a savepoint established in the current transaction.'); break
      default: break
    }
  }
  return Object.keys(details).length === 0 ? undefined : (details as DriverErrorDetails)
}

/** `PLS-00201 identifier must be declared`: the unit names an object this product does not have (DBMS_METADATA on OceanBase). */
const MISSING_IDENTIFIER = /PLS-00201\b|must be declared/i

/**
 * Oracle error numbers → the small SDK error vocabulary. No SQL is retried automatically. A PL/SQL
 * unit that does not compile (ORA-06550 / PLS-…) is `data`: the user's statement failed, the
 * session is fine.
 */
export function classifyOracleError(error: unknown): DriverError {
  const faultError = asDriverError(error)
  if (faultError !== undefined) return faultError
  const shape = (error ?? {}) as OracleErrorShape
  const message = typeof shape.message === 'string' && shape.message !== '' ? shape.message : String(error)
  const code = typeof shape.code === 'string' && shape.code !== '' ? shape.code : undefined
  const num = oraNumber(error)
  const client = njsCode(error)
  const driverCode = code ?? client ?? (num === undefined ? undefined : `ORA-${String(num).padStart(5, '0')}`)
  const make = (kind: DriverError['kind'], retryable = retryableByKind(kind)): DriverError => {
    const details = oracleErrorDetails(num, message, shape.offset)
    return { kind, message, retryable, ...(driverCode === undefined ? {} : { driverCode }), ...(details === undefined ? {} : { details }) }
  }
  // node-oracledb rewrites several fatal ORA numbers (00028, 00600, 01092, …) to NJS-500 while
  // retaining the old `errorNum`. The client code describes the connection's actual state and must
  // win over that historical number; otherwise a dead session is classified as statement-level data.
  if (client !== undefined) return make(kindForClientCode(client, message))
  if (num !== undefined) return make(kindForOracleNumber(num))
  if (/not connected|connection.*(?:closed|lost|reset|terminated)|end-of-file on communication channel/i.test(message)) return make('disconnect')
  if (/timeout|timed out/i.test(message)) return make('timeout', true)
  return make('unknown', false)
}

/**
 * A failure that means a catalog query referenced a column / object this product does not have
 * (ORA-00904 / 00942 / 01918, a missing PLS-00201 identifier), or SQL the product cannot parse.
 */
export function isUnknownIdentifierError(error: unknown): boolean {
  if (isDriverError(error)) return error.kind === 'syntax' || error.kind === 'not-found'
  const num = oraNumber(error)
  const message = String((error as { message?: unknown })?.message ?? '')
  if (num === 201 || MISSING_IDENTIFIER.test(message)) return true
  if (num !== undefined) return num === 904 || num === 905 || num === 906 || num === 933 || num === 934 || num === 936 || num === 942 || num === 1918
  return /ORA-00904|ORA-00905|ORA-00906|ORA-00933|ORA-00934|ORA-00936|ORA-00942|ORA-01918/i.test(message)
}

/** A statement this product does not know how to run (an unknown column / object, or SQL it cannot parse). */
export function isUnknownStatementError(error: unknown): boolean {
  if (isUnknownIdentifierError(error)) return true
  const kind = classifyOracleError(error).kind
  return kind === 'syntax' || kind === 'unsupported'
}

/** True when the server refused `CURRENT_SCHEMA` because the schema (user) does not exist (ORA-01435). */
export function isMissingSchemaError(error: unknown): boolean {
  return oraNumber(error) === 1435
}
