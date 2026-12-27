/**
 * JdbcRegistry: the Host side of the 驱动 dialog's JDBC groups (design: docs/JDBC驱动接入设计
 * §2–§4). It owns the persisted configurations (`controlState.drivers`), the one-time inspection
 * tickets and the registration of every saved driver as an external pack with
 * `source.kind === 'jdbc'`. Everything that needs Java — reading JAR entries, finding a runtime,
 * starting JVMs — belongs to the `driver-jdbc` bundle, which attaches itself as the `JdbcProvider`
 * through the `dataCenterJdbc` slot; core only orchestrates (rule R2: the core Host imports no
 * DriverPack). Without that bundle the view still renders, with `providerInstalled: false`.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { JdbcProvider, JdbcProviderContext } from '@dsh-data-center/driver-sdk/wire'
import type {
  InspectJdbcDriverRequest, JdbcDriverCandidateView, JdbcDriverConfig, JdbcDriverInput, JdbcDriverView, JavaRuntimeView, JavaSettings, TestJavaRuntimeRequest,
  JdbcJarRef, JdbcSettingsView, OwnerRef, SaveJdbcDriverRequest, SetJavaSettingsRequest,
} from '../../shared/types.ts'
import { DomainError, errorMessage, notFound } from '../errors.ts'
import { sameOwner } from '../ownership.ts'
import type { DriverCatalog } from '../catalog.ts'
import type { JdbcRepository } from '../storage/repositories.ts'
import type { RuntimeEnvironment, RuntimeLogger } from '../runtime/environment.ts'

export const JDBC_TICKET_TTL_MS = 60_000
export const MAX_JDBC_TICKETS = 64
/** Where the trusted JAR copies live relative to the plugin's storage root: `<root>/<digest>/<name>`. */
export const JDBC_SNAPSHOT_FOLDER = 'dsh_data_center_jdbc'

interface JdbcTicket {
  readonly jars: readonly JdbcJarRef[]
  readonly digest: string
  readonly driverClass: string
  readonly expiresAt: number
  readonly owner: OwnerRef
}

/** SHA-256 over the sorted JAR digests: the identity of the bytes a JDBC pack runs. */
export function jdbcPackDigest(jars: readonly { readonly digest: string }[]): string {
  return createHash('sha256').update(jars.map((jar) => jar.digest).sort().join('\n')).digest('hex')
}

/**
 * Copies the inspected JARs under the data directory, content-addressed by digest, so a JVM runs
 * the bytes the owner trusted even after the user's file is replaced. An existing copy is kept
 * (a running JVM holds it open on Windows); a vanished copy is written again from the same bytes.
 */
export async function snapshotJars(jars: readonly JdbcJarRef[], root: string): Promise<JdbcJarRef[]> {
  await mkdir(root, { recursive: true })
  const snapshotted: JdbcJarRef[] = []
  for (const jar of jars) {
    const directory = join(root, jar.digest)
    const target = join(directory, jar.name)
    let present = false
    try { present = (await stat(target)).size === jar.size } catch { present = false }
    if (!present) {
      await mkdir(directory, { recursive: true })
      await copyFile(jar.path, target)
    }
    snapshotted.push({ ...jar, snapshot: target })
  }
  return snapshotted
}

/** Removes the snapshot directories no configuration references any more (a digest shared with another driver stays). */
export async function pruneJdbcSnapshots(root: string, keep: (digest: string) => boolean): Promise<void> {
  let entries: string[]
  try { entries = await readdir(root) } catch { return }
  for (const entry of entries) {
    if (!/^[0-9a-f]{64}$/.test(entry) || keep(entry)) continue
    await rm(join(root, entry), { recursive: true, force: true }).catch(() => undefined)
  }
}

export class JdbcRegistry {
  readonly #repo: JdbcRepository
  readonly #catalog: DriverCatalog
  readonly #environment: RuntimeEnvironment
  readonly #logger: RuntimeLogger
  readonly #root: string
  #provider: JdbcProvider | undefined
  readonly #tickets = new Map<string, JdbcTicket>()
  /** Configurations whose JARs changed since they were trusted; they stay unregistered until re-inspected and saved. */
  readonly #stale = new Set<string>()
  #queue: Promise<void> = Promise.resolve()

