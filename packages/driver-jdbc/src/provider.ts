/**
 * The `JdbcProvider` the `driver-jdbc` bundle attaches to the core's `dataCenterJdbc` slot
 * (contracts: driver-sdk/wire, src/jdbc.ts). JAR inspection and Java detection read nothing but
 * files and run only `java -version`; the test load and the per-driver-group JVMs go through the
 * `JvmManager` (one `java -cp bridge.jar;jars… Bridge` per driver group); the sessions (Step 4)
 * reuse the same groups.
 */
import type { JdbcProvider } from '@dsh-data-center/driver-sdk/wire'
import { jdbcError } from './errors.ts'
import { inspectJars, type JarInspectDeps } from './jar-inspect.ts'
import { detectJava, type JavaDetectDeps } from './java-detect.ts'
import { JDBC_COMPAT_MODES, JDBC_FAMILIES } from './presets.ts'
import type { AcceptsUrlReply } from './protocol.ts'
import { JvmManager, toFault } from './jvm.ts'

export interface JdbcProviderDeps {
  readonly java?: JavaDetectDeps
  readonly jars?: JarInspectDeps
  readonly bridgeJar?: string
  /** Runs a stand-in bridge instead of Java (tests). */
  readonly spawnFor?: (javaExecutable: string, args: readonly string[]) => { command: string; args?: readonly string[]; env?: NodeJS.ProcessEnv }
}

export function createJdbcProvider(deps: JdbcProviderDeps = {}): JdbcProvider {
  const manager = new JvmManager({
    detect: deps.java === undefined ? undefined : (settings) => detectJava(settings, deps.java),
    spawnFor: deps.spawnFor, bridgeJar: deps.bridgeJar,
  })
  return {
    families: JDBC_FAMILIES,
    compatModes: JDBC_COMPAT_MODES,
    async inspectJars(paths, presetId) {
      if (typeof presetId !== 'string') throw jdbcError('database/bad-request', 'A preset (compatibility mode) is required to inspect JARs.')
      return inspectJars(paths, presetId, deps.jars)
    },
    async javaRuntime(settings) { return detectJava(settings, deps.java) },
    /** Starts (or joins) the driver's JVM, loads the driver class and asks it whether it accepts the URL template; nothing is registered. */
    async testLoad(config, context) {
      const settings = context.javaSettings()
      const url = renderSampleUrl(config.urlTemplate, config.defaultPort)
      const probeId = `test:${config.id}`
      let group
      try {
        group = await manager.acquire({ ...config, id: probeId }, settings)
      } catch (error) {
        throw toLoadError(error)
      }
      try {
        const reply = await group.client.request({ kind: 'acceptsUrl', url }, { timeoutMs: 15_000 }).catch((error: unknown) => { throw toLoadError(error) }) as unknown as AcceptsUrlReply
        if (!reply.accepts) throw jdbcError('database/driver-load-failed', `The driver accepted the JARs but not the URL template "${url}".`, { url })
        return { ok: true as const, url }
      } finally {
        await manager.release(probeId)
      }
    },
    createContribution(_config) {
      throw jdbcError('database/unsupported', 'JDBC sessions are not available yet: the Java bridge is not built.')
    },
    jvms: () => manager.processes(),
    async javaChanged() { await manager.closeAll() },
  }
}

/** `jdbc:postgresql://localhost:5432/` from the template, for the load test's message and probe. */
export function renderSampleUrl(template: string, port: number | undefined): string {
  return template
    .replace(/\{host\}/g, 'localhost')
    .replace(/\{port\}/g, port === undefined ? '1521' : String(port))
    .replace(/\{(database|db|service|sid|user)\}/g, '')
    .replace(/\{(\w+)\}/g, '')
}

function toLoadError(error: unknown): Error {
  if (error instanceof Error && (error as { code?: string }).code !== undefined) return error
  const fault = toFault(error)
  return jdbcError(fault.kind === 'unsupported' ? 'database/unsupported' : 'database/driver-load-failed', fault.message, { driverCode: fault.driverCode })
}
