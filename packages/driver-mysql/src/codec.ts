/** MySQL wire values → canonical CellValue, column metadata, and parameter encoding. */
import type { CellValue, ColumnMetadata, JsonValue, LogicalType } from '@dsh-data-center/driver-sdk/wire'
import type { ValueCodec } from '@dsh-data-center/driver-sdk/runtime'

export interface FieldLike {
  readonly name: string
  readonly type?: number
  readonly columnType?: number
  readonly flags?: number | readonly string[]
  readonly charsetNr?: number
  readonly characterSet?: number
  readonly columnLength?: number
}

interface TypeInfo { readonly native: string; readonly logical: LogicalType }

/** MySQL protocol type codes (mysql2's `Types`) → native name and canonical logical type. */
export const TYPE_INFO: Readonly<Record<number, TypeInfo>> = {
  0: { native: 'DECIMAL', logical: 'decimal' },
  1: { native: 'TINYINT', logical: 'integer' },
  2: { native: 'SMALLINT', logical: 'integer' },
  3: { native: 'INT', logical: 'integer' },
  4: { native: 'FLOAT', logical: 'number' },
  5: { native: 'DOUBLE', logical: 'number' },
  6: { native: 'NULL', logical: 'unknown' },
  7: { native: 'TIMESTAMP', logical: 'timestamp' },
  8: { native: 'BIGINT', logical: 'integer' },
  9: { native: 'MEDIUMINT', logical: 'integer' },
  10: { native: 'DATE', logical: 'date' },
  11: { native: 'TIME', logical: 'time' },
  12: { native: 'DATETIME', logical: 'timestamp' },
  13: { native: 'YEAR', logical: 'integer' },
  14: { native: 'DATE', logical: 'date' },
  15: { native: 'VARCHAR', logical: 'text' },
  16: { native: 'BIT', logical: 'bytes' },
  17: { native: 'TIMESTAMP', logical: 'timestamp' },
  18: { native: 'DATETIME', logical: 'timestamp' },
  19: { native: 'TIME', logical: 'time' },
  20: { native: 'TYPED_ARRAY', logical: 'unknown' },
  243: { native: 'INVALID', logical: 'unknown' },
  244: { native: 'BOOL', logical: 'integer' },
  245: { native: 'JSON', logical: 'json' },
  246: { native: 'DECIMAL', logical: 'decimal' },
  247: { native: 'ENUM', logical: 'text' },
  248: { native: 'SET', logical: 'text' },
  249: { native: 'TINYBLOB', logical: 'bytes' },
  250: { native: 'MEDIUMBLOB', logical: 'bytes' },
  251: { native: 'LONGBLOB', logical: 'bytes' },
  252: { native: 'BLOB', logical: 'bytes' },
  253: { native: 'VARCHAR', logical: 'text' },
  254: { native: 'CHAR', logical: 'text' },
  255: { native: 'GEOMETRY', logical: 'bytes' },
}

const NOT_NULL = 1
const BINARY_FLAG = 128
const ENUM_FLAG = 256
const AUTO_INCREMENT = 512
const SET_FLAG = 2048
const BINARY_CHARSET = 63

function hasFlag(flags: FieldLike['flags'], name: string, bit: number): boolean {
  if (typeof flags === 'number') return (flags & bit) !== 0
  if (Array.isArray(flags)) return flags.includes(name) || flags.includes(`${name}_FLAG`)
  return false
}

export function columnFromField(field: FieldLike, ordinal: number): ColumnMetadata {
  const code = field.type ?? field.columnType ?? -1
  const base = TYPE_INFO[code] ?? { native: `TYPE_${code}`, logical: 'unknown' as const }
  let nativeType = base.native
  let logicalType = base.logical
  const charset = field.charsetNr ?? field.characterSet
  // charset 63 is the binary collation; BINARY_FLAG alone is also set on some _bin text collations.
  const binaryCharset = charset === BINARY_CHARSET || (charset === undefined && hasFlag(field.flags, 'BINARY', BINARY_FLAG))
  const enumOrSet = hasFlag(field.flags, 'ENUM', ENUM_FLAG) || hasFlag(field.flags, 'SET', SET_FLAG)
  if (binaryCharset && !enumOrSet && (code === 15 || code === 253 || code === 254)) {
    nativeType = code === 254 ? 'BINARY' : `VARBINARY`
    logicalType = 'bytes'
  }
  const nullable = !hasFlag(field.flags, 'NOT_NULL', NOT_NULL)
  const generated = false
  return {
    name: field.name,
    ordinal,
    nativeType,
    logicalType,
    nullable,
    editable: logicalType !== 'unknown',
    generated,
    identity: hasFlag(field.flags, 'AUTO_INCREMENT', AUTO_INCREMENT),
  }
}

