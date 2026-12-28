/** Oracle value and metadata normalization independent of node-oracledb. */
import { bytesCell, bytesFromBase64Cell, numberCell } from '@dsh-data-center/driver-sdk/cells'
import type { CellValue, ColumnMetadata, LogicalType } from '@dsh-data-center/driver-sdk/wire'
import type { ValueCodec } from '@dsh-data-center/driver-sdk/runtime'
import { fault } from './errors.ts'

/** The metadata fields Oracle-family codecs need; node-oracledb's metadata is structurally assignable. */
export interface OracleColumnMeta {
  readonly name: string
  readonly dbTypeName?: string
  readonly dbType?: unknown
  readonly dbColumnName?: string
  readonly precision?: number
  readonly scale?: number
  readonly byteSize?: number
  readonly nullable?: boolean
}

const DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/
const INTEGER = /^[+-]?\d+$/
/** How Oracle (and node-oracledb's STRING fetch) spell the IEEE specials of BINARY_FLOAT / BINARY_DOUBLE. */
const FLOAT_SPECIAL_TEXT: Readonly<Record<string, 'NaN' | 'Infinity' | '-Infinity'>> = {
  nan: 'NaN', inf: 'Infinity', infinity: 'Infinity', '-inf': '-Infinity', '-infinity': '-Infinity', '+inf': 'Infinity', '+infinity': 'Infinity',
}

export function normalizeNativeType(nativeType: string): string {
  let name = String(nativeType ?? '').trim().toUpperCase().replace(/\s+/g, ' ')
  const dbType = /DB_TYPE_([A-Z0-9_]+)/.exec(name)
  if (dbType !== null) name = dbType[1]!
  return name
}

function baseType(nativeType: string): string {
  return normalizeNativeType(nativeType).replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim()
}

export function logicalTypeForNativeType(nativeType: string): LogicalType {
  const normalized = normalizeNativeType(nativeType)
  const base = baseType(nativeType)
  if (base.includes('TIMESTAMP')) {
    if (base.includes('WITH TIME ZONE') || base.includes('LOCAL TIME ZONE')) return 'timestamptz'
    return 'timestamp'
  }
  if (base === 'DATE') return 'timestamp'
  if (base.startsWith('INTERVAL')) return 'interval'
  if (base === 'NUMBER' || base === 'NUMERIC' || base === 'DECIMAL' || base === 'DEC' || base === 'FLOAT' || base === 'REAL') return 'decimal'
  if (base === 'BINARY_FLOAT' || base === 'BINARY_DOUBLE') return 'number'
  if (['INTEGER', 'INT', 'SMALLINT', 'BIGINT', 'PLS_INTEGER', 'BINARY_INTEGER', 'NATURAL', 'NATURALN', 'POSITIVE', 'POSITIVEN', 'SIGNTYPE'].includes(base)) return 'integer'
  if (['VARCHAR2', 'NVARCHAR2', 'VARCHAR', 'CHAR', 'NCHAR', 'CLOB', 'NCLOB', 'LONG', 'TEXT', 'STRING', 'ROWID', 'UROWID'].includes(base)) return 'text'
  if (['RAW', 'LONG RAW', 'BLOB'].includes(base)) return 'bytes'
  if (base === 'JSON') return 'json'
  if (base === 'BOOLEAN' || base === 'BOOL') return 'bool'
  if (normalized === 'BOOLEAN' || normalized === 'BOOL') return 'bool'
  if (normalized === 'JSON') return 'json'
  return 'unknown'
}

/** `NUMBER(p,s)` with p > 0 (node-oracledb reports p = 0 / s = -127 for an unscaled NUMBER). */
function numberBounds(precision: unknown, scale: unknown): { precision?: number; scale?: number } {
  const p = typeof precision === 'number' ? precision : Number(precision)
  const s = typeof scale === 'number' ? scale : Number(scale)
  if (!Number.isInteger(p) || p <= 0 || p > 38) return {}
  // Oracle allows fractional scales beyond the precision (NUMBER(4,5)) and negative scales
  // (NUMBER(10,-2)). Precision=0 (the unscaled sentinel that reports scale=-127) was filtered above.
  return { precision: p, ...(Number.isInteger(s) && s >= -84 && s <= 127 ? { scale: s } : {}) }
}

