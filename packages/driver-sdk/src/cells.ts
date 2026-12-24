/**
 * CellValues — the one value operation layer for the whole workbench.
 *
 * Grid display, comparison, sorting, filtering, copy/export and edit input conversion all call
 * these functions. No layer guesses binary from `hex:` prefixes or turns an opaque native value
 * into text by accident.
 */
import type { CellValue, ColumnMetadata, FloatSpecial, JsonValue, LogicalType } from './wire.ts'
import { DriverFault } from './errors.ts'

export const NULL_CELL: CellValue = Object.freeze({ kind: 'null' })

function base64Bytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function bytesBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  return btoa(binary)
}

/** Decimal text as sign, unscaled digits and scale; accepts `.5`, `1.`, `-0` and exponents. */
function normalizeDecimal(value: string): { digits: string; scale: number } | undefined {
  const match = /^(-?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(value.trim())
  if (match === null) return undefined
  const sign = match[1] === '-' ? '-' : ''
  const integer = match[2] ?? ''
  const fraction = match[3] ?? match[4] ?? ''
  let digits = `${integer}${fraction}`.replace(/^0+(?=\d)/, '')
  let scale = fraction.length - Number(match[5] ?? 0)
  if (scale < 0) { digits += '0'.repeat(-scale); scale = 0 }
  // Negative zero compares equal to zero.
  return { digits: digits === '0' ? '0' : `${sign}${digits}`, scale }
}

/** Compare two arbitrary-precision decimals without converting them to IEEE numbers. */
export function compareDecimals(left: string, right: string): number {
  const a = normalizeDecimal(left)
  const b = normalizeDecimal(right)
  if (a === undefined || b === undefined) return left < right ? -1 : left > right ? 1 : 0
  if (a.digits === '0' && b.digits === '0') return 0
  const negativeA = a.digits.startsWith('-')
  const negativeB = b.digits.startsWith('-')
  if (negativeA !== negativeB) return negativeA ? -1 : 1
  const scale = Math.max(a.scale, b.scale)
  const sign = negativeA ? -1 : 1
  let av = `${a.digits.replace('-', '')}${'0'.repeat(scale - a.scale)}`.replace(/^0+/, '') || '0'
  let bv = `${b.digits.replace('-', '')}${'0'.repeat(scale - b.scale)}`.replace(/^0+/, '') || '0'
  if (av.length !== bv.length) return sign * (av.length < bv.length ? -1 : 1)
  if (av === bv) return 0
  return sign * (av < bv ? -1 : 1)
}

/** Decimal text that is a plain finite number (`1.5`, `.5`, `-2`); the grid's numeric filter accepts nothing else. */
export function isDecimalText(text: string): boolean {
  return /^-?(?:(?:\d+)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)
}

type NumericCell = Extract<CellValue, { kind: 'number' | 'int64' | 'decimal' | 'float-special' }>
type FiniteCell = Exclude<NumericCell, { kind: 'float-special' }>
const NUMERIC_KINDS: ReadonlySet<string> = new Set(['number', 'int64', 'decimal', 'float-special'])
function isNumeric(cell: CellValue): cell is NumericCell { return NUMERIC_KINDS.has(cell.kind) }

/** Rank of an IEEE special among numbers: -Infinity below every finite, Infinity above, NaN above everything (equal only to itself). */
function specialRank(value: FloatSpecial): number { return value === '-Infinity' ? -1 : value === 'Infinity' ? 1 : 2 }

/**
 * Compare two numeric cells exactly: finite values by decimal text, specials by rank. Returns
 * undefined when either side is a finite value (the caller then compares the two finite sides).
 */
function compareWithSpecials(left: NumericCell, right: NumericCell): number | undefined {
  if (left.kind === 'float-special' && right.kind === 'float-special') return specialRank(left.value) - specialRank(right.value)
  if (left.kind === 'float-special') return left.value === '-Infinity' ? -1 : 1
  if (right.kind === 'float-special') return right.value === '-Infinity' ? 1 : -1
  return undefined
}

const finiteText = (cell: FiniteCell): string => cell.kind === 'number' ? String(cell.value) : cell.value

/**
 * Timestamp text to a comparable instant. `timestamptz` values carry an offset (`+08:00`, `Z`,
 * `+08:00:00`): the comparison normalises to UTC so `10:00+08:00` sorts after `02:00Z`.
 * Returns undefined when the text is not an ISO timestamp.
 */
export function temporalInstant(value: string): string | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(value.trim())
  if (match === null) return undefined
  const [, date, hh, mm, ss = '00', fraction = '', zone] = match
  const fractionPadded = `${fraction}000000000`.slice(0, 9)
  const utc = `${date}T${hh}:${mm}:${ss}.${fractionPadded}`
  if (zone === undefined || zone.toUpperCase() === 'Z') return utc
  const sign = zone![0] === '-' ? -1 : 1
  const offsetHours = Number(zone!.slice(1, 3))
  const offsetMinutes = Number(zone!.slice(4, 6) || '0')
  const shifted = new Date(`${utc}Z`).getTime() - sign * (offsetHours * 60 + offsetMinutes) * 60_000
  if (!Number.isFinite(shifted)) return undefined
  const instant = new Date(shifted)
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0')
  return `${instant.getUTCFullYear()}-${pad(instant.getUTCMonth() + 1)}-${pad(instant.getUTCDate())}T${pad(instant.getUTCHours())}:${pad(instant.getUTCMinutes())}:${pad(instant.getUTCSeconds())}.${fractionPadded}`
}