export function columnsFromFields(fields: readonly FieldLike[] | undefined | null): ColumnMetadata[] {
  return (fields ?? []).map((field, index) => columnFromField(field, index))
}

const INTEGER_TYPES = new Set(['tinyint', 'smallint', 'mediumint', 'int', 'integer', 'bigint', 'year'])
const DECIMAL_TYPES = new Set(['decimal', 'numeric', 'dec', 'fixed'])
const NUMBER_TYPES = new Set(['float', 'double', 'real'])
const BYTE_TYPES = new Set([
  'binary', 'varbinary', 'tinyblob', 'blob', 'mediumblob', 'longblob', 'bit', 'geometry', 'point', 'linestring',
  'polygon', 'multipoint', 'multilinestring', 'multipolygon', 'geometrycollection',
])

/** information_schema DATA_TYPE / COLUMN_TYPE → canonical logical type (MySQL has no array type). */
export function logicalTypeForDataType(dataType: string, columnType?: string): LogicalType {
  const type = dataType.trim().toLowerCase()
  if (type === '' || type === 'unknown') return 'unknown'
  if (type === 'json') return 'json'
  if (INTEGER_TYPES.has(type)) return 'integer'
  if (DECIMAL_TYPES.has(type)) return 'decimal'
  if (NUMBER_TYPES.has(type)) return 'number'
  if (BYTE_TYPES.has(type)) return 'bytes'
  if (type === 'date') return 'date'
  if (type === 'time') return 'time'
  if (type === 'datetime' || type === 'timestamp') return 'timestamp'
  void columnType
  return 'text'
}

/** information_schema EXTRA → generated flag. DEFAULT_GENERATED is an expression default, not a generated column. */
export function isGeneratedExtra(extra: string): boolean {
  const upper = extra.toUpperCase().trim()
  if (upper.includes('VIRTUAL GENERATED') || upper.includes('STORED GENERATED')) return true
  const normalized = upper.replace(/DEFAULT_GENERATED/g, '')
  return normalized.includes('GENERATED') || normalized === 'VIRTUAL' || normalized === 'PERSISTENT'
}

function utf8Base64(raw: string): { base64: string; length: number } {
  const bytes = Buffer.from(raw, 'utf8')
  return { base64: bytes.toString('base64'), length: bytes.length }
}

function toBytes(raw: unknown): { base64: string; length: number } {
  if (Buffer.isBuffer(raw)) return { base64: raw.toString('base64'), length: raw.length }
  if (raw instanceof Uint8Array) {
    const buffer = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
    return { base64: buffer.toString('base64'), length: buffer.length }
  }
  if (raw instanceof ArrayBuffer) {
    const buffer = Buffer.from(raw)
    return { base64: buffer.toString('base64'), length: buffer.length }
  }
  if (typeof raw === 'string') return utf8Base64(raw)
  const text = typeof raw === 'object' && raw !== null ? JSON.stringify(raw) : String(raw)
  return utf8Base64(text ?? '')
}

function asIntegerString(raw: unknown): string | undefined {
  if (typeof raw === 'bigint') return raw.toString()
  if (typeof raw === 'boolean') return raw ? '1' : '0'
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return undefined
    return String(Math.trunc(raw))
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (/^[+-]?\d+$/.test(trimmed)) return trimmed.startsWith('+') ? trimmed.slice(1) : trimmed
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed) && Number.isFinite(Number(trimmed))) return String(Math.trunc(Number(trimmed)))
  }
  return undefined
}

function safeString(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (typeof raw === 'bigint') return raw.toString()
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  if (raw instanceof Date) return raw.toISOString()
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) return Buffer.from(raw).toString('utf8')
  if (typeof raw === 'object' && raw !== null) {
    try { return JSON.stringify(raw) ?? String(raw) } catch { return String(raw) }
  }
  return String(raw)
}

function opaque(raw: unknown, column: Pick<ColumnMetadata, 'nativeType'>): CellValue {
  let display: string
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) display = `bytes[${raw.length}]`
  else display = safeString(raw)
  return { kind: 'opaque', typeName: column.nativeType || 'unknown', display }
}

