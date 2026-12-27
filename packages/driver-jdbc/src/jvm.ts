/**
 * JvmManager (design: docs/JDBC驱动接入设计 §4): one JVM per driver group — database type,
 * driver class, JAR bytes, Java home and JVM options all equal, or a process of its own. Each
 * group is one `SidecarClient` over `java -cp bridge.jar;jars… Bridge`; the group's driver classes
 * are loaded once at `hello` and every session on the group calls `open` on that JVM. A group
 * exits by itself after the configured idle time *with no open session* (the SDK client's own
 * idle timer is disabled: an idle JVM with open connections must stay), is killed when a cancel
 * does not answer, and is closed by `closeAll` when the Java settings change.
 *
 * Nothing here knows SQL: it hands out `{ client, hello }`, counts the sessions that keep a group
 * alive and keeps the process table the 驱动 dialog shows. The Java runtime is resolved per group
 * through `java-detect` (the driver's own `javaHome` override wins over the global settings).
 */
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { DriverFault, SidecarClient, SidecarReplyError, type SidecarSpawn } from '@dsh-data-center/driver-sdk/runtime'
import type { JavaRuntimeView, JdbcDriverConfig, JavaSettings, JvmProcessView } from '@dsh-data-center/driver-sdk/wire'
import { detectJava, javaBinaryName } from './java-detect.ts'
import { BRIDGE_MAIN_CLASS, BRIDGE_MAX_FRAME_BYTES, BRIDGE_VERSION, type HelloReply } from './protocol.ts'

export const HELLO_TIMEOUT_MS = 30_000
/** How long a group without sessions stays up before it exits (overridable per manager for tests). */
export const DEFAULT_IDLE_MINUTES = 5
/** Bump when JVM-visible SQL/product knowledge changes independently of the bridge protocol. */
export const JDBC_KNOWLEDGE_VERSION = 'native-pack-v3'

export interface JvmManagerDeps {
  /** Path of `dc-jdbc-bridge.jar`; defaults to the copy shipped next to `lib/` (or `src/` in the checkout). */
  readonly bridgeJar?: string
  readonly detect?: typeof detectJava
  readonly platform?: NodeJS.Platform
  /** Builds the spawn spec for a Java executable; tests replace it to run a stand-in bridge. */
  readonly spawnFor?: (javaExecutable: string, args: readonly string[]) => SidecarSpawn
  readonly now?: () => number
  /** Schedules the idle exit; defaults to `setTimeout`, tests inject a controllable clock. */
  readonly schedule?: (callback: () => void, delayMs: number) => () => void
  /** Reads a process's resident memory in MB (tests inject a value; the default asks the OS). */
  readonly rssFor?: (pid: number) => number | undefined
}

/** One JVM and what keeps it alive. */
export interface JvmGroup {
  readonly key: string
  readonly client: SidecarClient
  readonly hello: HelloReply
  readonly java: JavaRuntimeView
  /** Registers a listener for the JVM's unexpected exit (sessions turn it into `disconnect`). */
  onExit(listener: (error: DriverFault) => void): () => void
  /** Kills this group's JVM (a cancel that never answered); every session on it learns through its exit listener. */
  kill(reason: DriverFault): Promise<void>
  readonly startedAt: number
  /** The drivers with at least one open session on this JVM. */
  driverIds(): string[]
  /** Open sessions per driver (the process table and the idle decision read it). */
  sessionsOf(driverId: string): number
}

export function resolveBridgeJar(): string {
  const here = new URL('./', import.meta.url)
  for (const candidate of [new URL('../bridge/dc-jdbc-bridge.jar', here), new URL('../../bridge/dc-jdbc-bridge.jar', here)]) {
    const path = fileURLToPath(candidate)
    if (existsSync(path)) return path
  }
  throw new DriverFault('unsupported', 'The JDBC bridge jar (bridge/dc-jdbc-bridge.jar) is missing next to the driver-jdbc bundle; reinstall the bundle.', { driverCode: 'DC_JDBC_BRIDGE_MISSING' })
}

