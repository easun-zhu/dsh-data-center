/** PostgreSQL OID mapping and the strict CellValue codec. */
import { types as pgTypes } from 'pg'
import type { CellValue, ColumnMetadata, FloatSpecial, LogicalType } from '@dsh-data-center/driver-sdk/wire'
import type { ValueCodec } from '@dsh-data-center/driver-sdk/runtime'
import { bytesFromBase64Cell, numberCell } from '@dsh-data-center/driver-sdk/cells'
import { pgArrayLiteralFromCells } from './dialect.ts'

export interface PgTypeInfo {
  readonly oid: number
  readonly name: string
  readonly logicalType: LogicalType
  readonly arrayElementOid?: number
}

const SCALAR_ROWS: readonly (readonly [number, string, LogicalType])[] = [
  [16, 'bool', 'bool'], [17, 'bytea', 'bytes'], [18, 'char', 'text'], [19, 'name', 'text'],
  [20, 'int8', 'integer'], [21, 'int2', 'integer'], [23, 'int4', 'integer'], [25, 'text', 'text'],
  [26, 'oid', 'integer'], [28, 'xid', 'integer'], [29, 'cid', 'integer'],
  [114, 'json', 'json'], [142, 'xml', 'text'], [650, 'cidr', 'text'],
  [700, 'float4', 'number'], [701, 'float8', 'number'], [774, 'macaddr8', 'text'], [829, 'macaddr', 'text'], [869, 'inet', 'text'],
  [1042, 'bpchar', 'text'], [1043, 'varchar', 'text'],
  [1082, 'date', 'date'], [1083, 'time', 'time'], [1114, 'timestamp', 'timestamp'], [1184, 'timestamptz', 'timestamptz'],
  [1186, 'interval', 'interval'], [1266, 'timetz', 'time'],
  [1560, 'bit', 'text'], [1562, 'varbit', 'text'], [1700, 'numeric', 'decimal'], [2950, 'uuid', 'text'],
  [3220, 'pg_lsn', 'text'], [3802, 'jsonb', 'json'],
]

const ARRAY_ROWS: readonly (readonly [number, number])[] = [
  [1000, 16], [1001, 17], [1002, 18], [1003, 19], [1005, 21], [1007, 23], [1009, 25], [1010, 27], [1011, 28], [1012, 29],
  [1014, 1042], [1015, 1043], [1016, 20], [1021, 700], [1022, 701], [1028, 26], [1040, 829], [1041, 869],
  [1182, 1082], [1183, 1083], [1115, 1114], [1185, 1184], [1187, 1186], [1231, 1700], [1270, 1266],
  [199, 114], [3807, 3802], [651, 650], [143, 142], [775, 774], [1561, 1560], [1563, 1562], [2951, 2950],
]

const TYPES_BY_OID = new Map<number, PgTypeInfo>()
for (const [oid, name, logicalType] of SCALAR_ROWS) TYPES_BY_OID.set(oid, { oid, name, logicalType })
for (const [oid, elementOid] of ARRAY_ROWS) {
  const element = TYPES_BY_OID.get(elementOid)
  if (element !== undefined) TYPES_BY_OID.set(oid, { oid, name: `_${element.name}`, logicalType: 'array', arrayElementOid: elementOid })
}

const ALIASES: Readonly<Record<string, string>> = {
  bigint: 'int8', integer: 'int4', int: 'int4', smallint: 'int2', real: 'float4', 'double precision': 'float8',
  boolean: 'bool', decimal: 'numeric', character: 'bpchar', 'character varying': 'varchar',
  'timestamp without time zone': 'timestamp', 'timestamp with time zone': 'timestamptz',
  'time without time zone': 'time', 'time with time zone': 'timetz',
}

const INFO_BY_NAME = new Map<string, PgTypeInfo>()
for (const info of TYPES_BY_OID.values()) if (!INFO_BY_NAME.has(info.name)) INFO_BY_NAME.set(info.name, info)
for (const [alias, canonical] of Object.entries(ALIASES)) {
  const info = INFO_BY_NAME.get(canonical)
  if (info !== undefined) INFO_BY_NAME.set(alias, info)
}
const ARRAY_BY_ELEMENT = new Map<number, PgTypeInfo>()
for (const info of TYPES_BY_OID.values()) if (info.arrayElementOid !== undefined) ARRAY_BY_ELEMENT.set(info.arrayElementOid, info)

const UNKNOWN_TYPES = new Map<number, PgTypeInfo>()

/** Unknown OIDs stay unknown/opaque; there is no text guess. */
export function pgTypeInfo(oid: number): PgTypeInfo {
  const known = TYPES_BY_OID.get(oid)
  if (known !== undefined) return known
  let unknown = UNKNOWN_TYPES.get(oid)
  if (unknown === undefined) { unknown = { oid, name: `oid:${oid}`, logicalType: 'unknown' }; UNKNOWN_TYPES.set(oid, unknown) }
  return unknown
}