/**
 * One result column from node-oracledb's metadata. `NUMBER` with a real precision keeps it
 * (`NUMBER(10,2)`); an unscaled `NUMBER` (reported as precision 0, scale -127) never gets one.
 */
export function columnMetadataFromOracleMeta(meta: OracleColumnMeta, index: number): ColumnMetadata {
  const dbTypeName = meta.dbTypeName ?? (meta.dbType === undefined ? '' : String((meta.dbType as { name?: string }).name ?? meta.dbType))
  const normalized = normalizeNativeType(dbTypeName)
  let nativeType = dbTypeName === '' ? 'UNKNOWN' : normalized
  const bounds = normalized === 'NUMBER' ? numberBounds(meta.precision, meta.scale) : {}
  if (normalized === 'NUMBER' && bounds.precision !== undefined) {
    nativeType = bounds.scale === undefined || bounds.scale === 0
      ? `NUMBER(${bounds.precision})`
      : `NUMBER(${bounds.precision},${bounds.scale})`
  }
  const byteSize = typeof meta.byteSize === 'number' && meta.byteSize > 0 ? meta.byteSize : undefined
  const charType = /^(?:VARCHAR2|NVARCHAR2|VARCHAR|CHAR|NCHAR|RAW)$/.test(normalized)
  const temporalPrecision = /TIMESTAMP/.test(normalized) && typeof meta.precision === 'number' && Number.isInteger(meta.precision) && meta.precision >= 0 ? meta.precision : undefined
  return {
    name: meta.name,
    ...(meta.dbColumnName !== undefined && meta.dbColumnName !== meta.name ? { label: meta.dbColumnName } : {}),
    ordinal: index,
    nativeType,
    logicalType: logicalTypeForNativeType(nativeType),
    nullable: meta.nullable !== false,
    editable: false,
    generated: false,
    identity: false,
    ...bounds,
    ...(charType && byteSize !== undefined ? { length: byteSize } : {}),
    ...(temporalPrecision === undefined ? {} : { precision: temporalPrecision }),
  }
}

function decimalScale(nativeType: string): number | undefined {
  const match = /^NUMBER\s*\(\s*\d+\s*(?:,\s*(-?\d+)\s*)?\)/.exec(normalizeNativeType(nativeType))
  if (match === null) return undefined
  const scale = match[1] === undefined ? 0 : Number(match[1])
  return Number.isInteger(scale) && scale >= 0 ? scale : undefined
}

function safeDisplay(raw: unknown): string {
  let text: string
  try {
    if (raw === null || raw === undefined) text = ''
    else if (typeof raw === 'string') text = raw
    else if (raw instanceof Uint8Array) text = `bytes[${raw.byteLength}]`
    else if (raw instanceof Date) text = Number.isNaN(raw.getTime()) ? 'Invalid Date' : raw.toISOString()
    else if (typeof raw === 'object') {
      try { text = JSON.stringify(raw) ?? String(raw) } catch { text = String(raw) }
    } else text = String(raw)
  } catch { text = '[unprintable]' }
  return text.length > 500 ? `${text.slice(0, 500)}…` : text
}

function opaque(nativeType: string, raw: unknown, reason?: 'unsupported-type' | 'lob-truncated', fullLength?: number): CellValue {
  return { kind: 'opaque', typeName: nativeType || 'UNKNOWN', display: safeDisplay(raw), ...(reason === undefined ? {} : { reason }), ...(fullLength === undefined ? {} : { fullLength }) }
}

function decimalCell(text: string, nativeType: string): CellValue {
  const value = text.trim()
  if (!DECIMAL.test(value)) return opaque(nativeType, text)
  const normalized = value.startsWith('+') ? value.slice(1) : value
  const scale = decimalScale(nativeType)
  return { kind: 'decimal', value: normalized, ...(scale === undefined ? {} : { scale }) }
}

