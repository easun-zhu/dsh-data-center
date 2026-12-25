/**
 * Runtime-side validation of values returned by driver facets.
 *
 * The SDK contract suite proves a driver's wire shapes in the driver's own CI, but production
 * still has to fail closed when a driver (first-party or third-party) returns something else. A
 * violation is a `protocol` failure: downstream application code never receives the malformed
 * value and the session that produced it is marked broken and destroyed.
 *
 * Statement outcomes and rows chunks are the hot path — one page can carry hundreds of thousands
 * of cells — so they are checked structurally in place without re-allocating cells. Cold facet
 * outputs (probe, catalog, planner, sessions, edit, transaction state) are normalized through the
 * SDK's zod schemas with `scan`.
 */
import { z, type ZodType } from 'zod'
import {
  columnMetadataSchema, editPlanSchema, namespaceInfoSchema, objectDescriptionSchema, objectInfoSchema, planOutcomeSchema,
  probeResultSchema, routineInfoSchema, routineSourceSchema, scan, serverSessionSchema, transactionStatusSchema,
  type ColumnMetadata, type EditPlan, type NamespaceInfo, type ObjectDescription, type ObjectInfo, type PlanOutcome,
  type ProbeResult, type ResultSet, type RowsChunk, type RoutineInfo, type RoutineSource, type ServerSession, type StatementOutcome, type TransactionStatus,
} from '@dsh-data-center/driver-sdk/wire'
import type { DriverError } from '@dsh-data-center/driver-sdk/wire'
import { asDriverError, type ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { driverFailure, errorMessage } from '../errors.ts'
import type { RuntimeLogger } from './environment.ts'

const PROBLEM_LIMIT = 220
const INT64 = /^-?\d+$/
const DECIMAL = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d{1,6})?$/
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const TEMPORAL_SUBTYPES: ReadonlySet<string> = new Set(['date', 'time', 'timestamp', 'timestamptz', 'interval'])

/** Throws the protocol failure every malformed driver value is reported as. */
export function protocolViolation(label: string, detail: string): never {
  const bounded = detail.length > PROBLEM_LIMIT ? `${detail.slice(0, PROBLEM_LIMIT - 3)}...` : detail
  throw driverFailure({ kind: 'protocol', message: `The driver returned an invalid ${label}: ${bounded}`, retryable: false })
}

