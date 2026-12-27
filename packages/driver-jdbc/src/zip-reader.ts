/**
 * Minimal read-only ZIP reader for JAR files: the central directory is parsed once, entries are
 * inflated on demand (`stored` and `deflate` only — what `jar` and every build tool write). No
 * dependency, no ZIP64 (a JAR above 4 GB is not a thing), no streaming: an entry is read whole
 * because the bridge only ever needs the two small metadata files inside a JAR.
 *
 * Layout used (all little-endian): end-of-central-directory record at the tail, central-directory
 * entries pointing at local headers, whose data follows name + extra.
 */
import { inflateRawSync } from 'node:zlib'

export interface ZipEntry {
  readonly name: string
  readonly method: 0 | 8
  readonly compressedSize: number
  readonly uncompressedSize: number
}

export class ZipFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ZipFormatError'
  }
}

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const EOCD_MIN_LENGTH = 22
const EOCD_MAX_COMMENT = 0xffff
const MAX_ENTRIES = 100_000
const MAX_ENTRY_UNCOMPRESSED_BYTES = 16 * 1024 * 1024

export class ZipReader {
  readonly #bytes: Buffer
  readonly #entries = new Map<string, { readonly entry: ZipEntry; readonly localOffset: number }>()

  private constructor(bytes: Buffer) { this.#bytes = bytes }

  static open(bytes: Buffer): ZipReader {
    if (bytes.length < EOCD_MIN_LENGTH) throw new ZipFormatError('not a ZIP archive: file is too short')
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const eocd = findEndOfCentralDirectory(bytes, view)
    if (eocd < 0) throw new ZipFormatError('not a ZIP archive: no end-of-central-directory record')
    const total = view.getUint16(eocd + 10, true)
    const directorySize = view.getUint32(eocd + 12, true)
    let offset = view.getUint32(eocd + 16, true)
    if (total > MAX_ENTRIES) throw new ZipFormatError(`ZIP archive has too many entries (${total})`)
    requireRange(bytes, offset, directorySize, 'central directory')
    if (offset + directorySize > eocd) throw new ZipFormatError('corrupt ZIP: central directory overlaps the end record')
    const directoryEnd = offset + directorySize
    const reader = new ZipReader(bytes)
    for (let index = 0; index < total; index += 1) {
      requireRange(bytes, offset, 46, `central-directory entry ${index}`)
      if (offset + 46 > directoryEnd) throw new ZipFormatError(`corrupt ZIP: entry ${index} exceeds the central directory`)
      if (view.getUint32(offset, true) !== CENTRAL_SIGNATURE) throw new ZipFormatError(`corrupt ZIP: central-directory entry ${index} has no signature`)
      const method = view.getUint16(offset + 10, true)
      const compressedSize = view.getUint32(offset + 20, true)
      const uncompressedSize = view.getUint32(offset + 24, true)
      const nameLength = view.getUint16(offset + 28, true)
      const extraLength = view.getUint16(offset + 30, true)
      const commentLength = view.getUint16(offset + 32, true)
      const localOffset = view.getUint32(offset + 42, true)
      const recordLength = 46 + nameLength + extraLength + commentLength
      if (offset + recordLength > directoryEnd) throw new ZipFormatError(`corrupt ZIP: entry ${index} name or extra data exceeds the central directory`)
      const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLength)
      const name = nameBytes.toString('utf8')
      if (name === '' || name.includes('\0') || Buffer.byteLength(name, 'utf8') !== nameLength) throw new ZipFormatError(`corrupt ZIP: entry ${index} has an invalid name`)
      if (reader.#entries.has(name)) throw new ZipFormatError(`corrupt ZIP: duplicate entry "${name}"`)
      if (method !== 0 && method !== 8) throw new ZipFormatError(`unsupported ZIP compression method ${method} for entry "${name}"`)
      if (method === 0 && compressedSize !== uncompressedSize) throw new ZipFormatError(`corrupt ZIP: stored entry "${name}" has inconsistent sizes`)
      reader.#entries.set(name, { entry: { name, method: method as 0 | 8, compressedSize, uncompressedSize }, localOffset })
      offset += recordLength
    }
    if (offset !== directoryEnd) throw new ZipFormatError('corrupt ZIP: central-directory size does not match its entries')
    return reader
  }

  entries(): ZipEntry[] {
    return [...this.#entries.values()].map((record) => record.entry)
  }

  has(name: string): boolean { return this.#entries.has(name) }

  /** The inflated bytes of one entry; throws when the entry is absent. */
  read(name: string): Buffer {
    const record = this.#entries.get(name)
    if (record === undefined) throw new ZipFormatError(`no such entry: "${name}"`)
    const bytes = this.#bytes
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    requireRange(bytes, record.localOffset, 30, `local header of "${name}"`)
    if (view.getUint32(record.localOffset, true) !== LOCAL_SIGNATURE) throw new ZipFormatError(`corrupt ZIP: local header of "${name}" has no signature`)
    const nameLength = view.getUint16(record.localOffset + 26, true)
    const extraLength = view.getUint16(record.localOffset + 28, true)
    const start = record.localOffset + 30 + nameLength + extraLength
    requireRange(bytes, start, record.entry.compressedSize, `data of "${name}"`)
    const compressed = bytes.subarray(start, start + record.entry.compressedSize)
    if (record.entry.uncompressedSize > MAX_ENTRY_UNCOMPRESSED_BYTES) throw new ZipFormatError(`entry "${name}" is too large to inspect`)
    let data: Buffer
    if (record.entry.method === 8) {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: Math.min(record.entry.uncompressedSize + 1, MAX_ENTRY_UNCOMPRESSED_BYTES + 1) })
      } catch (error) {
        throw new ZipFormatError(`corrupt ZIP: "${name}" could not be inflated: ${error instanceof Error ? error.message : String(error)}`)
      }
    } else {
      data = compressed
    }
    if (data.length !== record.entry.uncompressedSize) throw new ZipFormatError(`corrupt ZIP: entry "${name}" inflated to ${data.length} bytes, expected ${record.entry.uncompressedSize}`)
    return data
  }

  /** The entry's text when present; undefined otherwise. */
  readText(name: string): string | undefined {
    return this.has(name) ? this.read(name).toString('utf8') : undefined
  }
}

function requireRange(bytes: Buffer, offset: number, length: number, label: string): void {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset > bytes.length - length) {
    throw new ZipFormatError(`corrupt ZIP: ${label} lies outside the archive`)
  }
}

function findEndOfCentralDirectory(bytes: Buffer, view: DataView): number {
  const last = bytes.length - EOCD_MIN_LENGTH
  const first = Math.max(0, last - EOCD_MAX_COMMENT)
  for (let offset = last; offset >= first; offset -= 1) {
    if (bytes[offset] === 0x50 && bytes[offset + 1] === 0x4b && view.getUint32(offset, true) === EOCD_SIGNATURE) return offset
  }
  return -1
}
