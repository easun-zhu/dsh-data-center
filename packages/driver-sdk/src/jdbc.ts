/**
 * JDBC driver contracts (design: docs/design/2026-12-27-jdbc-driver-integration.md §2–§4).
 *
 * The `driver-jdbc` bundle reads JARs, finds a Java runtime and starts JVMs; the core Host
 * persists the configurations, issues trust tickets and registers every saved driver as an
 * external pack. Both sides compile these definitions: the bundle implements `JdbcProvider`,
 * the core consumes it through the `dataCenterJdbc` cordis slot at runtime (the core Host never
 * imports a DriverPack). Nothing here imports a Host or Client implementation.
 */
import type { DriverContribution, LocalizedText } from './wire.ts'

/** Where a `node-pack` came from: the directory the user imported and the digest of its snapshot. */
export interface NodePackSource {
  readonly kind: 'node-pack'
  /** Absolute directory the pack was imported from. */
  readonly path: string
  /** SHA-256 of the immutable content snapshot registered for this pack. */
  readonly digest: string
}
/** One trusted JAR of a JDBC pack: the path the user chose plus the digest of the bytes that were inspected. */
export interface JdbcJarRef {
  readonly path: string
  readonly digest: string
  readonly size: number
  /** File name of the JAR (`ojdbc11-23.5.0.jar`); what the settings table shows when the path is too long. */
  readonly name: string
  /**
   * The trusted copy under the Host's data directory (`<root>/<digest>/<name>`), written when the
   * owner saved the driver; a JVM runs this copy, never the user's path. Absent on an inspection
   * (nothing was trusted yet) and on records saved before snapshots existed.
   */
  readonly snapshot?: string
}
/** Where a JDBC pack came from: the trusted snapshot of each JAR and the driver class it loads. */
export interface JdbcPackSource {
  readonly kind: 'jdbc'
  readonly jars: readonly JdbcJarRef[]
  /** SHA-256 over the sorted JAR digests: identifies the exact bytes the pack runs. */
  readonly digest: string
  readonly driverClass: string
}
/** Where a DriverPack came from; absent for the packs the Host itself mounts. */
export type DriverPackSource = NodePackSource | JdbcPackSource

/** What the Host found when it looked for a Java runtime (design §4.1). */
export interface JavaRuntimeView {
  /** `none` when no runtime was found (`ok` is then false). */
  readonly source: 'setting' | 'driver-override' | 'JAVA_HOME' | 'PATH' | 'common-dir' | 'none'
  readonly javaHome?: string
  readonly version?: string
  readonly vendor?: string
  readonly ok: boolean
  readonly problem?: 'not-found' | 'too-old' | 'no-java-binary'
}
/** The global 「Java 运行时」 settings; a single driver may override the directory through `javaHome`. */
export interface JavaSettings {
  readonly mode: 'auto' | 'manual'
  readonly javaHome?: string
  readonly maxHeapMb: number
  readonly idleMinutes: number
}
/** One configured JDBC driver = one `driverId` in the catalog; connections reference it like any pack. */
export interface JdbcDriverConfig {
  /** Stable id; also the `driverId` (`jdbc-postgresql-42-7-4`). */
  readonly id: string
  /** Database type: a built-in family id (`postgresql`) or a custom one (`custom-dm8`). */
  readonly familyId: string
  /** Display name of a custom database; built-in families take theirs from the preset. */
  readonly familyLabel?: LocalizedText
  /** The preset whose catalog / planner / session knowledge the connections reuse (the compatibility mode). */
  readonly presetId: string
  readonly driverClass: string
  readonly driverVersion: string
  /** The JAR's Implementation-Title (`pgjdbc`, `Connector/J`); shown before the version. */
  readonly driverTitle: string
  readonly jars: readonly JdbcJarRef[]
  readonly urlTemplate: string
  readonly defaultPort?: number
  /** Connection properties, each inside the preset's allowlist. */
  readonly properties: Readonly<Record<string, string>>
  /** Overrides the global Java runtime for this driver; such a driver gets its own JVM. */
  readonly javaHome?: string
  readonly jvmOptions: readonly string[]
  readonly enabled: boolean
  readonly createdAt: number
}
/** The persisted JDBC settings: `controlState.drivers`. */
export interface JdbcDriversState {
  readonly schemaVersion: 1
  readonly java: JavaSettings
  readonly jdbc: readonly JdbcDriverConfig[]
}
/** One database type the 驱动 dialog lists: a built-in product (native driver plus optional JDBC) or a custom one. */
export interface JdbcFamilyView {
  readonly id: string
  readonly label: LocalizedText
  readonly builtIn: boolean
  readonly presetId: string
  readonly badge?: { readonly code: string; readonly color: string }
  readonly urlTemplate: string
  readonly defaultPort?: number
  readonly driverClasses: readonly string[]
  readonly propertyAllowlist: readonly string[]
  readonly propertyDefaults: Readonly<Record<string, string>>
}
/** A compatibility mode for custom databases: how deep the JDBC connection goes (design §2.2). */
export interface JdbcCompatModeView {
  readonly id: string
  readonly label: LocalizedText
  readonly hint: LocalizedText
  readonly urlTemplate: string
  readonly defaultPort?: number
  readonly propertyAllowlist: readonly string[]
  readonly propertyDefaults: Readonly<Record<string, string>>
}
/** What a read-only JAR inspection reports: the ServiceLoader entries and the implementation version. */
export interface JdbcJarCandidate {
  readonly driverClass: string
  readonly driverVersion: string
  readonly title: string
  readonly classes: readonly string[]
}
/**
 * `ready` once the pack is registered; `needs-confirm` when a JAR changed since it was trusted (not
 * registered until re-inspected); `java-missing` / `unavailable` when nothing can start it yet.
 */
