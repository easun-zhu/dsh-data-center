/** PostgreSQL identifiers, placeholders, offset pagination and preview-only literal rendering. */
import type { CellValue, ObjectRef } from '@dsh-data-center/driver-sdk/wire'
import type { DialectRuntime } from '@dsh-data-center/driver-sdk/runtime'

export function quoteIdentifier(name: string): string {
  return `"${String(name).replaceAll('"', '""')}"`
}

export function qualifyObject(ref: ObjectRef): string {
  return [...ref.namespace, ref.name].map(quoteIdentifier).join('.')
}

export function placeholder(index: number): string {
  if (!Number.isInteger(index) || index < 1) throw new RangeError(`PostgreSQL placeholder index must be a positive integer: ${String(index)}`)
  return `$${index}`
}

function nonNegativeInteger(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(Math.trunc(value), Number.MAX_SAFE_INTEGER - 1)
}

/** First keyword after whitespace, comments and leading parentheses, upper-cased. */
export function firstKeyword(sql: string): string | undefined {
  let i = 0
  const n = sql.length
  while (i < n) {
    const ch = sql[i]!
    if (/\s/.test(ch) || ch === '(') { i += 1; continue }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2
      while (i < n && sql[i] !== '\n' && sql[i] !== '\r') i += 1
      continue
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2
      let depth = 1
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth += 1; i += 2 }
        else if (sql[i] === '*' && sql[i + 1] === '/') { depth -= 1; i += 2 }
        else i += 1
      }
      continue
    }
    break
  }
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i))
  return match?.[0].toUpperCase()
}

/** Only leading SELECT / VALUES / TABLE (without parameters) are safe to wrap and paginate. */
export function isWrappableRead(sql: string): boolean {
  const keyword = firstKeyword(sql)
  return keyword === 'SELECT' || keyword === 'VALUES' || keyword === 'TABLE'
}

/**
 * Wraps a read so the server returns at most limit+1 rows. `limit` is the page size; the extra
 * row is the look-ahead that tells us whether another page exists. Numbers only, never text.
 */
export function paginateRead(sql: string, limit: number, offset: number): string {
  const inner = sql.trim().replace(/;+\s*$/, '')
  const pageSize = nonNegativeInteger(limit)
  const skip = nonNegativeInteger(offset)
  return `SELECT * FROM (${inner}) AS "dc_page" LIMIT ${pageSize + 1} OFFSET ${skip}`
}

function quoteString(text: string): string { return `'${text.replaceAll("'", "''")}'` }

function bytesHex(base64: string): string { return Buffer.from(base64, 'base64').toString('hex') }

/** Canonical array cells -> PostgreSQL array literal input text (`{...}`), escaping every element. */
export function pgArrayLiteralFromCells(values: readonly CellValue[]): string {
  const items = values.map((cell): string => {
    if (cell.kind === 'null') return 'NULL'
    if (cell.kind === 'array') return pgArrayLiteralFromCells(cell.value)
    let text: string
    switch (cell.kind) {
      case 'bool': text = cell.value ? 't' : 'f'; break
      case 'number': text = String(cell.value); break
      case 'int64': case 'decimal': case 'text': case 'temporal': text = cell.value; break
      case 'json': text = JSON.stringify(cell.value); break
      case 'bytes': text = `\\x${bytesHex(cell.base64)}`; break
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
export function literal(value: CellValue, column?: { readonly logicalType?: string }): string {
  switch (value.kind) {
    case 'null': return 'NULL'
    case 'bool': return value.value ? 'TRUE' : 'FALSE'
    case 'number':
      if (!Number.isFinite(value.value)) throw new TypeError('Cannot render a non-finite number literal.')
      return String(value.value)
    case 'int64': case 'decimal': return value.value
    case 'text': return quoteString(value.value)
    case 'bytes': return `decode('${bytesHex(value.base64)}', 'hex')`
    case 'temporal': return quoteString(value.value)
    case 'json': return quoteString(JSON.stringify(value.value))
    case 'array': return quoteString(pgArrayLiteralFromCells(value.value))
    case 'opaque': throw new TypeError(`Cannot render an opaque value as a PostgreSQL literal (${value.typeName}).`)
  }
  void column
}

export const postgresDialect: DialectRuntime = {
  quoteIdentifier,
  qualify: qualifyObject,
  placeholder,
  paginateRead,
  literal,
}
