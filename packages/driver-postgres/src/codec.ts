/**
 * PostgreSQL OID mapping and the strict CellValue codec. Result columns are typed by OID: the
 * built-in table below covers the catalog types; session-resolved user types (enums, domains,
 * composites, ranges, other base types) arrive as `PgTypeInfo` entries the session built from
 * `pg_type` and hands to `decodeCell` / `columnFromField`.
 */
import { types as pgTypes } from 'pg'
import type { CellValue, ColumnMetadata, FloatSpecial, LogicalType } from '@dsh-data-center/driver-sdk/wire'
import type { DriverFault, ValueCodec } from '@dsh-data-center/driver-sdk/runtime'
import { bytesFromBase64Cell, numberCell } from '@dsh-data-center/driver-sdk/cells'
import { pgArrayLiteralFromCells } from './dialect.ts'
import { makeDriverError } from './errors.ts'

export interface PgTypeInfo {
  readonly oid: number
  readonly name: string
  readonly logicalType: LogicalType
  /** Element OID for array types. */
  readonly arrayElementOid?: number
  /** Resolved element info for array types (static or session-resolved). */
  readonly element?: PgTypeInfo
  /** True for types this driver deliberately does not decode (composites, ranges, pseudo-types). */
  readonly unsupported?: boolean
  /** Schema of a session-resolved user type. */
  readonly schema?: string
  /** The base type's name of a domain (its typmod belongs to the base type). */
  readonly baseName?: string
  /** For domains: the resolved underlying type info; decoding follows its representation. */
  readonly base?: PgTypeInfo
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
  if (element !== undefined) TYPES_BY_OID.set(oid, { oid, name: `_${element.name}`, logicalType: 'array', arrayElementOid: elementOid, element })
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

/** A server boolean as the raw text protocol delivers it (`t` / `true` / `1`), or a real boolean. */
export function serverBool(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return false
  const lower = value.trim().toLowerCase()
  return lower === 't' || lower === 'true' || lower === '1' || lower === 'yes' || lower === 'y' || lower === 'on'
}

/** The built-in table entry for `oid`, or undefined when the OID is a user type the session has to resolve from pg_type. */
export function builtinTypeInfo(oid: number): PgTypeInfo | undefined { return TYPES_BY_OID.get(oid) }

/** Built-in OIDs come from the table; anything else is an opaque `oid:<n>` until the session resolves it from pg_type. */
export function pgTypeInfo(oid: number): PgTypeInfo {
  const known = builtinTypeInfo(oid)
  if (known !== undefined) return known
  let unknown = UNKNOWN_TYPES.get(oid)
  if (unknown === undefined) { unknown = { oid, name: `oid:${oid}`, logicalType: 'unknown', unsupported: true }; UNKNOWN_TYPES.set(oid, unknown) }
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

/**
 * Query-level pg type parser override: every text-format value arrives as the exact server text.
 * The codec decodes from text itself (int8 / numeric stay exact, temporal keeps its precision,
 * json / jsonb are never `JSON.parse`d and re-serialised by pg, so a JSON integer survives into
 * `json.raw`), and types pg would otherwise reshape (`point` → `{ x, y }`, money, user types)
 * keep the spelling the server sent.
 */
export const postgresQueryTypes = {
  getTypeParser(oid: number, format?: string): (value: string) => unknown {
    if (format === undefined || format === 'text') return (value: string) => value
    return pgTypes.getTypeParser(oid, format)
  },
}

/**
 * A `pg_type` row as the session's resolver reads it. `kind` is `typtype`: `b` base, `e` enum,
 * `d` domain, `c` composite, `r` range, `m` multirange, `p` pseudo.
 */
export interface PgTypeRow {
  readonly oid: number
  readonly name: string
  readonly kind: string
  /** `typelem`: element OID for array types (other base types may carry an unrelated typelem). */
  readonly elementOid: number
  /** `typbasetype`: base OID for domains. */
  readonly baseOid: number
  readonly schema?: string
}

/**
 * The type info one `pg_type` row implies, or undefined when it depends on an element / base type
 * `lookup` does not know yet (the caller resolves that one first and asks again).
 */
export function typeInfoFromRow(row: PgTypeRow, lookup: (oid: number) => PgTypeInfo | undefined): PgTypeInfo | undefined {
  const base: Pick<PgTypeInfo, 'oid' | 'name' | 'schema'> = { oid: row.oid, name: row.name, ...(row.schema === undefined ? {} : { schema: row.schema }) }
  switch (row.kind) {
    case 'e': return { ...base, logicalType: 'text' }
    case 'd': {
      const foundation = lookup(row.baseOid)
      return foundation === undefined
        ? undefined
        : { ...base, logicalType: foundation.logicalType, baseName: foundation.name, base: foundation }
    }
    case 'b': {
      if (row.name.startsWith('_') && row.elementOid > 0) {
        const element = lookup(row.elementOid)
        return element === undefined ? undefined : { ...base, logicalType: 'array', arrayElementOid: row.elementOid, element }
      }
      return { ...base, logicalType: 'text' }
    }
    case 'c': case 'r': case 'm': case 'p': return { ...base, logicalType: 'unknown', unsupported: true }
    default: return undefined
  }
}

/**
 * Declared numbers from a type modifier (-1 = none): numeric(p,s) → precision + scale;
 * varchar / bpchar (n) → length; bit(n) → length; timestamp / time (p) → precision.
 */
export function typmodBounds(name: string, typmod: number): Pick<ColumnMetadata, 'precision' | 'scale' | 'length'> {
  if (!Number.isInteger(typmod) || typmod < 0) return {}
  switch (name.replace(/^_/, '')) {
    case 'numeric': {
      const value = typmod - 4
      // PostgreSQL 15+ stores scale as a signed 11-bit field (numeric(5,-2) has scale -2).
      const rawScale = value & 0x7ff
      return { precision: value >> 16, scale: rawScale >= 0x400 ? rawScale - 0x800 : rawScale }
    }
    case 'varchar': case 'bpchar': return { length: typmod - 4 }
    case 'bit': case 'varbit': return { length: typmod }
    case 'timestamp': case 'timestamptz': case 'time': case 'timetz': return { precision: typmod }
    default: return {}
  }
}

/** One result column from a RowDescription field; `info` is the session-resolved type when the OID is not built in. */
export function columnFromField(
  field: { readonly name: string; readonly dataTypeID: number; readonly dataTypeModifier?: number; readonly tableID?: number; readonly columnID?: number },
  index: number,
  extra: { readonly info?: PgTypeInfo; readonly source?: ColumnMetadata['source'] } = {},
): ColumnMetadata {
  const info = extra.info ?? pgTypeInfo(Number(field.dataTypeID))
  const modifier = typeof field.dataTypeModifier === 'number' ? field.dataTypeModifier : -1
  return {
    name: String(field.name), ordinal: index + 1, nativeType: info.name, logicalType: info.logicalType,
    nullable: true, editable: info.logicalType !== 'unknown', generated: false, identity: false,
    ...typmodBounds(info.baseName ?? info.name, modifier),
    ...(extra.source === undefined ? {} : { source: extra.source }),
  }
}

export function columnsFromFields(fields: readonly { readonly name: string; readonly dataTypeID: number }[]): ColumnMetadata[] {
  return fields.map((field, index) => columnFromField(field, index))
}

function opaqueCell(raw: unknown, typeName: string, reason: 'unsupported-type' | undefined = undefined): CellValue {
  let display: string
  if (typeof raw === 'string') display = raw
  else if (raw instanceof Uint8Array) display = `\\x${Buffer.from(raw).toString('hex')}`
  else {
    try { const text = JSON.stringify(raw); display = text === undefined ? String(raw) : text } catch { display = String(raw) }
  }
  return { kind: 'opaque', typeName: typeName || 'unknown', display, ...(reason === undefined ? {} : { reason }) }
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

/** PostgreSQL prints a zero-minute offset without `:00`; the CellValue contract pins `±HH:MM`. */
function normalizeTimestamptz(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-])(\d{2})(?::?(\d{2}))?(?::?(\d{2}))?$/.exec(value)
  if (match === null) return value
  return `${match[1]} ${match[2]}${match[3]}${match[4]}:${match[5] ?? '00'}`
}

function rawTemporal(raw: unknown, subtype: 'date' | 'time' | 'timestamp' | 'timestamptz' | 'interval'): CellValue | undefined {
  if (typeof raw !== 'string' || raw === '') return undefined
  return { kind: 'temporal', subtype, value: subtype === 'timestamptz' ? normalizeTimestamptz(raw) : raw }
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
      return decodeWithInfo(item, element) ?? opaqueCell(item, element.name, element.unsupported === true ? 'unsupported-type' : undefined)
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
  // A domain is represented on the wire by its base type's format; decode it with that base
  // codec (this matters for arrays of domains, whose element type is the domain itself).
  if (info.base !== undefined) {
    if (info.base.unsupported === true) return opaqueCell(raw, info.name, 'unsupported-type')
    return decodeWithInfo(raw, info.base)
  }
  if (info.arrayElementOid !== undefined) return decodeArrayValue(raw, info.element ?? pgTypeInfo(info.arrayElementOid))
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
    default: return decodeByLogicalType(raw, info.logicalType, info.name)
  }
}

