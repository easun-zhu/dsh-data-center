/**
 * JdbcRegistry: the Host side of the 驱动 dialog's JDBC groups (design: docs/JDBC驱动接入设计
 * §2–§4). It owns the persisted configurations (`controlState.drivers`), the one-time inspection
 * tickets and the registration of every saved driver as an external pack with
 * `source.kind === 'jdbc'`. Everything that needs Java — reading JAR entries, finding a runtime,
 * starting JVMs — belongs to the `driver-jdbc` bundle, which attaches itself as the `JdbcProvider`
 * through the `dataCenterJdbc` slot; core only orchestrates (rule R2: the core Host imports no
 * DriverPack). Without that bundle the view still renders, with `providerInstalled: false`.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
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
  readonly presetId: string
  readonly candidates: ReadonlyMap<string, JdbcTicketCandidate>
  readonly expiresAt: number
  readonly owner: OwnerRef
  readonly stagingDir: string
}

interface JdbcTicketCandidate {
  readonly driverClass: string
  readonly driverVersion: string
  readonly driverTitle: string
}

/** SHA-256 over the sorted JAR digests: the identity of the bytes a JDBC pack runs. */
export function jdbcPackDigest(jars: readonly { readonly digest: string }[]): string {
  return createHash('sha256').update(jars.map((jar) => jar.digest).sort().join('\n')).digest('hex')
}

async function fileSha256(path: string): Promise<{ readonly digest: string; readonly size: number }> {
  return await new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    let size = 0
    const stream = createReadStream(path)
    stream.on('data', (chunk) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk as Buffer
      size += bytes.byteLength
      hash.update(bytes)
    })
    stream.on('error', reject)
    stream.on('end', () => { resolve({ digest: hash.digest('hex'), size }) })
  })
}

async function verifiedFile(path: string, expected: Pick<JdbcJarRef, 'digest' | 'size'>): Promise<boolean> {
  try {
    if ((await stat(path)).size !== expected.size) return false
    const actual = await fileSha256(path)
    return actual.size === expected.size && actual.digest === expected.digest
  } catch {
    return false
  }
}

function safeJarName(name: string): string {
  if (name === '' || name === '.' || name === '..' || basename(name) !== name || name.includes('\0')) {
    throw new DomainError('database/driver-load-failed', `The JAR name "${name}" is not a plain file name.`)
  }
  return name
}

/**
 * Copies the inspected JARs under the data directory, content-addressed by digest. Existing files
 * are re-hashed, never trusted by size; every replacement is written to a temporary file and
 * re-hashed before the atomic rename.
 */
