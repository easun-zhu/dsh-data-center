/**
 * Value viewer model (M4 round 7, D26), pure: how a cell's value is judged (text / JSON / hex / image),
 * UTF-8 ↔ bytes, the hex dump, image magic numbers and dimensions, the JSON tree with its paths, and
 * the clip rule for very large text. The viewer and the multi-line editor (`.tsx`) render what this
 * decides; nothing here touches the DOM, so the behaviour is testable in Node.
 *
 * Binary arrives as a tagged hex string (`hex:…`, the adapters' contract); it is shown as bytes. A
 * `hex:` value edited in the editor's hex mode goes back as a `hex:` string, which the Host binds as
 * bytes again — the same road the inline input takes.
 */
import type { EditValue } from '../../shared/index.ts'
import { parseCellInput } from '../stores/index.ts'

export type ValueMode = 'text' | 'json' | 'hex' | 'image'

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'image/bmp'

export interface ImageFacts {
  readonly mime: ImageMime
  readonly width?: number
  readonly height?: number
}

export interface ValuePreview {
  /** The mode the viewer opens in: what the value *is*, not a guess about what the user wants. */
  readonly mode: ValueMode
  readonly chars: number
  /** UTF-8 bytes of the text, or the decoded byte count of `hex:` input. */
  readonly bytes: number
  readonly image: ImageFacts | null
  /** The parsed value when the text is JSON. */
  readonly json: unknown
  /** The bytes when the value is binary (`hex:`) or an image. */
  readonly binary: Uint8Array | null
}

/** Text over this many bytes is clipped for display (the clip point is recorded); the value itself stays whole. */
export const VIEW_TEXT_CLIP_BYTES = 256 * 1024
export const VIEW_TEXT_RENDER_BYTES = 100 * 1024
export const JSON_TREE_MAX_DEPTH = 64
export const JSON_TREE_MAX_NODES = 100_000

export const HEX_PREFIX = 'hex:'

export function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

export function bytesToUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

/** `hex:00ff` → bytes; null for anything else (an odd length or a non-hex digit reads as not binary). */
export function parseHexValue(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || !value.startsWith(HEX_PREFIX)) return null
  const digits = value.slice(HEX_PREFIX.length)
  if (digits.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(digits)) return null
  const out = new Uint8Array(digits.length / 2)
  for (let index = 0; index < out.length; index += 1) out[index] = Number.parseInt(digits.slice(index * 2, index * 2 + 2), 16)
  return out
}

/** Image magic numbers (PNG / JPEG / GIF / WebP / BMP), with dimensions read from the header where the format has them up front. */
export function sniffImage(bytes: Uint8Array): ImageFacts | null {
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return { mime: 'image/png', width: view.getUint32(16), height: view.getUint32(20) }
  }
  if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    return { mime: 'image/gif', width: view.getUint16(6, true), height: view.getUint16(8, true) }
  }
  if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const width = view.getInt32(18, true)
    const height = Math.abs(view.getInt32(22, true))
    return { mime: 'image/bmp', width, height }
  }
  if (bytes.length >= 30 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    // JPEG: scan the marker segments for SOF0–SOF15 (except DHT / DAC / RSTn which share the range).
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let offset = 2
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) { offset += 1; continue }
      const marker = bytes[offset + 1]!
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue }
      const length = view.getUint16(offset + 2)
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        return { mime: 'image/jpeg', height: view.getUint16(offset + 5), width: view.getUint16(offset + 7) }
      }
      offset += 2 + length
    }
    return { mime: 'image/jpeg' }
  }
  if (bytes.length >= 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const kind = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!)
    if (kind === 'VP8 ') return { mime: 'image/webp', width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff }
    if (kind === 'VP8L') {
      const bits = view.getUint32(21, true)
      return { mime: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
    if (kind === 'VP8X') return { mime: 'image/webp', width: 1 + ((bytes[26]! | (bytes[27]! << 8) | (bytes[28]! << 16))), height: 1 + ((bytes[29]! | (bytes[30]! << 8) | (bytes[31]! << 16))) }
  }
  return null
}

/** Parses JSON text that is an object or array document (scalars stay text: a number cell is its text, not something to fold); undefined for anything else. */
export function parseJsonText(text: string): unknown | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return undefined
  }
}

/** Everything the viewer needs about a value, judged once; `null` and numbers are plain text (their rendering). */
export function previewValue(value: unknown): ValuePreview {
  const text = value === null ? '' : typeof value === 'string' ? value : String(value)
  const binary = parseHexValue(value)
  if (binary !== null) {
    const image = sniffImage(binary)
    return { mode: image === null ? 'hex' : 'image', chars: text.length, bytes: binary.length, image, json: undefined, binary }
  }
  const bytes = utf8Bytes(text)
  const json = typeof value === 'string' ? parseJsonText(value) : undefined
  return { mode: json === undefined ? 'text' : 'json', chars: text.length, bytes: bytes.length, image: null, json, binary: null }
}

/** The text to render: whole when under the clip, else the first `VIEW_TEXT_RENDER_BYTES` worth of characters (never splitting a surrogate pair). */
export function clipForView(text: string): { readonly text: string; readonly clipped: boolean } {
  if (text.length <= VIEW_TEXT_CLIP_BYTES / 2 && utf8Bytes(text).length <= VIEW_TEXT_CLIP_BYTES) return { text, clipped: false }
  let cut = Math.min(text.length, VIEW_TEXT_RENDER_BYTES)
  // Shrink until the prefix is within the render budget in bytes.
  while (cut > 0 && utf8Bytes(text.slice(0, cut)).length > VIEW_TEXT_RENDER_BYTES) cut = Math.floor(cut * 0.9)
  const code = text.charCodeAt(cut - 1)
  if (cut > 0 && code >= 0xd800 && code <= 0xdbff) cut -= 1
  return { text: text.slice(0, cut), clipped: true }
}

