/**
 * Connection CRUD, test, import/export v2, secret binding management and authoritative target
 * resolution (`TargetRequest` → `ResolvedConnection`), plus the external driver registry: importing
 * a `node-pack` DriverPack from a directory and unregistering it again.
 */
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ConnectionDraft, DriverContribution, DriverManifest, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { localized, type JsonObject, type ProductManifest } from '@dsh-data-center/driver-sdk/wire'
import { fieldVisible } from '../../shared/field-visibility.ts'
import type {
  ConnectionExportItem, ConnectionImportSkip, ConnectionRecord, ConnectionSaveInput, ConnectionTestInput, ConnectionTestResult,
  ConnectionView, ConnectionsExport, ConnectionsImportOptions, ConnectionsImportResult, CredentialIntentRecord, DriverCatalogView,
  ExternalDriverCandidateView, LoadExternalDriverRequest, OwnerRef, SecretBinding, TargetRequest, TargetScope,
} from '../../shared/types.ts'
import { DomainError, errorMessage, notFound } from '../errors.ts'
import { sameOwner } from '../ownership.ts'
import type { ConnectionRepository } from '../storage/repositories.ts'
import {
  credentialKeyFor, resolveSecrets, secretFingerprint, secretStatuses, setSecretRecord,
  stagedCredentialRecordKey, type CredentialStorePort,
} from '../storage/credentials.ts'
import type { DriverCatalog } from '../catalog.ts'
import type { ResolvedConnection } from '../runtime/lease-table.ts'
import type { RuntimeLogger } from '../runtime/environment.ts'
import type { RuntimeEnvironment } from '../runtime/environment.ts'
import type { CapabilityService } from './capabilities.ts'
import type { TerminalBarrier } from '../terminal-processor.ts'

function insideRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** A `package.json`'s entry module: `exports["."]` (import → default → require condition), then `main`, then `dshDataCenter.entry`; resolved inside the pack directory. */
function packEntryOf(pkg: unknown, root: string): string | undefined {
  if (typeof pkg !== 'object' || pkg === null) return undefined
  const record = pkg as { main?: unknown; exports?: unknown; dshDataCenter?: unknown }
  const candidates: unknown[] = []
  if (typeof record.exports === 'string') candidates.push(record.exports)
  else if (typeof record.exports === 'object' && record.exports !== null) {
    const dot = (record.exports as Record<string, unknown>)['.']
    if (typeof dot === 'string') candidates.push(dot)
    else if (typeof dot === 'object' && dot !== null) {
      const conditions = dot as Record<string, unknown>
      candidates.push(conditions.import, conditions.default, conditions.require)
    }
  }
  candidates.push(record.main)
  if (typeof record.dshDataCenter === 'object' && record.dshDataCenter !== null) candidates.push((record.dshDataCenter as { entry?: unknown }).entry)
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate === '') continue
    const target = resolve(root, candidate)
    if (!insideRoot(root, target)) continue
    return target
  }
  return undefined
}

export interface ExternalDriverPackInspection {
  /** Canonical absolute path of the source pack directory (what the catalog records as its source). */
  readonly root: string
  readonly packageJson: string
  /** Entry in the original source directory; a materialized snapshot uses the same relative path. */
  readonly entry: string
  readonly entryRelative: string
  readonly packageVersion?: string
  /** Required pure JSON manifest (`package.json#dshDataCenter.manifest`, inline or a path below the root). */
  readonly manifest: DriverManifest
  /** SHA-256 over every relative path and file byte in the source pack. */
  readonly contentDigest: string
}

export interface ExternalDriverPackSnapshot {
  readonly directory: string
  readonly entry: string
  readonly contentDigest: string
}

const EXTERNAL_DRIVER_SNAPSHOT_ROOT = join(tmpdir(), 'dsh-data-center-driver-packs')
export const EXTERNAL_DRIVER_SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000

/**
 * Removes crash leftovers that are no longer referenced by a loaded pack. Unload removes its own
 * snapshot immediately; this bounded sweep covers failed imports and processes killed mid-load.
 */
export async function pruneExternalDriverSnapshots(
  referencedDigests: Iterable<string>, now: number, maxAgeMs = EXTERNAL_DRIVER_SNAPSHOT_MAX_AGE_MS,
): Promise<string[]> {
  const referenced = new Set(referencedDigests)
  const removed: string[] = []
  let entries
  try { entries = await readdir(EXTERNAL_DRIVER_SNAPSHOT_ROOT, { withFileTypes: true }) } catch { return removed }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[0-9a-f]{64}$/.test(entry.name) || referenced.has(entry.name)) continue
    const directory = join(EXTERNAL_DRIVER_SNAPSHOT_ROOT, entry.name)
    try {
      const info = await stat(directory)
      if (now - info.mtimeMs <= maxAgeMs) continue
      await rm(directory, { recursive: true, force: true })
      removed.push(directory)
    } catch { /* another process may be replacing or removing the same disposable snapshot */ }
  }
  return removed
}

function staticManifestOf(pkg: Record<string, unknown>): { readonly value: unknown; readonly path?: string } | undefined {
  const dc = pkg.dshDataCenter
  if (typeof dc !== 'object' || dc === null) return undefined
  const record = dc as { manifest?: unknown; manifestFile?: unknown }
  if (typeof record.manifest === 'string') return { value: undefined, path: record.manifest }
  if (record.manifest !== undefined) return { value: record.manifest }
  if (typeof record.manifestFile === 'string') return { value: undefined, path: record.manifestFile }
  return undefined
}

async function hashPackDirectory(root: string): Promise<string> {
  const hash = createHash('sha256')
  const active = new Set<string>()
  const visit = async (directory: string, prefix: string): Promise<void> => {
    const real = await realpath(directory)
    if (active.has(real)) throw new Error(`symbolic link cycle in driver pack: ${prefix || '.'}`)
    active.add(real)
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const full = join(directory, entry.name)
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const info = await stat(full)
      if (info.isDirectory()) {
        hash.update(`D\0${rel}\0`)
        await visit(full, rel)
      } else if (info.isFile()) {
        hash.update(`F\0${rel}\0`)
        hash.update(await readFile(full))
        hash.update('\0')
      } else {
        throw new Error(`unsupported file type in driver pack: ${rel}`)
      }
    }
    active.delete(real)
  }
  await visit(root, '')
  return hash.digest('hex')
}