function temporalComparable(cell: Extract<CellValue, { kind: 'temporal' }>): string {
  if (cell.subtype === 'time') return `1970-01-01T${cell.value}`
  if (cell.subtype === 'interval') return cell.value
  const instant = temporalInstant(cell.value)
  return instant === undefined ? cell.value.replace(' ', 'T') : instant
}

export function compareCells(left: CellValue, right: CellValue): number {
  if (left.kind === 'null' || right.kind === 'null') return left.kind === right.kind ? 0 : left.kind === 'null' ? -1 : 1
  if (isNumeric(left) && isNumeric(right)) {
    const specials = compareWithSpecials(left, right)
    if (specials !== undefined) return specials
    return compareDecimals(finiteText(left as FiniteCell), finiteText(right as FiniteCell))
  }
  if (left.kind === 'bool' && right.kind === 'bool') return Number(left.value) - Number(right.value)
  if (left.kind === 'text' && right.kind === 'text') return left.value < right.value ? -1 : left.value > right.value ? 1 : 0
  if (left.kind === 'bytes' && right.kind === 'bytes') {
    const a = base64Bytes(left.base64)
    const b = base64Bytes(right.base64)
    const length = Math.min(a.length, b.length)
    for (let index = 0; index < length; index += 1) if (a[index] !== b[index]) return (a[index] ?? 0) - (b[index] ?? 0)
    return a.length - b.length
  }
  if (left.kind === 'temporal' && right.kind === 'temporal' && left.subtype === right.subtype) {
    const a = temporalComparable(left)
    const b = temporalComparable(right)
    return a < b ? -1 : a > b ? 1 : 0
  }
  if (left.kind === 'json' && right.kind === 'json') {
    return left.raw < right.raw ? -1 : left.raw > right.raw ? 1 : 0
  }
  const a = displayValue(left)
  const b = displayValue(right)
  return a < b ? -1 : a > b ? 1 : 0
}

/** Whether two JSON cells are the same value regardless of whitespace or key order; falls back to text comparison when either side is not valid JSON. */
export function jsonCellsEqual(left: Extract<CellValue, { kind: 'json' }>, right: Extract<CellValue, { kind: 'json' }>): boolean {
  if (left.raw === right.raw) return true
  const a = parseJsonCell(left)
  const b = parseJsonCell(right)
  return a.ok && b.ok ? JSON.stringify(a.value) === JSON.stringify(b.value) : false
}

export function isNullCell(cell: CellValue): boolean { return cell.kind === 'null' }