function normalizeJson(raw: unknown): JsonValue | undefined {
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) as JsonValue } catch { return raw }
  }
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    const text = Buffer.from(raw).toString('utf8')
    try { return JSON.parse(text) as JsonValue } catch { return text }
  }
  if (raw === undefined) return undefined
  if (typeof raw === 'bigint') return raw.toString()
  if (raw === null || typeof raw === 'boolean' || typeof raw === 'number' || typeof raw === 'string') return raw as JsonValue
  try { return JSON.parse(JSON.stringify(raw)) as JsonValue } catch { return String(raw) }
}

export function plainJson(value: CellValue): JsonValue {
  switch (value.kind) {
    case 'null': return null
    case 'bool': return value.value
    case 'number': return value.value
    case 'int64': { const n = Number(value.value); return Number.isSafeInteger(n) ? n : value.value }
    case 'decimal': { const n = Number(value.value); return Number.isFinite(n) ? n : value.value }
    case 'text': return value.value
    case 'bytes': return Buffer.from(value.base64, 'base64').toString('utf8')
    case 'temporal': return value.value
    case 'json': return value.value
    case 'array': return value.value.map((cell) => plainJson(cell))
    case 'opaque': return value.display
  }
}

export const valueCodec: ValueCodec = {
  decode(raw: unknown, column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>): CellValue {
    if (raw === null || raw === undefined) return { kind: 'null' }
    switch (column.logicalType) {
      case 'bool': {
        if (typeof raw === 'boolean') return { kind: 'bool', value: raw }
        if (typeof raw === 'number') return { kind: 'bool', value: raw !== 0 }
        if (typeof raw === 'bigint') return { kind: 'bool', value: raw !== 0n }
        if (typeof raw === 'string') return { kind: 'bool', value: raw === '1' || /^true$/i.test(raw) || raw === 'YES' }
        if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) return { kind: 'bool', value: Buffer.from(raw).some((byte) => byte !== 0) }
        return opaque(raw, column)
      }
      case 'integer': {
        const integer = asIntegerString(raw)
        return integer === undefined ? opaque(raw, column) : { kind: 'int64', value: integer }
      }
      case 'number': {
        if (typeof raw === 'number' && Number.isFinite(raw)) return { kind: 'number', value: raw }
        if (typeof raw === 'bigint') return { kind: 'number', value: Number(raw) }
        if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) return { kind: 'number', value: Number(raw) }
        return opaque(raw, column)
      }
      case 'decimal': {
        if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'bigint') return { kind: 'decimal', value: String(raw) }
        return opaque(raw, column)
      }
      case 'text':
        return { kind: 'text', value: safeString(raw) }
      case 'bytes':
        return { kind: 'bytes', ...toBytes(raw) }
      case 'date':
      case 'time':
      case 'timestamp':
      case 'timestamptz':
      case 'interval': {
        const value = raw instanceof Date ? raw.toISOString() : safeString(raw)
        const subtype = column.logicalType === 'date' || column.logicalType === 'time' || column.logicalType === 'interval'
          ? column.logicalType : (column.logicalType === 'timestamptz' ? 'timestamptz' : 'timestamp')
        return { kind: 'temporal', subtype, value }
      }
      case 'json': {
        const value = normalizeJson(raw)
        return value === undefined ? opaque(raw, column) : { kind: 'json', value }
      }
      case 'array': {
        if (Array.isArray(raw)) return { kind: 'array', value: raw.map((entry) => valueCodec.decode(entry, { nativeType: column.nativeType, logicalType: 'unknown' })) }
        const value = normalizeJson(raw)
        if (Array.isArray(value)) return { kind: 'json', value }
        return opaque(raw, column)
      }
      case 'unknown':
      default:
        return opaque(raw, column)
    }
  },

  encode(value: CellValue, column?: ColumnMetadata): unknown {
    void column
    switch (value.kind) {
      case 'null': return null
      case 'bool': return value.value ? 1 : 0
      case 'number': return value.value
      case 'int64': return value.value
      case 'decimal': return value.value
      case 'text': return value.value
      case 'bytes': return Buffer.from(value.base64, 'base64')
      case 'temporal': return value.value
      case 'json': return JSON.stringify(value.value)
      case 'array': return JSON.stringify(value.value.map((entry) => plainJson(entry)))
      case 'opaque': return value.display
    }
  },
}

export function decodeRows(rawRows: readonly unknown[], columns: readonly ColumnMetadata[]): CellValue[][] {
  return rawRows.map((rawRow) => {
    const values: readonly unknown[] = Array.isArray(rawRow)
      ? rawRow
      : (typeof rawRow === 'object' && rawRow !== null ? columns.map((column) => (rawRow as Record<string, unknown>)[column.name]) : [])
    return columns.map((column, index) => valueCodec.decode(values[index], column))
  })
}