/* -------------------------------------------------------------------------- */
/* Temporals                                                                   */
/* -------------------------------------------------------------------------- */

function pad(value: number | string, width = 2): string { return String(value).padStart(width, '0') }

/** `YYYY-MM-DD HH:MM:SS[.mmm]` in the wall-clock fields of `date` (node-oracledb builds DATE / TIMESTAMP values from the server's wall clock in the Node process zone). */
function dateText(date: Date): string {
  const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  return date.getMilliseconds() === 0 ? base : `${base}.${pad(date.getMilliseconds(), 3)}`
}

/** `±HH:MM`: the Node process zone offset of `date` — the rendering a TIMESTAMP WITH TIME ZONE gets, since the JS `Date` keeps no server-side zone. */
function localOffset(date: Date): string {
  const minutes = -date.getTimezoneOffset()
  const sign = minutes < 0 ? '-' : '+'
  const absolute = Math.abs(minutes)
  return `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`
}

function precisionOf(value: string): number | undefined {
  const match = /\.(\d+)/.exec(value)
  return match === null ? undefined : Math.min(9, match[1]!.length)
}

function temporal(value: string, subtype: 'date' | 'time' | 'timestamp' | 'timestamptz' | 'interval'): CellValue {
  const precision = subtype === 'interval' || subtype === 'date' ? undefined : precisionOf(value)
  return { kind: 'temporal', subtype, value, ...(precision === undefined ? {} : { precision }) }
}

/**
 * A JS `Date` from node-oracledb: DATE / TIMESTAMP / TIMESTAMP WITH LOCAL TIME ZONE are wall-clock
 * values (node-oracledb fills the Node zone's fields with the server's digits, so the local getters
 * read the stored digits back); TIMESTAMP WITH TIME ZONE is an instant, rendered in the local offset.
 * Precision is milliseconds: the `Date` path cannot carry the server's microseconds (README).
 */
export function temporalFromDate(date: Date, logical: LogicalType): CellValue {
  if (Number.isNaN(date.getTime())) return opaque('DATE', date)
  if (logical === 'timestamptz') return temporal(`${dateText(date)} ${localOffset(date)}`, 'timestamptz')
  if (logical === 'time') return temporal(dateText(date).slice(11), 'time')
  if (logical === 'date') return temporal(dateText(date).slice(0, 10), 'date')
  return temporal(dateText(date), 'timestamp')
}

/**
 * PostgreSQL interval text (`1 day 02:03:04`, `1 year 6 mons`, `-03:00:00`) from node-oracledb's
 * `IntervalDS { days, hours, minutes, seconds, fseconds }` (fseconds in nanoseconds) and
 * `IntervalYM { years, months }`. The sign of the leading field applies to the whole interval, the
 * way PostgreSQL prints it; a mixed-sign interval (which neither product spells as one text) is
 * rendered field by field with explicit signs.
 */
