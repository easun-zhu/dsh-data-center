/**
 * Read-only JAR inspection (design §3, §4): digest the bytes, read the two metadata files a JDBC
 * driver carries, and name the driver class the preset expects. No class is loaded here — that
 * happens only in a throwaway JVM after the owner's trust decision (`testLoad`).
 *
 *   META-INF/services/java.sql.Driver   the `java.sql.Driver` implementations the JAR declares
 *   META-INF/MANIFEST.MF                `Implementation-Title` / `Implementation-Version`
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import type { JdbcJarCandidate, JdbcJarInspection, JdbcJarRef } from '@dsh-data-center/driver-sdk/wire'
import { jdbcError } from './errors.ts'
import { jdbcPreset, type JdbcPreset } from './presets.ts'
import { ZipReader } from './zip-reader.ts'

export const SERVICE_FILE = 'META-INF/services/java.sql.Driver'
export const MANIFEST_FILE = 'META-INF/MANIFEST.MF'
export const MAX_JAR_BYTES = 512 * 1024 * 1024

export interface JarInspectDeps {
  readonly readFile?: (path: string) => Promise<Buffer>
  readonly stat?: (path: string) => Promise<{ readonly size: number }>
}

/** SHA-256 over the sorted JAR digests — the identity of the bytes a JDBC pack runs (mirrors the core registry's `jdbcPackDigest`). */
export function jdbcPackDigest(jars: readonly { readonly digest: string }[]): string {
  return createHash('sha256').update(jars.map((jar) => jar.digest).sort().join('\n')).digest('hex')
}

/**
 * The main section of a JAR manifest as a flat map. Physical lines are folded (a continuation
 * starts with a space), keys keep their case, the first occurrence of a key wins, and per-entry
 * sections after the first blank line are ignored.
 */
export function parseManifest(text: string): Record<string, string> {
  const attributes: Record<string, string> = {}
  const unfolded: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith(' ')) {
      if (unfolded.length > 0) unfolded[unfolded.length - 1] = `${unfolded[unfolded.length - 1]}${raw.slice(1)}`
      continue
    }
    if (raw.trim() === '') break
    unfolded.push(raw)
  }
  for (const line of unfolded) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    if (key === '' || Object.hasOwn(attributes, key)) continue
    attributes[key] = line.slice(colon + 1).trim()
  }
  return attributes
}

/** Class names listed by a ServiceLoader file: one per line, `#` comments ignored, duplicates dropped. */
export function serviceLoaderClasses(text: string): string[] {
  const classes: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim()
    if (line !== '' && !classes.includes(line)) classes.push(line)
  }
  return classes
}

/** The driver class the preset expects when the JARs declare one; otherwise the first declared class. */
export function pickDriverClass(classes: readonly string[], preset: JdbcPreset): string | undefined {
  const known = preset.driverClasses.find((candidate) => classes.includes(candidate))
  return known ?? classes[0]
}

/** `Implementation-Title`, else the bundle name, else the file name without its extension. */
export function inspectionTitle(manifest: Record<string, string>, name: string): string {
  const title = manifest['Implementation-Title'] ?? manifest['Bundle-SymbolicName'] ?? manifest['Automatic-Module-Name']
  if (title !== undefined && title.trim() !== '') return title.trim()
  return name.replace(/\.jar$/i, '')
}

export function inspectionVersion(manifest: Record<string, string>): string {
  const version = manifest['Implementation-Version'] ?? manifest['Bundle-Version']
  if (version === undefined) return 'unknown'
  // OSGi qualifies versions (`42.7.4.SNAPSHOT` or `23.5.0.24.07-v${...}` templates): keep the leading numeric dotted part.
  const match = /^\d+(?:\.\d+)*/.exec(version.trim())
  return match === null ? version.trim() : match[0]
}

async function readJar(path: string, deps: JarInspectDeps): Promise<{ readonly ref: JdbcJarRef; readonly reader: ZipReader }> {
  if (!isAbsolute(path)) throw jdbcError('database/bad-request', `JAR paths must be absolute: "${path}".`)
  const readFileImpl = deps.readFile ?? readFile
  const statImpl = deps.stat ?? stat
  let size: number
  try {
    size = (await statImpl(path)).size
  } catch {
    throw jdbcError('database/driver-load-failed', `The JAR "${path}" does not exist or cannot be read.`)
  }
  if (size > MAX_JAR_BYTES) throw jdbcError('database/driver-load-failed', `The JAR "${path}" is larger than ${MAX_JAR_BYTES / 1024 / 1024} MB.`)
  let streamedDigest: string | undefined
  if (deps.readFile === undefined) {
    streamedDigest = await hashFile(path)
  }
  const bytes = await readFileImpl(path).catch(() => { throw jdbcError('database/driver-load-failed', `The JAR "${path}" could not be read.`) })
  if (bytes.length !== size || bytes.length > MAX_JAR_BYTES) {
    throw jdbcError('database/driver-load-failed', `The JAR "${path}" changed while it was being inspected; choose it again.`)
  }
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (streamedDigest !== undefined && streamedDigest !== digest) {
    throw jdbcError('database/driver-load-failed', `The JAR "${path}" changed while it was being inspected; choose it again.`)
  }
  let reader: ZipReader
  try {
    reader = ZipReader.open(bytes)
  } catch (error) {
    throw jdbcError('database/driver-load-failed', `The file "${path}" is not a readable JAR: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { ref: { path, digest, size, name: basename(path) }, reader }
}

async function hashFile(path: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(path)
    stream.on('data', (chunk) => { hash.update(chunk) })
    stream.on('error', () => { reject(jdbcError('database/driver-load-failed', `The JAR "${path}" could not be read.`)) })
    stream.on('end', () => { resolve(hash.digest('hex')) })
  })
}

/** Reads the JARs without loading a class: digests, ServiceLoader entries, manifest title and version. */
export async function inspectJars(paths: readonly string[], presetId: string, deps: JarInspectDeps = {}): Promise<JdbcJarInspection> {
  const preset = jdbcPreset(presetId)
  interface Scanned { readonly ref: JdbcJarRef; readonly classes: string[]; readonly manifest: Record<string, string> }
  const scanned: Scanned[] = []
  for (const path of paths) {
    const { ref, reader } = await readJar(path, deps)
    const services = reader.readText(SERVICE_FILE)
    const declared = services === undefined ? [] : serviceLoaderClasses(services)
    const manifestText = reader.readText(MANIFEST_FILE)
    scanned.push({ ref, classes: declared, manifest: manifestText === undefined ? {} : parseManifest(manifestText) })
  }
  const jars = scanned.map((entry) => entry.ref)
  const classes = [...new Set(scanned.flatMap((entry) => entry.classes))]
  if (classes.length === 0) {
    throw jdbcError('database/driver-load-failed', `No ${SERVICE_FILE} entry names a java.sql.Driver implementation in ${jars.map((jar) => jar.name).join(', ')}.`)
  }
  // The JAR that declares the driver gives the displayed title and version; a companion JAR (xstreams, protobuf) only fills a gap.
  const primary = scanned.find((entry) => entry.classes.length > 0) ?? scanned[0]!
  const driverClass = pickDriverClass(classes, preset)
  if (driverClass === undefined) throw jdbcError('database/driver-load-failed', 'No JDBC driver class was found.')
  const candidate: JdbcJarCandidate = {
    driverClass, driverVersion: inspectionVersion(primary.manifest), title: inspectionTitle(primary.manifest, primary.ref.name), classes,
  }
  return { jars, digest: jdbcPackDigest(jars), candidate }
}
