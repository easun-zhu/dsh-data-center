/** SQLite quoting, placeholders, read pagination and preview-safe literals. */
import type { CellValue, ColumnMetadata, ObjectRef } from '@dsh-data-center/driver-sdk/wire'
import type { DialectRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { bytesFromBase64Cell, cellToJson } from './values.ts'
import { unsupportedError } from './errors.ts'

export function quoteIdentifier(name: string): string {
  return `"${String(name).replaceAll('"', '""')}"`
}

function literalText(value: string): string {
  // SQLite string literals only double the single quote. NUL cannot appear in a SQL text literal,
  // so a string carrying one is rendered as an exact UTF-8 blob cast (still only for previews).
  if (value.includes('\u0000')) return `CAST(X'${Buffer.from(value, 'utf8').toString('hex')}' AS TEXT)`
  return `'${value.replaceAll("'", "''")}'`
}

export function literal(value: CellValue, _column?: ColumnMetadata): string {
  if (value === null || typeof value !== 'object' || typeof (value as { kind?: unknown }).kind !== 'string') {
    throw unsupportedError('Cannot render a non-CellValue as a SQLite literal.', 'DC_BAD_CELL')
  }
  switch (value.kind) {
    case 'null': return 'NULL'
    case 'bool': return value.value ? '1' : '0'
    case 'number':
      if (!Number.isFinite(value.value)) throw unsupportedError('Cannot render a non-finite number as a SQLite literal.', 'DC_BAD_CELL')
      return Object.is(value.value, -0) ? '0' : String(value.value)
    case 'int64':
      if (!/^-?\d+$/.test(value.value)) throw unsupportedError('Invalid int64 cell.', 'DC_BAD_CELL')
      return value.value
    case 'decimal':
      if (!/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.value)) throw unsupportedError('Invalid decimal cell.', 'DC_BAD_CELL')
      return value.value
    case 'text': return literalText(value.value)
    case 'bytes': {
      const bytes = bytesFromBase64Cell(value.base64, value.length)
      return `X'${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex')}'`
    }
    case 'temporal': return literalText(value.value)
    case 'json': return literalText(JSON.stringify(value.value))
    case 'array': return literalText(JSON.stringify(value.value.map(cellToJson)))
    case 'opaque': throw unsupportedError('An opaque value cannot be rendered as a SQLite literal.', 'DC_OPAQUE_LITERAL')
    default: throw unsupportedError(`Cannot render CellValue kind "${String((value as { kind?: unknown }).kind)}".`, 'DC_BAD_CELL')
  }
}

function nonNegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${label} must be a non-negative safe integer.`)
  return value
}

export const sqliteDialect: DialectRuntime = {
  quoteIdentifier,
  qualify(ref: ObjectRef): string {
    const namespace = ref.namespace.length > 0 ? ref.namespace : ['main']
    return `${namespace.map(quoteIdentifier).join('.')}.${quoteIdentifier(ref.name)}`
  },
  placeholder(_index: number): string { return '?' },
  paginateRead(sql: string, limit: number, offset: number): string {
    nonNegativeInteger(limit, 'limit')
    nonNegativeInteger(offset, 'offset')
    if (limit >= Number.MAX_SAFE_INTEGER) throw new RangeError('limit is too large to ask for one more row.')
    const body = sql.trim().replace(/;+\s*$/, '')
    return `SELECT * FROM (${body}) AS "dc_page" LIMIT ${limit + 1} OFFSET ${offset}`
  },
  literal,
}
