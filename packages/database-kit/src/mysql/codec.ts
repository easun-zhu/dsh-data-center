/** MySQL wire values → canonical CellValue, column metadata, and parameter encoding (transport kernel). */
import type { CellValue, ColumnMetadata, LogicalType } from '@dsh-data-center/driver-sdk/wire'
import type { ValueCodec } from '@dsh-data-center/driver-sdk/runtime'
import { bytesFromBase64Cell, cellToPlainJson, numberCell } from '@dsh-data-center/driver-sdk/cells'
import { DriverFault } from './errors.ts'

export interface FieldLike {
  readonly name: string
  readonly type?: number
  readonly columnType?: number
  readonly flags?: number | readonly string[]
  readonly charsetNr?: number
  readonly characterSet?: number
  /** Display width in bytes as the server sends it (mysql2 `columnLength`): DECIMAL(p,s) → p + 2, VARCHAR(n) × charset bytes, INT → 11 / 10. */
  readonly columnLength?: number
  /** Scale for DECIMAL / FLOAT(p,s) / fractional-seconds digits for temporal types; 31 means "not applicable" on FLOAT / DOUBLE. */
  readonly decimals?: number
  /** The table column a result column comes from (empty for expressions). */
  readonly table?: string
  readonly orgTable?: string
  readonly orgName?: string
  readonly db?: string
  readonly schema?: string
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
const UNSIGNED_FLAG = 32
const BINARY_FLAG = 128
const ENUM_FLAG = 256
const AUTO_INCREMENT = 512
const SET_FLAG = 2048
const BINARY_CHARSET = 63
/** Type codes shared by BLOB and TEXT: only the field charset distinguishes them. */
const BLOB_TEXT_NAMES: Readonly<Record<number, string>> = { 249: 'TINYTEXT', 250: 'MEDIUMTEXT', 251: 'LONGTEXT', 252: 'TEXT' }
/** Bytes per character of the charsets whose columnLength converts to a character count; unknown charsets report no length. */
const BYTES_PER_CHAR: Readonly<Record<number, number>> = {
  1: 2, 5: 1, 8: 1, 11: 1, 13: 2, 19: 2, 24: 2, 28: 2, 33: 3, 35: 2, 38: 2, 45: 4, 47: 1, 48: 1, 49: 1, 50: 1, 51: 1, 52: 1, 53: 1,
  54: 2, 55: 2, 56: 2, 57: 2, 58: 2, 59: 2, 60: 1, 61: 2, 83: 3, 92: 2, 94: 2, 95: 2, 97: 2, 224: 4, 246: 1, 255: 4,
}
const DECIMAL_TYPE_CODES = new Set([0, 246])
const FLOAT_TYPES = new Set([4, 5])
const TEMPORAL_TYPES = new Set([7, 11, 12, 14, 17, 18, 19])
const TEXT_TYPES = new Set([15, 249, 250, 251, 252, 253, 254])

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
  const length = field.columnLength
  const decimals = field.decimals
  // charset 63 is the binary collation; BINARY_FLAG alone is also set on some _bin text collations.
  const binaryCharset = charset === BINARY_CHARSET || (charset === undefined && hasFlag(field.flags, 'BINARY', BINARY_FLAG))
  const enumOrSet = hasFlag(field.flags, 'ENUM', ENUM_FLAG) || hasFlag(field.flags, 'SET', SET_FLAG)
  const textBlob = BLOB_TEXT_NAMES[code]
  if (textBlob !== undefined && charset !== undefined && charset !== BINARY_CHARSET) {
    nativeType = textBlob
    logicalType = 'text'
  }
  if (binaryCharset && !enumOrSet && (code === 15 || code === 253 || code === 254)) {
    nativeType = code === 254 ? 'BINARY' : `VARBINARY`
    logicalType = 'bytes'
  }
  const nullable = !hasFlag(field.flags, 'NOT_NULL', NOT_NULL)
  const unsigned = hasFlag(field.flags, 'UNSIGNED', UNSIGNED_FLAG)
  const precisionScale = numericBounds(code, length, decimals, unsigned)
  const charLength = declaredLength(code, length, charset, binaryCharset && !enumOrSet)
  const source = fieldSource(field)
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
    ...(precisionScale === undefined ? {} : precisionScale),
    ...(charLength === undefined ? {} : { length: charLength }),
    ...(unsigned ? { unsigned: true } : {}),
    ...(source === undefined ? {} : { source }),
  }
}