export function findTypeInfo(name: string | null | undefined): PgTypeInfo | undefined {
  if (name === null || name === undefined) return undefined
  const key = name.trim().toLowerCase()
  if (key === '') return undefined
  const direct = INFO_BY_NAME.get(key)
  if (direct !== undefined) return direct
  if (key.endsWith('[]')) {
    const base = INFO_BY_NAME.get(key.slice(0, -2).trim())
    if (base !== undefined && base.arrayElementOid === undefined) return ARRAY_BY_ELEMENT.get(base.oid)
  }
  return undefined
}

/** Maps a pg_type typname / udt_name (including domain base names) to a canonical logical type. */
export function logicalTypeForUdtName(name: string | null | undefined): LogicalType {
  return findTypeInfo(name)?.logicalType ?? 'unknown'
}

const RAW_TEXT_OIDS = new Set<number>([1082, 1083, 1114, 1184, 1186, 1266, 114, 3802])
for (const [oid] of ARRAY_ROWS) RAW_TEXT_OIDS.add(oid)

/** Query-level pg type parser overrides: temporal/json/array OIDs arrive as exact server text. */
export const postgresQueryTypes = {
  getTypeParser(oid: number, format?: string): (value: string) => unknown {
    if ((format === undefined || format === 'text') && RAW_TEXT_OIDS.has(oid)) return (value: string) => value
    return pgTypes.getTypeParser(oid, format)
  },
}

export function columnFromField(field: { readonly name: string; readonly dataTypeID: number }, index: number): ColumnMetadata {
  const info = pgTypeInfo(Number(field.dataTypeID))
  return {
    name: String(field.name), ordinal: index + 1, nativeType: info.name, logicalType: info.logicalType,
    nullable: true, editable: info.logicalType !== 'unknown', generated: false, identity: false,
  }
}

export function columnsFromFields(fields: readonly { readonly name: string; readonly dataTypeID: number }[]): ColumnMetadata[] {
  return fields.map((field, index) => columnFromField(field, index))
}

function opaqueCell(raw: unknown, typeName: string): CellValue {
  let display: string
  if (typeof raw === 'string') display = raw
  else if (raw instanceof Uint8Array) display = `\\x${Buffer.from(raw).toString('hex')}`
  else {
    try { const text = JSON.stringify(raw); display = text === undefined ? String(raw) : text } catch { display = String(raw) }
  }
  return { kind: 'opaque', typeName: typeName || 'unknown', display }
}

function rawBool(raw: unknown): boolean | undefined {
  if (typeof raw === 'boolean') return raw
  if (typeof raw !== 'string') return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === 't' || lower === 'true' || lower === '1' || lower === 'yes' || lower === 'y' || lower === 'on') return true
  if (lower === 'f' || lower === 'false' || lower === '0' || lower === 'no' || lower === 'n' || lower === 'off') return false
  return undefined
}

function rawInt64(raw: unknown): CellValue | undefined {
  if (typeof raw === 'bigint') return { kind: 'int64', value: raw.toString() }
  if (typeof raw === 'number' && Number.isInteger(raw)) return { kind: 'int64', value: String(raw) }
  if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) return { kind: 'int64', value: raw.trim() }
  return undefined
}

function rawInt32(raw: unknown): CellValue | undefined {
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) return { kind: 'number', value: raw }
  if (typeof raw === 'string' && /^[+-]?\d+$/.test(raw.trim())) {
    const value = Number(raw.trim())
    if (Number.isSafeInteger(value)) return { kind: 'number', value }
  }
  return undefined
}

/** How float4 / float8 spell the IEEE specials in text output. */
const FLOAT_SPECIAL_TEXT: Readonly<Record<string, FloatSpecial>> = { nan: 'NaN', infinity: 'Infinity', '-infinity': '-Infinity' }

/** A finite float is a `number`; the IEEE specials arrive as `float-special` so NULL never masquerades as NaN. */
function rawFloat(raw: unknown): CellValue | undefined {
  if (typeof raw === 'number') return numberCell(raw)
  if (typeof raw === 'string' && raw.trim() !== '') {
    const special = FLOAT_SPECIAL_TEXT[raw.trim().toLowerCase()]
    if (special !== undefined) return { kind: 'float-special', value: special }
    const value = Number(raw.trim())
    if (Number.isFinite(value)) return { kind: 'number', value }
  }
  return undefined
}
const DECIMAL_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