function fileDigest(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** The Java home a driver runs with: its own override, else the global manual directory, else whatever auto-detection finds (resolved at start). */
export function configuredJavaHome(config: JdbcDriverConfig, settings: JavaSettings): string | undefined {
  if (config.javaHome !== undefined && config.javaHome !== '') return config.javaHome
  if (settings.mode === 'manual' && settings.javaHome !== undefined && settings.javaHome !== '') return settings.javaHome
  return undefined
}

export interface JvmGroupIdentity {
  readonly javaHome: string
  readonly javaExecutable: string
  readonly javaVersion: string
  readonly javaVendor: string
  readonly bridgeDigest: string
  readonly maxHeapMb: number
}

/**
 * The group key: everything that can change the JVM or the classes it loads. The classpath order
 * is preserved because duplicate driver resources resolve by first entry. Resolved runtime facts
 * (not only the configured directory) make an in-place Java upgrade start a new group.
 */
export function jvmGroupKey(config: JdbcDriverConfig, identity: JvmGroupIdentity): string {
  return JSON.stringify({
    protocol: BRIDGE_VERSION,
    knowledge: JDBC_KNOWLEDGE_VERSION,
    platform: process.platform,
    familyId: config.familyId,
    presetId: config.presetId,
    driverClass: config.driverClass,
    classpath: [identity.bridgeDigest, ...config.jars.map((jar) => jar.digest)],
    javaHome: identity.javaHome,
    javaExecutable: identity.javaExecutable,
    javaVersion: identity.javaVersion,
    javaVendor: identity.javaVendor,
    maxHeapMb: identity.maxHeapMb,
    jvmOptions: [...config.jvmOptions],
  })
}

/** The launch arguments (design §4.2, appendix A): fixed flags, the group's options, then the class path and the entry class. */
export function bridgeArgs(options: { readonly maxHeapMb: number; readonly jvmOptions: readonly string[]; readonly classpath: readonly string[]; readonly debug?: boolean }): string[] {
  const separator = process.platform === 'win32' ? ';' : ':'
  return [
    `-Xmx${Math.max(128, Math.floor(options.maxHeapMb))}m`,
    '-XX:+UseSerialGC', '-XX:TieredStopAtLevel=1', '-Xss512k', '-XX:-UsePerfData',
    '-Dfile.encoding=UTF-8', '-Dsun.stdout.encoding=UTF-8', '-Dsun.stderr.encoding=UTF-8', '-Djava.awt.headless=true',
    ...(options.debug ? ['-Ddev.dsh.jdbc.debug=true'] : []),
    ...options.jvmOptions,
    '-cp', options.classpath.join(separator),
    BRIDGE_MAIN_CLASS,
  ]
}

interface GroupRecord {
  group: JvmGroup | undefined
  starting: Promise<JvmGroup> | undefined
  readonly listeners: Set<(error: DriverFault) => void>
  readonly sessions: Map<string, number>
  /** The configured drivers that have used this group (so an unload can close it without waiting for the idle timer). */
  readonly members: Set<string>
  idleTimer: (() => void) | undefined
  idleMinutes: number
}

export class JvmManager {
  readonly #deps: JvmManagerDeps
  readonly #groups = new Map<string, GroupRecord>()
  readonly #detect: typeof detectJava
  readonly #now: () => number
  readonly #schedule: (callback: () => void, delayMs: number) => () => void
  readonly #rssCache = new Map<number, { readonly at: number; readonly value: number | undefined }>()

  constructor(deps: JvmManagerDeps = {}) {
    this.#deps = deps
    this.#detect = deps.detect ?? detectJava
    this.#now = deps.now ?? Date.now
    this.#schedule = deps.schedule ?? ((callback, delayMs) => { const timer = setTimeout(callback, delayMs); return () => { clearTimeout(timer) } })
  }

  /** The JVM group for a saved driver, started on first use; a concurrent start of the same key is shared. */
  async acquire(config: JdbcDriverConfig, settings: JavaSettings): Promise<JvmGroup> {
    const override = configuredJavaHome(config, settings)
    const java = await this.#detect(override === undefined ? settings : { ...settings, mode: 'manual', javaHome: override })
    if (!java.ok || java.javaHome === undefined) {
      throw new DriverFault('unsupported', javaProblemText(java), { driverCode: 'DC_JDBC_JAVA_MISSING', details: { hint: java.problem ?? 'not-found' } })
    }
    const resolvedJava: JavaRuntimeView & { readonly javaHome: string } = { ...java, javaHome: java.javaHome }
    const platform = this.#deps.platform ?? process.platform
    const executable = join(resolvedJava.javaHome, 'bin', javaBinaryName(platform))
    const bridgeJar = this.#deps.bridgeJar ?? resolveBridgeJar()
    const maxHeapMb = Math.max(128, Math.floor(settings.maxHeapMb))
    const key = jvmGroupKey(config, {
      javaHome: resolvedJava.javaHome,
      javaExecutable: executable,
      javaVersion: java.version ?? '',
      javaVendor: java.vendor ?? '',
      bridgeDigest: fileDigest(bridgeJar),
      maxHeapMb,
    })
    const existing = this.#groups.get(key)
    if (existing !== undefined) {
      existing.members.add(config.id)
      if (existing.starting !== undefined) return existing.starting
      const running = existing.group
      if (running !== undefined && !running.client.dead && running.client.started) return running
      this.#groups.delete(key)
    }
    const record: GroupRecord = { group: undefined, listeners: new Set(), starting: undefined, sessions: new Map(), members: new Set([config.id]), idleTimer: undefined, idleMinutes: settings.idleMinutes }
    this.#groups.set(key, record)
    record.starting = this.#start(config, settings, key, record, resolvedJava, executable, bridgeJar).then((group) => {
      record.group = group
      record.starting = undefined
      return group
    })
    try {
      return await record.starting
    } catch (error) {
      this.#groups.delete(key)
      throw error
    }
  }

  async #start(
      config: JdbcDriverConfig, settings: JavaSettings, key: string, record: GroupRecord,
      java: JavaRuntimeView & { readonly javaHome: string }, executable: string, bridgeJar: string): Promise<JvmGroup> {
    const args = bridgeArgs({
      maxHeapMb: settings.maxHeapMb, jvmOptions: config.jvmOptions, debug: process.env.DC_JDBC_DEBUG === '1',
      classpath: [bridgeJar, ...config.jars.map((jar) => jar.snapshot ?? jar.path)],
    })
    const spawn: SidecarSpawn = this.#deps.spawnFor !== undefined
      ? this.#deps.spawnFor(executable, args)
      : { command: executable, args, env: process.env }
    // The SDK's own idle timer must stay off: an idle JVM with open connections is not idle.
    const client = new SidecarClient({
      spawn, idleMs: 0, shutdownRequest: { kind: 'shutdown' }, label: 'JDBC bridge', stderrTailChars: 8_000,
      // Java enforces the same hard reply limit before writing, so an oversized logical result is
      // paged instead of being mistaken for protocol corruption and killing every session in the JVM.
      maxFrameBytes: BRIDGE_MAX_FRAME_BYTES + 64 * 1024,
    })
    try {
      await client.start()
      const hello = await client.request({ kind: 'hello', driverClass: config.driverClass }, { timeoutMs: HELLO_TIMEOUT_MS }) as unknown as HelloReply
      if (hello.bridgeVersion !== BRIDGE_VERSION) {
        throw new DriverFault('protocol', `The JDBC bridge reports protocol version ${hello.bridgeVersion}; this driver speaks ${BRIDGE_VERSION}.`, { driverCode: 'DC_JDBC_BRIDGE_VERSION' })
      }
      if (hello.driverClass !== config.driverClass) {
        throw new DriverFault('protocol', `The bridge loaded driver class ${hello.driverClass} instead of ${config.driverClass}.`, { driverCode: 'DC_JDBC_BRIDGE_DRIVER' })
      }
      const group: JvmGroup = {
        key, client, hello, java, startedAt: this.#now(),
        onExit(listener) { record.listeners.add(listener); return () => { record.listeners.delete(listener) } },
        kill: async (reason) => { await this.#killGroup(key, record, reason) },
        driverIds: () => [...record.sessions.entries()].filter(([, count]) => count > 0).map(([driverId]) => driverId),
        sessionsOf: (driverId) => record.sessions.get(driverId) ?? 0,
      }
      client.onUnexpectedExit = (error) => {
        this.#groups.delete(key)
        record.idleTimer?.()
        record.idleTimer = undefined
        for (const listener of [...record.listeners]) listener(error)
      }
      return group
    } catch (error) {
      await client.kill(toFault(error)).catch(() => undefined)
      throw toFault(error)
    }
  }

  #recordOf(group: JvmGroup): GroupRecord | undefined {
    for (const record of this.#groups.values()) if (record.group === group) return record
    return undefined
  }

  #disarmIdle(record: GroupRecord): void {
    record.idleTimer?.()
    record.idleTimer = undefined
  }

  #armIdle(record: GroupRecord): void {
    this.#disarmIdle(record)
    if (record.group === undefined || record.group.client.dead) return
    record.idleTimer = this.#schedule(() => {
      record.idleTimer = undefined
      if ([...record.sessions.values()].some((count) => count > 0)) return
      this.#groups.delete(record.group!.key)
      void record.group!.client.close(5_000).catch(() => undefined)
    }, Math.max(1, record.idleMinutes) * 60_000)
  }

  /** A session opened on the group: the group stays up regardless of activity. */
  sessionOpened(group: JvmGroup, driverId: string): void {
    const record = this.#recordOf(group)
    if (record === undefined) return
    this.#disarmIdle(record)
    record.sessions.set(driverId, (record.sessions.get(driverId) ?? 0) + 1)
  }

  /**
   * A session closed. The group exits after the idle minutes once its last session is gone — at
   * once with `immediate` (a test load, a killed session) instead.
   */
  async sessionClosed(group: JvmGroup, driverId: string, options: { readonly immediate?: boolean } = {}): Promise<void> {
    const record = this.#recordOf(group)
    if (record === undefined) return
    const remaining = Math.max(0, (record.sessions.get(driverId) ?? 1) - 1)
    if (remaining === 0) record.sessions.delete(driverId)
    else record.sessions.set(driverId, remaining)
    if ([...record.sessions.values()].some((count) => count > 0)) return
    if (options.immediate) {
      this.#groups.delete(record.group?.key ?? group.key)
      this.#disarmIdle(record)
      await record.group?.client.close(5_000).catch(() => undefined)
      return
    }
    this.#armIdle(record)
  }

  /** Kills the JVM a driver runs on (a cancel that never answered); its sessions learn through their exit listeners. */
  async kill(driverId: string, reason: DriverFault): Promise<void> {
    for (const [key, record] of [...this.#groups]) {
      if (record.group === undefined || !record.group.driverIds().includes(driverId)) continue
      await this.#killGroup(key, record, reason)
      return
    }
  }

  async #killGroup(key: string, record: GroupRecord, reason: DriverFault): Promise<void> {
    if (this.#groups.get(key) !== record) return
    this.#groups.delete(key)
    this.#disarmIdle(record)
    // SidecarClient.kill is an expected exit and does not call onUnexpectedExit, so tell the
    // sessions here: a killed JVM leaves every session on it disconnected.
    for (const listener of [...record.listeners]) listener(reason)
    await record.group?.client.kill(reason).catch(() => undefined)
  }

  /**
   * A configured driver was removed (unload, or replaced by an edit): forget it as a member of its
   * group. When no configured driver shares the group and no session is left on it, the JVM exits
   * at once instead of waiting for the idle timer (Windows then releases the driver JAR handles).
   */
  async forget(driverId: string): Promise<void> {
    for (const [key, record] of [...this.#groups]) {
      if (!record.members.delete(driverId)) continue
      if (record.members.size > 0) continue
      if (record.starting !== undefined) await record.starting.catch(() => undefined)
      if (this.#groups.get(key) !== record) continue
      if ([...record.sessions.values()].some((count) => count > 0)) continue
      this.#groups.delete(key)
      this.#disarmIdle(record)
      await record.group?.client.close(5_000).catch(() => undefined)
    }
  }

  /** Every JVM is closed (Java settings changed): sessions reconnect into a fresh group on next use. */
  async closeAll(): Promise<void> {
    const records = [...this.#groups.values()]
    this.#groups.clear()
    const closed = new DriverFault('disconnect', 'The JDBC runtime was closed; the next operation starts a new JVM.', { driverCode: 'DC_JDBC_RUNTIME_CLOSED' })
    await Promise.all(records.map(async (record) => {
      this.#disarmIdle(record)
      for (const listener of [...record.listeners]) listener(closed)
      if (record.starting !== undefined) await record.starting.catch(() => undefined)
      await record.group?.client.close(5_000).catch(() => undefined)
    }))
  }

  /** The processes the 驱动 dialog lists, one per driver group. */
  processes(): JvmProcessView[] {
    const views: JvmProcessView[] = []
    const now = this.#now()
    for (const record of this.#groups.values()) {
      if (record.group === undefined || record.group.client.dead) continue
      const pid = record.group.hello.pid
      const rssMb = this.#rssMb(pid, now)
      views.push({ key: record.group.key, driverIds: record.group.driverIds(), state: 'running', pid, ...(rssMb === undefined ? {} : { rssMb }) })
    }
    return views
  }

  /** The dialog reads this while it is open: cache briefly so a poll does not spawn `tasklist` every time. */
  #rssMb(pid: number, now: number): number | undefined {
    if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
    const cached = this.#rssCache.get(pid)
    if (cached !== undefined && now - cached.at >= 0 && now - cached.at < 2_000) return cached.value
    let value: number | undefined
    try {
      value = this.#deps.rssFor !== undefined ? this.#deps.rssFor(pid) : processRssMb(pid)
    } catch {
      value = undefined
    }
    this.#rssCache.set(pid, { at: now, value })
    if (this.#rssCache.size > 32) { const oldest = this.#rssCache.keys().next().value; if (oldest !== undefined) this.#rssCache.delete(oldest) }
    return value
  }

  get size(): number { return [...this.#groups.values()].filter((record) => record.group !== undefined && !record.group.client.dead).length }
}

/** Resident memory of a process in MB: `tasklist` on Windows, `/proc` on Linux, `ps` elsewhere. Best effort. */
export function processRssMb(pid: number): number | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
  try {
    if (process.platform === 'win32') {
      const output = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8', windowsHide: true, timeout: 1_500, stdio: ['ignore', 'pipe', 'ignore'],
      })
      const line = output.split(/\r?\n/).find((candidate) => candidate.includes(`"${pid}"`))
      if (line === undefined) return undefined
      const fields = line.split('","').map((field) => field.replace(/^"|"$/g, ''))
      const digits = (fields[fields.length - 1] ?? '').replace(/[^\d]/g, '')
      if (digits === '') return undefined
      const kb = Number(digits)
      return Number.isFinite(kb) && kb > 0 ? Math.max(1, Math.round(kb / 1024)) : undefined
    }
    if (process.platform === 'linux') {
      const pages = Number(readFileSync(`/proc/${pid}/statm`, 'utf8').trim().split(/\s+/)[1])
      return Number.isFinite(pages) && pages > 0 ? Math.max(1, Math.round(pages * 4096 / 1024 / 1024)) : undefined
    }
    const output = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8', timeout: 1_500, stdio: ['ignore', 'pipe', 'ignore'] })
    const kb = Number(output.trim())
    return Number.isFinite(kb) && kb > 0 ? Math.max(1, Math.round(kb / 1024)) : undefined
  } catch {
    return undefined
  }
}

function javaProblemText(java: JavaRuntimeView): string {
  switch (java.problem) {
    case 'too-old': return `Java ${java.version ?? ''} at ${java.javaHome ?? ''} is too old; JDBC needs Java 11 or later.`
    case 'no-java-binary': return `The directory ${java.javaHome ?? ''} holds no bin/java.`
    default: return 'No Java runtime was found; install Java 11 or later, or name its directory in the driver settings.'
  }
}

/** A bridge failure as the SDK's classified error: reply facts are kept for the session's classifier. */
export function toFault(error: unknown): DriverFault {
  if (error instanceof DriverFault) return error
  if (error instanceof SidecarReplyError) {
    const reply = error.reply as { className?: string; sqlState?: string | null; vendorCode?: number }
    return new DriverFault('unknown', error.message, { driverCode: reply.className ?? 'DC_JDBC_BRIDGE', ...(reply.sqlState ? { sqlState: reply.sqlState } : {}), cause: error })
  }
  if (error instanceof Error && error.name === 'TimeoutError') return new DriverFault('timeout', error.message, { driverCode: 'DC_SIDECAR_TIMEOUT', cause: error })
  return new DriverFault('disconnect', error instanceof Error ? error.message : String(error), { driverCode: 'DC_SIDECAR_EXIT', cause: error })
}