/**
 * Declared numeric bounds from the wire: DECIMAL(p,s) is sent as `columnLength = p + 2` (sign and point)
 * when `s > 0`, else `p + 1` (signed) / `p` (unsigned) — an approximation of the declared precision, not a
 * server statement of it; FLOAT(p,s) / DOUBLE(p,s) carry `p` in `columnLength` and `s` in `decimals` (31 =
 * no declared scale); temporal types carry their fractional-seconds digits in `decimals`.
 */
function numericBounds(code: number, length: number | undefined, decimals: number | undefined, unsigned: boolean): Pick<ColumnMetadata, 'precision' | 'scale'> | undefined {
  if (length === undefined) return undefined
  if (DECIMAL_TYPE_CODES.has(code)) {
    if (decimals === undefined) return undefined
    // Wire length includes the sign (unless UNSIGNED) and, when scale > 0, the decimal point.
    const precision = length - (decimals > 0 ? 1 : 0) - (unsigned ? 0 : 1)
    return { ...(precision > 0 ? { precision } : {}), ...(decimals > 0 ? { scale: decimals } : {}) }
  }
  if (FLOAT_TYPES.has(code)) {
    if (decimals === undefined || decimals === 31) return undefined
    return { ...(length > 0 ? { precision: length } : {}), ...(decimals > 0 ? { scale: decimals } : {}) }
  }
  if (TEMPORAL_TYPES.has(code) && decimals !== undefined && decimals > 0) return { precision: decimals }
  return undefined
}

/**
 * Character (or byte) count of text / binary / BIT columns: the wire width divided by the charset's bytes
 * per character for text types (utf8mb4 = 4, so `VARCHAR(20)` arrives as 80), as is for binary data, bits for BIT.
 */
function declaredLength(code: number, length: number | undefined, charset: number | undefined, binary: boolean): number | undefined {
  if (length === undefined || length <= 0) return undefined
  if (code === 16) return length
  if (!TEXT_TYPES.has(code)) return undefined
  if (binary) return length
  if (charset === undefined) return length / 4
  const perChar = BYTES_PER_CHAR[charset]
  return perChar === undefined ? undefined : Math.ceil(length / perChar)
}

/**
 * `{ table, column, namespace }` when the result column is a plain table column; expressions have none. Only the
 * *original* table counts (`orgTable`): a derived table's alias (`table`) is reported for its columns too, which is
 * how a paged read (`SELECT * FROM (…) AS dc_page`) keeps pointing at the real table.
 */
function fieldSource(field: FieldLike): ColumnMetadata['source'] {
  const table = field.orgTable ?? ''
  const column = field.orgName ?? ''
  if (table === '' || column === '') return undefined
  const namespace = field.db ?? field.schema
  return { ...(namespace === undefined || namespace === '' ? {} : { namespace }), table, column }
}

/**
 * Columns of the OUT-parameter read (`SELECT @dc_out_1 AS p1 …`): a user variable's string value arrives as a
 * BLOB / VAR_STRING, often under the binary collation, so string-typed fields are read as text here regardless
 * of the type or collation the server attached to the variable. Other types keep their wire type.
 */
export function outParamColumns(fields: readonly FieldLike[] | undefined): ColumnMetadata[] {
  return columnsFromFields(fields)
}

/**
 * Declared bounds of a table column from information_schema.COLUMNS: DECIMAL / numeric → `NUMERIC_PRECISION`
 * and `NUMERIC_SCALE`, text → `CHARACTER_MAXIMUM_LENGTH`, `unsigned` from COLUMN_TYPE, and the fractional-seconds
 * digits of a DATETIME / TIMESTAMP / TIME as `precision`. Numbers arrive as strings.
 */
