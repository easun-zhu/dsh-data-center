import { bytesCell, bytesFromBase64Cell, numberCell } from '@dsh-data-center/driver-sdk/cells'
import type { CellValue, ColumnMetadata, LogicalType } from '@dsh-data-center/driver-sdk/wire'
import type { ValueCodec } from '@dsh-data-center/driver-sdk/runtime'
import type { OraMetaData } from './oracledb-types.ts'
import { fault } from './errors.ts'

const DECIMAL = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/
const INTEGER = /^[+-]?\d+$/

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
  if (base === 'NUMBER' || base === 'NUMERIC' || base === 'DECIMAL' || base === 'DEC') return 'decimal'
  if (base === 'FLOAT' || base === 'BINARY_FLOAT' || base === 'BINARY_DOUBLE' || base === 'REAL') return 'number'
  if (['INTEGER', 'INT', 'SMALLINT', 'BIGINT', 'PLS_INTEGER', 'BINARY_INTEGER', 'NATURAL', 'NATURALN', 'POSITIVE', 'POSITIVEN', 'SIGNTYPE'].includes(base)) return 'integer'
  if (['VARCHAR2', 'NVARCHAR2', 'VARCHAR', 'CHAR', 'NCHAR', 'CLOB', 'NCLOB', 'LONG', 'TEXT', 'STRING', 'ROWID', 'UROWID'].includes(base)) return 'text'
  if (['RAW', 'LONG RAW', 'BLOB'].includes(base)) return 'bytes'
  if (base === 'JSON') return 'json'
  if (base === 'BOOLEAN' || base === 'BOOL') return 'bool'
  if (normalized === 'BOOLEAN' || normalized === 'BOOL') return 'bool'
  if (normalized === 'JSON') return 'json'
  return 'unknown'
}