function rawNumeric(raw: unknown): CellValue | undefined {
  let text: string
  if (typeof raw === 'string') text = raw.trim()
  else if (typeof raw === 'number' && Number.isFinite(raw)) text = String(raw)
  else if (typeof raw === 'bigint') text = raw.toString()
  else return undefined
  if (!DECIMAL_RE.test(text)) return undefined
  let scale: number | undefined
  if (!/[eE]/.test(text)) {
    const dot = text.indexOf('.')
    scale = dot < 0 ? 0 : text.length - dot - 1
  }
  return { kind: 'decimal', value: text, ...(scale === undefined ? {} : { scale }) }
}

function rawTextCell(raw: unknown): CellValue | undefined {
  if (typeof raw === 'string') return { kind: 'text', value: raw }
  if (typeof raw === 'number' && Number.isFinite(raw)) return { kind: 'text', value: String(raw) }
  if (typeof raw === 'bigint' || typeof raw === 'boolean') return { kind: 'text', value: String(raw) }
  return undefined
}

function rawBytes(raw: unknown): CellValue | undefined {
  let bytes: Uint8Array
  if (raw instanceof Uint8Array) bytes = raw
  else if (typeof raw === 'string' && /^\\x(?:[0-9a-fA-F]{2})*$/.test(raw)) bytes = Buffer.from(raw.slice(2), 'hex')
  else return undefined
  return { kind: 'bytes', base64: Buffer.from(bytes).toString('base64'), length: bytes.length }
}

function rawTemporal(raw: unknown, subtype: 'date' | 'time' | 'timestamp' | 'timestamptz' | 'interval'): CellValue | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined
  return { kind: 'temporal', subtype, value: raw }
}

/**
 * JSON keeps the server's own text so a large integer never rounds through a JS number. Text
 * arrives verbatim (after a validity check); a value pg already parsed is re-serialised.
 */
function rawJson(raw: unknown): CellValue | undefined {
  if (typeof raw === 'string') {
    try { JSON.parse(raw); return { kind: 'json', raw } } catch { return undefined }
  }
  if (typeof raw === 'number' && !Number.isFinite(raw)) return undefined
  if (typeof raw === 'number' || typeof raw === 'boolean' || (raw !== null && typeof raw === 'object')) {
    try {
      const text = JSON.stringify(raw)
      return typeof text === 'string' ? { kind: 'json', raw: text } : undefined
    } catch { return undefined }
  }
  return undefined
}

/** PostgreSQL text array literal -> nested JS arrays (NULL -> null). */
export function parsePgArrayLiteral(text: string): unknown[] | undefined {
  let i = 0
  const n = text.length
  const skipWs = (): void => { while (i < n && /\s/.test(text[i]!)) i += 1 }
  const parseElements = (): unknown[] | undefined => {
    if (text[i] !== '{') return undefined
    i += 1
    const values: unknown[] = []
    skipWs()
    if (text[i] === '}') { i += 1; return values }
    while (i < n) {
      skipWs()
      if (text[i] === '{') {
        const nested = parseElements()
        if (nested === undefined) return undefined
        values.push(nested)
      } else if (text[i] === '"') {
        i += 1
        let value = ''
        let closed = false
        while (i < n) {
          const ch = text[i]!
          if (ch === '\\') {
            if (i + 1 >= n) return undefined
            value += text[i + 1]
            i += 2
            continue
          }
          if (ch === '"') { i += 1; closed = true; break }
          value += ch
          i += 1
        }
        if (!closed) return undefined
        values.push(value)
      } else {
        let value = ''
        while (i < n && text[i] !== ',' && text[i] !== '}') {
          const ch = text[i]!
          if (ch === '\\' && i + 1 < n) { value += text[i + 1]; i += 2; continue }
          value += ch
          i += 1
        }
        const trimmed = value.trim()
        values.push(/^null$/i.test(trimmed) ? null : trimmed)
      }
      skipWs()
      const separator = text[i]
      if (separator === ',') { i += 1; continue }
      if (separator === '}') { i += 1; return values }
      return undefined
    }
    return undefined
  }
  skipWs()
  const parsed = parseElements()
  if (parsed === undefined) return undefined
  skipWs()
  return i === n ? parsed : undefined
}

function decodeArrayParsed(parsed: readonly unknown[], element: PgTypeInfo): CellValue {
  return {
    kind: 'array', elementType: element.name,
    value: parsed.map((item): CellValue => {
      if (item === null) return { kind: 'null' }
      if (Array.isArray(item)) return decodeArrayParsed(item, element)
      return decodeWithInfo(item, element) ?? opaqueCell(item, element.name)
    }),
  }
}

function decodeArrayValue(raw: unknown, element: PgTypeInfo): CellValue | undefined {
  if (Array.isArray(raw)) return decodeArrayParsed(raw, element)
  if (typeof raw !== 'string') return undefined
  const parsed = parsePgArrayLiteral(raw)
  return parsed === undefined ? undefined : decodeArrayParsed(parsed, element)
}

