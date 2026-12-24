/** Native SQLite value ↔ canonical CellValue bridge and declared-type metadata helpers. */
import type { CellValue, ColumnMetadata, LogicalType } from '@dsh-data-center/driver-sdk/wire'
import type { ValueCodec } from '@dsh-data-center/driver-sdk/runtime'
import { bytesFromBase64Cell, bytesToBase64, cellToPlainJson, numberCell } from '@dsh-data-center/driver-sdk/cells'
import { protocolError, unsupportedError } from './errors.ts'

export function logicalTypeForNativeType(nativeType: string): LogicalType {
  const declared = nativeType.trim().toUpperCase()
  if (declared === '') return 'unknown'
  const base = declared.replace(/\s*\(.*$/, '').trim()
  if (base === 'BOOL' || base === 'BOOLEAN') return 'bool'
  if (base.includes('JSON')) return 'json'
  if (base === 'DATE') return 'date'
  if (base === 'TIME') return 'time'
  if (base.includes('TIMESTAMPTZ') || base.includes('TIMESTAMP WITH TIME ZONE')) return 'timestamptz'
  if (base.includes('DATETIME') || base.includes('TIMESTAMP')) return 'timestamp'
  if (base === 'INTERVAL') return 'interval'
  if (base.includes('DECIMAL') || base === 'MONEY' || base === 'NUMERIC') return 'decimal'
  if (base.includes('INT')) return 'integer'
  if (base.includes('CHAR') || base.includes('CLOB') || base.includes('TEXT')) return 'text'
  if (base.includes('BLOB') || base === 'BINARY' || base === 'VARBINARY') return 'bytes'
  if (base.includes('REAL') || base.includes('FLOA') || base.includes('DOUB')) return 'number'
  return 'unknown'
}

/** Columns returned by a statement have no nullability/editability metadata of their own. */
export function resultColumnMetadata(
  column: { readonly name: string; readonly nativeType: string }, index: number,
): ColumnMetadata {
  return {
    name: column.name,
    ordinal: index + 1,
    nativeType: column.nativeType,
    logicalType: logicalTypeForNativeType(column.nativeType),
    nullable: true,
    editable: false,
    generated: false,
    identity: false,
  }
}

function opaque(raw: unknown, nativeType: string): CellValue {
  let display: string
  try { display = String(raw) } catch { display = '[unprintable]' }
  return { kind: 'opaque', typeName: nativeType || 'UNKNOWN', display }
}

export const sqliteValueCodec: ValueCodec = {
  decode(raw: unknown, column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>): CellValue {
    const nativeType = column?.nativeType ?? ''
    if (raw === null || raw === undefined) return { kind: 'null' }
    switch (typeof raw) {
      case 'bigint': return { kind: 'int64', value: raw.toString() }
      case 'boolean': return { kind: 'bool', value: raw }
      case 'number':
        // IEEE specials are their own cell kind; a finite value stays a `number`.
        if (!Number.isFinite(raw)) return numberCell(raw)
        // With statement.setReadBigInts(true), SQLite INTEGER values are bigint. A safe integer
        // JS number in an INTEGER column can only come from a controlled decoder/test double.
        if (column?.logicalType === 'integer' && Number.isSafeInteger(raw)) return { kind: 'int64', value: String(raw) }
        return { kind: 'number', value: raw }
      // SQLite stores JSON as text: the server's own text is the cell, parsed lazily by the Client.
      case 'string': return column?.logicalType === 'json' ? { kind: 'json', raw } : { kind: 'text', value: raw }
      case 'object':
        if (raw instanceof Uint8Array) {
          return { kind: 'bytes', base64: bytesToBase64(raw), length: raw.byteLength }
        }
        return opaque(raw, nativeType)
      default: return opaque(raw, nativeType)
    }
  },

  encode(value: CellValue, _column?: ColumnMetadata): unknown {
    if (value === null || typeof value !== 'object' || typeof (value as { kind?: unknown }).kind !== 'string') {
      throw protocolError('encode expects a canonical CellValue.')
    }
    switch (value.kind) {
      case 'null': return null
      case 'bool': return value.value ? 1 : 0
      case 'number':
        if (!Number.isFinite(value.value)) throw protocolError('SQLite cannot bind a non-finite number.')
        return value.value
      case 'int64':
        if (!/^-?\d+$/.test(value.value)) throw protocolError('Invalid int64 cell.')
        return BigInt(value.value)
      case 'decimal':
        if (!/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.value)) throw protocolError('Invalid decimal cell.')
        return value.value
      case 'text': return value.value
      case 'bytes': return bytesFromBase64Cell(value)
      case 'temporal': return value.value
      // The server's own text is bound as it is; it is never parsed and re-serialised.
      case 'json': return value.raw
      case 'array': return JSON.stringify(value.value.map(cellToPlainJson))
      case 'opaque': throw unsupportedError('An opaque value cannot be bound as a SQLite parameter.', 'DC_OPAQUE_PARAMETER')
      default: throw protocolError(`Unsupported CellValue kind "${String((value as { kind?: unknown }).kind)}".`)
    }
  },
}