/** An IEEE number that is not finite as a `float-special` cell; every finite number stays a `number`. */
export function numberCell(value: number): CellValue {
  if (Number.isNaN(value)) return { kind: 'float-special', value: 'NaN' }
  if (value === Number.POSITIVE_INFINITY) return { kind: 'float-special', value: 'Infinity' }
  if (value === Number.NEGATIVE_INFINITY) return { kind: 'float-special', value: '-Infinity' }
  return { kind: 'number', value }
}

/** True when the driver cut this value at the request's `maxCellBytes`. */
export function isTruncatedCell(cell: CellValue): boolean {
  if (cell.kind === 'text' || cell.kind === 'bytes') return cell.truncated === true
  return cell.kind === 'opaque' && cell.reason === 'lob-truncated'
}

/** Original size of a truncated value when the driver knew it; undefined otherwise. */
export function truncatedFullLength(cell: CellValue): number | undefined {
  return cell.kind === 'opaque' ? cell.fullLength : undefined
}

export function displayValue(cell: CellValue): string {
  switch (cell.kind) {
    case 'null': return 'NULL'
    case 'bool': return cell.value ? 'true' : 'false'
    case 'number': case 'float-special': return String(cell.value)
    case 'int64': case 'decimal': case 'text': return cell.value
    case 'bytes': return cell.truncated === true ? `bytes[>${cell.length}]` : `bytes[${cell.length}]`
    case 'temporal': return cell.value
    case 'json': return cell.raw
    case 'array': return `[${cell.value.map(displayValue).join(', ')}]`
    case 'opaque': return cell.display
  }
}

/**
 * Lazily parses a JSON cell's server text. Large integers stay exact only while unparsed, so
 * callers that merely display or export should use `raw`; the grid parses on demand for the
 * tree view and keeps the text for copy.
 */
export function parseJsonCell(cell: Extract<CellValue, { kind: 'json' }>): { readonly ok: true; readonly value: JsonValue } | { readonly ok: false; readonly error: string } {
  try { return { ok: true, value: JSON.parse(cell.raw) as JsonValue } } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) } }
}

/** Pretty-printed JSON when the text parses, the raw text otherwise. */
export function displayJson(cell: Extract<CellValue, { kind: 'json' }>, indent = 2): string {
  const parsed = parseJsonCell(cell)
  return parsed.ok ? JSON.stringify(parsed.value, null, indent) : cell.raw
}