export function intervalText(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const value = raw as Record<string, unknown>
  const number = (key: string): number | undefined => (typeof value[key] === 'number' ? Number(value[key]) : undefined)
  const plural = (count: number, unit: string): string => `${count} ${unit}${Math.abs(count) === 1 ? '' : 's'}`
  const years = number('years'), months = number('months')
  if (years !== undefined && months !== undefined) {
    const sameDirection = years === 0 || months === 0 || (years < 0) === (months < 0)
    if (!sameDirection) return `${plural(years, 'year')} ${plural(months, 'mon')}`
    const negative = years < 0 || months < 0
    const parts = [years === 0 ? '' : plural(Math.abs(years), 'year'), months === 0 ? '' : plural(Math.abs(months), 'mon')].filter((part) => part !== '')
    const text = parts.length === 0 ? '0 years' : parts.join(' ')
    return negative ? `-${text}` : text
  }
  const days = number('days'), hours = number('hours'), minutes = number('minutes'), seconds = number('seconds')
  if (days === undefined || hours === undefined || minutes === undefined || seconds === undefined) return undefined
  // Keep fseconds as an integer number of nanoseconds. Converting it to a JS fraction and using
  // toFixed(6) rounded 59.999999999 seconds to "59" (and 0.999999999 to "0"): nearly a whole second
  // vanished. Oracle's interval objects preserve up to nine fractional digits, so format those
  // digits exactly and carry only real integer overflow (not a rounded display).
  const fseconds = number('fseconds') ?? 0
  const parts = [days, hours, minutes, seconds, fseconds]
  const nonzero = parts.filter((part) => part !== 0)
  const negative = nonzero.length > 0 && nonzero.every((part) => part < 0)
  const mixed = nonzero.some((part) => part < 0) && nonzero.some((part) => part > 0)
  const fractionText = (fs: number): string => {
    const digits = String(Math.abs(Math.trunc(fs))).padStart(9, '0').replace(/0+$/, '')
    return digits === '' ? '' : `.${digits}`
  }
  if (mixed) {
    const field = (n: number): string => `${n < 0 ? '-' : ''}${pad(Math.abs(n))}`
    const secSign = seconds < 0 || (seconds === 0 && fseconds < 0) ? '-' : ''
    const secAbs = Math.abs(seconds) + Math.floor(Math.abs(fseconds) / 1_000_000_000)
    const day = days === 0 ? '' : `${plural(days, 'day')} `
    return `${day}${field(hours)}:${field(minutes)}:${secSign}${pad(secAbs)}${fractionText(fseconds)}`.trim()
  }
  // The leading sign applies to every field. Normalize only exact arithmetic (e.g. fseconds
  // carrying seconds/minutes/hours/days), preserving the complete nanosecond fraction.
  const carrySeconds = Math.floor(Math.abs(fseconds) / 1_000_000_000)
  let totalSeconds = Math.abs(seconds) + carrySeconds
  let totalMinutes = Math.abs(minutes) + Math.floor(totalSeconds / 60)
  totalSeconds %= 60
  let totalHours = Math.abs(hours) + Math.floor(totalMinutes / 60)
  totalMinutes %= 60
  const totalDays = Math.abs(days) + Math.floor(totalHours / 24)
  totalHours %= 24
  const dayPart = totalDays === 0 ? '' : `${plural(totalDays, 'day')} `
  const clock = `${pad(totalHours)}:${pad(totalMinutes)}:${pad(totalSeconds)}${fractionText(fseconds)}`
  return `${negative ? '-' : ''}${dayPart}${clock}`
}

/** PG interval text as node-oracledb / Oracle spell an interval (`1 02:03:04`, `1-6`): what `encode` binds. */
export function oracleIntervalLiteral(text: string): string | undefined {
  const value = text.trim()
  const match = /^([+-]?)(?:(\d+)\s+days?\s*)?(?:(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d{1,9}))?)?$/.exec(value)
  if (match !== null && (match[2] !== undefined || match[3] !== undefined)) {
    const days = match[2] ?? '0'
    return `${match[1]}${days} ${pad(match[3] ?? '0')}:${pad(match[4] ?? '0')}:${pad(match[5] ?? '0')}${match[6] === undefined ? '' : `.${match[6]}`}`
  }
  const ym = /^([+-]?)(\d+)\s+years?\s*(?:(\d+)\s+mons?)?$/.exec(value)
  if (ym !== null) return `${ym[1]}${ym[2]}-${ym[3] ?? '0'}`
  return undefined
}

/** ISO-style text (our NLS formats) stays the server's own text; other spellings are parsed rather than guessed. */
function temporalFromString(raw: string, logical: LogicalType, nativeType: string): CellValue {
  const value = raw.trim()
  if (logical === 'interval') return temporal(value, 'interval')
  if (logical === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return temporal(value, 'date')
  if (/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?)?(?:\s*(?:Z|[+-]\d{2}:?\d{2}|[+-]\d{2}(?::\d{2})?|[A-Z]{2,5}(?:\/[A-Z_]+)?))?$/.test(value)) {
    if (logical === 'time') return temporal(value, 'time')
    const subtype: 'timestamp' | 'timestamptz' | 'date' = logical === 'timestamptz' ? 'timestamptz' : logical === 'date' && !value.includes(':') ? 'date' : 'timestamp'
    return temporal(value, subtype)
  }
  // node-oracledb's STRING fetch of a TIMESTAMP is Date#toString(); the Date constructor reads it back.
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return opaque(nativeType, raw)
  return temporalFromDate(parsed, logical)
}

