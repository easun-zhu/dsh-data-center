/**
 * JDBC wire values ↔ canonical CellValues (design §6.3). The bridge reads every cell through a
 * typed getter and tags what JSON cannot carry as itself (`$int64`, `$decimal`, `$temporal`,
 * `$json`, `$bytes`, `$float`, `$text`, `$opaque`); this module turns those tags into the SDK's
 * cell kinds and the SDK's cells into the bridge's `EncodedParam`s.
 */
import type { CellValue, ColumnMetadata, LogicalType } from '@dsh-data-center/driver-sdk/wire'
import type { ValueCodec } from '@dsh-data-center/driver-sdk/runtime'
import { base64ToBytes, bytesFromBase64Cell, bytesToBase64, cellToPlainJson, numberCell } from '@dsh-data-center/driver-sdk/cells'
import type { EncodedParam, PlainValue, RawCell, RawColumn } from './protocol.ts'
import { dataError, protocolError, unsupportedError } from './errors.ts'

const INT64_MIN = -9223372036854775808n
const INT64_MAX = 9223372036854775807n

/** A bridge column as the SDK's result-column metadata; `editable` follows from a known table column. */
export function columnMetadataOf(raw: RawColumn, index: number): ColumnMetadata {
  const generated = raw.autoIncrement === true
  return {
    name: raw.name,
    ...(raw.label === undefined ? {} : { label: raw.label }),
    ordinal: index + 1,
    nativeType: raw.nativeType,
    logicalType: raw.logicalType,
    nullable: raw.nullable,
    editable: raw.source?.table !== undefined && !generated,
    generated,
    identity: generated,
    ...(raw.precision === undefined ? {} : { precision: raw.precision }),
    ...(raw.scale === undefined ? {} : { scale: raw.scale }),
    ...(raw.length === undefined ? {} : { length: raw.length }),
    ...(raw.unsigned === true ? { unsigned: true } : {}),
    ...(raw.source === undefined ? {} : { source: raw.source }),
  }
}

function decodeWire(raw: RawCell, column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>): CellValue {
  if (raw === null || raw === undefined) return { kind: 'null' }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return numberCell(raw)
    return column.logicalType === 'integer' && Number.isSafeInteger(raw) ? { kind: 'int64', value: String(raw) } : { kind: 'number', value: raw }
  }
  if (typeof raw === 'boolean') return { kind: 'bool', value: raw }
  if (typeof raw === 'string') return column.logicalType === 'json' ? { kind: 'json', raw } : { kind: 'text', value: raw }
  if ('$int64' in raw) return { kind: 'int64', value: raw.$int64 }
  if ('$bytes' in raw) {
    const length = base64ToBytes(raw.$bytes).byteLength
    return { kind: 'bytes', base64: raw.$bytes, length, ...(raw.truncated === true ? { truncated: true } : {}) }
  }
  if ('$text' in raw) return { kind: 'text', value: raw.$text, truncated: true }
  if ('$float' in raw) return { kind: 'float-special', value: raw.$float }
  if ('$decimal' in raw) return { kind: 'decimal', value: raw.$decimal, ...(raw.scale === 0 ? {} : { scale: raw.scale }) }
  if ('$temporal' in raw) return { kind: 'temporal', subtype: raw.$temporal, value: raw.value }
  if ('$json' in raw) return { kind: 'json', raw: raw.$json }
  return { kind: 'opaque', typeName: raw.$opaque || column.nativeType || 'UNKNOWN', display: raw.display, reason: 'unsupported-type' }
}

