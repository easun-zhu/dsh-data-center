/**
 * A tiny ZIP writer for tests: local headers, data, central directory and the end record, with
 * stored or deflated entries and real CRC-32s, so the production reader sees what `jar` writes.
 */
import { deflateRawSync } from 'node:zlib'

export interface ZipEntryInput { readonly name: string; readonly data: Buffer | string; readonly deflate?: boolean }

const CRC_TABLE = new Int32Array(256).map((_, index) => {
  let crc = index
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
  return crc
})

export function crc32(bytes: Buffer): number {
  let crc = -1
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ -1) >>> 0
}

export function writeZip(entries: readonly ZipEntryInput[]): Buffer {
  const local: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8')
    const deflate = entry.deflate === true
    const data = deflate ? deflateRawSync(raw) : raw
    const name = Buffer.from(entry.name, 'utf8')
    const crc = crc32(raw)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x0800, 6) // UTF-8 names
    header.writeUInt16LE(deflate ? 8 : 0, 8)
    header.writeUInt32LE(crc, 14)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(raw.length, 22)
    header.writeUInt16LE(name.length, 26)
    local.push(header, name, data)
    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50, 0)
    record.writeUInt16LE(20, 4)
    record.writeUInt16LE(20, 6)
    record.writeUInt16LE(0x0800, 8)
    record.writeUInt16LE(deflate ? 8 : 0, 10)
    record.writeUInt32LE(crc, 16)
    record.writeUInt32LE(data.length, 20)
    record.writeUInt32LE(raw.length, 24)
    record.writeUInt16LE(name.length, 28)
    record.writeUInt32LE(offset, 42)
    central.push(record, name)
    offset += header.length + name.length + data.length
  }
  const centralBytes = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBytes.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, centralBytes, eocd])
}

/** A JAR-like archive with a folded manifest and a ServiceLoader file naming the given driver classes. */
export function writeDriverJar(options: {
  readonly classes: readonly string[]
  readonly title?: string
  readonly version?: string
  readonly deflate?: boolean
  readonly extra?: readonly ZipEntryInput[]
}): Buffer {
  const attributes = [
    'Manifest-Version: 1.0',
    ...(options.title === undefined ? [] : [`Implementation-Title: ${options.title}`]),
    ...(options.version === undefined ? [] : [`Implementation-Version: ${options.version}`]),
    'Built-By: someone with a rather long value that has to be folded because manifest lines are limited to seventy-two bytes',
    '',
  ]
  const manifest = foldManifest(attributes.join('\r\n'))
  return writeZip([
    { name: 'META-INF/MANIFEST.MF', data: manifest, deflate: options.deflate ?? true },
    { name: 'META-INF/services/java.sql.Driver', data: `# the driver\n${options.classes.join('\n')}\n\n`, deflate: options.deflate ?? true },
    { name: 'META-INF/LICENSE', data: 'MIT' },
    ...(options.extra ?? []),
  ])
}

/** Manifest physical lines wrap at 72 bytes; continuations start with a single space. */
export function foldManifest(text: string): string {
  return text.split('\r\n').map((line) => {
    if (Buffer.byteLength(line, 'utf8') <= 72) return line
    const bytes = Buffer.from(line, 'utf8')
    const parts: string[] = []
    let start = 0
    let width = 72
    while (start < bytes.length) {
      parts.push(bytes.subarray(start, start + width).toString('utf8'))
      start += width
      width = 71
    }
    return parts.join('\r\n ')
  }).join('\r\n')
}