  constructor(repo: JdbcRepository, catalog: DriverCatalog, environment: RuntimeEnvironment, logger: RuntimeLogger = {}, root = '') {
    this.#repo = repo
    this.#catalog = catalog
    this.#environment = environment
    this.#logger = logger
    this.#root = root
  }

  /** The `dataCenterJdbc` slot hands the bundle's provider over; the returned function detaches it. */
  attach(provider: JdbcProvider): () => void {
    this.#provider = provider
    this.#logger.info?.('db.jdbc.provider.attached')
    // A bundle loaded after the kernel opened still has to pick up the saved configurations; the
    // replay is serialized and idempotent, so the kernel's own startup replay may follow harmlessly.
    void this.replay().catch((error: unknown) => { this.#logger.warn?.(`db.jdbc.replay-on-attach-failed: ${errorMessage(error)}`) })
    return () => { if (this.#provider === provider) this.#provider = undefined }
  }

  get providerInstalled(): boolean { return this.#provider !== undefined }

  /** The live Java settings the provider starts JVMs with. */
  #context(): JdbcProviderContext { return { javaSettings: () => this.#repo.current().java } }

  /** The trusted copies of the inspected JARs (same digest, `snapshot` set); the originals when no root is configured. */
  async #snapshotsOf(jars: readonly JdbcJarRef[]): Promise<readonly JdbcJarRef[]> {
    return this.#root === '' ? jars : snapshotJars(jars, this.#root)
  }

  async #serialize<T>(work: () => Promise<T>): Promise<T> {
    const prior = this.#queue
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    this.#queue = prior.then(() => current)
    await prior
    try { return await work() } finally { release() }
  }

  #randomHex(size: number): string { return Buffer.from(this.#environment.random.bytes(size)).toString('hex') }

  #pruneTickets(now: number): void {
    for (const [ticket, value] of this.#tickets) if (value.expiresAt <= now) this.#tickets.delete(ticket)
    while (this.#tickets.size >= MAX_JDBC_TICKETS) {
      const oldest = this.#tickets.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.#tickets.delete(oldest)
    }
  }

  #requireProvider(): JdbcProvider {
    if (this.#provider === undefined) {
      throw new DomainError('database/unsupported', 'The JDBC driver bundle (@dsh-data-center/driver-jdbc) is not installed; JDBC drivers cannot be configured without it.')
    }
    return this.#provider
  }

  async #javaView(settings: JavaSettings): Promise<JavaRuntimeView> {
    if (this.#provider === undefined) return { source: 'none', ok: false, problem: 'not-found' }
    return this.#provider.javaRuntime(settings).catch(() => ({ source: 'none', ok: false, problem: 'not-found' as const }))
  }

  /** What the dialog's 「测试」 button shows: the runtime the given settings resolve to, without saving them. */
  javaRuntime(req: TestJavaRuntimeRequest): Promise<JavaRuntimeView> { return this.#javaView(req.settings) }

  /** The whole view the dialog renders; families and the Java runtime come from the provider when it is installed. */
  async settings(): Promise<JdbcSettingsView> {
    const state = this.#repo.current()
    const provider = this.#provider
    const java = await this.#javaView(state.java)
    return {
      providerInstalled: provider !== undefined,
      families: this.#familiesOf(state.jdbc, provider),
      compatModes: provider?.compatModes ?? [],
      drivers: state.jdbc.map((config) => this.#viewOf(config, java)),
      java,
      javaSettings: state.java,
      jvms: provider?.jvms() ?? [],
    }
  }

  /**
   * The database types the dialog lists: the provider's built-in ones, then one per custom family
   * the saved configurations name (its first driver's template, port and class stand in for the
   * family's "add another version" form).
   */
  #familiesOf(configs: readonly JdbcDriverConfig[], provider: JdbcProvider | undefined): readonly JdbcSettingsView['families'][number][] {
    const builtIn = provider?.families ?? []
    const custom: JdbcSettingsView['families'][number][] = []
    for (const config of configs) {
      if (builtIn.some((family) => family.id === config.familyId) || custom.some((family) => family.id === config.familyId)) continue
      custom.push({
        id: config.familyId, label: config.familyLabel ?? config.familyId, builtIn: false, presetId: config.presetId,
        urlTemplate: config.urlTemplate, ...(config.defaultPort === undefined ? {} : { defaultPort: config.defaultPort }),
        driverClasses: [config.driverClass], propertyAllowlist: provider?.compatModes.find((mode) => mode.id === config.presetId)?.propertyAllowlist ?? [], propertyDefaults: {},
      })
    }
    return [...builtIn, ...custom]
  }

  #viewOf(config: JdbcDriverConfig, java: JavaRuntimeView): JdbcDriverView {
    let status: JdbcDriverView['status']
    if (!config.enabled) status = 'disabled'
    else if (this.#stale.has(config.id)) status = 'needs-confirm'
    else if (this.#catalog.hasRegisteredDriver(config.id)) status = java.ok ? 'ready' : 'java-missing'
    else status = 'unavailable'
    return { ...config, status }
  }

  /**
   * Read-only preflight: the provider reads the JAR entries and digests the bytes; the returned
   * ticket is one-time, expires after 60 seconds and is bound to the JAR digests and the driver class.
   */
  inspect(req: InspectJdbcDriverRequest, requester: OwnerRef): Promise<JdbcDriverCandidateView> {
    return this.#serialize(() => this.#inspect(req, requester))
  }

  async #inspect(req: InspectJdbcDriverRequest, requester: OwnerRef): Promise<JdbcDriverCandidateView> {
    const provider = this.#requireProvider()
    const now = this.#environment.clock.now()
    this.#pruneTickets(now)
    const jars = [...new Set((req.jars ?? []).map((path) => path.trim()).filter((path) => path !== ''))]
    if (jars.length === 0) throw new DomainError('database/bad-request', 'Name at least one JAR to inspect.')
    const inspection = await provider.inspectJars(jars, req.presetId)
    const ticket = `jdbc_${this.#randomHex(24)}`
    const candidate = inspection.candidate
    this.#tickets.set(ticket, {
      jars: inspection.jars, digest: inspection.digest, driverClass: candidate.driverClass, expiresAt: now + JDBC_TICKET_TTL_MS, owner: requester,
    })
    return {
      ticket, jars: inspection.jars, digest: inspection.digest,
      driverClass: candidate.driverClass, driverVersion: candidate.driverVersion, driverTitle: candidate.title,
      classes: candidate.classes, expiresAt: now + JDBC_TICKET_TTL_MS,
    }
  }

  /** Takes the ticket a load or save presents: it must be unconsumed, unexpired, the same owner's and name the same JARs. */
  #takeTicket(ticketId: string, requester: OwnerRef, input: JdbcDriverInput, consume: boolean): JdbcTicket {
    const ticket = typeof ticketId === 'string' ? this.#tickets.get(ticketId) : undefined
    if (ticket === undefined) {
      throw new DomainError('database/approval-required', 'This JDBC load has no unconsumed inspection ticket. Inspect the JARs again.', { ticket: ticketId })
    }
    if (consume) this.#tickets.delete(ticketId)
    if (ticket.expiresAt <= this.#environment.clock.now()) {
      throw new DomainError('database/approval-stale', 'The JAR inspection expired; inspect the JARs again.', { expiresAt: ticket.expiresAt })
    }
    if (!sameOwner(ticket.owner, requester)) {
      throw new DomainError('database/permission-denied', 'This JAR inspection ticket belongs to another owner.', { ticket: ticketId })
    }
    const presented = (input.jars ?? []).map((jar) => jar.digest).sort().join('\n')
    if (presented !== ticket.jars.map((jar) => jar.digest).sort().join('\n')) {
      throw new DomainError('database/approval-stale', 'The JARs do not match the inspection ticket; inspect them again.', { ticket: ticketId })
    }
    if (input.driverClass !== ticket.driverClass) {
      throw new DomainError('database/approval-stale', 'The driver class does not match the inspection ticket.', { ticket: ticketId })
    }
    return ticket
  }