export function catalogColumnBounds(
  dataType: string, columnType: string, numericPrecision: unknown, numericScale: unknown, charMaxLength: unknown, datetimePrecision: unknown,
): Pick<ColumnMetadata, 'precision' | 'scale' | 'length' | 'unsigned'> {
  const type = dataType.trim().toLowerCase()
  const out: { precision?: number; scale?: number; length?: number; unsigned?: boolean } = {}
  const precision = numberOfText(numericPrecision)
  const scale = numberOfText(numericScale)
  if (DECIMAL_TYPES.has(type)) {
    if (precision !== undefined) out.precision = precision
    if (scale !== undefined && scale > 0) out.scale = scale
  } else if (NUMBER_TYPES.has(type) && scale !== undefined && scale > 0 && scale < 31) {
    if (precision !== undefined) out.precision = precision
    out.scale = scale
  }
  if (type === 'datetime' || type === 'timestamp' || type === 'time') {
    const digits = numberOfText(datetimePrecision)
    if (digits !== undefined && digits > 0) out.precision = digits
  }
  const length = numberOfText(charMaxLength)
  if (length !== undefined && length > 0) out.length = length
  if (/\bunsigned\b/i.test(columnType)) out.unsigned = true
  return out
}

function numberOfText(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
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

function byteLimit(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.trunc(value))
}

function truncateUtf8(value: string, maxBytes: number): { readonly value: string; readonly truncated: boolean } {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return { value, truncated: false }
  let used = 0
  let text = ''
  for (const character of value) {
    const size = Buffer.byteLength(character, 'utf8')
    if (used + size > maxBytes) break
    text += character
    used += size
  }
  return { value: text, truncated: true }
}

function boundedBytes(raw: Buffer, maxBytes: number | undefined): { base64: string; length: number; truncated?: true } {
  const limit = byteLimit(maxBytes)
  if (limit === undefined || raw.length <= limit) return { base64: raw.toString('base64'), length: raw.length }
  const kept = raw.subarray(0, limit)
  return { base64: kept.toString('base64'), length: kept.length, truncated: true }
}

function toBytes(raw: unknown, maxBytes?: number): { base64: string; length: number; truncated?: true } {
  if (Buffer.isBuffer(raw)) return boundedBytes(raw, maxBytes)
  if (raw instanceof Uint8Array) {
    const buffer = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
    return boundedBytes(buffer, maxBytes)
  }
  if (raw instanceof ArrayBuffer) {
    const buffer = Buffer.from(raw)
    return boundedBytes(buffer, maxBytes)
  }
  if (typeof raw === 'string') return boundedBytes(Buffer.from(raw, 'utf8'), maxBytes)
  const text = typeof raw === 'object' && raw !== null ? JSON.stringify(raw) : String(raw)
  return toBytes(text ?? '', maxBytes)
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

/**
 * The server's own JSON text. Connections ask mysql2 for `jsonStrings`, so a JSON column already
 * arrives as text and is kept verbatim (a JSON integer stays exact); a parsed object (the flag off,
 * a proxy) is re-serialised. `undefined` when there is no text form.
 */
function jsonRaw(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) return Buffer.from(raw).toString('utf8')
  if (typeof raw === 'bigint') return raw.toString()
  if (raw === undefined) return undefined
  try { return JSON.stringify(raw) ?? undefined } catch { return undefined }
}