/* -------------------------------------------------------------------------- */
/* Decode                                                                      */
/* -------------------------------------------------------------------------- */

export interface DecodeLimits {
  /** Per-cell byte bound of the request; a longer string / LOB is cut and marked truncated. */
  readonly maxCellBytes?: number
  /** The cell was cut by the driver before decode (a LOB read partially). */
  readonly truncated?: boolean
}

/** Cuts `text` to at most `limit` UTF-8 bytes without splitting a code point. */
export function cutText(text: string, limit: number): { value: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= limit) return { value: text, truncated: false }
  const bytes = Buffer.from(text, 'utf8')
  let end = Math.min(limit, bytes.length)
  // Do not split a UTF-8 sequence: back up over continuation bytes.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1
  return { value: bytes.subarray(0, end).toString('utf8'), truncated: true }
}

function bytesFromRaw(raw: unknown): Uint8Array | undefined {
  if (raw instanceof Uint8Array) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  return undefined
}

function floatSpecial(raw: string): CellValue | undefined {
  const special = FLOAT_SPECIAL_TEXT[raw.trim().toLowerCase()]
  return special === undefined ? undefined : { kind: 'float-special', value: special }
}

function decodeValue(raw: unknown, nativeType: string, logical: LogicalType, limits: DecodeLimits): CellValue {
  if (raw === null || raw === undefined) return { kind: 'null' }
  const limit = limits.maxCellBytes
  switch (logical) {
    case 'bool': {
      if (typeof raw === 'boolean') return { kind: 'bool', value: raw }
      if (raw === 1 || raw === '1' || /^true$/i.test(String(raw))) return { kind: 'bool', value: true }
      if (raw === 0 || raw === '0' || /^false$/i.test(String(raw))) return { kind: 'bool', value: false }
      return opaque(nativeType, raw)
    }
    case 'number': {
      // BINARY_FLOAT / BINARY_DOUBLE: JS numbers by default, Oracle's text ('1.5', 'NaN', 'Infinity')
      // under the STRING fetch; the IEEE specials become `float-special`, never an opaque guess.
      if (typeof raw === 'number') return numberCell(raw)
      const text = typeof raw === 'bigint' ? raw.toString() : String(raw).trim()
      const special = floatSpecial(text)
      if (special !== undefined) return special
      const value = Number(text)
      return DECIMAL.test(text) && Number.isFinite(value) ? numberCell(value) : opaque(nativeType, raw)
    }
    case 'integer': {
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        return Number.isInteger(raw) ? { kind: 'int64', value: String(raw) } : decimalCell(String(raw), nativeType)
      }
      const text = String(raw).trim()
      if (INTEGER.test(text)) return { kind: 'int64', value: text.startsWith('+') ? text.slice(1) : text }
      return DECIMAL.test(text) ? decimalCell(text, nativeType) : opaque(nativeType, raw)
    }
    case 'decimal': {
      if (typeof raw === 'string') return decimalCell(raw, nativeType)
      if (typeof raw === 'number' && Number.isFinite(raw)) return decimalCell(String(raw), nativeType)
      if (typeof raw === 'bigint') return decimalCell(raw.toString(), nativeType)
      const special = floatSpecial(String(raw))
      if (special !== undefined) return special
      return opaque(nativeType, raw)
    }
    case 'text': {
      if (typeof raw === 'string') {
        if (limit !== undefined && limit < Buffer.byteLength(raw, 'utf8')) return { kind: 'text', value: cutText(raw, limit).value, truncated: true }
        return limits.truncated === true ? { kind: 'text', value: raw, truncated: true } : { kind: 'text', value: raw }
      }
      if (raw instanceof Uint8Array) return { kind: 'text', value: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') }
      if (typeof raw === 'number' || typeof raw === 'bigint' || typeof raw === 'boolean') return { kind: 'text', value: String(raw) }
      if (raw instanceof Date) return { kind: 'text', value: Number.isNaN(raw.getTime()) ? String(raw) : dateText(raw) }
      return opaque(nativeType, raw)
    }
    case 'bytes': {
      const bytes = bytesFromRaw(raw)
      if (bytes === undefined) return opaque(nativeType, raw)
      if (limit !== undefined && bytes.byteLength > limit) return { kind: 'bytes', base64: Buffer.from(bytes.subarray(0, limit)).toString('base64'), length: limit, truncated: true }
      return limits.truncated === true ? { kind: 'bytes', base64: Buffer.from(bytes).toString('base64'), length: bytes.byteLength, truncated: true } : bytesCell(bytes)
    }
    case 'date': case 'time': case 'timestamp': case 'timestamptz': case 'interval': {
      if (raw instanceof Date) return temporalFromDate(raw, logical)
      if (logical === 'interval') {
        const text = intervalText(raw)
        if (text !== undefined) return temporal(text, 'interval')
      }
      if (typeof raw === 'string') return temporalFromString(raw, logical, nativeType)
      if (typeof raw === 'number' && logical === 'timestamp') return temporalFromDate(new Date(raw), logical)
      return opaque(nativeType, raw)
    }
    case 'json': {
      if (typeof raw === 'string') {
        // The server's own text: a JSON integer stays exact; the Client parses it lazily.
        try { JSON.parse(raw); return { kind: 'json', raw } } catch { return opaque(nativeType, raw) }
      }
      // A value the driver already parsed is re-serialised; the Client still receives text.
      let text: string | undefined
      try { text = JSON.stringify(raw) } catch { text = undefined }
      return typeof text === 'string' ? { kind: 'json', raw: text } : opaque(nativeType, raw)
    }
    default: {
      // Unknown logical type: only strong runtime evidence is converted; otherwise it stays opaque.
      const bytes = bytesFromRaw(raw)
      if (bytes !== undefined) return bytesCell(bytes)
      if (raw instanceof Date) return temporalFromDate(raw, 'timestamp')
      if (typeof raw === 'boolean') return { kind: 'bool', value: raw }
      const text = intervalText(raw)
      if (text !== undefined) return temporal(text, 'interval')
      return opaque(nativeType, raw, 'unsupported-type')
    }
  }
}

