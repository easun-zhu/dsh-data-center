/** Pure formatting helpers restored for the richer read-only value viewer. */
import type { CellValue } from '@dsh-data-center/driver-sdk/wire'
import { base64ToBytes, clipboardValue, displayValue } from '@dsh-data-center/driver-sdk/cells'
import { jsonValueOf } from './copy-format.ts'
import { isLosslessNumber, parseLosslessJson } from './lossless-json.ts'

export type ValueMode = 'text' | 'json' | 'hex' | 'image'
export interface ValuePreview {
  readonly kind: CellValue['kind']
  readonly text: string
  readonly bytes: Uint8Array
  readonly jsonAvailable: boolean
  readonly jsonValue?: unknown
  readonly imageMime?: string
}
/** Text cells are JSON-parsed only up to this size; larger values stay text until copied explicitly. */
const JSON_SNIFF_LIMIT = 256 * 1024
export function sniffImageMime(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp'
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  return undefined
}
function jsonCandidate(cell: CellValue): { ok: boolean; value?: unknown } {
  // A JSON cell is parsed here and only here (the viewer); copy and export keep the server text.
  // Numbers stay as lexical tokens: parsing `{"id":9007199254740993}` into JS numbers would
  // silently round them in the tree, which is exactly what the server's `raw` cell avoids.
  if (cell.kind === 'json') { const parsed = parseLosslessJson(cell.raw); return parsed.ok ? { ok: true, value: parsed.value } : { ok: false } }
  if (cell.kind === 'array') return { ok: true, value: cell.value.map(jsonValueOf) }
  if (cell.kind === 'null' || cell.kind === 'bytes') return { ok: false }
  const raw = clipboardValue(cell)
  if (raw.length > JSON_SNIFF_LIMIT) return { ok: false }
  const head = raw.trimStart()
  if (!head.startsWith('{') && !head.startsWith('[')) return { ok: false }
  try { return { ok: true, value: JSON.parse(head) as unknown } } catch { return { ok: false } }
}
export function previewValue(cell: CellValue): ValuePreview {
  const text = displayValue(cell)
  const bytes = cell.kind === 'bytes' ? base64ToBytes(cell.base64) : new TextEncoder().encode(clipboardValue(cell))
  const json = jsonCandidate(cell)
  const imageMime = cell.kind === 'bytes' ? sniffImageMime(bytes) : undefined
  return { kind: cell.kind, text, bytes, jsonAvailable: json.ok, ...(json.value === undefined ? {} : { jsonValue: json.value }), ...(imageMime === undefined ? {} : { imageMime }) }
}
export function initialMode(preview: ValuePreview): ValueMode {
  if (preview.imageMime !== undefined) return 'image'
  if (preview.kind === 'json') {
    if (!preview.jsonAvailable) return 'text'
    const head = preview.text.trimStart()
    return head.startsWith('{') || head.startsWith('[') ? 'json' : 'text'
  }
  if (preview.jsonAvailable && typeof preview.jsonValue === 'object' && preview.jsonValue !== null) return 'json'
  if (preview.kind === 'bytes') return 'hex'
  return 'text'
}
export function prettyJson(value: unknown): string { return JSON.stringify(value, null, 2) ?? '' }
export function clipForView(text: string, max = 100_000): { readonly text: string; readonly clipped: boolean } {
  if (text.length <= max) return { text, clipped: false }
  const code = text.charCodeAt(max - 1)
  return { text: text.slice(0, max - (code >= 0xd800 && code <= 0xdbff ? 1 : 0)), clipped: true }
}

const HEX = [...Array.from({ length: 256 }, (_, index) => index.toString(16).padStart(2, '0'))]
export function hexDump(bytes: Uint8Array, maxRows = 512): readonly { readonly offset: string; readonly hex: string; readonly ascii: string }[] {
  const rows: { offset: string; hex: string; ascii: string }[] = []
  for (let offset = 0; offset < bytes.length && rows.length < maxRows; offset += 16) {
    const chunk = bytes.subarray(offset, offset + 16)
    let hex = ''; let ascii = ''
    for (let index = 0; index < 16; index += 1) {
      const byte = chunk[index]
      hex += byte === undefined ? '   ' : `${HEX[byte]} `
      if (index === 7) hex += ' '
      ascii += byte === undefined ? ' ' : byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '.'
    }
    rows.push({ offset: offset.toString(16).padStart(8, '0'), hex: hex.trimEnd(), ascii })
  }
  return rows
}

export interface JsonNode {
  readonly path: string
  readonly label: string
  readonly type: string
  readonly value?: string
  readonly children: readonly JsonNode[]
}
export interface JsonTree { readonly root: JsonNode | null; readonly count: number; readonly truncated: boolean }
export function buildJsonTree(value: unknown, limit = 500, maxDepth = 12): JsonTree {
  let count = 0; let truncated = false
  const build = (current: unknown, path: string, label: string, depth: number): JsonNode => {
    count += 1
    if (isLosslessNumber(current)) return { path, label, type: 'number', value: current.text, children: [] }
    if (current !== null && typeof current === 'object') {
      const entries = Array.isArray(current) ? current.map((item, index) => [String(index), item] as const) : Object.entries(current as Record<string, unknown>)
      if (depth >= maxDepth || count >= limit) { truncated = truncated || entries.length > 0; return { path, label, type: Array.isArray(current) ? 'array' : 'object', value: entries.length === 0 ? (Array.isArray(current) ? '[]' : '{}') : '…', children: [] } }
      const children: JsonNode[] = []
      for (const [key, child] of entries) {
        if (count >= limit) { truncated = true; break }
        children.push(build(child, path === '$' ? `$.${key}` : `${path}.${key}`, key, depth + 1))
      }
      return { path, label, type: Array.isArray(current) ? 'array' : 'object', value: Array.isArray(current) ? `[${entries.length}]` : `{${entries.length}}`, children }
    }
    return { path, label, type: current === null ? 'null' : typeof current, ...(current === undefined ? {} : { value: typeof current === 'string' ? JSON.stringify(current) : String(current) }), children: [] }
  }
  if (value === undefined) return { root: null, count: 0, truncated: false }
  const root = build(value, '$', '$', 0)
  return { root, count, truncated }
}
export function copyPayload(cell: CellValue, what: 'value' | 'json' | 'hex'): string {
  if (what === 'hex') return [...(cell.kind === 'bytes' ? base64ToBytes(cell.base64) : new TextEncoder().encode(clipboardValue(cell)))].map((byte) => HEX[byte]).join('')
  if (what === 'json') return cell.kind === 'json' ? cell.raw : JSON.stringify(jsonValueOf(cell), null, 2)
  return clipboardValue(cell)
}
