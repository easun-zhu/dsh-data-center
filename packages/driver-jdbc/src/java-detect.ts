/**
 * Finds a Java runtime (design: docs/JDBC驱动接入设计 §4.1). Order: the directory the user named,
 * else `JAVA_HOME`, else the `java` on `PATH`, else the platform's common install directories. A
 * candidate qualifies when it holds `bin/java[.exe]` and `java -version` reports 11 or later; the
 * first winner is returned. Nothing is cached — the dialog's 「测试」 button runs this on demand,
 * and a found runtime is re-validated every time the registry asks.
 *
 * Commands run without a shell (`execFile`), with a timeout; Java 8 prints its version banner to
 * stderr, Java 9+ to stdout, so both are read.
 */
import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import type { JavaRuntimeView, JavaSettings } from '@dsh-data-center/driver-sdk/wire'

export const MIN_JAVA_MAJOR = 11
const VERSION_TIMEOUT_MS = 10_000

export interface JavaVersionOutput { readonly stdout: string; readonly stderr: string }

export interface JavaDetectDeps {
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly exists?: (path: string) => boolean
  readonly listDirectories?: (path: string) => string[]
  /** Runs one command without a shell; rejects when it is missing or exits non-zero. */
  readonly run?: (command: string, args: readonly string[], timeoutMs: number) => Promise<JavaVersionOutput>
}

const defaultRun = (command: string, args: readonly string[], timeoutMs: number): Promise<JavaVersionOutput> => new Promise((resolve, reject) => {
  execFile(command, [...args], { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
    if (error !== null && error !== undefined) reject(error)
    else resolve({ stdout: String(stdout), stderr: String(stderr) })
  })
})

export function javaBinaryName(platform: NodeJS.Platform): string { return platform === 'win32' ? 'java.exe' : 'java' }

/** `…/bin/java` of a Java home, when the home is absolute and holds the binary. */
export function javaExecutableOf(javaHome: string, platform: NodeJS.Platform, exists: (path: string) => boolean = existsSync): string | undefined {
  if (!isAbsolute(javaHome)) return undefined
  const executable = join(javaHome, 'bin', javaBinaryName(platform))
  return exists(executable) ? executable : undefined
}

/** `17.0.13` from `openjdk version "17.0.13" 2024-10-15`; Java 8's `1.8.0_392` reads as major 8. */
export function parseJavaVersion(text: string): { readonly major: number; readonly version: string } | undefined {
  const match = /version\s+"([^"]+)"/i.exec(text)
  if (match === null) return undefined
  const parts = match[1]!.split(/[._+-]/)
  const numbers = parts.map((part) => Number.parseInt(part, 10)).filter((value) => Number.isFinite(value))
  if (numbers.length === 0) return undefined
  const major = numbers[0] === 1 ? numbers[1] ?? 1 : numbers[0]!
  return { major, version: match[1]! }
}

/** The vendor name as the banner spells it, normalised to the family the dialog shows. */
export function parseJavaVendor(text: string): string | undefined {
  if (/temurin/i.test(text)) return 'Temurin'
  if (/zulu/i.test(text)) return 'Zulu'
  if (/corretto/i.test(text)) return 'Corretto'
  if (/liberica/i.test(text)) return 'Liberica'
  if (/microsoft/i.test(text)) return 'Microsoft'
  if (/graalvm/i.test(text)) return 'GraalVM'
  if (/oracle|hotspot|java\(tm\)/i.test(text)) return 'Oracle'
  if (/openjdk/i.test(text)) return 'OpenJDK'
  return undefined
}

/** Install directories worth a look when neither `JAVA_HOME` nor `PATH` names a runtime. */
export function commonJavaHomes(deps: JavaDetectDeps = {}): string[] {
  const platform = deps.platform ?? process.platform
  const env = deps.env ?? process.env
  const list = deps.listDirectories ?? ((path: string) => { try { return readdirSync(path) } catch { return [] } })
  // Each candidate remembers the directory name that carries its version, for the ordering below.
  const homes: { readonly home: string; readonly key: string }[] = []
  const collect = (root: string, pattern: RegExp, tail: readonly string[] = []): void => {
    for (const name of list(root)) if (pattern.test(name)) homes.push({ home: join(root, name, ...tail), key: name })
  }
  if (platform === 'win32') {
    for (const root of [env['ProgramFiles'], env['ProgramFiles(x86)']]) {
      if (root === undefined) continue
      collect(join(root, 'Java'), /^jdk/i)
      collect(join(root, 'Eclipse Adoptium'), /^jdk/i)
      collect(join(root, 'Microsoft'), /^jdk/i)
      collect(join(root, 'Zulu'), /^zulu/i)
      collect(join(root, 'Amazon Corretto'), /^jdk/i)
      collect(join(root, 'BellSoft'), /^liberica/i)
    }
  } else if (platform === 'darwin') {
    collect('/Library/Java/JavaVirtualMachines', /./, ['Contents', 'Home'])
  } else {
    collect('/usr/lib/jvm', /./)
  }
  // Newer-looking directory names first (`jdk-21` before `jdk-17`, whatever the vendor root); the probe still decides.
  return homes.sort((a, b) => compareVersionNames(a.key, b.key) || a.home.localeCompare(b.home)).map((entry) => entry.home)
}

