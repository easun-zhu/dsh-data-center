/**
 * MySQL quoting, literal rendering, bounded reads and the shared edit builder bound to this dialect kernel.
 * String escaping depends on the session's `sql_mode`: with `NO_BACKSLASH_ESCAPES` a backslash is an
 * ordinary character and only `'` doubles, so the session builds its dialect runtime from the mode it
 * read after connecting (`createDialectRuntime`); `dialectRuntime` is the default (backslash) form.
 */
import type { CellValue, ColumnMetadata, EditBuildRequest, EditPlan, ObjectRef } from '@dsh-data-center/driver-sdk/wire'
import { buildBatchInsert, buildSimpleEdit, quoteIdentifier as quoteWith, type DialectRuntime, type EditDialectHooks } from '@dsh-data-center/driver-sdk/runtime'
import { bytesFromBase64Cell, cellToPlainJson } from '@dsh-data-center/driver-sdk/cells'
import { paginateRead, stringEscapesFromSqlMode, type StringEscapes } from './sql.ts'

export function quoteIdentifier(name: string): string {
  return quoteWith(name, '`')
}

export function qualify(ref: ObjectRef): string {
  return [...ref.namespace.filter((part) => part !== ''), ref.name].map(quoteIdentifier).join('.')
}

export function placeholder(_index: number): string {
  return '?'
}

export type { StringEscapes }

/**
 * `'…'` with the escaping the session's `sql_mode` allows: backslash escapes for `\0 \n \r \x1a` and
 * `\` itself, or — under `NO_BACKSLASH_ESCAPES` — the raw characters with only `'` doubled.
 */
export function quoteString(value: string, escapes: StringEscapes = 'backslash'): string {
  if (escapes === 'standard') return `'${value.replaceAll("'", "''")}'`
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('\0', '\\0')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\x1a', '\\Z')
    .replaceAll("'", "''")
  return `'${escaped}'`
}

export function literal(value: CellValue, column?: ColumnMetadata, escapes: StringEscapes = 'backslash'): string | undefined {
  void column
  switch (value.kind) {
    case 'null': return 'NULL'
    case 'bool': return value.value ? 'TRUE' : 'FALSE'
    case 'number':
      if (!Number.isFinite(value.value)) throw new RangeError('A non-finite number has no SQL literal.')
      return String(value.value)
    // MySQL has no literal for the IEEE specials; the exporter writes NULL and reports the column.
    case 'float-special': return undefined
    case 'int64':
      if (!/^-?\d+$/.test(value.value)) throw new RangeError('Invalid int64 value.')
      return value.value
    case 'decimal':
      if (!/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.value)) throw new RangeError('Invalid decimal value.')
      return value.value
    case 'text': return quoteString(value.value, escapes)
    case 'bytes': return `X'${Buffer.from(bytesFromBase64Cell(value)).toString('hex').toUpperCase()}'`
    case 'temporal': return quoteString(value.value, escapes)
    // The server's own JSON text, as a string literal (MySQL accepts a string for a JSON column).
    case 'json': return quoteString(value.raw, escapes)
    case 'array': return quoteString(JSON.stringify(value.value.map(cellToPlainJson)), escapes)
    case 'opaque': return undefined
  }
}

/** A session-bound dialect whose `literal()` escapes strings the way the session's `sql_mode` allows. */
export function createDialectRuntime(escapes: StringEscapes): DialectRuntime {
  return {
    quoteIdentifier,
    qualify,
    placeholder,
    paginateRead,
    literal: (value, column) => literal(value, column, escapes),
  }
}

/** The dialect for a `sql_mode` value read from the session. */
export function dialectForSqlMode(sqlMode: string): DialectRuntime {
  return createDialectRuntime(stringEscapesFromSqlMode(sqlMode))
}

/** The default (backslash escapes) runtime; a session replaces it with `dialectForSqlMode` once it knows the mode. */
export const dialectRuntime: DialectRuntime = createDialectRuntime('backslash')

/** MySQL rejects `json_column = 'text'` (a string parameter is not implicitly cast to JSON). */
function comparisonMarker(column: ColumnMetadata | undefined, bound: string): string {
  return column?.logicalType === 'json' ? `CAST(${bound} AS JSON)` : bound
}

function editHooksFor(escapes: StringEscapes): EditDialectHooks {
  return {
    quoteIdentifier, qualify, placeholder,
    literal: (value: CellValue, column?: ColumnMetadata) => literal(value, column, escapes),
    keyComparison: comparisonMarker,
  }
}

const defaultEditHooks: EditDialectHooks = editHooksFor('backslash')

export function buildEditWith(escapes: StringEscapes): (request: EditBuildRequest) => EditPlan {
  const hooks = escapes === 'backslash' ? defaultEditHooks : editHooksFor(escapes)
  return (request: EditBuildRequest): EditPlan => buildSimpleEdit(request, hooks)
}

/** A batch of single-row inserts of the same shape as one parameterised multi-row VALUES statement. */
export function buildBatchEditWith(escapes: StringEscapes): (requests: readonly EditBuildRequest[]) => EditPlan {
  const hooks = escapes === 'backslash' ? defaultEditHooks : editHooksFor(escapes)
  return (requests: readonly EditBuildRequest[]): EditPlan => buildBatchInsert(requests, hooks)
}

export const buildEdit = (request: EditBuildRequest): EditPlan => buildSimpleEdit(request, defaultEditHooks)