export const jdbcValueCodec: ValueCodec = {
  decode(raw: unknown, column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>): CellValue {
    if (raw === null || raw === undefined) return { kind: 'null' }
    if (typeof raw === 'object' && !Array.isArray(raw) && !(raw instanceof Uint8Array)) return decodeWire(raw as RawCell, column)
    return decodeWire(raw as RawCell, column)
  },

  encode(value: CellValue, _column?: ColumnMetadata): EncodedParam {
    if (value === null || typeof value !== 'object' || typeof (value as { kind?: unknown }).kind !== 'string') {
      throw protocolError('encode expects a canonical CellValue.')
    }
    switch (value.kind) {
      case 'null': return null
      case 'bool': return value.value
      case 'number':
        if (!Number.isFinite(value.value)) throw unsupportedError('JDBC cannot bind NaN or infinity as a plain parameter.', 'DC_JDBC_SPECIAL')
        return value.value
      case 'int64': {
        if (!/^-?\d+$/.test(value.value)) throw protocolError('Invalid int64 cell.')
        const big = BigInt(value.value)
        if (big > INT64_MAX || big < INT64_MIN) throw dataError(`int64 value ${value.value} is outside the JDBC BIGINT range.`, 'DC_INT64_RANGE')
        return { $int64: value.value }
      }
      case 'decimal':
        if (!/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.value)) throw protocolError('Invalid decimal cell.')
        return { $decimal: value.value }
      case 'text': return value.value
      case 'bytes': return { $bytes: bytesToBase64(bytesFromBase64Cell(value)) }
      case 'temporal': return { $temporal: value.subtype, value: value.value }
      case 'json': return { $json: value.raw }
      // A JSON array binds as its text: drivers that accept it (PG json, MySQL json) do; a real SQL
      // array would need createArrayOf, which the generic depth does not attempt.
      case 'array': return { $json: JSON.stringify(value.value.map(cellToPlainJson)) }
      case 'float-special': throw unsupportedError('JDBC cannot bind NaN or infinity as a plain parameter.', 'DC_JDBC_SPECIAL')
      case 'opaque': throw unsupportedError('An opaque value cannot be bound as a JDBC parameter.', 'DC_OPAQUE_PARAMETER')
      default: throw protocolError(`Unsupported CellValue kind "${String((value as { kind?: unknown }).kind)}".`)
    }
  },
}

/**
 * A typed bridge value normalized at the native-pack boundary. Safe integers stay numbers,
 * unsafe int64 values become exact decimal strings, decimals stay decimal strings, and the other
 * tags lose only their wire envelope.
 */
export function plainValueOf(value: PlainValue): string | number | boolean | null {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return value
  if ('$int64' in value) {
    const integer = BigInt(value.$int64)
    return integer >= BigInt(Number.MIN_SAFE_INTEGER) && integer <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(integer) : value.$int64
  }
  if ('$float' in value) return value.$float === 'NaN' ? Number.NaN : value.$float === 'Infinity' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY
  if ('$decimal' in value) return value.$decimal
  if ('$bytes' in value) return value.$bytes
  if ('$text' in value) return value.$text
  if ('$temporal' in value) return value.value
  if ('$json' in value) return value.$json
  return value.display
}

export function logicalTypeMatches(logicalType: LogicalType, nativeType: string): boolean {
  return logicalType !== 'unknown' || nativeType !== ''
}

/** `java.sql.Types` code + the driver's type name → the SDK's logical type (the bridge's own mapping, for metadata rows). */
export function logicalTypeForJdbcType(code: number, typeName: string): LogicalType {
  const lower = (typeName ?? '').toLowerCase()
  if (lower.includes('json')) return 'json'
  if (lower.includes('interval')) return 'interval'
  if (code === 100 || code === 101 || lower.includes('binary_float') || lower.includes('binary_double')) return 'number'
  if (code === -101 || code === -102 || (lower.includes('timestamp') && lower.includes('time zone'))) return 'timestamptz'
  if (code === -8 || lower === 'rowid' || lower === 'urowid') return 'text'
  switch (code) {
    case -7: case 16: return 'bool'                       // BIT, BOOLEAN
    case -6: case 5: case 4: case -5: return 'integer'    // TINYINT, SMALLINT, INTEGER, BIGINT
    case 7: case 6: case 8: return 'number'               // REAL, FLOAT, DOUBLE
    case 2: case 3: return 'decimal'                      // NUMERIC, DECIMAL
    case -2: case -3: case 2004: return 'bytes'           // BINARY, VARBINARY, BLOB
    case 91: return 'date'
    case 92: case 2013: return 'time'
    case 93: return 'timestamp'
    case 2014: return 'timestamptz'
    case 2003: return 'array'
    case 1111: case 2000: case 2002: case 2001: case 2009: return 'unknown' // OTHER, JAVA_OBJECT, STRUCT, DISTINCT, SQLXML
    case 1: case 12: case -1: case -15: case -16: case 2005: case 2011: return 'text' // CHAR, VARCHAR, LONGVARCHAR, NCHAR, NVARCHAR, LONGNVARCHAR, CLOB, NCLOB
    default: return 'text'
  }
}
