/** Native SQLite value ↔ canonical CellValue bridge and declared-type metadata helpers. */
import type { CellValue, ColumnMetadata, LogicalType } from '@dsh-data-center/driver-sdk/wire'
import type { ValueCodec } from '@dsh-data-center/driver-sdk/runtime'
import { base64ToBytes, bytesFromBase64Cell, bytesToBase64, cellToPlainJson, numberCell } from '@dsh-data-center/driver-sdk/cells'
import { dataError, protocolError, unsupportedError } from './errors.ts'
import type { EncodedParam, RawCell } from './protocol.ts'

export const INT64_MIN = -9223372036854775808n
export const INT64_MAX = 9223372036854775807n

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

/**
 * Numbers a declared type carries: `DECIMAL(10,2)` / `NUMERIC(8,3)` → `precision` + `scale`,
 * `VARCHAR(50)` / `CHAR(5)` → `length`; a single-argument non-character type reports `precision`
 * (the way `NUMBER(p)` does). Nothing for a type without parentheses.
 */
export function declaredTypeBounds(nativeType: string): { precision?: number; scale?: number; length?: number } {
  const match = /^\s*([A-Za-z][A-Za-z0-9_ ]*?)\s*\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)\s*$/.exec(nativeType)
  if (match === null) return {}
  const base = match[1]!.trim().toUpperCase()
  const first = Number(match[2])
  const second = match[3] === undefined ? undefined : Number(match[3])
  if (second !== undefined) return { precision: first, scale: second }
  const characterType = /^(?:N?(?:VAR)?CHAR(?:ACTER)?(?:\s+VARYING)?|VARCHAR2|NVARCHAR2|CLOB|TEXT|STRING)$/.test(base)
  return characterType ? { length: first } : { precision: first }
}

/** The table column a result column comes from, when SQLite names one (a plain column reference). */
function sourceOf(column: { readonly table?: string; readonly column?: string; readonly database?: string }): ColumnMetadata['source'] {
  if (column.table === undefined && column.column === undefined) return undefined
  return {
    ...(column.database === undefined ? {} : { namespace: column.database }),
    ...(column.table === undefined ? {} : { table: column.table }),
    ...(column.column === undefined ? {} : { column: column.column }),
  }
}

/** Columns returned by a statement have no nullability/editability metadata of their own. */
export function resultColumnMetadata(
  column: { readonly name: string; readonly nativeType: string; readonly table?: string; readonly column?: string; readonly database?: string }, index: number,
): ColumnMetadata {
  const source = sourceOf(column)
  return {
    name: column.name,
    ordinal: index + 1,
    nativeType: column.nativeType,
    logicalType: logicalTypeForNativeType(column.nativeType),
    nullable: true,
    editable: false,
    generated: false,
    identity: false,
    ...declaredTypeBounds(column.nativeType),
    ...(source === undefined ? {} : { source }),
  }
}

function opaque(raw: unknown, nativeType: string): CellValue {
  let display: string
  try { display = String(raw) } catch { display = '[unprintable]' }
  return { kind: 'opaque', typeName: nativeType || 'UNKNOWN', display }
}

/** A `RawCell` as the runner sends it over JSON lines → the canonical cell. */
function decodeWire(raw: RawCell, nativeType: string, logicalType: LogicalType | undefined): CellValue {
  if (raw === null || raw === undefined) return { kind: 'null' }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return numberCell(raw)
    return logicalType === 'integer' && Number.isSafeInteger(raw) ? { kind: 'int64', value: String(raw) } : { kind: 'number', value: raw }
  }
  if (typeof raw === 'boolean') return { kind: 'bool', value: raw }
  if (typeof raw === 'string') return logicalType === 'json' ? { kind: 'json', raw } : { kind: 'text', value: raw }
  if ('$int64' in raw) return { kind: 'int64', value: raw.$int64 }
  if ('$bytes' in raw) {
    const length = base64ToBytes(raw.$bytes).byteLength
    return { kind: 'bytes', base64: raw.$bytes, length, ...(raw.truncated === true ? { truncated: true as const } : {}) }
  }
  if ('$text' in raw) return { kind: 'text', value: raw.$text, truncated: true }
  if ('$float' in raw) return { kind: 'float-special', value: raw.$float }
  return { kind: 'opaque', typeName: nativeType || 'UNKNOWN', display: raw.$opaque }
}