function describe(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  return typeof value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/* Cold facet outputs: validated and normalized by the SDK schemas. */

export function checkedOutput<T>(schema: ZodType<T>, value: unknown, label: string): T {
  const scanned = scan(schema, value)
  if (!scanned.ok) protocolViolation(label, scanned.error)
  return scanned.value
}

export function checkedProbeResult(value: unknown): ProbeResult { return checkedOutput(probeResultSchema, value, 'probe result') }
export function checkedNamespaces(value: unknown): NamespaceInfo[] { return checkedOutput(z.array(namespaceInfoSchema), value, 'namespace list') }
export function checkedObjects(value: unknown): ObjectInfo[] { return checkedOutput(z.array(objectInfoSchema), value, 'object list') }
export function checkedObjectDescription(value: unknown): ObjectDescription { return checkedOutput(objectDescriptionSchema, value, 'object description') }
export function checkedRoutines(value: unknown): RoutineInfo[] { return checkedOutput(z.array(routineInfoSchema), value, 'routine list') }
export function checkedRoutineSource(value: unknown): RoutineSource { return checkedOutput(routineSourceSchema, value, 'routine source') }
export function checkedPlanOutcome(value: unknown): PlanOutcome { return checkedOutput(planOutcomeSchema, value, 'plan outcome') }
export function checkedServerSessions(value: unknown): ServerSession[] { return checkedOutput(z.array(serverSessionSchema), value, 'server session list') }
export function checkedEditPlan(value: unknown): EditPlan { return checkedOutput(editPlanSchema, value, 'edit plan') }
export function checkedDdlText(value: unknown): string {
  if (typeof value !== 'string') protocolViolation('DDL text', `expected a string, received ${describe(value)}`)
  return value
}
export function checkedTransactionStatus(value: unknown): TransactionStatus { return checkedOutput(transactionStatusSchema, value, 'transaction status') }
/** One result set from `continuation.next()`: validated in place like the sets of an outcome. */
export function checkedResultSet(set: unknown): ResultSet {
  checkedResultSetInPlace(set, 'result set', 0)
  return set as unknown as ResultSet
}
export function checkedCommitOutcome(value: unknown): { readonly commandTag: 'COMMIT' | 'ROLLBACK' } {
  if (!isRecord(value) || (value.commandTag !== 'COMMIT' && value.commandTag !== 'ROLLBACK')) {
    protocolViolation('commit outcome', `expected { commandTag: 'COMMIT' | 'ROLLBACK' }, received ${describe(value)}`)
  }
  return value as unknown as { readonly commandTag: 'COMMIT' | 'ROLLBACK' }
}

/* Hot path: statement outcomes and rows chunks, checked in place. */

function validJsonText(value: unknown): boolean { return typeof value === 'string' }

/** Mirrors `cellValueSchema` from the SDK wire contract without allocating a parsed copy. */
function validCell(cell: unknown, depth = 0): boolean {
  if (depth > 32 || !isRecord(cell)) return false
  switch (cell.kind) {
    case 'null': return true
    case 'bool': return typeof cell.value === 'boolean'
    case 'number': return typeof cell.value === 'number' && Number.isFinite(cell.value)
    case 'float-special': return cell.value === 'NaN' || cell.value === 'Infinity' || cell.value === '-Infinity'
    case 'int64': return typeof cell.value === 'string' && INT64.test(cell.value)
    case 'decimal':
      return typeof cell.value === 'string' && DECIMAL.test(cell.value)
        && (cell.scale === undefined || (typeof cell.scale === 'number' && Number.isInteger(cell.scale) && cell.scale >= 0))
    case 'text': return typeof cell.value === 'string' && (cell.truncated === undefined || cell.truncated === true)
    case 'bytes':
      if (typeof cell.base64 !== 'string' || !BASE64.test(cell.base64)
        || typeof cell.length !== 'number' || !Number.isInteger(cell.length) || cell.length < 0
        || (cell.truncated !== undefined && cell.truncated !== true)) return false
      // Decode length is arithmetic on the validated base64 alphabet: a declared length that
      // does not match would let a bad driver bypass the result byte accounting.
      return Math.floor(cell.base64.length * 3 / 4) - (cell.base64.endsWith('==') ? 2 : cell.base64.endsWith('=') ? 1 : 0) === cell.length
    case 'temporal':
      return typeof cell.subtype === 'string' && TEMPORAL_SUBTYPES.has(cell.subtype) && typeof cell.value === 'string'
        && (cell.precision === undefined || (typeof cell.precision === 'number' && Number.isInteger(cell.precision) && cell.precision >= 0 && cell.precision <= 9))
    case 'json': return validJsonText(cell.raw)
    case 'array':
      return (cell.elementType === undefined || typeof cell.elementType === 'string')
        && Array.isArray(cell.value) && cell.value.every((item) => validCell(item, depth + 1))
    case 'opaque':
      return typeof cell.typeName === 'string' && typeof cell.display === 'string'
        && (cell.reason === undefined || cell.reason === 'unsupported-type' || cell.reason === 'lob-truncated')
        && (cell.fullLength === undefined || (typeof cell.fullLength === 'number' && Number.isInteger(cell.fullLength) && cell.fullLength >= 0))
    default: return false
  }
}

function validRows(rows: unknown[], label: string, width?: number): void {
  for (const [rowIndex, row] of rows.entries()) {
    if (!Array.isArray(row)) protocolViolation(label, `row ${rowIndex} is not an array (${describe(row)})`)
    if (width !== undefined && row.length !== width) protocolViolation(label, `row ${rowIndex} has ${row.length} cells; expected ${width}`)
    for (const [cellIndex, cell] of row.entries()) {
      if (!validCell(cell)) protocolViolation(label, `row ${rowIndex} cell ${cellIndex} is not a canonical cell value`)
    }
  }
}

function checkedColumns(columns: unknown[]): readonly ColumnMetadata[] {
  for (const [index, column] of columns.entries()) {
    const parsed = columnMetadataSchema.safeParse(column)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      protocolViolation('statement outcome', `column ${index}: ${issue === undefined ? 'invalid column metadata' : `${issue.path.join('.') || '<root>'}: ${issue.message}`}`)
    }
  }
  return columns as readonly ColumnMetadata[]
}

function validWarnings(warnings: unknown, label: string): void {
  if (!Array.isArray(warnings)) protocolViolation(label, 'warnings must be an array')
  for (const [index, entry] of warnings.entries()) {
    if (!isRecord(entry) || (entry.level !== 'info' && entry.level !== 'notice' && entry.level !== 'warning') || typeof entry.message !== 'string'
      || (entry.code !== undefined && typeof entry.code !== 'string') || (entry.sqlState !== undefined && typeof entry.sqlState !== 'string')) {
      protocolViolation(label, `warning ${index} is not a diagnostic`)
    }
  }
}