/**
 * Read-only first phase of external driver loading: canonical path, entry, pure JSON manifest and
 * content digest, without importing any pack code. It does not validate driver-specific vocabulary;
 * `DriverCatalog.assertManifestValid` does that before the caller imports a materialized snapshot.
 * The returned path may be bound to a future two-step load ticket by `ConnectionService`.
 */
export async function inspectExternalDriverPack(path: string): Promise<ExternalDriverPackInspection> {
  const fail = (message: string): DomainError => new DomainError('database/driver-load-failed', message, { path })
  if (typeof path !== 'string' || !isAbsolute(path)) throw fail('The driver pack path must be absolute.')
  const root = resolve(path)
  try {
    if (!(await stat(root)).isDirectory()) throw fail('The driver pack path is not a directory.')
  } catch (error) {
    if (error instanceof DomainError) throw error
    throw fail(`The driver pack directory cannot be read: ${errorMessage(error)}`)
  }
  const packageJson = join(root, 'package.json')
  let pkg: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(await readFile(packageJson, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('package.json must contain a JSON object')
    pkg = parsed as Record<string, unknown>
  } catch (error) {
    throw fail(`"${packageJson}" is missing or not valid JSON: ${errorMessage(error)}`)
  }
  const entry = packEntryOf(pkg, root)
  if (entry === undefined) throw fail(`"${packageJson}" names no entry module: set "main", "exports["."]" or "dshDataCenter.entry" to the module that exports "contribution".`)
  const manifestSource = staticManifestOf(pkg)
  if (manifestSource === undefined) {
    throw fail(`"${packageJson}" has no pure JSON manifest: set dshDataCenter.manifest (inline or path) or dshDataCenter.manifestFile.`)
  }
  let raw: unknown = manifestSource.value
  if (manifestSource.path !== undefined) {
    const target = resolve(root, manifestSource.path)
    if (!insideRoot(root, target)) throw fail(`The static driver manifest path escapes the pack directory: ${manifestSource.path}`)
    try { raw = JSON.parse(await readFile(target, 'utf8')) } catch (error) { throw fail(`"${target}" is missing or not valid JSON: ${errorMessage(error)}`) }
  }
  const manifest = raw as DriverManifest
  let contentDigest: string
  try { contentDigest = await hashPackDirectory(root) } catch (error) { throw fail(`The driver pack content cannot be hashed: ${errorMessage(error)}`) }
  return {
    root, packageJson, entry, entryRelative: relative(root, entry).split(sep).join('/'),
    ...(typeof pkg.version === 'string' ? { packageVersion: pkg.version } : {}),
    manifest, contentDigest,
  }
}

/**
 * Copy an inspected pack into a content-addressed directory before importing it. ESM caches by
 * module URL, so a repaired/reloaded pack with new bytes gets a new URL through its new digest;
 * a per-load query on the entry also forces fresh module evaluation after unload+reload.
 */
export async function snapshotExternalDriverPack(inspection: ExternalDriverPackInspection): Promise<ExternalDriverPackSnapshot> {
  const fail = (message: string): DomainError => new DomainError('database/driver-load-failed', message, { path: inspection.root })
  if (!/^[0-9a-f]{64}$/.test(inspection.contentDigest)) throw fail('The inspected driver pack has no valid content digest.')
  const cacheRoot = EXTERNAL_DRIVER_SNAPSHOT_ROOT
  try {
    await mkdir(cacheRoot, { recursive: true })
  } catch (error) {
    throw fail(`The driver pack snapshot directory cannot be created: ${errorMessage(error)}`)
  }
  const target = join(cacheRoot, inspection.contentDigest)
  const entryAt = (directory: string): string => {
    const entry = join(directory, ...inspection.entryRelative.split('/'))
    if (!insideRoot(directory, entry)) throw fail('The inspected driver entry escapes its snapshot directory.')
    return entry
  }
  try {
    if ((await stat(target)).isDirectory()) return { directory: target, entry: entryAt(target), contentDigest: inspection.contentDigest }
  } catch { /* not materialized yet */ }
  let work: string | undefined
  try {
    if (await hashPackDirectory(inspection.root) !== inspection.contentDigest) throw fail('The driver pack changed after it was inspected; inspect it again before loading.')
    work = await mkdtemp(join(cacheRoot, '.tmp-'))
    const copy = join(work, 'pack')
    await cp(inspection.root, copy, { recursive: true, force: false, errorOnExist: true, dereference: true })
    if (await hashPackDirectory(copy) !== inspection.contentDigest) throw fail('The driver pack changed while it was being copied; inspect it again before loading.')
    try {
      await rename(copy, target)
    } catch (error) {
      const existing = await stat(target).catch(() => undefined)
      if (existing?.isDirectory() !== true) throw error
    }
    return { directory: target, entry: entryAt(target), contentDigest: inspection.contentDigest }
  } catch (error) {
    if (error instanceof DomainError) throw error
    throw fail(`The driver pack could not be snapshotted: ${errorMessage(error)}`)
  } finally {
    if (work !== undefined) await rm(work, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * The DriverPack convention of the SDK guide: the entry module's named `contribution` export. A
 * default export (or a CommonJS pack behind `default`) that is or carries a contribution is accepted too.
 */
function contributionOf(module: unknown): DriverContribution | undefined {
  const looksLikeContribution = (value: unknown): value is DriverContribution => {
    if (typeof value !== 'object' || value === null) return false
    const candidate = value as { manifest?: unknown; load?: unknown }
    return typeof candidate.manifest === 'object' && candidate.manifest !== null && typeof candidate.load === 'function'
  }
  const candidates: unknown[] = [module]
  if (typeof module === 'object' && module !== null) candidates.push((module as { default?: unknown }).default)
  for (const candidate of candidates) {
    if (looksLikeContribution(candidate)) return candidate
    if (typeof candidate === 'object' && candidate !== null && looksLikeContribution((candidate as { contribution?: unknown }).contribution)) {
      return (candidate as { contribution: DriverContribution }).contribution
    }
  }
  return undefined
}

export function applyManifestDefaults(manifest: ProductManifest, options: JsonObject): JsonObject {
  const out: JsonObject = { ...(manifest.defaultOptions ?? {}) }
  for (const field of manifest.fields) {
    if (out[field.key] === undefined && field.default !== undefined) out[field.key] = field.default
  }
  for (const [key, value] of Object.entries(options)) if (value !== undefined) out[key] = value
  return out
}

function validateFields(manifest: ProductManifest, options: JsonObject): string[] {
  const issues: string[] = []
  for (const field of manifest.fields) {
    if (!fieldVisible(manifest, field, options)) continue
    const value = options[field.key]
    if (value === undefined || value === null) {
      if (field.required === true) issues.push(`${field.key}: required`)
      continue
    }
    switch (field.kind) {
      case 'integer': if (typeof value !== 'number' || !Number.isInteger(value)) issues.push(`${field.key}: must be an integer`); break
      case 'boolean': if (typeof value !== 'boolean') issues.push(`${field.key}: must be a boolean`); break
      case 'enum': if (typeof value !== 'string' || field.options?.some((option) => option.value === value) !== true) issues.push(`${field.key}: must be one of the declared options`); break
      case 'keyValue': if (typeof value !== 'object' || value === null || Array.isArray(value)) issues.push(`${field.key}: must be an object`); break
      default: if (typeof value !== 'string') issues.push(`${field.key}: must be a string`)
    }
    if (typeof value === 'number') {
      if (field.min !== undefined && value < field.min) issues.push(`${field.key}: must be at least ${field.min}`)
      if (field.max !== undefined && value > field.max) issues.push(`${field.key}: must be at most ${field.max}`)
    }
    if (typeof value === 'string' && field.pattern !== undefined && !new RegExp(field.pattern).test(value)) issues.push(`${field.key}: invalid format`)
  }
  return issues
}

/** Stable only inside Host: used for equality, never emitted as an identifier or fingerprint. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const object = value as Record<string, unknown>
  return `{${Object.keys(object).sort().filter((key) => object[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`
}

function sameEndpoint(
  left: Pick<ConnectionRecord, 'driverId' | 'productId' | 'options'>,
  right: Pick<ConnectionRecord, 'driverId' | 'productId' | 'options'>,
): boolean {
  return left.driverId === right.driverId
    && left.productId === right.productId
    && canonicalJson(left.options) === canonicalJson(right.options)
}

export interface ResolveOptions { readonly bindingRole?: 'primary' | 'comparison' }

export class ConnectionResolver {
  readonly #records: ConnectionRepository
  readonly #credentials: CredentialStorePort
  readonly #catalog: DriverCatalog
  readonly #environment: RuntimeEnvironment
  constructor(records: ConnectionRepository, credentials: CredentialStorePort, catalog: DriverCatalog, environment: RuntimeEnvironment) {
    this.#records = records
    this.#credentials = credentials
    this.#catalog = catalog
    this.#environment = environment
  }
  #randomHex(size: number): string { return Buffer.from(this.#environment.random.bytes(size)).toString('hex') }

  async resolve(target: TargetRequest, options: ResolveOptions = {}): Promise<ResolvedConnection> {
    const record = this.#records.get(target.connectionId)
    if (record === undefined) throw new DomainError('database/connection-not-found', `Connection "${target.connectionId}" was not found.`, { connectionId: target.connectionId })
    if (target.expectedRevision !== undefined && target.expectedRevision !== record.revision) {
      throw new DomainError('database/target-stale', 'The connection definition changed; re-bind this target.', {
        connectionId: record.id, expectedRevision: target.expectedRevision, currentRevision: record.revision,
      })
    }
    const loaded = await this.#catalog.load(record.driverId, record.productId)
    const values = await resolveSecrets(this.#credentials, record, loaded.manifest.secretSlots)
    const input: ConnectionDraft = { driverId: record.driverId, productId: record.productId, options: record.options, secrets: values.values, readOnly: record.readOnly }
    const issues = await loaded.runtime.validateConnection(input)
    if (issues.length > 0) throw new DomainError('database/invalid-connection', `Connection "${record.name}" is invalid: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`, { connectionId: record.id, issues })
    const namespace = target.namespace !== undefined ? [...target.namespace] : this.defaultNamespace(record, loaded.manifest)
    const access = record.readOnly || options.bindingRole === 'comparison' ? 'read-only' : 'read-write'
    const scope: TargetScope = {
      connectionId: record.id, connectionRevision: record.revision, driverId: record.driverId, productId: record.productId,
      driverVersion: loaded.driverVersion, namespace, access,
      ...(options.bindingRole === undefined ? {} : { bindingRole: options.bindingRole }),
    }
    return this.#definition(record, loaded.runtime, loaded.manifest, loaded.driverVersion, scope, values.values, values.fingerprint)
  }

  /** Builds a target from an unsaved connection test or an edit form draft. */
  async draft(input: ConnectionTestInput, readOnly = input.readOnly ?? false): Promise<{ readonly definition: ResolvedConnection; readonly runtime: ProductRuntime; readonly manifest: ProductManifest }> {
    const loaded = await this.#catalog.load(input.driverId, input.productId)
    const options = applyManifestDefaults(loaded.manifest, input.options)
    const issues = [...validateFields(loaded.manifest, options)]
    issues.push(...(await loaded.runtime.validateConnection({ driverId: input.driverId, productId: input.productId, options, secrets: input.secrets ?? {}, readOnly })).map((issue) => `${issue.path}: ${issue.message}`))
    if (issues.length > 0) throw new DomainError('database/invalid-connection', `The connection fields are invalid: ${issues.join('; ')}`, { issues })
    const secrets: Record<string, string> = { ...(input.secrets ?? {}) }
    if (input.id !== undefined) {
      const existing = this.#records.get(input.id)
      if (existing !== undefined && sameEndpoint(existing, input)) {
        for (const slot of loaded.manifest.secretSlots) {
          if (secrets[slot.key] !== undefined) continue
          const binding = existing.secretBindings[slot.key]
          if (binding?.kind === 'record') {
            const record = await this.#credentials.readRecord(credentialKeyFor(existing, slot.key))
            if (record?.kind === 'api-key' && typeof record.key === 'string') secrets[slot.key] = record.key
          } else if (binding?.kind === 'env') {
            const value = await this.#credentials.readReference(binding.ref)
            if (value !== undefined) secrets[slot.key] = value
          }
        }
      }
    }
    for (const slot of loaded.manifest.secretSlots) if (slot.required && (secrets[slot.key] === undefined || secrets[slot.key] === '')) {
      throw new DomainError('database/secret-missing', `Secret slot "${slot.key}" is required.`, { slot: slot.key })
    }
    const values: Record<string, string> = {}
    for (const slot of loaded.manifest.secretSlots) if (secrets[slot.key] !== undefined) values[slot.key] = secrets[slot.key]!
    const fingerprint = secretFingerprint(values)
    const namespace = this.defaultNamespace({ options }, loaded.manifest)
    const id = (input.id ?? `test${this.#randomHex(8)}`) as ConnectionRecord['id']
    const now = this.#environment.clock.now()
    const record: ConnectionRecord = {
      schemaVersion: 1, id, name: 'connection-test', driverId: input.driverId, productId: input.productId, options,
      secretBindings: {}, readOnly, color: 'neutral', revision: 0, createdAt: now, updatedAt: now,
    }
    const scope: TargetScope = { connectionId: id, connectionRevision: 0, driverId: input.driverId, productId: input.productId, driverVersion: loaded.driverVersion, namespace, access: readOnly ? 'read-only' : 'read-write' }
    return { definition: this.#definition(record, loaded.runtime, loaded.manifest, loaded.driverVersion, scope, values, fingerprint), runtime: loaded.runtime, manifest: loaded.manifest }
  }

  #definition(record: ConnectionRecord, runtime: ProductRuntime, manifest: ProductManifest, driverVersion: string, scope: TargetScope, secrets: Readonly<Record<string, string>>, fingerprint: string): ResolvedConnection {
    return {
      connectionId: record.id, connectionName: record.name, ...(record.environment === undefined ? {} : { environment: record.environment }),
      scope, options: record.options, secrets, secretFingerprint: fingerprint, manifest, driverVersion, runtime,
    }
  }

  defaultNamespace(record: { readonly options: JsonObject }, manifest: ProductManifest): string[] {
    const level = manifest.namespaces[0]
    if (level === undefined) return []
    const value = record.options[level.key]
    return typeof value === 'string' && value.length > 0 ? [value] : []
  }
}

/** How long a read-only inspection may be loaded; the ticket is also single-use. */
export const EXTERNAL_DRIVER_TICKET_TTL_MS = 60_000
export const MAX_EXTERNAL_DRIVER_TICKETS = 256

interface ExternalDriverTicket {
  readonly path: string
  readonly contentDigest: string
  readonly expiresAt: number
  readonly owner: OwnerRef
}

export class ConnectionService {
  readonly #records: ConnectionRepository
  readonly #credentials: CredentialStorePort
  readonly #catalog: DriverCatalog
  readonly #resolver: ConnectionResolver
  readonly #capabilities: CapabilityService
  readonly #logger: RuntimeLogger
  readonly #terminals: TerminalBarrier
  readonly #environment: RuntimeEnvironment
  readonly #connectionWrites = new Map<string, Promise<void>>()
  readonly #activeCredentialIntents = new Set<string>()
  /** Content digest of each external pack as loaded; host-internal until the ticket/source API carries it. */
  readonly #externalDigests = new Map<string, string>()
  /** Unconsumed inspection tickets; bounded and expired entries are removed on the next inspection. */
  readonly #externalTickets = new Map<string, ExternalDriverTicket>()
  /** Serialises snapshot materialization/removal and ticket consumption across concurrent RPCs. */
  #externalQueue: Promise<void> = Promise.resolve()

  constructor(
    records: ConnectionRepository, credentials: CredentialStorePort, catalog: DriverCatalog, resolver: ConnectionResolver,
    capabilities: CapabilityService, terminals: TerminalBarrier, environment: RuntimeEnvironment, logger: RuntimeLogger = {},
  ) {
    this.#records = records; this.#credentials = credentials; this.#catalog = catalog; this.#resolver = resolver
    this.#capabilities = capabilities; this.#terminals = terminals; this.#environment = environment; this.#logger = logger
  }

  #randomHex(size: number): string { return Buffer.from(this.#environment.random.bytes(size)).toString('hex') }

  catalogView(): DriverCatalogView { return this.#catalog.list() }
  externalDriverDigest(driverId: string): string | undefined { return this.#externalDigests.get(driverId) }

  async #serializeExternal<T>(work: () => Promise<T>): Promise<T> {
    const prior = this.#externalQueue
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    this.#externalQueue = prior.then(() => current)
    await prior
    try { return await work() } finally { release() }
  }

  async #pruneSnapshots(): Promise<void> {
    await pruneExternalDriverSnapshots(this.#externalDigests.values(), this.#environment.clock.now()).catch((error) => {
      this.#logger.warn?.(`db.driver.external.snapshot-prune-failed: ${errorMessage(error)}`)
    })
  }

  #pruneExternalTickets(now: number): void {
    for (const [ticket, value] of this.#externalTickets) if (value.expiresAt <= now) this.#externalTickets.delete(ticket)
    while (this.#externalTickets.size >= MAX_EXTERNAL_DRIVER_TICKETS) {
      const oldest = this.#externalTickets.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.#externalTickets.delete(oldest)
    }
  }

  /**
   * Read-only preflight: a pack needs a pure JSON manifest and a valid entry; no pack code runs.
   * The returned ticket is one-time, expires after 60 seconds and is bound to the canonical path
   * and SHA-256 content digest that the owner is confirming.
   */
  inspectExternalDriver(path: string, requester: OwnerRef): Promise<ExternalDriverCandidateView> {
    return this.#serializeExternal(() => this.#inspectExternalDriver(path, requester))
  }

  async #inspectExternalDriver(path: string, requester: OwnerRef): Promise<ExternalDriverCandidateView> {
    await this.#pruneSnapshots()
    const inspection = await inspectExternalDriverPack(path)
    this.#catalog.assertManifestValid(inspection.manifest)
    if (this.#catalog.hasRegisteredDriver(inspection.manifest.id)) {
      throw new DomainError('database/already-exists', `Driver "${inspection.manifest.id}" is already registered.`, { driverId: inspection.manifest.id })
    }
    const now = this.#environment.clock.now()
    this.#pruneExternalTickets(now)
    const expiresAt = now + EXTERNAL_DRIVER_TICKET_TTL_MS
    const ticket = `drv_${this.#randomHex(24)}`
    this.#externalTickets.set(ticket, { path: inspection.root, contentDigest: inspection.contentDigest, expiresAt, owner: requester })
    return {
      ticket, path: inspection.root, driverId: inspection.manifest.id, version: inspection.manifest.version,
      label: inspection.manifest.label, contentDigest: inspection.contentDigest, expiresAt,
    }
  }

  /**
   * Imports the already-inspected `node-pack` after the owner's trust decision. The one-time ticket
   * is consumed before any await and must still match the canonical path, expiry and recomputed
   * content digest. `package.json` names the entry (`exports["."]`, `main` or `dshDataCenter.entry`)
   * and MUST carry a pure JSON manifest (`dshDataCenter.manifest` inline/path or `manifestFile`)
   * which is validated before import and must match the contribution exported by the entry.
   *
   * The pack is copied to a content-addressed directory before `import()`, so repaired files and
   * unload/reload cycles do not reuse a stale Node ESM module URL. Legacy packs without a static
   * manifest are rejected at inspection; there is no fallback and no code execution without a ticket.
   */
  loadExternalDriver(request: LoadExternalDriverRequest, requester: OwnerRef): Promise<DriverCatalogView> {
    return this.#serializeExternal(() => this.#loadExternalDriver(request, requester))
  }

  async #loadExternalDriver(request: LoadExternalDriverRequest, requester: OwnerRef): Promise<DriverCatalogView> {
    await this.#pruneSnapshots()
    const ticket = typeof request?.ticket === 'string' ? this.#externalTickets.get(request.ticket) : undefined
    if (ticket === undefined) {
      throw new DomainError('database/approval-required', 'This driver load has no unconsumed inspection ticket. Inspect the pack again.', { path: request?.path })
    }
    // Consume before the first await: a ticket can never be replayed, even by a failed or mismatched load.
    this.#externalTickets.delete(request.ticket)
    const now = this.#environment.clock.now()
    if (ticket.expiresAt <= now) {
      throw new DomainError('database/approval-stale', 'The driver inspection expired; inspect the pack again.', { path: ticket.path, expiresAt: ticket.expiresAt })
    }
    if (!sameOwner(ticket.owner, requester)) {
      throw new DomainError('database/permission-denied', 'This driver inspection ticket belongs to another owner.', { path: ticket.path })
    }
    const requestedRoot = typeof request.path === 'string' && isAbsolute(request.path) ? resolve(request.path) : undefined
    if (requestedRoot !== ticket.path) {
      throw new DomainError('database/approval-stale', 'The driver load path does not match its inspection ticket.', { path: request.path })
    }
    const inspection = await inspectExternalDriverPack(ticket.path)
    if (inspection.contentDigest !== ticket.contentDigest) {
      throw new DomainError('database/approval-stale', 'The driver pack content changed after inspection; inspect it again before loading.', {
        path: ticket.path, expectedContentDigest: ticket.contentDigest, contentDigest: inspection.contentDigest,
      })
    }
    const staticManifest = inspection.manifest
    this.#catalog.assertManifestValid(staticManifest)
    if (this.#catalog.hasRegisteredDriver(staticManifest.id)) {
      throw new DomainError('database/already-exists', `Driver "${staticManifest.id}" is already registered.`, { driverId: staticManifest.id })
    }
    const fail = (message: string): DomainError => new DomainError('database/driver-load-failed', message, { path: inspection.root })
    const snapshot = await snapshotExternalDriverPack(inspection)
    const importUrl = pathToFileURL(snapshot.entry)
    // A fresh per-load query also re-runs module-level initialization after unload+reload of the
    // same bytes; the snapshot directory changes whenever the content digest changes.
    importUrl.searchParams.set('load', this.#environment.random.uuid())
    try {
      let imported: unknown
      try { imported = await import(importUrl.href) } catch (error) {
        throw fail(`The driver pack entry "${inspection.entry}" failed to load: ${errorMessage(error)}`)
      }
      const raw = contributionOf(imported)
      if (raw === undefined) throw fail(`The driver pack entry "${inspection.entry}" does not export "contribution" ({ manifest, load }).`)
      if (canonicalJson(raw.manifest) !== canonicalJson(staticManifest)) {
        throw new DomainError('database/driver-manifest-invalid', `Driver "${staticManifest.id}" did not load the manifest declared by its static JSON.`, {
          driverId: staticManifest.id, issues: [{ path: 'manifest', message: 'the runtime contribution manifest differs from the static JSON manifest' }],
        })
      }
      // The validated pure-JSON manifest is authoritative; do not register an object mutated by code.
      const contribution = { ...raw, manifest: staticManifest }
      await this.#catalog.registerExternal(contribution, { kind: 'node-pack', path: inspection.root, digest: inspection.contentDigest })
      this.#externalDigests.set(contribution.manifest.id, inspection.contentDigest)
      this.#logger.info?.(`db.driver.external.loaded driver=${contribution.manifest.id} digest=${inspection.contentDigest} path=${inspection.root}`)
      return this.#catalog.list()
    } catch (error) {
      // The content-addressed directory is unreferenced when import/registration fails.
      await rm(snapshot.directory, { recursive: true, force: true }).catch((removeError) => {
        this.#logger.warn?.(`db.driver.external.snapshot-cleanup-failed digest=${inspection.contentDigest}: ${errorMessage(removeError)}`)
      })
      throw error
    }
  }

  /**
   * Unregisters a pack that was loaded through `loadExternalDriver`. The kernel's eviction handler
   * cancels and closes every session the pack still owns before it leaves the catalog; a built-in
   * or unknown driver id is refused.
   */
  unloadExternalDriver(driverId: string): Promise<DriverCatalogView> {
    return this.#serializeExternal(() => this.#unloadExternalDriver(driverId))
  }

  async #unloadExternalDriver(driverId: string): Promise<DriverCatalogView> {
    const source = this.#catalog.sourceOf(driverId)
    // JDBC packs unload through the JDBC registry, which also forgets their configuration.
    if (source === undefined || source.kind !== 'node-pack') throw notFound('external driver pack', driverId)
    const digest = this.#externalDigests.get(driverId)
    let unregisterFailure: unknown
    try { await this.#catalog.unregister(driverId) } catch (error) { unregisterFailure = error }
    this.#externalDigests.delete(driverId)
    if (digest !== undefined && /^[0-9a-f]{64}$/.test(digest)) {
      const directory = join(EXTERNAL_DRIVER_SNAPSHOT_ROOT, digest)
      // A second driver may legitimately load the same bytes; never remove a still-referenced snapshot.
      if (![...this.#externalDigests.values()].includes(digest)) {
        await rm(directory, { recursive: true, force: true }).catch((error) => {
          this.#logger.warn?.(`db.driver.external.snapshot-cleanup-failed digest=${digest}: ${errorMessage(error)}`)
        })
      }
    }
    await this.#pruneSnapshots()
    this.#logger.info?.(`db.driver.external.unloaded driver=${driverId} digest=${digest ?? 'unknown'} path=${source.path}`)
    if (unregisterFailure !== undefined) throw unregisterFailure
    return this.#catalog.list()
  }

  async list(): Promise<ConnectionView[]> {
    const views: ConnectionView[] = []
    for (const record of this.#records.list()) views.push(await this.#view(record))
    return views
  }

  async #view(record: ConnectionRecord): Promise<ConnectionView> {
    const manifest = this.#catalog.productManifest(record.driverId, record.productId)
    const slots = manifest?.secretSlots ?? Object.keys(record.secretBindings).map((key) => ({ key, required: false }))
    const status = await secretStatuses(this.#credentials, record, slots)
    return {
      id: record.id, name: record.name, driverId: record.driverId, productId: record.productId,
      ...(manifest === undefined ? {} : { productLabel: localized(manifest.label, 'zh') }), options: record.options, secretStatus: status,
      readOnly: record.readOnly, ...(record.environment === undefined ? {} : { environment: record.environment }), color: record.color,
      revision: record.revision, createdAt: record.createdAt, updatedAt: record.updatedAt, driverInstalled: manifest !== undefined,
    }
  }

  async save(input: ConnectionSaveInput): Promise<ConnectionView> {
    return input.id === undefined
      ? await this.#save(input)
      : await this.#serialize(input.id, () => this.#save(input))
  }

  async #save(input: ConnectionSaveInput): Promise<ConnectionView> {
    const name = input.name.trim()
    if (name.length === 0) throw new DomainError('database/bad-request', 'Connection name must not be empty.')
    const existing = input.id === undefined ? undefined : this.#records.get(input.id)
    if (existing !== undefined && input.expectedRevision === undefined) {
      throw new DomainError('database/bad-request', 'Editing a connection requires expectedRevision.', { connectionId: existing.id })
    }
    if (existing !== undefined && input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
      throw new DomainError('database/revision-conflict', `Connection "${existing.id}" changed; reload it before saving.`, {
        entity: 'connection', id: existing.id, expectedRevision: input.expectedRevision, currentRevision: existing.revision,
      })
    }
    const duplicate = this.#records.list().find((record) => record.id !== existing?.id && record.name.toLowerCase() === name.toLowerCase())
    if (duplicate !== undefined) throw new DomainError('database/already-exists', `A connection named "${name}" already exists.`, { conflictId: duplicate.id })
    const manifest = this.#catalog.productManifest(input.driverId, input.productId)
    const sameUnavailable = existing !== undefined && existing.driverId === input.driverId && existing.productId === input.productId && manifest === undefined
    if (manifest === undefined && !sameUnavailable) {
      const existsElsewhere = this.#catalog.list().packs.some((pack) => pack.products.some((product) => product.manifest.id === input.productId))
      if (!existsElsewhere) throw new DomainError('database/driver-unavailable', `No installed driver provides product "${input.productId}".`, { driverId: input.driverId, productId: input.productId })
      throw new DomainError('database/product-not-found', `Driver "${input.driverId}" does not provide product "${input.productId}".`, { driverId: input.driverId, productId: input.productId })
    }
    const id = (existing?.id ?? `c${this.#randomHex(16)}`) as ConnectionRecord['id']
    const options = manifest === undefined ? input.options : applyManifestDefaults(manifest, input.options)
    const endpointChanged = existing !== undefined && !sameEndpoint(existing, { driverId: input.driverId, productId: input.productId, options })
    let secretBindings: Record<string, SecretBinding> = input.secretBindings !== undefined
      ? { ...input.secretBindings }
      : endpointChanged || existing === undefined ? {} : { ...existing.secretBindings }
    const nextCredentialKeys: Record<string, string> = {}
    const staged: { readonly slot: string; readonly key: string; readonly value: string }[] = []
    const obsoleteCredentialKeys: string[] = []
    const commitTime = this.#environment.clock.now()
    if (manifest !== undefined) {
      // 1. Validate everything before anything is written: declared slots, field values, product rules.
      //    A failed validation must never touch either the current credential or the control state.
      const declared = new Set(manifest.secretSlots.map((slot) => slot.key))
      const requireDeclared = (label: string, slots: readonly string[]): void => {
        for (const slot of slots) if (!declared.has(slot)) throw new DomainError('database/bad-request', `Unknown secret slot "${slot}" in ${label}.`)
      }
      requireDeclared('secretBindings', Object.keys(secretBindings))
      requireDeclared('secrets', Object.keys(input.secrets ?? {}))
      requireDeclared('clearSecrets', input.clearSecrets ?? [])
      if (!sameUnavailable) {
        const issues = validateFields(manifest, options)
        const loaded = await this.#catalog.load(input.driverId, input.productId)
        const runtimeIssues = await loaded.runtime.validateConnection({ driverId: input.driverId, productId: input.productId, options, secrets: input.secrets ?? {}, readOnly: input.readOnly })
        const all = [...issues, ...runtimeIssues.map((issue) => `${issue.path}: ${issue.message}`)]
        if (all.length > 0) throw new DomainError('database/invalid-connection', `The connection fields are invalid: ${all.join('; ')}`, { issues: all })
      }
      const suppliedSecrets = Object.fromEntries(Object.entries(input.secrets ?? {}).filter(([, value]) => value.length > 0))
      // 2. A record credential belongs to the endpoint that received it. Changing driver, product
      //    or options never carries it to another server. Existing referenced keys stay untouched
      //    until a replacement connection record has committed.
      for (const slot of input.clearSecrets ?? []) {
        delete secretBindings[slot]
      }
      for (const [slot, binding] of Object.entries(secretBindings)) {
        if (binding.kind !== 'record' || suppliedSecrets[slot] !== undefined) continue
        if (!endpointChanged && existing?.secretBindings[slot]?.kind === 'record') {
          nextCredentialKeys[slot] = credentialKeyFor(existing, slot)
        }
      }
      for (const [slot, value] of Object.entries(suppliedSecrets)) {
        secretBindings[slot] = { kind: 'record' }
        const key = stagedCredentialRecordKey(id, slot, this.#randomHex(8))
        nextCredentialKeys[slot] = key
        staged.push({ slot, key, value })
      }
      if (endpointChanged) {
        // A wholesale binding replacement can carry `{ kind: 'record' }` as a placeholder for a
        // slot whose value was not re-entered. The old key belongs to the old endpoint and will be
        // revoked below, so do not publish a dangling binding that points at it or at nothing.
        for (const [slot, binding] of Object.entries(secretBindings)) {
          if (binding.kind === 'record' && nextCredentialKeys[slot] === undefined) delete secretBindings[slot]
        }
      }
      const liveKeys = new Set(Object.values(nextCredentialKeys))
      for (const slot of Object.keys(existing?.secretBindings ?? {})) {
        if (existing?.secretBindings[slot]?.kind !== 'record') continue
        const oldKey = credentialKeyFor(existing, slot)
        if (!liveKeys.has(oldKey) && !obsoleteCredentialKeys.includes(oldKey)) obsoleteCredentialKeys.push(oldKey)
      }
    } else {
      // Missing driver: only envelopes may be edited. Existing options are kept unless explicitly unchanged.
      if (input.options !== undefined && JSON.stringify(input.options) !== JSON.stringify(existing?.options)) {
        throw new DomainError('database/driver-unavailable', 'The driver is not installed, so connection options cannot be changed.', { driverId: input.driverId })
      }
      if (input.secrets !== undefined || input.clearSecrets !== undefined) throw new DomainError('database/driver-unavailable', 'Secrets cannot be changed while the driver is missing.')
      for (const [slot, binding] of Object.entries(secretBindings)) {
        if (binding.kind === 'record' && existing?.secretBindings[slot]?.kind === 'record') {
          nextCredentialKeys[slot] = credentialKeyFor(existing, slot)
        }
      }
    }
    const credentialKeys = Object.keys(nextCredentialKeys).length === 0 ? undefined : nextCredentialKeys
    const record: ConnectionRecord = {
      schemaVersion: 1, id, name, driverId: input.driverId, productId: input.productId, options, secretBindings,
      ...(credentialKeys === undefined ? {} : { credentialKeys }),
      readOnly: input.readOnly, ...(input.environment === undefined || input.environment === '' ? {} : { environment: input.environment }),
      color: input.color ?? existing?.color ?? 'neutral', revision: existing === undefined ? 1 : existing.revision + 1,
      createdAt: existing?.createdAt ?? commitTime, updatedAt: commitTime,
    }
    const intent: CredentialIntentRecord | undefined = staged.length === 0 ? undefined : {
      schemaVersion: 1, id: `ci_${this.#randomHex(12)}`, connectionId: id,
      keys: staged.map((entry) => entry.key), createdAt: commitTime,
    }
    if (intent !== undefined) {
      // 3. Record the intent before the external credential store is touched. If the process dies
      //    at any later point, a new process can delete every key that never became referenced.
      await this.#records.stageCredentialIntent(intent)
      this.#activeCredentialIntents.add(intent.id)
      try {
        for (const entry of staged) await setSecretRecord(this.#credentials, entry.key, entry.value)
      } catch (error) {
        this.#activeCredentialIntents.delete(intent.id)
        await this.#cleanupCredentialIntent(intent)
        throw error
      }
    }
    try {
      // 4. Publishing this single aggregate record atomically switches all slots to their new keys
      //    and removes the intent. Old keys are deleted only by the durable post-commit outbox.
      if (existing === undefined) await this.#records.create(record, obsoleteCredentialKeys, intent?.id)
      else await this.#records.replace(existing.revision, record, obsoleteCredentialKeys, intent?.id)
    } catch (error) {
      if (intent !== undefined) await this.#cleanupCredentialIntent(intent)
      throw error
    } finally {
      if (intent !== undefined) this.#activeCredentialIntents.delete(intent.id)
    }
    await this.#terminals.drain()
    return this.#view(record)
  }

  /** Best effort rollback of keys that never became referenced; a failed delete stays in the durable intent. */
  async #cleanupCredentialIntent(intent: CredentialIntentRecord): Promise<void> {
    let clean = true
    for (const key of intent.keys) {
      try { await this.#credentials.deleteRecord(key) } catch (error) {
        clean = false
        this.#logger.warn?.(`db.secret.rollback-delete-failed: ${errorMessage(error)}`)
      }
    }
    if (!clean) return
    try { await this.#records.clearCredentialIntent(intent.id) } catch (error) {
      this.#logger.warn?.(`db.secret.intent-clear-failed: ${errorMessage(error)}`)
    }
  }

  /** Startup/sweep recovery for credential writes interrupted before their connection record committed. */
  async recoverCredentialIntents(): Promise<void> {
    for (const intent of this.#records.credentialIntents()) {
      if (!this.#activeCredentialIntents.has(intent.id)) await this.#cleanupCredentialIntent(intent)
    }
  }

  async delete(id: string, expectedRevision?: number): Promise<void> {
    await this.#serialize(id, async () => {
      await this.#delete(id, expectedRevision)
    })
  }

  async #delete(id: string, expectedRevision?: number): Promise<void> {
    const record = this.#records.get(id)
    if (record === undefined) throw new DomainError('database/connection-not-found', `Connection "${id}" was not found.`, { connectionId: id })
    if (expectedRevision !== undefined && expectedRevision !== record.revision) {
      throw new DomainError('database/revision-conflict', `Connection "${id}" changed; reload it before deleting.`, {
        entity: 'connection', id, expectedRevision, currentRevision: record.revision,
      })
    }
    const credentialKeys = [...new Set(Object.entries(record.secretBindings)
      .filter(([, binding]) => binding.kind === 'record')
      .map(([slot]) => credentialKeyFor(record, slot)))]
    await this.#records.delete(id, expectedRevision ?? record.revision, credentialKeys)
    // Eager cleanup is fail-safe; the durable outbox repeats the same idempotent GC if the
    // process exits before this loop or a credential backend transiently fails.
    for (const key of credentialKeys) await this.#credentials.deleteRecord(key).catch((error) => this.#logger.warn?.(`db.secret.delete-failed: ${errorMessage(error)}`))
    await this.#terminals.drain()
  }

  async #serialize<T>(connectionId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#connectionWrites.get(connectionId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const queued = previous.catch(() => undefined).then(() => gate)
    this.#connectionWrites.set(connectionId, queued)
    await previous.catch(() => undefined)
    try {
      return await work()
    } finally {
      release()
      if (this.#connectionWrites.get(connectionId) === queued) this.#connectionWrites.delete(connectionId)
    }
  }

  async test(input: ConnectionTestInput): Promise<ConnectionTestResult> {
    const { definition } = await this.#resolver.draft(input)
    const started = this.#environment.clock.now()
    const effective = await this.#capabilities.probe(definition)
    return { serverVersion: effective.serverVersion, effective: {
      serverVersion: effective.serverVersion, versionSupported: effective.versionSupported, facts: effective.facts,
      features: effective.features, probedAt: effective.probedAt,
    }, probeMs: this.#environment.clock.now() - started }
  }

  async resolveTarget(target: TargetRequest, options: ResolveOptions = {}): Promise<ResolvedConnection> { return this.#resolver.resolve(target, options) }

  async exportConnections(): Promise<ConnectionsExport> {
    const connections: ConnectionExportItem[] = this.#records.list().map((record) => ({
      name: record.name, driverId: record.driverId, productId: record.productId, options: record.options,
      secretSlots: Object.keys(record.secretBindings).sort(), readOnly: record.readOnly,
      ...(record.environment === undefined ? {} : { environment: record.environment }), color: record.color,
    }))
    return { format: 'dsh-data-center/connections', version: 3, exportedAt: this.#environment.clock.now(), connections }
  }

  async importConnections(file: ConnectionsExport, options: ConnectionsImportOptions = {}): Promise<ConnectionsImportResult> {
    if (file.format !== 'dsh-data-center/connections' || file.version !== 3) throw new DomainError('database/bad-request', 'Only connection export format version 3 is accepted.')
    const imported: ConnectionView[] = []
    const skipped: ConnectionImportSkip[] = []
    for (const [index, item] of file.connections.entries()) {
      const existing = this.#records.list().find((record) => record.name.toLowerCase() === item.name.toLowerCase())
      if (existing !== undefined && options.overwrite !== true) { skipped.push({ index, name: item.name, reason: 'duplicate-name' }); continue }
      let loaded: Awaited<ReturnType<DriverCatalog['load']>>
      try {
        loaded = await this.#catalog.load(item.driverId, item.productId)
      } catch (error) {
        const code = error instanceof DomainError ? error.code : 'database/internal'
        skipped.push({
          index, name: item.name, reason: code === 'database/product-not-found' ? 'product-missing' : 'driver-missing',
          ...(error instanceof DomainError ? { detail: error.message } : {}),
        })
        continue
      }
      try {
        const declaredSlots = new Set(loaded.manifest.secretSlots.map((slot) => slot.key))
        if (new Set(item.secretSlots).size !== item.secretSlots.length) throw new DomainError('database/bad-request', 'The imported credential slot list contains duplicates.')
        const unknown = item.secretSlots.find((slot) => !declaredSlots.has(slot))
        if (unknown !== undefined) throw new DomainError('database/bad-request', `Unknown secret slot "${unknown}".`)
        const incomingOptions = applyManifestDefaults(loaded.manifest, item.options)
        const sameTarget = existing !== undefined && sameEndpoint(existing, {
          driverId: item.driverId, productId: item.productId, options: incomingOptions,
        })
        // Files declare slots, never bindings. On an unchanged endpoint an already configured Host
        // record or env binding may remain attached by the Host itself; on any endpoint change all
        // old secrets are discarded and declared slots arrive unconfigured.
        const secretBindings = Object.fromEntries(item.secretSlots.map((slot): [string, SecretBinding] => [
          slot,
          sameTarget ? existing.secretBindings[slot] ?? { kind: 'record' } : { kind: 'record' },
        ]))
        const record = await this.save({
          ...(existing === undefined ? {} : { id: existing.id }),
          ...(existing === undefined ? {} : { expectedRevision: existing.revision }),
          name: item.name, driverId: item.driverId, productId: item.productId, options: item.options, readOnly: item.readOnly,
          ...(item.environment === undefined ? {} : { environment: item.environment }), color: item.color,
          secretBindings,
        })
        imported.push(record)
      } catch (error) {
        if (!(error instanceof DomainError)) throw error
        skipped.push({ index, name: item.name, reason: 'invalid', detail: error.message })
      }
    }
    return { imported, skipped }
  }

  /**
   * Connections bound to a credential that just changed (record key or explicit env ref). Revisions
   * do not change on rotation; the durable credential outbox event drains their generations.
   */
  connectionsForCredential(subject: string, reference: boolean): string[] {
    const ids: string[] = []
    for (const record of this.#records.list()) {
      for (const [slot, binding] of Object.entries(record.secretBindings)) {
        if (!reference && binding.kind === 'record' && credentialKeyFor(record, slot) === subject) { ids.push(record.id); break }
        if (reference && binding.kind === 'env' && binding.ref === subject) { ids.push(record.id); break }
      }
    }
    return ids
  }

}