/** Oracle does not expose precision for every result column; the display name is best-effort. */
export function columnMetadataFromOracleMeta(meta: OraMetaData, index: number): ColumnMetadata {
  const dbTypeName = meta.dbTypeName ?? (meta.dbType === undefined ? '' : String(meta.dbType))
  let nativeType = dbTypeName
  if (nativeType === '') nativeType = 'UNKNOWN'
  else if (normalizeNativeType(nativeType) === 'NUMBER' && typeof meta.precision === 'number') {
    nativeType = typeof meta.scale === 'number' ? `NUMBER(${meta.precision},${meta.scale})` : `NUMBER(${meta.precision})`
  } else if (nativeType.includes('DB_TYPE_')) nativeType = normalizeNativeType(nativeType)
  return {
    name: meta.name,
    ordinal: index,
    nativeType,
    logicalType: logicalTypeForNativeType(nativeType),
    nullable: meta.nullable !== false,
    editable: false,
    generated: false,
    identity: false,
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

function opaque(nativeType: string, raw: unknown): CellValue {
  return { kind: 'opaque', typeName: nativeType || 'UNKNOWN', display: safeDisplay(raw) }
}

function decimalCell(text: string, nativeType: string): CellValue {
  const value = text.trim()
  if (!DECIMAL.test(value)) return opaque(nativeType, text)
  const normalized = value.startsWith('+') ? value.slice(1) : value
  const scale = decimalScale(nativeType)
  return { kind: 'decimal', value: normalized, ...(scale === undefined ? {} : { scale }) }
}

function pad2(value: number): string { return String(value).padStart(2, '0') }

function dateText(date: Date): string {
  const base = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  return date.getMilliseconds() === 0 ? base : `${base}.${String(date.getMilliseconds()).padStart(3, '0')}`
}

function dateOnly(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function timeOnly(date: Date): string {
  const base = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
  return date.getMilliseconds() === 0 ? base : `${base}.${String(date.getMilliseconds()).padStart(3, '0')}`
}

function precisionOf(value: string): number | undefined {
  const match = /\.(\d+)/.exec(value)
  return match === null ? undefined : Math.min(9, match[1]!.length)
}

function temporalFromString(raw: string, logical: LogicalType, nativeType: string): CellValue {
  const value = raw.trim()
  if (logical === 'interval') return { kind: 'temporal', subtype: 'interval', value }
  if (logical === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return { kind: 'temporal', subtype: 'date', value }
  // Our connections set ISO-like NLS formats. Anything else (a Date#toString fallback or another
  // session format) is parsed rather than guessed from its prefix; unparseable text stays opaque.
  if (/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?)?(?:\s*(?:Z|[+-]\d{2}:?\d{2}|[A-Z]{2,5}))?$/.test(value)) {
    if (logical === 'time') return { kind: 'temporal', subtype: 'time', value }
    const subtype = logical === 'timestamptz' ? 'timestamptz' : logical === 'date' && !value.includes(':') ? 'date' : logical === 'timestamp' || logical === 'date' ? 'timestamp' : logical
    const precision = precisionOf(value)
    return { kind: 'temporal', subtype: subtype as 'timestamp' | 'timestamptz' | 'date', value, ...(precision === undefined ? {} : { precision }) }
  }
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return opaque(nativeType, raw)
  return temporalFromDate(parsed, logical)
}

function temporalFromDate(date: Date, logical: LogicalType): CellValue {
  if (Number.isNaN(date.getTime())) return opaque('DATE', date)
  if (logical === 'timestamptz') return { kind: 'temporal', subtype: 'timestamptz', value: date.toISOString() }
  if (logical === 'date') return { kind: 'temporal', subtype: 'date', value: dateOnly(date) }
  if (logical === 'time') return { kind: 'temporal', subtype: 'time', value: timeOnly(date) }
  if (logical === 'interval') return { kind: 'temporal', subtype: 'interval', value: String(date) }
  const value = dateText(date)
  const precision = precisionOf(value)
  return { kind: 'temporal', subtype: 'timestamp', value, ...(precision === undefined ? {} : { precision }) }
}

function bytesFromRaw(raw: unknown): CellValue | undefined {
  if (raw instanceof Uint8Array) return bytesCell(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength))
  if (raw instanceof ArrayBuffer) return bytesCell(new Uint8Array(raw))
  return undefined
}

function decodeValue(raw: unknown, nativeType: string, logical: LogicalType): CellValue {
  if (raw === null || raw === undefined) return { kind: 'null' }
  switch (logical) {
    case 'bool': {
      if (typeof raw === 'boolean') return { kind: 'bool', value: raw }
      if (raw === 1 || raw === '1' || /^true$/i.test(String(raw))) return { kind: 'bool', value: true }
      if (raw === 0 || raw === '0' || /^false$/i.test(String(raw))) return { kind: 'bool', value: false }
      return opaque(nativeType, raw)
    }
    case 'number': {
      // BINARY_FLOAT / BINARY_DOUBLE arrive as JS numbers; the IEEE specials (Oracle's
      // BINARY_DOUBLE_NAN / _INFINITY) become `float-special` cells, never an opaque guess.
      if (typeof raw === 'number') return numberCell(raw)
      const value = Number(typeof raw === 'bigint' ? raw.toString() : String(raw))
      return Number.isFinite(value) ? numberCell(value) : opaque(nativeType, raw)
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
      return opaque(nativeType, raw)
    }
    case 'text': {
      if (typeof raw === 'string') return { kind: 'text', value: raw }
      if (raw instanceof Uint8Array) return { kind: 'text', value: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') }
      if (typeof raw === 'number' || typeof raw === 'bigint' || typeof raw === 'boolean') return { kind: 'text', value: String(raw) }
      if (raw instanceof Date) return { kind: 'text', value: Number.isNaN(raw.getTime()) ? String(raw) : dateText(raw) }
      return opaque(nativeType, raw)
    }
    case 'bytes': {
      const bytes = bytesFromRaw(raw)
      return bytes ?? opaque(nativeType, raw)
    }
    case 'date': case 'time': case 'timestamp': case 'timestamptz': case 'interval': {
      if (raw instanceof Date) return temporalFromDate(raw, logical)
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
      if (bytes !== undefined) return bytes
      if (raw instanceof Date) return temporalFromDate(raw, 'timestamp')
      if (typeof raw === 'boolean') return { kind: 'bool', value: raw }
      return opaque(nativeType, raw)
    }
  }
}

export const oracleValueCodec: ValueCodec = {
  decode(raw: unknown, column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>): CellValue {
    const nativeType = column.nativeType ?? ''
    let logical = column.logicalType ?? 'unknown'
    if (logical === 'unknown') logical = logicalTypeForNativeType(nativeType)
    return decodeValue(raw, nativeType, logical)
  },
  encode(value: CellValue): unknown {
    switch (value.kind) {
      case 'null': return null
      case 'bool': return value.value ? 1 : 0
      case 'number': return value.value
      case 'int64': return value.value
      case 'decimal': return value.value
      case 'text': return value.value
      case 'bytes': return Buffer.from(bytesFromBase64Cell(value))
      case 'temporal': return value.value
      case 'json': return value.raw
      case 'array': throw fault('unsupported', 'DC-BIND-ARRAY', 'Array binds are not supported by the Oracle driver.')
      case 'opaque': throw fault('unsupported', 'DC-BIND-OPAQUE', `Opaque ${value.typeName} values cannot be bound.`)
    }
  },
}