/** The codec with this driver's `limits` extension (`maxCellBytes`, a cell already cut by the driver). */
export interface OracleValueCodec extends ValueCodec {
  decode(raw: unknown, column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>, limits?: DecodeLimits): CellValue
}

export const oracleValueCodec: OracleValueCodec = {
  decode(raw: unknown, column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>, limits: DecodeLimits = {}): CellValue {
    const nativeType = column.nativeType ?? ''
    let logical = column.logicalType ?? 'unknown'
    if (logical === 'unknown') logical = logicalTypeForNativeType(nativeType)
    return decodeValue(raw, nativeType, logical, limits)
  },
  encode(value: CellValue): unknown {
    switch (value.kind) {
      case 'null': return null
      case 'bool': return value.value ? 1 : 0
      case 'number': return value.value
      case 'float-special': return value.value
      case 'int64': return value.value
      case 'decimal': return value.value
      case 'text': return value.value
      case 'bytes': return Buffer.from(bytesFromBase64Cell(value))
      case 'temporal': return value.subtype === 'interval' ? (oracleIntervalLiteral(value.value) ?? value.value) : value.value
      case 'json': return value.raw
      case 'array': throw fault('unsupported', 'DC-BIND-ARRAY', 'Array binds are not supported by the Oracle driver.')
      case 'opaque': throw fault('unsupported', 'DC-BIND-OPAQUE', `Opaque ${value.typeName} values cannot be bound.`)
    }
  },
}
