/**
 * Connection CRUD, test, import/export v2, secret binding management and authoritative target
 * resolution (`TargetRequest` → `ResolvedConnection`).
 */
import { createHmac, randomBytes } from 'node:crypto'
import type { ConnectionDraft, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { localized, type FieldSpec, type JsonObject, type JsonValue, type ProductManifest } from '@dsh-data-center/driver-sdk/wire'
import type {
  ConnectionExportItem, ConnectionImportSkip, ConnectionRecord, ConnectionSaveInput, ConnectionTestInput, ConnectionTestResult,
  ConnectionView, ConnectionsExport, ConnectionsImportOptions, ConnectionsImportResult, DriverCatalogView, EffectiveCapabilities, OwnerRef, TargetRequest, TargetScope,
} from '../../shared/types.ts'
import { DomainError, errorMessage } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { ConnectionRepository } from '../storage/repositories.ts'
import {
  deleteSecretRecord, resolveSecrets, secretStatuses, setSecretRecord, type CredentialStorePort,
} from '../storage/credentials.ts'
import type { DriverCatalog } from '../catalog.ts'
import type { ConnectionManager, ResolvedConnection, RuntimeLogger } from '../runtime/connection-manager.ts'
import type { CapabilityService } from './capabilities.ts'

export function applyManifestDefaults(manifest: ProductManifest, options: JsonObject): JsonObject {
  const out: JsonObject = { ...(manifest.defaultOptions ?? {}) }
  for (const field of manifest.fields) {
    if (out[field.key] === undefined && field.default !== undefined) out[field.key] = field.default
  }
  for (const [key, value] of Object.entries(options)) if (value !== undefined) out[key] = value
  return out
}

function validateFields(fields: readonly FieldSpec[], options: JsonObject): string[] {
  const issues: string[] = []
  for (const field of fields) {
    if (field.visibleWhen !== undefined && options[field.visibleWhen.field] !== field.visibleWhen.equals) continue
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

export interface ResolveOptions { readonly bindingRole?: 'primary' | 'comparison' }

export class ConnectionResolver {
  readonly #records: ConnectionRepository
  readonly #credentials: CredentialStorePort
  readonly #catalog: DriverCatalog
  constructor(records: ConnectionRepository, credentials: CredentialStorePort, catalog: DriverCatalog) {
    this.#records = records
    this.#credentials = credentials
    this.#catalog = catalog
  }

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
    const issues = [...validateFields(loaded.manifest.fields, options)]
    issues.push(...(await loaded.runtime.validateConnection({ driverId: input.driverId, productId: input.productId, options, secrets: input.secrets ?? {}, readOnly })).map((issue) => `${issue.path}: ${issue.message}`))
    if (issues.length > 0) throw new DomainError('database/invalid-connection', `The connection fields are invalid: ${issues.join('; ')}`, { issues })
    const secrets: Record<string, string> = { ...(input.secrets ?? {}) }
    if (input.id !== undefined) {
      const existing = this.#records.get(input.id)
      if (existing !== undefined && existing.driverId === input.driverId && existing.productId === input.productId) {
        for (const slot of loaded.manifest.secretSlots) {
          if (secrets[slot.key] !== undefined) continue
          const binding = existing.secretBindings[slot.key]
          if (binding?.kind === 'record') {
            const record = await this.#credentials.readRecord(credentialKey(input.id, slot.key))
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
    const fingerprint = hashSecrets(values)
    const namespace = this.defaultNamespace({ options }, loaded.manifest)
    const id = (input.id ?? `test${randomBytes(8).toString('hex')}`) as ConnectionRecord['id']
    const now = Date.now()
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

// Imported late to keep the resolver's public surface compact; credential keys never derive from a name.
import { credentialRecordKey as credentialKey } from '../storage/credentials.ts'

/**
 * Fingerprint of the resolved secrets for generation identity. Keyed with a salt that lives only in
 * this process: the fingerprint reaches the client inside generationId, and an unkeyed hash of a
 * low-entropy password would let anyone who sees it verify guesses offline. Nothing persists the
 * fingerprint, so a fresh salt per process costs nothing.
 */
const FINGERPRINT_SALT = randomBytes(32)
export function hashSecrets(values: Readonly<Record<string, string>>): string {
  const mac = createHmac('sha256', FINGERPRINT_SALT)
  for (const key of Object.keys(values).sort()) mac.update(key).update('\0').update(values[key]!).update('\0')
  return mac.digest('hex')
}

export interface ConnectionChangedHook { (connectionId: string): Promise<void> }

export class ConnectionService {
  readonly #records: ConnectionRepository
  readonly #credentials: CredentialStorePort
  readonly #catalog: DriverCatalog
  readonly #resolver: ConnectionResolver
  readonly #connections: ConnectionManager
  readonly #capabilities: CapabilityService
  readonly #config: () => RuntimeConfig
  readonly #logger: RuntimeLogger
  onChanged?: ConnectionChangedHook

  constructor(records: ConnectionRepository, credentials: CredentialStorePort, catalog: DriverCatalog, resolver: ConnectionResolver, connections: ConnectionManager, capabilities: CapabilityService, config: () => RuntimeConfig, logger: RuntimeLogger = {}) {
    this.#records = records; this.#credentials = credentials; this.#catalog = catalog; this.#resolver = resolver
    this.#connections = connections; this.#capabilities = capabilities; this.#config = config; this.#logger = logger
  }

  catalogView(): DriverCatalogView { return this.#catalog.list() }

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
    const name = input.name.trim()
    if (name.length === 0) throw new DomainError('database/bad-request', 'Connection name must not be empty.')
    const existing = input.id === undefined ? undefined : this.#records.get(input.id)
    const duplicate = this.#records.list().find((record) => record.id !== existing?.id && record.name.toLowerCase() === name.toLowerCase())
    if (duplicate !== undefined) throw new DomainError('database/already-exists', `A connection named "${name}" already exists.`, { conflictId: duplicate.id })
    const manifest = this.#catalog.productManifest(input.driverId, input.productId)
    const sameUnavailable = existing !== undefined && existing.driverId === input.driverId && existing.productId === input.productId && manifest === undefined
    if (manifest === undefined && !sameUnavailable) {
      const existsElsewhere = this.#catalog.list().packs.some((pack) => pack.products.some((product) => product.manifest.id === input.productId))
      if (!existsElsewhere) throw new DomainError('database/driver-unavailable', `No installed driver provides product "${input.productId}".`, { driverId: input.driverId, productId: input.productId })
      throw new DomainError('database/product-not-found', `Driver "${input.driverId}" does not provide product "${input.productId}".`, { driverId: input.driverId, productId: input.productId })
    }
    const id = (existing?.id ?? `c${randomBytes(16).toString('hex')}`) as ConnectionRecord['id']
    const options = manifest === undefined ? input.options : applyManifestDefaults(manifest, input.options)
    let secretBindings: Record<string, import('../../shared/types.ts').SecretBinding> = { ...(existing?.secretBindings ?? {}) }
    if (input.secretBindings !== undefined) secretBindings = { ...input.secretBindings }
    if (manifest !== undefined) {
      // 1. Validate everything before anything is written: declared slots, field values, product rules.
      //    A failed save must never leave an orphaned credential record behind.
      const declared = new Set(manifest.secretSlots.map((slot) => slot.key))
      const requireDeclared = (label: string, slots: readonly string[]): void => {
        for (const slot of slots) if (!declared.has(slot)) throw new DomainError('database/bad-request', `Unknown secret slot "${slot}" in ${label}.`)
      }
      requireDeclared('secretBindings', Object.keys(secretBindings))
      requireDeclared('secrets', Object.keys(input.secrets ?? {}))
      requireDeclared('clearSecrets', input.clearSecrets ?? [])
      if (!sameUnavailable) {
        const issues = validateFields(manifest.fields, options)
        const loaded = await this.#catalog.load(input.driverId, input.productId)
        const runtimeIssues = await loaded.runtime.validateConnection({ driverId: input.driverId, productId: input.productId, options, secrets: input.secrets ?? {}, readOnly: input.readOnly })
        const all = [...issues, ...runtimeIssues.map((issue) => `${issue.path}: ${issue.message}`)]
        if (all.length > 0) throw new DomainError('database/invalid-connection', `The connection fields are invalid: ${all.join('; ')}`, { issues: all })
      }
      // 2. Only after validation: new secret values first, then removals, then the record.
      for (const [slot, value] of Object.entries(input.secrets ?? {})) {
        if (value.length === 0) continue
        await setSecretRecord(this.#credentials, id, slot, value)
        secretBindings[slot] = { kind: 'record' }
      }
      for (const slot of input.clearSecrets ?? []) {
        await deleteSecretRecord(this.#credentials, id, slot)
        delete secretBindings[slot]
      }
    } else {
      // Missing driver: only envelopes may be edited. Existing options are kept unless explicitly unchanged.
      if (input.options !== undefined && JSON.stringify(input.options) !== JSON.stringify(existing?.options)) {
        throw new DomainError('database/driver-unavailable', 'The driver is not installed, so connection options cannot be changed.', { driverId: input.driverId })
      }
      if (input.secrets !== undefined || input.clearSecrets !== undefined) throw new DomainError('database/driver-unavailable', 'Secrets cannot be changed while the driver is missing.')
    }
    const now = Date.now()
    const record: ConnectionRecord = {
      schemaVersion: 1, id, name, driverId: input.driverId, productId: input.productId, options, secretBindings,
      readOnly: input.readOnly, ...(input.environment === undefined || input.environment === '' ? {} : { environment: input.environment }),
      color: input.color ?? existing?.color ?? 'neutral', revision: existing === undefined ? 1 : existing.revision + 1,
      createdAt: existing?.createdAt ?? now, updatedAt: now,
    }
    await this.#records.put(record)
    await this.onChanged?.(id)
    return this.#view(record)
  }

  async delete(id: string): Promise<void> {
    const record = this.#records.get(id)
    if (record === undefined) throw new DomainError('database/connection-not-found', `Connection "${id}" was not found.`, { connectionId: id })
    await this.onChanged?.(id)
    await this.#records.delete(id)
    for (const [slot, binding] of Object.entries(record.secretBindings)) {
      if (binding.kind === 'record') await deleteSecretRecord(this.#credentials, id, slot).catch((error) => this.#logger.warn?.(`db.secret.delete-failed: ${errorMessage(error)}`))
    }
  }

  async test(input: ConnectionTestInput): Promise<ConnectionTestResult> {
    const { definition } = await this.#resolver.draft(input)
    const started = Date.now()
    const effective = await this.#capabilities.probe(definition)
    return { serverVersion: effective.serverVersion, effective: {
      serverVersion: effective.serverVersion, versionSupported: effective.versionSupported, facts: effective.facts,
      features: effective.features, probedAt: effective.probedAt,
    }, probeMs: Date.now() - started }
  }

  async resolveTarget(target: TargetRequest, options: ResolveOptions = {}): Promise<ResolvedConnection> { return this.#resolver.resolve(target, options) }

  async exportConnections(): Promise<ConnectionsExport> {
    const connections: ConnectionExportItem[] = this.#records.list().map((record) => ({
      name: record.name, driverId: record.driverId, productId: record.productId, options: record.options,
      secretBindings: record.secretBindings, readOnly: record.readOnly,
      ...(record.environment === undefined ? {} : { environment: record.environment }), color: record.color,
    }))
    return { format: 'dsh-data-center/connections', version: 2, exportedAt: Date.now(), connections }
  }

  async importConnections(file: ConnectionsExport, options: ConnectionsImportOptions = {}): Promise<ConnectionsImportResult> {
    if (file.format !== 'dsh-data-center/connections' || file.version !== 2) throw new DomainError('database/bad-request', 'Only connection export format version 2 is accepted.')
    const imported: ConnectionView[] = []
    const skipped: ConnectionImportSkip[] = []
    for (const [index, item] of file.connections.entries()) {
      const existing = this.#records.list().find((record) => record.name.toLowerCase() === item.name.toLowerCase())
      if (existing !== undefined && options.overwrite !== true) { skipped.push({ index, name: item.name, reason: 'duplicate-name' }); continue }
      let declaredSlots: ReadonlySet<string>
      try {
        declaredSlots = new Set((await this.#catalog.load(item.driverId, item.productId)).manifest.secretSlots.map((slot) => slot.key))
      } catch (error) {
        const code = error instanceof DomainError ? error.code : 'database/internal'
        skipped.push({
          index, name: item.name, reason: code === 'database/product-not-found' ? 'product-missing' : 'driver-missing',
          ...(error instanceof DomainError ? { detail: error.message } : {}),
        })
        continue
      }
      // An import file is not the user naming an environment variable: only record bindings travel, and
      // they arrive unconfigured. A file claiming `env` refs would otherwise send a host variable to
      // whatever server the file points at the moment the user tests the connection.
      // Overwrite used to replace the whole binding table with the incoming record bindings, erasing
      // existing env bindings and any record bindings the file omitted. Keep the existing bindings the
      // target manifest still declares, then apply the incoming record bindings on top. Bindings for
      // slots the target product does not declare are dropped so a product switch passes save's check.
      const inherited = Object.entries(existing?.secretBindings ?? {}).filter(([slot]) => declaredSlots.has(slot))
      const incoming = Object.entries(item.secretBindings).filter(([, binding]) => binding.kind === 'record')
      const secretBindings = Object.fromEntries([...inherited, ...incoming])
      try {
        // Overwrite keeps the record id, so its credential records (keyed by id + slot) survive the new definition.
        const record = await this.save({
          ...(existing === undefined ? {} : { id: existing.id }),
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
   * do not change on rotation; the kernel drains their generations through onChanged's invalidation.
   */
  connectionsForCredential(subject: string, reference: boolean): string[] {
    const ids: string[] = []
    for (const record of this.#records.list()) {
      for (const [slot, binding] of Object.entries(record.secretBindings)) {
        if (!reference && binding.kind === 'record' && credentialKey(record.id, slot) === subject) { ids.push(record.id); break }
        if (reference && binding.kind === 'env' && binding.ref === subject) { ids.push(record.id); break }
      }
    }
    return ids
  }

  async acquireProbe(definition: ResolvedConnection, owner: OwnerRef, signal?: AbortSignal) {
    const lease = await this.#connections.acquire(definition, 'probe', owner, signal)
    return lease
  }
}
