/**
 * Build the JDBC bridge jar (packages/driver-jdbc/bridge/dc-jdbc-bridge.jar) from its sources, or
 * check that the committed jar matches them.
 *
 *   node scripts/build-bridge.mjs          compile with the JDK (JAVA_HOME, else PATH) and write the jar
 *   node scripts/build-bridge.mjs --check  fail when the sources changed since the jar was built
 *
 * The bridge is zero-dependency Java compiled with `--release 11`; the jar manifest carries the
 * SHA-256 of the sources it was built from, and the same hash sits next to the jar so the check
 * needs no JDK. `npm run check` runs the check, so an edited source without a rebuilt jar fails
 * the build.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const ROOT = resolve('packages/driver-jdbc/bridge')
const SOURCES = join(ROOT, 'dev', 'dsh', 'datacenter', 'jdbc')
const JAR = join(ROOT, 'dc-jdbc-bridge.jar')
const HASH_FILE = join(ROOT, 'SOURCES.sha256')
const MAIN_CLASS = 'dev.dsh.datacenter.jdbc.Bridge'

function sourceFiles(dir) {
  return readdirSync(dir).filter((name) => name.endsWith('.java')).sort().map((name) => join(dir, name))
}

function sourcesSha256() {
  const hash = createHash('sha256')
  for (const file of sourceFiles(SOURCES)) {
    hash.update(`${file.slice(ROOT.length + 1).replaceAll('\\', '/')}\n`)
    hash.update(readFileSync(file))
    hash.update('\n')
  }
  return hash.digest('hex')
}

function jdkTool(name) {
  const home = process.env.JAVA_HOME
  const candidates = home ? [join(home, 'bin', process.platform === 'win32' ? `${name}.exe` : name)] : []
  candidates.push(name)
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8', windowsHide: true })
    if (probe.status === 0) return candidate
  }
  return undefined
}

/**
 * A jar is a zip with a manifest first; `javac` is the only JDK tool the PATH shims guarantee, so
 * the archive is written here (stored entries, real CRC-32s) instead of through `jar`.
 */
function writeJar(file, entries) {
  const local = []
  const central = []
  let offset = 0
  const put = (name, data, extra = Buffer.alloc(0)) => {
    const nameBytes = Buffer.from(name, 'utf8')
    const crc = crc32(data)
    const header = Buffer.alloc(30)
    header.writeUInt32LE(0x04034b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(0x0800, 6)
    header.writeUInt32LE(crc, 14)
    header.writeUInt32LE(data.length, 18)
    header.writeUInt32LE(data.length, 22)
    header.writeUInt16LE(nameBytes.length, 26)
    header.writeUInt16LE(extra.length, 28)
    local.push(header, nameBytes, extra, data)
    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50, 0)
    record.writeUInt16LE(20, 4)
    record.writeUInt16LE(20, 6)
    record.writeUInt16LE(0x0800, 8)
    record.writeUInt32LE(crc, 16)
    record.writeUInt32LE(data.length, 20)
    record.writeUInt32LE(data.length, 24)
    record.writeUInt16LE(nameBytes.length, 28)
    record.writeUInt16LE(extra.length, 30)
    record.writeUInt32LE(offset, 42)
    central.push(record, nameBytes, extra)
    offset += header.length + nameBytes.length + extra.length + data.length
  }
  put('META-INF/MANIFEST.MF', readFileSync(entries.manifest))
  for (const [name, path] of entries.classes) put(name, readFileSync(path))
  const centralBytes = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  const count = entries.classes.length + 1
  eocd.writeUInt16LE(count, 8)
  eocd.writeUInt16LE(count, 10)
  eocd.writeUInt32LE(centralBytes.length, 12)
  eocd.writeUInt32LE(offset, 16)
  writeFileSync(file, Buffer.concat([...local, centralBytes, eocd]))
}

function classFiles(dir, base = dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out.push(...classFiles(path, base))
    else if (name.endsWith('.class')) out.push([relative(base, path).split('\\').join('/'), path])
  }
  return out
}

const CRC_TABLE = new Int32Array(256).map((_, index) => {
  let crc = index
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
  return crc
})
function crc32(bytes) {
  let crc = -1
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ -1) >>> 0
}

function build() {
  const javac = jdkTool('javac')
  if (javac === undefined) {
    console.error('build-bridge: no JDK found (set JAVA_HOME or put javac on PATH); the bridge jar cannot be rebuilt')
    process.exit(1)
  }
  const digest = sourcesSha256()
  const work = mkdtempSync(join(tmpdir(), 'dc-jdbc-bridge-'))
  try {
    const classes = join(work, 'classes')
    mkdirSync(classes, { recursive: true })
    const compile = spawnSync(javac, ['--release', '11', '-encoding', 'UTF-8', '-Xlint:-options', '-d', classes, ...sourceFiles(SOURCES)], { stdio: 'inherit', windowsHide: true })
    if (compile.status !== 0) { rmSync(work, { recursive: true, force: true }); process.exit(compile.status ?? 1) }
    const manifest = join(work, 'manifest.mf')
    writeFileSync(manifest, `Manifest-Version: 1.0\r\nMain-Class: ${MAIN_CLASS}\r\nJdbc-Bridge-Version: 1\r\nJdbc-Bridge-Sources-Sha256: ${digest}\r\n\r\n`)
    writeJar(JAR, { manifest, classes: classFiles(classes) })
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  writeFileSync(HASH_FILE, `${digest}\n`)
  console.log(`build-bridge: OK ${relative(process.cwd(), JAR)} (${statSync(JAR).size} bytes, sources ${digest.slice(0, 12)})`)
}

function check() {
  if (!existsSync(JAR) || !existsSync(HASH_FILE)) {
    console.error(`check-bridge: ${JAR} or ${HASH_FILE} is missing; run npm run build:bridge`)
    process.exit(1)
  }
  const recorded = readFileSync(HASH_FILE, 'utf8').trim()
  const current = sourcesSha256()
  if (recorded !== current) {
    console.error(`check-bridge: the bridge sources changed since the jar was built (${recorded.slice(0, 12)} -> ${current.slice(0, 12)}); run npm run build:bridge and commit the jar`)
    process.exit(1)
  }
  console.log(`check-bridge: OK (sources ${current.slice(0, 12)})`)
}

if (process.argv.includes('--check')) check()
else build()