export type JdbcDriverStatus = 'ready' | 'needs-confirm' | 'needs-repair' | 'java-missing' | 'disabled' | 'unavailable'
export interface JdbcDriverView extends JdbcDriverConfig {
  readonly status: JdbcDriverStatus
}
/** One JVM process = one driver group (design §4.4): the drivers sharing it, its state and footprint. */
export interface JvmProcessView {
  readonly key: string
  readonly driverIds: readonly string[]
  readonly state: 'running' | 'starting' | 'idle'
  readonly pid?: number
  readonly rssMb?: number
}
export interface JdbcSettingsView {
  /** False when the `driver-jdbc` bundle is not installed: families are then empty and nothing can be saved. */
  readonly providerInstalled: boolean
  readonly families: readonly JdbcFamilyView[]
  readonly compatModes: readonly JdbcCompatModeView[]
  readonly drivers: readonly JdbcDriverView[]
  readonly java: JavaRuntimeView
  readonly javaSettings: JavaSettings
  readonly jvms: readonly JvmProcessView[]
}
/** What the add / edit / new-custom-database forms submit; `jars` must be the inspected references. */
export interface JdbcDriverInput {
  readonly id?: string
  /** Existing database-family id; omit when creating a new custom family. */
  readonly familyId?: string
  /** Present only when creating a new custom family; the server assigns its opaque id. */
  readonly familyLabel?: LocalizedText
  readonly presetId: string
  readonly driverClass: string
  readonly driverVersion: string
  readonly driverTitle: string
  readonly jars: readonly JdbcJarRef[]
  readonly urlTemplate: string
  readonly defaultPort?: number
  readonly properties: Readonly<Record<string, string>>
  readonly javaHome?: string
  readonly jvmOptions: readonly string[]
}

/** What `driver-jdbc` reads from a set of JAR paths without loading a class. */
export interface JdbcJarInspection {
  readonly jars: readonly JdbcJarRef[]
  /** SHA-256 over the sorted JAR digests. */
  readonly digest: string
  readonly candidate: JdbcJarCandidate
}

/** What the core registry hands the provider besides a configuration: the persisted Java settings, read live. */
export interface JdbcProviderContext {
  javaSettings(): JavaSettings
}

/**
 * The face the `driver-jdbc` bundle exposes to the core registry through the `dataCenterJdbc`
 * cordis slot; every method may throw an error the registry maps onto `database/driver-load-failed`.
 */
export interface JdbcProvider {
  readonly families: readonly JdbcFamilyView[]
  readonly compatModes: readonly JdbcCompatModeView[]
  /** Reads the JAR entries (ServiceLoader files, manifest) and digests the bytes; never starts a JVM. */
  inspectJars(jars: readonly string[], presetId: string): Promise<JdbcJarInspection>
  /** Detects (or validates) the Java runtime the given settings resolve to. */
  javaRuntime(settings: JavaSettings): Promise<JavaRuntimeView>
  /** Loads the driver in a throwaway JVM after the owner's trust decision; nothing is registered. */
  testLoad(config: JdbcDriverConfig, context: JdbcProviderContext): Promise<{ readonly ok: true; readonly url: string }>
  /** Builds the contribution for a saved configuration; the session loads lazily on first connect. */
  createContribution(config: JdbcDriverConfig, context: JdbcProviderContext): DriverContribution
  /** The JVM processes the provider keeps for the saved drivers, one per driver group. */
  jvms(): readonly JvmProcessView[]
  /** Called after the Java settings changed: running JVMs are closed so the next connect starts afresh. */
  javaChanged(settings: JavaSettings): Promise<void>
  /** A saved driver was removed or is being replaced: release its JVM group when no other configured driver shares it. */
  driverRemoved?(driverId: string): Promise<void>
  /** Closes every JVM the provider keeps (the bundle is unloaded); sessions learn through their exit listeners. */
  shutdown?(): Promise<void>
}