function decodeByLogicalType(raw: unknown, logicalType: LogicalType, nativeType: string): CellValue {
  const opaque = (reason: 'unsupported-type' | undefined = undefined): CellValue => opaqueCell(raw, nativeType || 'unknown', reason)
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
    case 'array': {
      // An array column whose element type is not known: parse the literal and keep the elements as text.
      if (Array.isArray(raw)) return { kind: 'array', value: raw.map((item) => (item === null ? { kind: 'null' } : decodeByLogicalType(item, 'text', 'text'))) }
      if (typeof raw === 'string') {
        const parsed = parsePgArrayLiteral(raw)
        if (parsed !== undefined) return { kind: 'array', value: parsed.map((item) => (item === null ? { kind: 'null' } : { kind: 'text', value: String(item) })) }
      }
      return opaque('unsupported-type')
    }
    default: return opaque('unsupported-type')
  }
}

/**
 * Decode one raw value. `info` is the resolved type of the column's OID (the session resolves
 * user types from pg_type); without it the column's native name decides as before.
 */
export function decodeCell(raw: unknown, column: Pick<ColumnMetadata, 'nativeType' | 'logicalType'>, info?: PgTypeInfo): CellValue {
  if (raw === null || raw === undefined) return { kind: 'null' }
  const resolved = info ?? findTypeInfo(column.nativeType)
  if (resolved !== undefined) return decodeWithInfo(raw, resolved) ?? opaqueCell(raw, resolved.name, resolved.unsupported === true ? 'unsupported-type' : undefined)
  return decodeByLogicalType(raw, column.logicalType, column.nativeType)
}

