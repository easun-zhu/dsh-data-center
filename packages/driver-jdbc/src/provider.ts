/**
 * The `JdbcProvider` the `driver-jdbc` bundle attaches to the core's `dataCenterJdbc` slot
 * (contracts: driver-sdk/wire, src/jdbc.ts). Step by step this file grows the Java-bound halves:
 * JAR inspection and Java detection read nothing but files and run only `java -version`; the
 * throwaway test JVM (testLoad), the per-driver-group JVMs and the sessions come with the bridge.
 */
import type { JdbcProvider } from '@dsh-data-center/driver-sdk/wire'
import { jdbcError } from './errors.ts'
import { inspectJars, type JarInspectDeps } from './jar-inspect.ts'
import { detectJava, type JavaDetectDeps } from './java-detect.ts'
import { JDBC_COMPAT_MODES, JDBC_FAMILIES } from './presets.ts'

export interface JdbcProviderDeps {
  readonly java?: JavaDetectDeps
  readonly jars?: JarInspectDeps
}

export function createJdbcProvider(deps: JdbcProviderDeps = {}): JdbcProvider {
  return {
    families: JDBC_FAMILIES,
    compatModes: JDBC_COMPAT_MODES,
    async inspectJars(paths, presetId) {
      if (typeof presetId !== 'string') throw jdbcError('database/bad-request', 'A preset (compatibility mode) is required to inspect JARs.')
      return inspectJars(paths, presetId, deps.jars)
    },
    async javaRuntime(settings) { return detectJava(settings, deps.java) },
    async testLoad(_config) {
      throw jdbcError('database/unsupported', 'The JDBC test load is not available yet: the Java bridge is not built.')
    },
    createContribution(_config) {
      throw jdbcError('database/unsupported', 'JDBC sessions are not available yet: the Java bridge is not built.')
    },
    jvms: () => [],
    async javaChanged() { /* no JVM is running yet */ },
  }
}