/** Checks one result set in place: shape, row width against its own columns, `hasMore` only with columns, counters. */
function checkedResultSetInPlace(set: unknown, label: string, index: number): void {
  const at = `${label} results[${index}]`
  if (!isRecord(set)) protocolViolation(at, `expected an object, received ${describe(set)}`)
  validWarnings(set.warnings, at)
  if (set.kind === 'status') {
    if (typeof set.commandTag !== 'string') protocolViolation(at, 'commandTag must be a string')
    if (typeof set.affectedRows !== 'number' || !Number.isInteger(set.affectedRows) || set.affectedRows < 0) protocolViolation(at, 'affectedRows must be a non-negative integer')
    if (set.changedRows !== undefined && (typeof set.changedRows !== 'number' || !Number.isInteger(set.changedRows) || set.changedRows < 0)) protocolViolation(at, 'changedRows must be a non-negative integer')
    if (set.insertId !== undefined && typeof set.insertId !== 'string') protocolViolation(at, 'insertId must be a string')
    return
  }
  if (set.kind !== 'rows') protocolViolation(at, `kind must be rows or status, received ${describe(set.kind)}`)
  if (!Array.isArray(set.columns)) protocolViolation(at, `columns must be an array, received ${describe(set.columns)}`)
  const columns = checkedColumns(set.columns)
  if (!Array.isArray(set.rows)) protocolViolation(at, `rows must be an array, received ${describe(set.rows)}`)
  if (typeof set.hasMore !== 'boolean') protocolViolation(at, 'hasMore must be a boolean')
  if (typeof set.commandTag !== 'string') protocolViolation(at, 'commandTag must be a string')
  validRows(set.rows, at, columns.length)
  if (set.hasMore && columns.length === 0) protocolViolation(at, 'hasMore is true without columns')
}

/**
 * The v3 statement outcome: at least one result set, each checked in place, and optional OUT
 * parameters as canonical cells. `results.length` may exceed one (`CALL`, anonymous blocks).
 */
export function checkedStatementOutcome(value: unknown): StatementOutcome {
  const label = 'statement outcome'
  if (!isRecord(value)) protocolViolation(label, `expected an object, received ${describe(value)}`)
  if (!Array.isArray(value.results) || value.results.length === 0) protocolViolation(label, 'results must be a non-empty array')
  value.results.forEach((set, index) => checkedResultSetInPlace(set, label, index))
  if (value.outParams !== undefined) {
    if (!isRecord(value.outParams)) protocolViolation(label, `outParams must be an object, received ${describe(value.outParams)}`)
    for (const [name, cell] of Object.entries(value.outParams)) {
      if (!validCell(cell)) protocolViolation(label, `outParam ${name} is not a canonical cell value`)
    }
  }
  return value as unknown as StatementOutcome
}

export function checkedRowsChunk(value: unknown): RowsChunk {
  const label = 'rows chunk'
  if (!isRecord(value)) protocolViolation(label, `expected an object, received ${describe(value)}`)
  if (!Array.isArray(value.rows)) protocolViolation(label, `rows must be an array, received ${describe(value.rows)}`)
  if (typeof value.hasMore !== 'boolean') protocolViolation(label, 'hasMore must be a boolean')
  validWarnings(value.warnings, label)
  validRows(value.rows, label)
  if (value.hasMore && value.rows.length === 0) protocolViolation(label, 'hasMore is true without rows')
  return value as unknown as RowsChunk
}

/* Error classification: a broken classifier degrades to `unknown`, never throws. */

/**
 * Calls the driver-owned classifier defensively. `ProductRuntime.classifyError` is part of the
 * trusted DriverPack, but a bug there must still surface as a classified `unknown` failure instead
 * of escaping as a raw error or producing a `DriverError` with an unsupported kind.
 */
export function classifyDriverError(runtime: ProductRuntime, error: unknown, logger?: RuntimeLogger): DriverError {
  try {
    const classified = asDriverError(runtime.classifyError(error))
    if (classified !== undefined) return classified
    logger?.warn?.(`db.driver.classify-invalid: the driver returned a malformed DriverError (${describe(classified)})`)
  } catch (classifierFailure) {
    logger?.warn?.(`db.driver.classify-failed: ${errorMessage(classifierFailure)}`)
  }
  return { kind: 'unknown', message: errorMessage(error), retryable: false }
}
