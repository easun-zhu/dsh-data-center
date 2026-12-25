/** SQLite quoting, placeholders, read pagination and preview-safe literals. */
import type { CellValue, ColumnMetadata, ObjectRef } from '@dsh-data-center/driver-sdk/wire'
import { bytesFromBase64Cell, cellToPlainJson } from '@dsh-data-center/driver-sdk/cells'
import { quoteIdentifier as quoteWith, type DialectRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { unsupportedError } from './errors.ts'
import { INT64_MAX, INT64_MIN } from './values.ts'

export function quoteIdentifier(name: string): string {
  return quoteWith(name, '"')
}

function literalText(value: string): string {
  // SQLite string literals only double the single quote. NUL cannot appear in a SQL text literal,
  // so a string carrying one is rendered as an exact UTF-8 blob cast (still only for previews).
  if (value.includes('\u0000')) return `CAST(X'${Buffer.from(value, 'utf8').toString('hex')}' AS TEXT)`
  return `'${value.replaceAll("'", "''")}'`
}

export function literal(value: CellValue, _column?: ColumnMetadata): string | undefined {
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
      // SQLite INTEGER is signed 64-bit. A wider bare literal would silently become a REAL; like
      // opaque / IEEE specials it has no exact literal form, so the exporter can write NULL and count it.
      if (BigInt(value.value) < INT64_MIN || BigInt(value.value) > INT64_MAX) return undefined
      return value.value
    case 'decimal':
      if (!/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.value)) throw unsupportedError('Invalid decimal cell.', 'DC_BAD_CELL')
      return value.value
    case 'text': return literalText(value.value)
    case 'bytes': {
      const bytes = bytesFromBase64Cell(value)
      return `X'${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex')}'`
    }
    case 'temporal': return literalText(value.value)
    case 'json': return literalText(value.raw)
    case 'array': return literalText(JSON.stringify(value.value.map(cellToPlainJson)))
    // SQLite has no literal for opaque native values or the IEEE specials; the exporter writes NULL and reports it.
    case 'float-special': case 'opaque': return undefined
    default: throw unsupportedError(`Cannot render CellValue kind "${String((value as { kind?: unknown }).kind)}".`, 'DC_BAD_CELL')
  }
}

export const sqliteDialect: DialectRuntime = {
  quoteIdentifier,
  qualify(ref: ObjectRef): string {
    const namespace = ref.namespace.length > 0 ? ref.namespace : ['main']
    return `${namespace.map(quoteIdentifier).join('.')}.${quoteIdentifier(ref.name)}`
  },
  placeholder(_index: number): string { return '?' },
  literal,
}