export async function snapshotJars(jars: readonly JdbcJarRef[], root: string): Promise<JdbcJarRef[]> {
  await mkdir(root, { recursive: true })
  const snapshotted: JdbcJarRef[] = []
  for (const [index, jar] of jars.entries()) {
    const source = jar.snapshot ?? jar.path
    const name = safeJarName(jar.name)
    const directory = join(root, jar.digest)
    const target = join(directory, name)
    await mkdir(directory, { recursive: true })
    if (!(await verifiedFile(target, jar))) {
      const temporary = join(directory, `.${index}-${randomBytes(8).toString('hex')}.tmp`)
      try {
        await copyFile(source, temporary)
        if (!(await verifiedFile(temporary, jar))) {
          throw new DomainError('database/approval-stale', 'The JAR changed after it was inspected; inspect it again.', { path: jar.path })
        }
        await rm(target, { force: true })
        await rename(temporary, target)
      } finally {
        await rm(temporary, { force: true }).catch(() => undefined)
      }
    }
    snapshotted.push({ ...jar, name, snapshot: target })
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
  /** Configurations whose trusted snapshot is missing/corrupt; never repaired from the mutable source. */
  readonly #needsRepair = new Set<string>()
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

  #storageRoot(): string {
    return this.#root === '' ? join(tmpdir(), 'dsh-data-center-jdbc') : this.#root
  }

  /**
   * Copies what the provider just inspected into a ticket-private staging directory while
   * re-hashing it. The user's original path is never read again after inspect succeeds.
   */
  async #stageJars(jars: readonly JdbcJarRef[], token: string): Promise<{ readonly jars: readonly JdbcJarRef[]; readonly stagingDir: string }> {
    const stagingDir = join(this.#storageRoot(), '.staging', token)
    await mkdir(stagingDir, { recursive: true })
    const staged: JdbcJarRef[] = []
    try {
      for (const [index, jar] of jars.entries()) {
        const directory = join(stagingDir, String(index))
        await mkdir(directory, { recursive: true })
        const name = safeJarName(jar.name)
        const temporary = join(directory, 'incoming.tmp')
        const target = join(directory, name)
        await copyFile(jar.path, temporary)
        if (!(await verifiedFile(temporary, jar))) {
          throw new DomainError('database/approval-stale', 'A JAR changed while it was being inspected; inspect it again.', { path: jar.path })
        }
        await rename(temporary, target)
        staged.push({ ...jar, name, snapshot: target })
      }
      return { jars: staged, stagingDir }
    } catch (error) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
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
    for (const [ticket, value] of this.#tickets) {
      if (value.expiresAt <= now) {
        this.#tickets.delete(ticket)
        void rm(value.stagingDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
    while (this.#tickets.size >= MAX_JDBC_TICKETS) {
      const oldest = this.#tickets.keys().next().value as string | undefined
      if (oldest === undefined) break
      const value = this.#tickets.get(oldest)
      this.#tickets.delete(oldest)
      if (value !== undefined) void rm(value.stagingDir, { recursive: true, force: true }).catch(() => undefined)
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
    this.#pruneTickets(this.#environment.clock.now())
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
    else if (this.#needsRepair.has(config.id)) status = 'needs-repair'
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
    const staged = await this.#stageJars(inspection.jars, this.#randomHex(16))
    const candidates = inspection.candidate.classes.map((driverClass, index) => ({
      id: `class_${this.#randomHex(12)}_${index}`,
      driverClass,
    }))
    const selected = candidates.find((candidate) => candidate.driverClass === inspection.candidate.driverClass) ?? candidates[0]
    if (selected === undefined) throw new DomainError('database/driver-load-failed', 'No JDBC driver class was found.')
    const byId = new Map<string, JdbcTicketCandidate>()
    for (const candidate of candidates) {
      byId.set(candidate.id, {
        driverClass: candidate.driverClass,
        driverVersion: inspection.candidate.driverVersion,
        driverTitle: candidate.driverClass === inspection.candidate.driverClass
          ? inspection.candidate.title
          : candidate.driverClass,
      })
    }
    const digest = jdbcPackDigest(staged.jars)
    this.#tickets.set(ticket, {
      jars: staged.jars, digest, presetId: req.presetId, candidates: byId,
      expiresAt: now + JDBC_TICKET_TTL_MS, owner: requester, stagingDir: staged.stagingDir,
    })
    return {
      ticket, jars: staged.jars, digest,
      driverClass: selected.driverClass, driverVersion: inspection.candidate.driverVersion, driverTitle: inspection.candidate.title,
      classes: inspection.candidate.classes, candidateId: selected.id, candidates,
      expiresAt: now + JDBC_TICKET_TTL_MS,
    }
  }

  /** Takes the ticket a load or save presents and resolves its server-issued class selector. */
  #takeTicket(
      ticketId: string, requester: OwnerRef, input: JdbcDriverInput, candidateId: string, consume: boolean): {
        readonly ticket: JdbcTicket
        readonly candidate: JdbcTicketCandidate
      } {
    const ticket = typeof ticketId === 'string' ? this.#tickets.get(ticketId) : undefined
    if (ticket === undefined) {
      throw new DomainError('database/approval-required', 'This JDBC load has no unconsumed inspection ticket. Inspect the JARs again.', { ticket: ticketId })
    }
    if (consume) this.#tickets.delete(ticketId)
    const reject = (error: DomainError): never => {
      if (consume) void rm(ticket.stagingDir, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
    if (ticket.expiresAt <= this.#environment.clock.now()) {
      return reject(new DomainError('database/approval-stale', 'The JAR inspection expired; inspect the JARs again.', { expiresAt: ticket.expiresAt }))
    }
    if (!sameOwner(ticket.owner, requester)) {
      return reject(new DomainError('database/permission-denied', 'This JAR inspection ticket belongs to another owner.', { ticket: ticketId }))
    }
    if (input.presetId !== ticket.presetId) {
      return reject(new DomainError('database/approval-stale', 'The compatibility mode changed after inspection; inspect the JARs again.', { ticket: ticketId }))
    }
    const candidate = ticket.candidates.get(candidateId)
    if (candidate === undefined) {
      return reject(new DomainError('database/approval-stale', 'The selected driver class was not offered by this inspection; inspect the JARs again.', { ticket: ticketId }))
    }
    return { ticket, candidate }
  }

  async #verifiedStaging(ticketId: string, ticket: JdbcTicket): Promise<void> {
    for (const jar of ticket.jars) {
      if (jar.snapshot === undefined || !(await verifiedFile(jar.snapshot, jar))) {
        this.#tickets.delete(ticketId)
        await rm(ticket.stagingDir, { recursive: true, force: true }).catch(() => undefined)
        throw new DomainError('database/approval-stale', 'An inspected JAR snapshot is missing or corrupt; inspect the JARs again.', { path: jar.path })
      }
    }
  }

  /** Loads the driver in a throwaway JVM after the owner's trust decision; the ticket stays valid for the save. */
  testLoad(req: SaveJdbcDriverRequest, requester: OwnerRef): Promise<{ readonly ok: true; readonly url: string }> {
    return this.#serialize(async () => {
      const provider = this.#requireProvider()
      const { ticket, candidate } = this.#takeTicket(req.ticket, requester, req.input, req.candidateId, false)
      await this.#verifiedStaging(req.ticket, ticket)
      const config = configOf(
        req.input, candidate, ticket.jars, this.#environment.clock.now(),
        req.input.id ?? `jdbc-test-${this.#randomHex(8)}`, req.input.familyId ?? `family-test-${this.#randomHex(8)}`, req.input.familyLabel,
      )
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
    const { ticket, candidate } = this.#takeTicket(req.ticket, requester, req.input, req.candidateId, true)
    const failed = (error: DomainError): never => {
      void rm(ticket.stagingDir, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
    const now = this.#environment.clock.now()
    const existingFamily = req.input.familyId === undefined
      ? undefined
      : this.#repo.current().jdbc.find((config) => config.familyId === req.input.familyId)?.familyLabel
    let familyId = req.input.familyId
    let familyLabel = req.input.familyLabel
    if (familyId === undefined) {
      if (familyLabel === undefined || (typeof familyLabel === 'string' && familyLabel.trim() === '') || (typeof familyLabel === 'object' && Object.values(familyLabel).every((value) => value.trim() === ''))) {
        return failed(new DomainError('database/bad-request', 'A new custom database needs a display name.'))
      }
      familyId = `family-${this.#randomHex(12)}`
    } else {
      const providerFamilies = this.#repo.current().jdbc.some((config) => config.familyId === familyId)
      if (!providerFamilies && !this.#requireProvider().families.some((family) => family.id === familyId)) {
        return failed(new DomainError('database/bad-request', `Unknown database family "${familyId}".`))
      }
      familyLabel = existingFamily ?? familyLabel
    }
    const id = req.input.id ?? `jdbc-${this.#randomHex(16)}`
    if (req.input.id !== undefined) {
      const existing = this.#repo.current().jdbc.find((config) => config.id === req.input.id)
      if (existing === undefined) return failed(new DomainError('database/not-found', `Unknown JDBC driver "${req.input.id}".`))
      if (existing.familyId !== req.input.familyId) return failed(new DomainError('database/bad-request', 'A driver cannot move to another database family while being edited.'))
    }
    let config: JdbcDriverConfig
    try {
      await this.#verifiedStaging(req.ticket, ticket)
      const jars = await snapshotJars(ticket.jars, this.#storageRoot())
      config = configOf(req.input, candidate, jars, now, id, familyId, familyLabel)
    } catch (error) {
      if (error instanceof DomainError) throw error
      throw new DomainError('database/driver-load-failed', `The JARs could not be copied into the data directory: ${errorMessage(error)}`, { path: ticket.jars[0]?.path })
    } finally {
      await rm(ticket.stagingDir, { recursive: true, force: true }).catch(() => undefined)
    }
    const contribution = provider.createContribution(config, this.#context())
    this.#catalog.assertManifestValid(contribution.manifest)
    if (contribution.manifest.id !== config.id) {
      throw new DomainError('database/driver-manifest-invalid', `The JDBC provider built driver "${contribution.manifest.id}" for configuration "${config.id}".`, { driverId: config.id })
    }
    const state = this.#repo.current()
    const previous = state.jdbc
    const replacing = this.#catalog.hasRegisteredDriver(config.id)
    // Persist first so a crash after the catalog switch replays the new trusted definition. The
    // replacement itself is atomic in the catalog: old stays registered when validation/eviction fails.
    await this.#repo.update((drivers) => ({ ...drivers, jdbc: [...drivers.jdbc.filter((candidate) => candidate.id !== config.id), config] }))
    const source = { kind: 'jdbc' as const, jars: config.jars, digest: ticket.digest, driverClass: config.driverClass }
    try {
      if (replacing) await this.#catalog.replaceExternal(contribution, source)
      else await this.#catalog.registerExternal(contribution, source)
    } catch (error) {
      await this.#repo.update((drivers) => ({ ...drivers, jdbc: previous })).catch(() => undefined)
      throw error
    }
    if (replacing) {
      await provider.driverRemoved?.(config.id).catch((error: unknown) => {
        this.#logger.warn?.(`db.jdbc.replace-forget-failed driver=${config.id}: ${errorMessage(error)}`)
      })
    }
    this.#stale.delete(config.id)
    this.#needsRepair.delete(config.id)
    this.#logger.info?.(`db.jdbc.saved driver=${config.id} digest=${ticket.digest} jars=${ticket.jars.length}`)
    return this.settings()
  }

  /** Unregisters the pack (its sessions are evicted first) and forgets the configuration. */
  unload(driverId: string): Promise<JdbcSettingsView> {
    return this.#serialize(() => this.#unload(driverId))
  }

  async #unload(driverId: string): Promise<JdbcSettingsView> {
    const state = this.#repo.current()
    const existing = state.jdbc.find((config) => config.id === driverId)
    if (existing === undefined) throw notFound('JDBC driver', driverId)
    const provider = this.#provider
    const contribution = provider !== undefined && this.#catalog.hasRegisteredDriver(driverId)
      ? provider.createContribution(existing, this.#context())
      : undefined
    const registered = this.#catalog.hasRegisteredDriver(driverId)
    if (registered) await this.#catalog.unregister(driverId)
    try {
      await this.#repo.update((drivers) => ({ ...drivers, jdbc: drivers.jdbc.filter((config) => config.id !== driverId) }))
    } catch (error) {
      // Persistence failed after eviction/unregistration: restore the derived catalog from the
      // still-persisted configuration before surfacing the storage failure.
      if (registered && contribution !== undefined) {
        await this.#catalog.registerExternal(contribution, {
          kind: 'jdbc', jars: existing.jars, digest: jdbcPackDigest(existing.jars), driverClass: existing.driverClass,
        }).catch(() => undefined)
      }
      throw error
    }
    await provider?.driverRemoved?.(driverId).catch((error) => {
      this.#logger.warn?.(`db.jdbc.unload-forget-failed driver=${driverId}: ${errorMessage(error)}`)
    })
    this.#stale.delete(driverId)
    this.#needsRepair.delete(driverId)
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
      // Invalidate every JVM on the old runtime first. If teardown cannot be completed, the new
      // settings are not persisted and a later connect cannot silently reuse an old group.
      if (this.#provider !== undefined) await this.#provider.javaChanged(settings)
      await this.#repo.update((drivers) => ({ ...drivers, java: settings }))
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
      if (!stored.enabled || this.#catalog.hasRegisteredDriver(stored.id)) continue
      let snapshotValid = true
      for (const jar of stored.jars) {
        if (jar.snapshot === undefined || !(await verifiedFile(jar.snapshot, jar))) {
          snapshotValid = false
          break
        }
      }
      if (!snapshotValid) {
        this.#needsRepair.add(stored.id)
        this.#stale.delete(stored.id)
        this.#logger.warn?.(`db.jdbc.replay.repair-required driver=${stored.id}`)
        continue
      }
      try {
        // Only the persisted trusted snapshot is ever reopened; the mutable user path is never consulted.
        const inspection = await provider.inspectJars(stored.jars.map((jar) => jar.snapshot!), stored.presetId)
        if (inspection.digest !== jdbcPackDigest(stored.jars) || inspection.candidate.driverClass !== stored.driverClass) {
          this.#stale.add(stored.id)
          this.#logger.warn?.(`db.jdbc.replay.stale driver=${stored.id}`)
          continue
        }
        this.#needsRepair.delete(stored.id)
        const contribution = provider.createContribution(stored, this.#context())
        this.#catalog.assertManifestValid(contribution.manifest)
        await this.#catalog.registerExternal(contribution, { kind: 'jdbc', jars: stored.jars, digest: inspection.digest, driverClass: stored.driverClass })
        this.#logger.info?.(`db.jdbc.replayed driver=${stored.id}`)
      } catch (error) {
        this.#stale.add(stored.id)
        this.#logger.warn?.(`db.jdbc.replay.failed driver=${stored.id}: ${errorMessage(error)}`)
      }
    }
  }

  async close(): Promise<void> {
    const tickets = [...this.#tickets.values()]
    this.#tickets.clear()
    await Promise.all(tickets.map((ticket) => rm(ticket.stagingDir, { recursive: true, force: true }).catch(() => undefined)))
  }
}

function configOf(
    input: JdbcDriverInput, candidate: JdbcTicketCandidate, jars: readonly JdbcJarRef[], now: number,
    id: string, familyId: string, familyLabel: JdbcDriverConfig['familyLabel']): JdbcDriverConfig {
  const builtInFamily = familyLabel === undefined
  return {
    id, familyId, ...(builtInFamily ? {} : { familyLabel }), presetId: input.presetId,
    driverClass: candidate.driverClass, driverVersion: candidate.driverVersion, driverTitle: candidate.driverTitle,
    jars: jars.map((jar) => {
      if (jar.snapshot === undefined) throw new DomainError('database/approval-stale', 'A JAR has no trusted snapshot.')
      return { path: jar.path, digest: jar.digest, size: jar.size, name: jar.name, snapshot: jar.snapshot }
    }),
    urlTemplate: input.urlTemplate, ...(input.defaultPort === undefined ? {} : { defaultPort: input.defaultPort }),
    properties: { ...(input.properties ?? {}) }, ...(input.javaHome === undefined ? {} : { javaHome: input.javaHome }),
    jvmOptions: [...(input.jvmOptions ?? [])], enabled: true, createdAt: now,
  }
}