function decodeCell(raw: unknown, column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>, maxCellBytes?: number): CellValue {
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
        // `numberCell` keeps every finite number a `number` and hands NaN / ±Infinity on as `float-special`.
        if (typeof raw === 'number') return numberCell(raw)
        if (typeof raw === 'bigint') return numberCell(Number(raw))
        if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) return { kind: 'number', value: Number(raw) }
        return opaque(raw, column)
      }
      case 'decimal': {
        if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'bigint') return { kind: 'decimal', value: String(raw) }
        return opaque(raw, column)
      }
      case 'text':
        return truncateCell({ kind: 'text', value: safeString(raw) }, maxCellBytes)
      case 'bytes':
        return { kind: 'bytes', ...toBytes(raw, maxCellBytes) }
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
        const text = jsonRaw(raw)
        if (text === undefined) return opaque(raw, column)
        const limit = byteLimit(maxCellBytes)
        if (limit !== undefined && Buffer.byteLength(text, 'utf8') > limit) {
          return {
            kind: 'opaque', typeName: column.nativeType || 'JSON', display: truncateUtf8(text, limit).value,
            reason: 'lob-truncated', fullLength: Buffer.byteLength(text, 'utf8'),
          }
        }
        return { kind: 'json', raw: text }
      }
      case 'array': {
        // MySQL has no array type; a driver-native array is still folded element-wise.
        if (Array.isArray(raw)) return { kind: 'array', value: raw.map((entry) => valueCodec.decode(entry, { nativeType: column.nativeType, logicalType: 'unknown' })) }
        return opaque(raw, column)
      }
      case 'unknown':
      default:
        return opaque(raw, column)
    }
}

/** Apply a single-cell byte budget to an already decoded cell (used again for buffered CALL pages). */
export function truncateCell(cell: CellValue, maxCellBytes: number | undefined): CellValue {
  const limit = byteLimit(maxCellBytes)
  if (limit === undefined) return cell
  if (cell.kind === 'text' && cell.truncated !== true) {
    const cut = truncateUtf8(cell.value, limit)
    return cut.truncated ? { ...cell, value: cut.value, truncated: true } : cell
  }
  if (cell.kind === 'bytes' && cell.truncated !== true) {
    if (cell.length <= limit) return cell
    const kept = bytesFromBase64Cell(cell).subarray(0, limit)
    return { ...cell, base64: Buffer.from(kept).toString('base64'), length: kept.length, truncated: true }
  }
  if (cell.kind === 'json') {
    const fullLength = Buffer.byteLength(cell.raw, 'utf8')
    if (fullLength <= limit) return cell
    return {
      kind: 'opaque', typeName: 'JSON', display: truncateUtf8(cell.raw, limit).value,
      reason: 'lob-truncated', fullLength,
    }
  }
  return cell
}

export const valueCodec: ValueCodec = {
  decode(raw: unknown, column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>): CellValue {
    return decodeCell(raw, column)
  },

  encode(value: CellValue, column?: ColumnMetadata): unknown {
    void column
    switch (value.kind) {
      case 'null': return null
      case 'bool': return value.value ? 1 : 0
      case 'float-special':
        // MySQL has no literal or bindable form for NaN / ±Infinity; binding one silently as NULL would lie.
        throw new DriverFault('unsupported', `MySQL cannot bind the non-finite number ${value.value}.`, { driverCode: 'DC_BIND_FLOAT_SPECIAL' })
      case 'number': return value.value
      case 'int64': return value.value
      case 'decimal': return value.value
      case 'text': return value.value
      case 'bytes': return Buffer.from(bytesFromBase64Cell(value))
      case 'temporal': return value.value
      // The server's own text, bound as a string: never parse-then-stringify (a big integer would round).
      case 'json': return value.raw
      case 'array': return JSON.stringify(value.value.map(cellToPlainJson))
      case 'opaque': return value.display
    }
  },
}

export function decodeRows(rawRows: readonly unknown[], columns: readonly ColumnMetadata[], maxCellBytes?: number): CellValue[][] {
  return rawRows.map((rawRow) => {
    const values: readonly unknown[] = Array.isArray(rawRow)
      ? rawRow
      : (typeof rawRow === 'object' && rawRow !== null ? columns.map((column) => (rawRow as Record<string, unknown>)[column.name]) : [])
    return columns.map((column, index) => decodeCell(values[index], column, maxCellBytes))
  })
}
