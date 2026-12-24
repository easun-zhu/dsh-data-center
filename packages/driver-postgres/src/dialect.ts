/** PostgreSQL identifiers, placeholders, cursor-eligible reads and preview-only literal rendering. */
import type { CellValue, ColumnMetadata, ObjectRef } from '@dsh-data-center/driver-sdk/wire'
import { leadingKeyword as scanLeadingKeyword, quoteIdentifier as quoteWith, type DialectRuntime, type SqlTriviaSyntax } from '@dsh-data-center/driver-sdk/runtime'
import { bytesFromBase64Cell } from '@dsh-data-center/driver-sdk/cells'
import { postgresProduct } from './manifest.ts'

export function quoteIdentifier(name: string): string {
  return quoteWith(name, '"')
}

export function qualifyObject(ref: ObjectRef): string {
  return [...ref.namespace, ref.name].map(quoteIdentifier).join('.')
}

export function placeholder(index: number): string {
  if (!Number.isInteger(index) || index < 1) throw new RangeError(`PostgreSQL placeholder index must be a positive integer: ${String(index)}`)
  return `$${index}`
}

/** The type name without modifiers, array brackets or a schema qualifier, lower-cased. */
function postgresNativeBase(nativeType: string): string {
  let name = nativeType.trim().toLowerCase().replace(/"/g, '')
  while (name.endsWith('[]')) name = name.slice(0, -2).trim()
  name = name.replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim()
  const dot = name.lastIndexOf('.')
  if (dot >= 0) name = name.slice(dot + 1).trim()
  return name
}

/**
 * Optimistic concurrency compares the old row with `column = $n`. PostgreSQL has no `=` for
 * `json` (only `jsonb`) or `xml`, so those columns stay out of the WHERE clause. `xml` is carried
 * as logicalType `text` by the catalog, hence the native-type check; binary and unclassified
 * columns never take part either.
 */
export function postgresComparable(column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>): boolean {
  if (column.logicalType === 'bytes' || column.logicalType === 'unknown') return false
  const base = postgresNativeBase(column.nativeType)
  if (base === 'json' || base === 'xml' || base === '_json' || base === '_xml') return false
  if (column.logicalType === 'json') return base === 'jsonb' || base === '_jsonb'
  return true
}

/** Comment facts of the manifest, as the SDK's lexical scanners take them. */
export const POSTGRES_TRIVIA: SqlTriviaSyntax = Object.freeze({
  lineComments: postgresProduct.authoring.lineComments,
  blockComments: postgresProduct.authoring.blockComments,
  lineCommentRequiresWhitespace: postgresProduct.authoring.lineCommentRequiresWhitespace,
  executableComments: postgresProduct.authoring.executableComments,
})

/** First keyword after whitespace, comments and leading parentheses, upper-cased. */
export function firstKeyword(sql: string): string | undefined {
  return scanLeadingKeyword(sql, POSTGRES_TRIVIA, { skipParentheses: true })
}

/**
 * Leading SELECT / VALUES / TABLE are row-returning reads a server-side portal can own. The SQL is
 * executed exactly as written (no wrapping), so bound parameters are allowed; WITH is left to the
 * ordinary path because a data-modifying CTE is not a read.
 */
export function isCursorRead(sql: string): boolean {
  const keyword = firstKeyword(sql)
  return keyword === 'SELECT' || keyword === 'VALUES' || keyword === 'TABLE'
}

function quoteString(text: string): string { return `'${text.replaceAll("'", "''")}'` }

function bytesHex(cell: Extract<CellValue, { kind: 'bytes' }>): string { return Buffer.from(bytesFromBase64Cell(cell)).toString('hex') }

/** Canonical array cells -> PostgreSQL array literal input text (`{...}`), escaping every element. */
export function pgArrayLiteralFromCells(values: readonly CellValue[]): string {
  const items = values.map((cell): string => {
    if (cell.kind === 'null') return 'NULL'
    if (cell.kind === 'array') return pgArrayLiteralFromCells(cell.value)
    let text: string
    switch (cell.kind) {
      case 'bool': text = cell.value ? 't' : 'f'; break
      case 'number': text = String(cell.value); break
      case 'float-special': text = cell.value; break
      case 'int64': case 'decimal': case 'text': case 'temporal': text = cell.value; break
      case 'json': text = cell.raw; break
      case 'bytes': text = `\\x${bytesHex(cell)}`; break
      case 'opaque': throw new TypeError(`Cannot render an opaque value as a PostgreSQL array element (${cell.typeName}).`)
    }
    return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  })
  return `{${items.join(',')}}`
}

/**
 * Preview-only literal rendering. Execution always binds parameters; this exists so an edit
 * preview is complete SQL. Standard-conforming string literals ('' quoting, literal backslashes),
 * which matches the manifest's `stringEscape: 'standard'` and PG's modern default.
 */
export function literal(value: CellValue, column?: { readonly logicalType?: string }): string | undefined {
  switch (value.kind) {
    case 'null': return 'NULL'
    case 'bool': return value.value ? 'TRUE' : 'FALSE'
    case 'number':
      if (!Number.isFinite(value.value)) throw new TypeError('Cannot render a non-finite number literal.')
      return String(value.value)
    // PostgreSQL spells the IEEE specials as float8 text.
    case 'float-special': return `'${value.value}'::float8`
    case 'int64': case 'decimal': return value.value
    case 'text': return quoteString(value.value)
    case 'bytes': return `decode('${bytesHex(value)}', 'hex')`
    case 'temporal': return quoteString(value.value)
    case 'json': return quoteString(value.raw)
    case 'array': return quoteString(pgArrayLiteralFromCells(value.value))
    case 'opaque': return undefined
  }
  void column
}

export const postgresDialect: DialectRuntime = {
  quoteIdentifier,
  qualify: qualifyObject,
  placeholder,
  literal,
}