function decodeWithInfo(raw: unknown, info: PgTypeInfo): CellValue | undefined {
  if (raw === null || raw === undefined) return { kind: 'null' }
  if (info.arrayElementOid !== undefined) return decodeArrayValue(raw, pgTypeInfo(info.arrayElementOid))
  switch (info.oid) {
    case 16: { const value = rawBool(raw); return value === undefined ? undefined : { kind: 'bool', value } }
    case 17: return rawBytes(raw)
    case 20: return rawInt64(raw)
    case 21: case 23: case 26: case 28: case 29: return rawInt32(raw)
    case 700: case 701: return rawFloat(raw)
    case 1700: return rawNumeric(raw)
    case 1082: return rawTemporal(raw, 'date')
    case 1083: case 1266: return rawTemporal(raw, 'time')
    case 1114: return rawTemporal(raw, 'timestamp')
    case 1184: return rawTemporal(raw, 'timestamptz')
    case 1186: return rawTemporal(raw, 'interval')
    case 114: case 3802: return rawJson(raw)
    default: return info.logicalType === 'text' ? rawTextCell(raw) : undefined
  }
}

function decodeUnknownArray(items: readonly unknown[]): CellValue {
  return {
    kind: 'array',
    value: items.map((item): CellValue => {
      if (item === null) return { kind: 'null' }
      if (Array.isArray(item)) return decodeUnknownArray(item)
      if (typeof item === 'boolean') return { kind: 'bool', value: item }
      if (typeof item === 'number') return numberCell(item)
      if (typeof item === 'bigint') return { kind: 'int64', value: item.toString() }
      if (typeof item === 'string') return { kind: 'text', value: item }
      if (item instanceof Uint8Array) return rawBytes(item)!
      if (typeof item === 'object') { const json = rawJson(item); if (json !== undefined) return json }
      return opaqueCell(item, 'array')
    }),
  }
}

function decodeByLogicalType(raw: unknown, logicalType: LogicalType, nativeType: string): CellValue {
  const opaque = (): CellValue => opaqueCell(raw, nativeType || 'unknown')
  switch (logicalType) {
    case 'bool': { const value = rawBool(raw); return value === undefined ? opaque() : { kind: 'bool', value } }
    case 'integer': {
      if (typeof raw === 'number' && Number.isSafeInteger(raw)) return { kind: 'number', value: raw }
      if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) return { kind: 'int64', value: raw.trim() }
      return opaque()
    }
    case 'number': return rawFloat(raw) ?? opaque()
    case 'decimal': return rawNumeric(raw) ?? opaque()
    case 'text': return rawTextCell(raw) ?? opaque()
    case 'bytes': return rawBytes(raw) ?? opaque()
    case 'date': return rawTemporal(raw, 'date') ?? opaque()
    case 'time': return rawTemporal(raw, 'time') ?? opaque()
    case 'timestamp': return rawTemporal(raw, 'timestamp') ?? opaque()
    case 'timestamptz': return rawTemporal(raw, 'timestamptz') ?? opaque()
    case 'interval': return rawTemporal(raw, 'interval') ?? opaque()
    case 'json': return rawJson(raw) ?? opaque()
    case 'array': return Array.isArray(raw) ? decodeUnknownArray(raw) : opaque()
    default: return opaque()
  }
}

export function decodeCell(raw: unknown, column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>): CellValue {
  if (raw === null || raw === undefined) return { kind: 'null' }
  const info = findTypeInfo(column.nativeType)
  if (info !== undefined) return decodeWithInfo(raw, info) ?? opaqueCell(raw, info.name)
  return decodeByLogicalType(raw, column.logicalType, column.nativeType)
}

export function encodeCell(value: CellValue, column?: ColumnMetadata): unknown {
  void column
  switch (value.kind) {
    case 'null': return null
    case 'bool': return value.value
    case 'number':
      if (!Number.isFinite(value.value)) throw new TypeError('Cannot bind a non-finite number.')
      return value.value
    // PostgreSQL reads the float8 spellings `NaN` / `Infinity` / `-Infinity` as text input.
    case 'float-special': return value.value
    case 'int64':
      if (!/^-?\d+$/.test(value.value)) throw new TypeError(`Invalid int64 value: ${value.value}`)
      return value.value
    case 'decimal':
      if (!DECIMAL_RE.test(value.value)) throw new TypeError(`Invalid decimal value: ${value.value}`)
      return value.value
    case 'text': return value.value
    case 'bytes': return Buffer.from(bytesFromBase64Cell(value))
    case 'temporal': return value.value
    case 'json': return value.raw
    case 'array': return pgArrayLiteralFromCells(value.value)
    case 'opaque': throw new TypeError(`Opaque values cannot be bound as parameters (${value.typeName}).`)
  }
}

export const postgresValueCodec: ValueCodec = { decode: decodeCell, encode: encodeCell }