function truncateUtf8(text: string, limit: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= limit) return text
  let end = limit
  // Never cut a multi-byte UTF-8 sequence in half: a continuation byte is 10xxxxxx.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}

/**
 * Apply `maxCellBytes` to a decoded value. Only the LOB-like scalar cells are cut:
 * `text` (including enum / domain / money text) and `bytes`. `json` stays raw and complete so it
 * remains parseable (documented in the README); arrays keep their elements intact.
 */
export function limitCell(cell: CellValue, maxCellBytes: number | undefined): CellValue {
  if (typeof maxCellBytes !== 'number' || !Number.isFinite(maxCellBytes) || maxCellBytes <= 0) return cell
  const limit = Math.floor(maxCellBytes)
  if (cell.kind === 'text') {
    if (Buffer.byteLength(cell.value, 'utf8') <= limit) return cell
    return { kind: 'text', value: truncateUtf8(cell.value, limit), truncated: true }
  }
  if (cell.kind === 'bytes') {
    const bytes = bytesFromBase64Cell(cell)
    if (bytes.length <= limit) return cell
    const cut = bytes.subarray(0, limit)
    return { kind: 'bytes', base64: Buffer.from(cut).toString('base64'), length: cut.length, truncated: true }
  }
  return cell
}

const badParameter = (message: string): DriverFault => makeDriverError('data', message, { driverCode: 'DC_BAD_PARAM', retryable: false })

/**
 * Canonical value → pg bind value. Values pg cannot take from this driver (opaque cells, arrays
 * holding opaque elements) are refused as `unsupported`; malformed numeric text is a `data` fault.
 * `json` binds its raw server text and IEEE specials bind as PostgreSQL's float8 spellings.
 */
export function encodeCell(value: CellValue, column?: ColumnMetadata): unknown {
  void column
  switch (value.kind) {
    case 'null': return null
    case 'bool': return value.value
    case 'number':
      if (!Number.isFinite(value.value)) throw badParameter('Cannot bind a non-finite number.')
      return value.value
    // PostgreSQL reads the float8 spellings `NaN` / `Infinity` / `-Infinity` as text input.
    case 'float-special': return value.value
    case 'int64':
      if (!/^-?\d+$/.test(value.value)) throw badParameter(`Invalid int64 value: ${value.value}`)
      return value.value
    case 'decimal':
      if (!DECIMAL_RE.test(value.value)) throw badParameter(`Invalid decimal value: ${value.value}`)
      return value.value
    case 'text': return value.value
    case 'bytes': return Buffer.from(bytesFromBase64Cell(value))
    case 'temporal': return value.value
    case 'json': return value.raw
    case 'array': return pgArrayLiteralFromCells(value.value)
    case 'opaque': throw makeDriverError('unsupported', `Opaque values cannot be bound as parameters (${value.typeName}).`, { driverCode: 'DC_OPAQUE_PARAMETER', retryable: false })
  }
}

export const postgresValueCodec: ValueCodec = { decode: (raw, column) => decodeCell(raw, column), encode: encodeCell }