/** The dotted numbers inside a directory name (`jdk-17.0.13.11-hotspot` → [17, 0, 13, 11]); empty when there are none. */
function versionNumbersOf(name: string): number[] {
  const match = /\d+(?:[._]\d+)*/.exec(name)
  return match === null ? [] : match[0].split(/[._]/).map((part) => Number.parseInt(part, 10))
}

/** Negative when `left` names the newer version (`jdk-21` before `jdk-17.0.13`, `jdk1.8` last); 0 when equal. */
function compareVersionNames(left: string, right: string): number {
  const a = versionNumbersOf(left)
  const b = versionNumbersOf(right)
  if (a.length === 0 || b.length === 0) return a.length === b.length ? 0 : a.length === 0 ? 1 : -1
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return -difference
  }
  return 0
}

/** The first `java` on `PATH` (scanned without spawning), or undefined. */
export function javaOnPath(deps: JavaDetectDeps = {}): string | undefined {
  const platform = deps.platform ?? process.platform
  const env = deps.env ?? process.env
  const exists = deps.exists ?? existsSync
  const path = env['PATH'] ?? env['Path'] ?? ''
  for (const directory of path.split(delimiter)) {
    if (directory === '') continue
    const candidate = join(directory, javaBinaryName(platform))
    if (exists(candidate)) return candidate
  }
  return undefined
}

function missing(javaHome: string | undefined, problem: 'not-found' | 'too-old' | 'no-java-binary', version?: string): JavaRuntimeView {
  return { source: 'none', ...(javaHome === undefined ? {} : { javaHome }), ...(version === undefined ? {} : { version }), ok: false, problem }
}

/** `java.home = C:\…` from `-XshowSettings:properties -version`: the real JDK behind a shim such as Oracle's `javapath` or a Homebrew symlink. */
export function parseJavaHome(text: string): string | undefined {
  const match = /java\.home\s*=\s*(.+?)(?:\r?\n|$)/.exec(text)
  const home = match === null ? '' : match[1]!.trim().replace(/^"|"$/g, '')
  return home === '' ? undefined : home
}

async function probe(executable: string | undefined, nominalHome: string, source: JavaRuntimeView['source'], deps: JavaDetectDeps): Promise<JavaRuntimeView> {
  if (executable === undefined) return { source, javaHome: nominalHome, ok: false, problem: 'no-java-binary' }
  const run = deps.run ?? defaultRun
  let output: JavaVersionOutput
  try {
    output = await run(executable, ['-version'], VERSION_TIMEOUT_MS)
  } catch {
    return { source, javaHome: nominalHome, ok: false, problem: 'no-java-binary' }
  }
  const banner = `${output.stdout}\n${output.stderr}`
  const parsed = parseJavaVersion(banner)
  if (parsed === undefined) return { source, javaHome: nominalHome, ok: false, problem: 'no-java-binary' }
  // The real JDK home, when the executable is a launcher shim; the nominal directory otherwise.
  const shown = await run(executable, ['-XshowSettings:properties', '-version'], VERSION_TIMEOUT_MS).catch(() => undefined)
  const javaHome = (shown === undefined ? undefined : parseJavaHome(`${shown.stdout}\n${shown.stderr}`)) ?? nominalHome
  if (parsed.major < MIN_JAVA_MAJOR) return missing(javaHome, 'too-old', parsed.version)
  const vendor = parseJavaVendor(banner)
  return { source, javaHome, version: parsed.version, ...(vendor === undefined ? {} : { vendor }), ok: true }
}

async function probeHome(javaHome: string, source: JavaRuntimeView['source'], deps: JavaDetectDeps): Promise<JavaRuntimeView> {
  return probe(javaExecutableOf(javaHome, deps.platform ?? process.platform, deps.exists), javaHome, source, deps)
}

/** The runtime the given settings resolve to; `auto` walks JAVA_HOME → PATH → common directories. */
export async function detectJava(settings: JavaSettings, deps: JavaDetectDeps = {}): Promise<JavaRuntimeView> {
  if (settings.mode === 'manual') {
    const directory = (settings.javaHome ?? '').trim()
    if (directory === '') return missing(undefined, 'not-found')
    return probeHome(directory, 'setting', deps)
  }
  const env = deps.env ?? process.env
  const fromHome = env['JAVA_HOME']
  if (fromHome !== undefined && fromHome !== '') {
    const found = await probeHome(fromHome, 'JAVA_HOME', deps)
    if (found.ok) return found
  }
  // The `java` on PATH is used as it is (a shim need not live under a JDK-shaped directory); its real home is read back.
  const onPath = javaOnPath(deps)
  if (onPath !== undefined) {
    const found = await probe(onPath, dirname(dirname(onPath)), 'PATH', deps)
    if (found.ok) return found
  }
  for (const home of commonJavaHomes(deps)) {
    const found = await probeHome(home, 'common-dir', deps)
    if (found.ok) return found
  }
  return missing(undefined, 'not-found')
}