export interface HexRow {
  readonly offset: string
  readonly hex: string
  readonly ascii: string
}

/** Classic three-column dump: offset, 16 bytes as `xx xx …`, ASCII with dots for control bytes. */
export function hexDump(bytes: Uint8Array, options: { readonly rowBytes?: number; readonly maxRows?: number } = {}): HexRow[] {
  const rowBytes = options.rowBytes ?? 16
  const maxRows = options.maxRows ?? Number.POSITIVE_INFINITY
  const rows: HexRow[] = []
  for (let offset = 0; offset < bytes.length && rows.length < maxRows; offset += rowBytes) {
    const hex: string[] = []
    let ascii = ''
    for (let index = offset; index < Math.min(offset + rowBytes, bytes.length); index += 1) {
      const byte = bytes[index]!
      hex.push(byte.toString(16).padStart(2, '0'))
      ascii += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '·'
    }
    rows.push({ offset: offset.toString(16).padStart(8, '0'), hex: hex.join(' '), ascii })
  }
  return rows
}

export interface JsonNode {
  readonly path: string
  /** The key or index this node sits under; `$` for the root. */
  readonly label: string
  readonly type: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'
  readonly value?: string
  readonly children: readonly JsonNode[]
}

export interface JsonTree {
  readonly root: JsonNode | null
  /** True when the walk stopped at the depth or node limit: the tree is a prefix, the text stays whole. */
  readonly truncated: boolean
}

/** A collapsible tree with JSON paths (`$.a[0].b`); bounded by depth 64 and 100 000 nodes — past either, the node folds and `truncated` says so. */
export function jsonTree(root: unknown): JsonTree {
  let count = 0
  let truncated = false
  const typeOf = (value: unknown): JsonNode['type'] => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value === 'object' ? 'object' : typeof value === 'number' ? 'number' : typeof value === 'string' ? 'string' : typeof value === 'boolean' ? 'boolean' : 'null'
  const leafText = (value: unknown): string => value === null ? 'null' : typeof value === 'string' ? JSON.stringify(value) : String(value)
  const walk = (value: unknown, path: string, label: string, depth: number): JsonNode => {
    count += 1
    const type = typeOf(value)
    const leaf = type !== 'object' && type !== 'array'
    if (leaf) return { path, label, type, value: leafText(value), children: [] }
    if (depth >= JSON_TREE_MAX_DEPTH || count >= JSON_TREE_MAX_NODES) {
      truncated = true
      return { path, label, type, value: type === 'array' ? `[… ${(value as readonly unknown[]).length}]` : '{…}', children: [] }
    }
    const entries: [string, unknown][] = Array.isArray(value) ? value.map((item, index) => [String(index), item]) : Object.entries(value as Record<string, unknown>)
    const children: JsonNode[] = []
    for (const [key, child] of entries) {
      if (count >= JSON_TREE_MAX_NODES) { truncated = true; break }
      children.push(walk(child, type === 'array' ? `${path}[${key}]` : `${path}.${key}`, key, depth + 1))
    }
    return { path, label, type, children }
  }
  if (root === undefined) return { root: null, truncated: false }
  return { root: walk(root, '$', '$', 0), truncated }
}

/** JSON.stringify with indentation; a value that cannot be serialised (should not happen) falls back to the text. */
export function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? ''
  } catch {
    return ''
  }
}

export interface ParsedCell {
  readonly ok: true
  readonly value: EditValue
  readonly changed: boolean
}
export type ParseCellResult = ParsedCell | { readonly ok: false; readonly error: 'json' | 'hex' | 'number' | 'boolean' }

/**
 * The editor's text → the value the edit set will carry. Text mode is the inline input's own rule
 * (`parseCellInput`: typed like the value it replaces, `NULL` / empty for null, boolean words), so a
 * multi-line edit and an inline edit produce the same value from the same text — the preview and the
 * apply never see a second kind of edit. JSON mode accepts a valid document and stores its compact
 * text; hex mode takes the digits and puts the `hex:` prefix back (the Host binds it as bytes again).
 */
export function parseEditedValue(mode: ValueMode, text: string, current: EditValue): ParseCellResult {
  if (mode === 'json') {
    const parsed = parseJsonText(text)
    return parsed === undefined ? { ok: false, error: 'json' } : { ok: true, value: JSON.stringify(parsed), changed: JSON.stringify(parsed) !== current }
  }
  if (mode === 'hex') {
    const digits = text.replace(/\s+/g, '')
    if (digits === '') return { ok: true, value: null, changed: current !== null }
    if (!/^[0-9a-fA-F]*$/.test(digits) || digits.length % 2 !== 0) return { ok: false, error: 'hex' }
    const value = `${HEX_PREFIX}${digits.toLowerCase()}`
    return { ok: true, value, changed: value !== current }
  }
  const inline = parseCellInput(text, current)
  if (!inline.ok) return { ok: false, error: inline.reason === 'not-a-number' ? 'number' : 'boolean' }
  return { ok: true, value: inline.value, changed: inline.value !== current }
}

/** The editor's initial text for a value: the digits for `hex:`, pretty JSON for JSON, the text as is. */
export function editTextOf(mode: ValueMode, value: EditValue): string {
  if (value === null) return ''
  if (mode === 'hex') return typeof value === 'string' ? value.slice(HEX_PREFIX.length) : ''
  if (mode === 'json' && typeof value === 'string') return prettyJson(parseJsonText(value))
  return typeof value === 'string' ? value : String(value)
}