  /** Loads the driver in a throwaway JVM after the owner's trust decision; the ticket stays valid for the save. */
  testLoad(req: SaveJdbcDriverRequest, requester: OwnerRef): Promise<{ readonly ok: true; readonly url: string }> {
    return this.#serialize(async () => {
      const provider = this.#requireProvider()
      const ticket = this.#takeTicket(req.ticket, requester, req.input, false)
      const config = configOf(req.input, await this.#snapshotsOf(ticket.jars), ticket.digest, this.#environment.clock.now())
      return provider.testLoad(config, this.#context())
    })
  }

  /**
   * Saves a driver after the owner's trust decision. The one-time ticket is consumed before any
   * await; the configuration is persisted, and the provider's contribution is registered as an
   * external pack (a re-save evicts the old pack first, so references to the `driverId` survive).
   */
  save(req: SaveJdbcDriverRequest, requester: OwnerRef): Promise<JdbcSettingsView> {
    return this.#serialize(() => this.#save(req, requester))
  }

  async #save(req: SaveJdbcDriverRequest, requester: OwnerRef): Promise<JdbcSettingsView> {
    const provider = this.#requireProvider()
    // Consume before the first await: a ticket can never be replayed, even by a failed save.
    const ticket = this.#takeTicket(req.ticket, requester, req.input, true)
    const now = this.#environment.clock.now()
    let config: JdbcDriverConfig
    try {
      config = configOf(req.input, await this.#snapshotsOf(ticket.jars), ticket.digest, now)
    } catch (error) {
      throw new DomainError('database/driver-load-failed', `The JARs could not be copied into the data directory: ${errorMessage(error)}`, { path: ticket.jars[0]?.path })
    }
    const contribution = provider.createContribution(config, this.#context())
    this.#catalog.assertManifestValid(contribution.manifest)
    if (contribution.manifest.id !== config.id) {
      throw new DomainError('database/driver-manifest-invalid', `The JDBC provider built driver "${contribution.manifest.id}" for configuration "${config.id}".`, { driverId: config.id })
    }
    if (this.#catalog.hasRegisteredDriver(config.id)) {
      await this.#catalog.unregister(config.id)
      await provider.driverRemoved?.(config.id)
    }
    const state = this.#repo.current()
    const others = state.jdbc.filter((candidate) => candidate.id !== config.id)
    await this.#repo.update((drivers) => ({ ...drivers, jdbc: [...drivers.jdbc.filter((candidate) => candidate.id !== config.id), config] }))
    try {
      await this.#catalog.registerExternal(contribution, { kind: 'jdbc', jars: config.jars, digest: ticket.digest, driverClass: config.driverClass })
    } catch (error) {
      await this.#repo.update((drivers) => ({ ...drivers, jdbc: others })).catch(() => undefined)
      throw error
    }
    this.#stale.delete(config.id)
    this.#logger.info?.(`db.jdbc.saved driver=${config.id} digest=${ticket.digest} jars=${ticket.jars.length}`)
    return this.settings()
  }

  /** Unregisters the pack (its sessions are evicted first) and forgets the configuration. */
  unload(driverId: string): Promise<JdbcSettingsView> {
    return this.#serialize(() => this.#unload(driverId))
  }

  async #unload(driverId: string): Promise<JdbcSettingsView> {
    const state = this.#repo.current()
    if (!state.jdbc.some((config) => config.id === driverId)) throw notFound('JDBC driver', driverId)
    if (this.#catalog.hasRegisteredDriver(driverId)) await this.#catalog.unregister(driverId)
    await this.#provider?.driverRemoved?.(driverId)
    this.#stale.delete(driverId)
    await this.#repo.update((drivers) => ({ ...drivers, jdbc: drivers.jdbc.filter((config) => config.id !== driverId) }))
    await this.#pruneSnapshots()
    this.#logger.info?.(`db.jdbc.unloaded driver=${driverId}`)
    return this.settings()
  }

  /** Snapshot directories that no saved driver references any more. */
  async #pruneSnapshots(): Promise<void> {
    if (this.#root === '') return
    const referenced = new Set(this.#repo.current().jdbc.flatMap((config) => config.jars.map((jar) => jar.digest)))
    await pruneJdbcSnapshots(this.#root, (digest) => referenced.has(digest)).catch((error) => { this.#logger.warn?.(`db.jdbc.snapshot-prune-failed: ${errorMessage(error)}`) })
  }

  /** The global Java settings: persisted, and running JVMs are told so they restart under the new runtime. */
  setJavaSettings(req: SetJavaSettingsRequest): Promise<JdbcSettingsView> {
    return this.#serialize(async () => {
      const settings = req.settings
      await this.#repo.update((drivers) => ({ ...drivers, java: settings }))
      await this.#provider?.javaChanged(settings).catch((error) => { this.#logger.warn?.(`db.jdbc.java-changed-failed: ${errorMessage(error)}`) })
      return this.settings()
    })
  }

  /**
   * Re-registers every saved driver after a restart. JARs are read again (never loaded): a changed
   * or missing JAR keeps its driver unregistered with `needs-confirm`; nothing starts a JVM here.
   */
  replay(): Promise<void> {
    return this.#serialize(() => this.#replay())
  }

  async #replay(): Promise<void> {
    const provider = this.#provider
    const state = this.#repo.current()
    if (state.jdbc.length === 0) return
    if (provider === undefined) {
      this.#logger.warn?.(`db.jdbc.replay.skipped drivers=${state.jdbc.length}: the JDBC driver bundle is not installed`)
      return
    }
    for (const stored of state.jdbc) {
      // Saved records carry the trusted copy; one without it (an older record, a cleaned data directory) is re-snapshotted in place.
      let config = stored
      if (!config.enabled || this.#catalog.hasRegisteredDriver(config.id)) continue
      try {
        // The trusted copy is what a JVM runs and what replay re-reads; the user's original path may
        // be replaced or deleted after the save without invalidating the trusted bytes. A missing
        // copy (an older record, or a cleaned data directory) falls back to the original path and
        // is written again below.
        const inspection = await provider.inspectJars(
          config.jars.map((jar) => (jar.snapshot !== undefined && existsSync(jar.snapshot) ? jar.snapshot : jar.path)),
          config.presetId,
        )
        if (inspection.digest !== jdbcPackDigest(config.jars) || inspection.candidate.driverClass !== config.driverClass) {
          this.#stale.add(config.id)
          this.#logger.warn?.(`db.jdbc.replay.stale driver=${config.id}`)
          continue
        }
        if (this.#root !== '' && config.jars.some((jar) => jar.snapshot === undefined || !existsSync(jar.snapshot))) {
          config = { ...config, jars: await this.#snapshotsOf(config.jars.map((jar) => ({ ...jar, snapshot: undefined }))) }
          await this.#repo.update((drivers) => ({ ...drivers, jdbc: drivers.jdbc.map((candidate) => candidate.id === config.id ? config : candidate) }))
        }
        const contribution = provider.createContribution(config, this.#context())
        this.#catalog.assertManifestValid(contribution.manifest)
        await this.#catalog.registerExternal(contribution, { kind: 'jdbc', jars: config.jars, digest: inspection.digest, driverClass: config.driverClass })
        this.#logger.info?.(`db.jdbc.replayed driver=${config.id}`)
      } catch (error) {
        this.#stale.add(config.id)
        this.#logger.warn?.(`db.jdbc.replay.failed driver=${config.id}: ${errorMessage(error)}`)
      }
    }
  }

  async close(): Promise<void> {
    this.#tickets.clear()
  }
}

function configOf(input: JdbcDriverInput, jars: readonly JdbcJarRef[], digest: string, now: number): JdbcDriverConfig {
  const id = input.id ?? `jdbc-${input.familyId}-${slug(input.driverVersion)}`
  const builtInFamily = input.familyLabel === undefined
  return {
    id, familyId: input.familyId, ...(builtInFamily ? {} : { familyLabel: input.familyLabel }), presetId: input.presetId,
    driverClass: input.driverClass, driverVersion: input.driverVersion, driverTitle: input.driverTitle,
    jars: jars.map((jar) => ({ path: jar.path, digest: jar.digest, size: jar.size, name: jar.name, ...(jar.snapshot === undefined ? {} : { snapshot: jar.snapshot }) })),
    urlTemplate: input.urlTemplate, ...(input.defaultPort === undefined ? {} : { defaultPort: input.defaultPort }),
    properties: { ...(input.properties ?? {}) }, ...(input.javaHome === undefined ? {} : { javaHome: input.javaHome }),
    jvmOptions: [...(input.jvmOptions ?? [])], enabled: true, createdAt: now,
  }
}

function slug(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return slug === '' ? 'driver' : slug
}
