/**
 * JvmManager (design: docs/JDBC驱动接入设计 §4): one JVM per driver group — database type,
 * driver class, JAR bytes, Java home and JVM options all equal, or a process of its own. Each
 * group is one `SidecarClient` over `java -cp bridge.jar;jars… Bridge`; the group's driver classes
 * are loaded once at `hello` and every session on the group calls `open` on that JVM. A group
 * exits by itself after the configured idle time (the SDK client's `idleMs`), is killed when a
 * cancel does not answer, and is closed by `closeAll` when the Java settings change.
 *
 * Nothing here knows SQL: it hands out `{ client, hello }` and keeps the process table the
 * 驱动 dialog shows. The Java runtime is resolved per group through `java-detect` (the driver's
 * own `javaHome` override wins over the global settings).
 */
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { DriverFault, SidecarClient, SidecarReplyError, type SidecarSpawn } from '@dsh-data-center/driver-sdk/runtime'
import type { JavaRuntimeView, JdbcDriverConfig, JavaSettings, JvmProcessView } from '@dsh-data-center/driver-sdk/wire'
import { detectJava, javaBinaryName } from './java-detect.ts'
import { BRIDGE_MAIN_CLASS, BRIDGE_VERSION, type HelloReply } from './protocol.ts'

export const HELLO_TIMEOUT_MS = 30_000

export interface JvmManagerDeps {
  /** Path of `dc-jdbc-bridge.jar`; defaults to the copy shipped next to `lib/` (or `src/` in the checkout). */
  readonly bridgeJar?: string
  readonly detect?: typeof detectJava
  readonly platform?: NodeJS.Platform
  /** Builds the spawn spec for a Java executable; tests replace it to run a stand-in bridge. */
  readonly spawnFor?: (javaExecutable: string, args: readonly string[]) => SidecarSpawn
  readonly now?: () => number
}

/** One JVM and the drivers sharing it. */
export interface JvmGroup {
  readonly key: string
  readonly client: SidecarClient
  readonly hello: HelloReply
  readonly java: JavaRuntimeView
  readonly driverIds: Set<string>
  /** Registers a listener for the JVM's unexpected exit (sessions turn it into `disconnect`). */
  onExit(listener: (error: DriverFault) => void): () => void
  readonly startedAt: number
}

export function resolveBridgeJar(): string {
  const here = new URL('./', import.meta.url)
  for (const candidate of [new URL('../bridge/dc-jdbc-bridge.jar', here), new URL('../../bridge/dc-jdbc-bridge.jar', here)]) {
    const path = fileURLToPath(candidate)
    if (existsSync(path)) return path
  }
  throw new DriverFault('unsupported', 'The JDBC bridge jar (bridge/dc-jdbc-bridge.jar) is missing next to the driver-jdbc bundle; reinstall the bundle.', { driverCode: 'DC_JDBC_BRIDGE_MISSING' })
}

/** The Java home a driver runs with: its own override, else the global manual directory, else whatever auto-detection finds (resolved at start). */
export function configuredJavaHome(config: JdbcDriverConfig, settings: JavaSettings): string | undefined {
  if (config.javaHome !== undefined && config.javaHome !== '') return config.javaHome
  if (settings.mode === 'manual' && settings.javaHome !== undefined && settings.javaHome !== '') return settings.javaHome
  return undefined
}