/** Text placed on the clipboard / in a text export. */
export function clipboardValue(cell: CellValue): string {
  if (cell.kind === 'bytes') return [...base64Bytes(cell.base64)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  if (cell.kind === 'null') return ''
  return displayValue(cell)
}

export function utf8Bytes(text: string): number { return new TextEncoder().encode(text).length }

/** Encoded-size accounting. Bytes count their decoded length; every other value counts its JSON wire form. */
export function encodedBytes(cell: CellValue): number {
  if (cell.kind === 'bytes') return cell.length
  return utf8Bytes(JSON.stringify(cell))
}

export function rowBytes(row: readonly CellValue[]): number {
  let total = 2
  for (const cell of row) total += encodedBytes(cell) + 1
  return total
}

/** A stable-key sort over a view; nulls sort last in both directions. */
export function sortRows<T extends readonly CellValue[]>(rows: readonly T[], column: number, direction: 'asc' | 'desc'): T[] {
  const sign = direction === 'asc' ? 1 : -1
  return [...rows].sort((left, right) => {
    const a = left[column] ?? NULL_CELL
    const b = right[column] ?? NULL_CELL
    if (a.kind === 'null' || b.kind === 'null') return a.kind === b.kind ? 0 : a.kind === 'null' ? 1 : -1
    return sign * compareCells(a, b)
  })
}

/** A display filter. Coercion is deliberately explicit: numeric and boolean text is parsed by type. */
export function cellMatches(cell: CellValue, query: string, logicalType?: LogicalType): boolean {
  if (query === '') return true
  const needle = query.toLowerCase()
  if (logicalType === 'bool' && /^(true|false|1|0)$/i.test(query)) return displayValue(cell).toLowerCase() === (/^(true|1)$/i.test(query) ? 'true' : 'false')
  if ((logicalType === 'integer' || logicalType === 'number' || logicalType === 'decimal') && isDecimalText(query)) {
    const comparable = cell.kind === 'number' || cell.kind === 'int64' || cell.kind === 'decimal'
    return comparable && compareDecimals(cell.kind === 'number' ? String(cell.value) : cell.value, query) === 0
  }
  return displayValue(cell).toLowerCase().includes(needle)
}

export function cellToJson(cell: CellValue): JsonValue { return cell as unknown as JsonValue }

/**
 * A cell as plain JSON for export / JSON-text array literals. int64 and decimal stay strings so no
 * precision is lost; bytes become base64 (arbitrary bytes are not UTF-8 text); IEEE specials become
 * their names (JSON has no NaN); a JSON cell is parsed when its text is valid and kept as text otherwise;
 * opaque uses its display text.
 */
export function cellToPlainJson(cell: CellValue): JsonValue {
  switch (cell.kind) {
    case 'null': return null
    case 'bool': return cell.value
    case 'number': return cell.value
    case 'float-special': case 'int64': case 'decimal': case 'text': case 'temporal': return cell.value
    case 'bytes': return cell.base64
    case 'json': { const parsed = parseJsonCell(cell); return parsed.ok ? parsed.value : cell.raw }
    case 'array': return cell.value.map(cellToPlainJson)
    case 'opaque': return cell.display
  }
}

/**
 * Parse user text for editing into a typed value. An empty string is the empty string only for text
 * columns; for every other type it means "no value" (undefined) — NULL must be typed explicitly.
 * A JSON cell keeps the text the user typed once it parses. Opaque / unknown types are never coerced.
 */
export function parseEditText(text: string, column: Pick<ColumnMetadata, 'logicalType'>): CellValue | undefined {
  if (column.logicalType === 'unknown') return undefined
  if (text === '') return column.logicalType === 'text' ? { kind: 'text', value: '' } : undefined
  if (text === 'NULL' || text === 'null') return NULL_CELL
  switch (column.logicalType) {
    case 'bool': {
      if (/^(true|1)$/i.test(text)) return { kind: 'bool', value: true }
      if (/^(false|0)$/i.test(text)) return { kind: 'bool', value: false }
      return undefined
    }
    case 'integer': return /^-?\d+$/.test(text) ? { kind: 'int64', value: text } : undefined
    case 'number': case 'decimal': return isDecimalText(text) ? { kind: 'decimal', value: text } : undefined
    case 'json': { try { JSON.parse(text); return { kind: 'json', raw: text } } catch { return undefined } }
    case 'date': return { kind: 'temporal', subtype: 'date', value: text }
    case 'time': return { kind: 'temporal', subtype: 'time', value: text }
    case 'timestamp': return { kind: 'temporal', subtype: 'timestamp', value: text }
    case 'timestamptz': return { kind: 'temporal', subtype: 'timestamptz', value: text }
    case 'interval': return { kind: 'temporal', subtype: 'interval', value: text }
    default: return { kind: 'text', value: text }
  }
}

export function bytesCell(data: Uint8Array): CellValue {
  return { kind: 'bytes', base64: bytesBase64(data), length: data.length }
}

export function bytesToBase64(data: Uint8Array): string { return bytesBase64(data) }
export function base64ToBytes(base64: string): Uint8Array { return base64Bytes(base64) }

const BASE64_CELL = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/**
 * Decodes a canonical bytes cell. The payload must satisfy `cellValueSchema`'s base64 grammar and, when the
 * cell carries a length, match it; anything else is a protocol fault rather than silently lenient bytes.
 */
export function bytesFromBase64Cell(cell: Pick<Extract<CellValue, { kind: 'bytes' }>, 'base64' | 'length'>): Uint8Array {
  if (typeof cell.base64 !== 'string' || !BASE64_CELL.test(cell.base64)) {
    throw new DriverFault('protocol', 'Invalid base64 bytes cell.', { driverCode: 'DC_BAD_CELL' })
  }
  const decoded = base64Bytes(cell.base64)
  if (cell.length !== undefined && cell.length !== decoded.byteLength) {
    throw new DriverFault('protocol', 'Bytes cell length does not match its base64 payload.', { driverCode: 'DC_BAD_CELL' })
  }
  return decoded
}