export const sqliteValueCodec: ValueCodec = {
  /**
   * Decodes either a `RawCell` (the runner's JSON wire form) or an in-process native value
   * (`bigint`, `Uint8Array`, `number`, `string`) — both are SQLite values to this codec.
   */
  decode(raw: unknown, column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>): CellValue {
    const nativeType = column?.nativeType ?? ''
    const logicalType = column?.logicalType
    if (raw === null || raw === undefined) return { kind: 'null' }
    if (typeof raw === 'object' && raw !== null && !(raw instanceof Uint8Array) && !Array.isArray(raw)) {
      const shape = raw as Record<string, unknown>
      const tagged = ['$int64', '$bytes', '$text', '$float', '$opaque'].some((key) => key in shape)
      if (tagged) return decodeWire(raw as RawCell, nativeType, logicalType)
    }
    switch (typeof raw) {
      case 'bigint': return { kind: 'int64', value: raw.toString() }
      case 'boolean': return { kind: 'bool', value: raw }
      case 'number':
        // IEEE specials are their own cell kind; a finite value stays a `number`.
        if (!Number.isFinite(raw)) return numberCell(raw)
        // With statement.setReadBigInts(true), SQLite INTEGER values are bigint. A safe integer
        // JS number in an INTEGER column can only come from a controlled decoder/test double.
        if (logicalType === 'integer' && Number.isSafeInteger(raw)) return { kind: 'int64', value: String(raw) }
        return { kind: 'number', value: raw }
      // SQLite stores JSON as text: the server's own text is the cell, parsed lazily by the Client.
      case 'string': return logicalType === 'json' ? { kind: 'json', raw } : { kind: 'text', value: raw }
      case 'object':
        if (raw instanceof Uint8Array) {
          return { kind: 'bytes', base64: bytesToBase64(raw), length: raw.byteLength }
        }
        return opaque(raw, nativeType)
      default: return opaque(raw, nativeType)
    }
  },

  /**
   * Produces the runner's JSON wire parameter (`EncodedParam`): the binding itself happens in the
   * runner process, which turns `$int64` into a bigint and `$bytes` into a buffer.
   */
  encode(value: CellValue, _column?: ColumnMetadata): EncodedParam {
    if (value === null || typeof value !== 'object' || typeof (value as { kind?: unknown }).kind !== 'string') {
      throw protocolError('encode expects a canonical CellValue.')
    }
    switch (value.kind) {
      case 'null': return null
      case 'bool': return value.value ? 1 : 0
      case 'number':
        if (!Number.isFinite(value.value)) throw protocolError('SQLite cannot bind a non-finite number.')
        return value.value
      case 'int64': {
        if (!/^-?\d+$/.test(value.value)) throw protocolError('Invalid int64 cell.')
        // SQLite INTEGER is a signed 64-bit value; an int64 cell outside it is a data error, never a wrap.
        const big = BigInt(value.value)
        if (big > INT64_MAX || big < INT64_MIN) {
          throw dataError(`int64 value ${value.value} is outside the SQLite INTEGER range.`, 'DC_INT64_RANGE')
        }
        return { $int64: value.value }
      }
      case 'decimal':
        if (!/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.value)) throw protocolError('Invalid decimal cell.')
        return value.value
      case 'text': return value.value
      case 'bytes': return { $bytes: bytesToBase64(bytesFromBase64Cell(value)) }
      case 'temporal': return value.value
      // The server's own text is bound as it is; it is never parsed and re-serialised.
      case 'json': return value.raw
      case 'array': return JSON.stringify(value.value.map(cellToPlainJson))
      case 'opaque': throw unsupportedError('An opaque value cannot be bound as a SQLite parameter.', 'DC_OPAQUE_PARAMETER')
      default: throw protocolError(`Unsupported CellValue kind "${String((value as { kind?: unknown }).kind)}".`)
    }
  },
}