/** The group key (design §4.4): every JVM-relevant field of the configuration; anything else is per connection. */
export function jvmGroupKey(config: JdbcDriverConfig, javaHome: string | undefined): string {
  const digests = config.jars.map((jar) => jar.digest).sort()
  return [config.familyId, config.driverClass, digests.join(','), javaHome ?? '', [...config.jvmOptions].join('\u0001')].join('\u0000')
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

export class JvmManager {
  readonly #deps: JvmManagerDeps
  readonly #groups = new Map<string, GroupRecord>()
  readonly #detect: typeof detectJava
  readonly #now: () => number

  constructor(deps: JvmManagerDeps = {}) {
    this.#deps = deps
    this.#detect = deps.detect ?? detectJava
    this.#now = deps.now ?? Date.now
  }

  /** The JVM group for a saved driver, started on first use; the driver joins an existing group when the key matches. */
  async acquire(config: JdbcDriverConfig, settings: JavaSettings): Promise<JvmGroup> {
    const key = jvmGroupKey(config, configuredJavaHome(config, settings))
    const existing = this.#groups.get(key)
    if (existing !== undefined) {
      if (existing.starting !== undefined) {
        const group = await existing.starting
        group.driverIds.add(config.id)
        return group
      }
      const running = existing.group
      if (running !== undefined && !running.client.dead && running.client.started) {
        running.driverIds.add(config.id)
        return running
      }
      this.#groups.delete(key)
    }
    const record: GroupRecord = { group: undefined, listeners: new Set(), starting: undefined }
    this.#groups.set(key, record)
    record.starting = this.#start(config, settings, key, record.listeners).then((group) => {
      record.group = group
      record.starting = undefined
      group.client.onUnexpectedExit = (error) => {
        this.#groups.delete(key)
        for (const listener of [...record.listeners]) listener(error)
      }
      return group
    })
    try {
      return await record.starting
    } catch (error) {
      this.#groups.delete(key)
      throw error
    }
  }

  async #start(config: JdbcDriverConfig, settings: JavaSettings, key: string, listeners: Set<(error: DriverFault) => void>): Promise<JvmGroup> {
    const override = configuredJavaHome(config, settings)
    const java = await this.#detect(override === undefined ? settings : { ...settings, mode: 'manual', javaHome: override })
    if (!java.ok || java.javaHome === undefined) {
      throw new DriverFault('unsupported', javaProblemText(java), { driverCode: 'DC_JDBC_JAVA_MISSING', details: { hint: java.problem ?? 'not-found' } })
    }
    const platform = this.#deps.platform ?? process.platform
    const executable = join(java.javaHome, 'bin', javaBinaryName(platform))
    const args = bridgeArgs({
      maxHeapMb: settings.maxHeapMb, jvmOptions: config.jvmOptions, debug: process.env.DC_JDBC_DEBUG === '1',
      classpath: [this.#deps.bridgeJar ?? resolveBridgeJar(), ...config.jars.map((jar) => jar.path)],
    })
    const spawn: SidecarSpawn = this.#deps.spawnFor !== undefined
      ? this.#deps.spawnFor(executable, args)
      : { command: executable, args, env: process.env }
    const client = new SidecarClient({
      spawn, idleMs: Math.max(1, settings.idleMinutes) * 60_000, shutdownRequest: { kind: 'shutdown' },
      label: 'JDBC bridge', stderrTailChars: 8_000,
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
        key, client, hello, java, driverIds: new Set([config.id]), startedAt: this.#now(),
        onExit(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
      }
      return group
    } catch (error) {
      await client.kill(toFault(error)).catch(() => undefined)
      throw toFault(error)
    }
  }

  /** The driver leaves its group; a group nobody uses any more is shut down gracefully. */
  async release(driverId: string): Promise<void> {
    for (const [key, record] of [...this.#groups]) {
      if (record.starting !== undefined) {
        await record.starting.catch(() => undefined)
      }
      if (record.group === undefined || !record.group.driverIds.has(driverId)) continue
      record.group.driverIds.delete(driverId)
      if (record.group.driverIds.size === 0) {
        this.#groups.delete(key)
        await record.group.client.close(5_000).catch(() => undefined)
      }
      return
    }
  }

  /** Kills the JVM a driver runs on (a cancel that never answered); its sessions learn through their exit listeners. */
  async kill(driverId: string, reason: DriverFault): Promise<void> {
    for (const [key, record] of [...this.#groups]) {
      if (record.group?.driverIds.has(driverId) !== true) continue
      this.#groups.delete(key)
      await record.group.client.kill(reason).catch(() => undefined)
      return
    }
  }

  /** Every JVM is closed (Java settings changed): sessions reconnect into a fresh group on next use. */
  async closeAll(): Promise<void> {
    const records = [...this.#groups.values()]
    this.#groups.clear()
    await Promise.all(records.map(async (record) => {
      if (record.starting !== undefined) await record.starting.catch(() => undefined)
      await record.group?.client.close(5_000).catch(() => undefined)
    }))
  }

  /** The processes the 驱动 dialog lists, one per driver group. */
  processes(): JvmProcessView[] {
    const views: JvmProcessView[] = []
    for (const record of this.#groups.values()) {
      if (record.group === undefined || record.group.client.dead) continue
      views.push({ key: record.group.key, driverIds: [...record.group.driverIds], state: 'running', pid: record.group.hello.pid })
    }
    return views
  }

  get size(): number { return [...this.#groups.values()].filter((record) => record.group !== undefined && !record.group.client.dead).length }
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

interface GroupRecord {
  group: JvmGroup | undefined
  readonly listeners: Set<(error: DriverFault) => void>
  starting: Promise<JvmGroup> | undefined
}
