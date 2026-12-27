/**
 * DriverCatalog: the only place DriverPacks register. Packs are loaded lazily by product; an
 * unregister immediately removes a pack from new acquisitions, then waits for the runtime's
 * eviction handler to cancel and close already-open generations before dropping it for real.
 * Packs the Host mounts itself and packs imported from a `node-pack` directory (`registerExternal`)
 * live in the same table; only the latter carry a `source` in the catalog view.
 */
import {
  validateManifest, type DriverContribution, type DriverRegistrar, type FeatureRegistry, type ProductRuntime,
  type DriverManifest, type ManifestIssue, type ProductManifest,
} from '@dsh-data-center/driver-sdk/runtime'
import type { DriverCatalogView, DriverPackSource, DriverPackView } from '../shared/types.ts'
import { DomainError } from './errors.ts'

interface CatalogEntry {
  readonly contribution: DriverContribution
  readonly manifest: DriverManifest
  /** Where the pack was imported from; undefined for the packs the Host mounts itself. */
  readonly source: DriverPackSource | undefined
  readonly runtimes: Map<string, Promise<ProductRuntime>>
  state: 'available' | 'draining'
}

export interface LoadedProduct {
  readonly driverId: string
  readonly driverVersion: string
  readonly manifest: ProductManifest
  readonly runtime: ProductRuntime
  readonly entry: CatalogEntry
}

function isProductRuntime(value: unknown): value is ProductRuntime {
  if (value === null || typeof value !== 'object') return false
  const runtime = value as Partial<ProductRuntime>
  return typeof runtime.validateConnection === 'function' && typeof runtime.connect === 'function'
    && typeof runtime.classifyError === 'function'
    && typeof runtime.valueCodec?.decode === 'function'
    && typeof runtime.valueCodec?.encode === 'function'
}

const DIGEST = /^[0-9a-f]{64}$/

/** A source is what the registries hand over after the owner trusted the bytes; a malformed one is a bug, refused here. */
export function validateExternalSource(source: DriverPackSource): DriverPackSource {
  if (source === null || typeof source !== 'object') throw badSource()
  if (source.kind === 'node-pack') {
    if (typeof source.path !== 'string' || source.path === '' || typeof source.digest !== 'string' || !DIGEST.test(source.digest)) throw badSource()
    return { kind: 'node-pack', path: source.path, digest: source.digest }
  }
  if (source.kind === 'jdbc') {
    if (!Array.isArray(source.jars) || source.jars.length === 0 || typeof source.digest !== 'string' || !DIGEST.test(source.digest)
      || typeof source.driverClass !== 'string' || source.driverClass === ''
      || source.jars.some((jar) => jar === null || typeof jar !== 'object' || typeof jar.path !== 'string' || typeof jar.digest !== 'string' || !DIGEST.test(jar.digest))) throw badSource()
    return { kind: 'jdbc', jars: source.jars.map((jar) => ({ path: jar.path, digest: jar.digest, size: jar.size, name: jar.name, ...(jar.snapshot === undefined ? {} : { snapshot: jar.snapshot }) })), digest: source.digest, driverClass: source.driverClass }
  }
  throw badSource()
}

function badSource(): DomainError {
  return new DomainError('database/bad-request', 'An external driver pack needs a source of kind "node-pack" (directory path and SHA-256 digest) or "jdbc" (JAR references, digest and driver class).')
}

export class DriverCatalog implements DriverRegistrar {
  readonly #entries = new Map<string, CatalogEntry>()
  readonly #evictors = new Set<(driverId: string) => Promise<void>>()
  readonly #features: FeatureRegistry
  #closed = false

  constructor(features: FeatureRegistry) { this.#features = features }

  onEvict(handler: (driverId: string) => Promise<void>): () => void {
    this.#evictors.add(handler)
    return () => { this.#evictors.delete(handler) }
  }

  async register(contribution: DriverContribution): Promise<() => Promise<void>> {
    return this.#register(contribution, undefined)
  }

  /**
   * Registers a pack the Host imported from a `node-pack` directory or built from trusted JDBC
   * JARs. Validation is exactly that of `register`; additionally the `source` is recorded so
   * `list()` and the diagnostics view can show where a driver came from. The pack's module-level
   * code (node-pack) or driver classes (JDBC) have already run when its contribution arrives here
   * — whether to trust it is the owner's decision (made by the Client before the load), never
   * something this registry can check.
   */
  async registerExternal(contribution: DriverContribution, source: DriverPackSource): Promise<() => Promise<void>> {
    return this.#register(contribution, validateExternalSource(source))
  }

  /**
   * Atomically switches an externally registered pack to a fully validated replacement. The old
   * entry stays registered until every evictor has succeeded; on failure it is restored instead
   * of leaving a gap between unregister and register.
   */
  async replaceExternal(contribution: DriverContribution, source: DriverPackSource): Promise<() => Promise<void>> {
    const validated = validateExternalSource(source)
    const next = this.#prepareEntry(contribution, validated)
    const old = this.#entries.get(next.manifest.id)
    if (old === undefined) return this.#registerPrepared(next)
    if (old.source?.kind !== 'jdbc') {
      throw new DomainError('database/already-exists', `Driver "${next.manifest.id}" is a built-in pack and cannot be replaced.`, { driverId: next.manifest.id })
    }
    if (old.state === 'draining') {
      throw new DomainError('database/driver-unavailable', `Driver "${next.manifest.id}" is already being replaced.`, { driverId: next.manifest.id })
    }
    old.state = 'draining'
    const failures: unknown[] = []
    for (const evict of [...this.#evictors]) {
      try { await evict(next.manifest.id) } catch (error) { failures.push(error) }
    }
    if (failures.length > 0) {
      old.state = 'available'
      throw failures[0]
    }
    await Promise.allSettled([...old.runtimes.values()])
    old.runtimes.clear()
    this.#entries.set(next.manifest.id, next)
    return () => this.unregister(next.manifest.id)
  }

  /** Where a pack was loaded from; undefined for the Host's own packs and for unknown ids. */
  sourceOf(driverId: string): DriverPackSource | undefined { return this.#entries.get(driverId)?.source }
  /** Whether the id is registered or still draining; preflight callers must not import a duplicate's code. */
  hasRegisteredDriver(driverId: string): boolean { return this.#entries.has(driverId) }

  /**
   * The same static manifest checks used by registration, without importing or executing any pack
   * code. A two-step loader can call this on a pure JSON manifest before it issues a load ticket.
   */
  registrationIssues(manifest: DriverManifest): ManifestIssue[] {
    const issues = validateManifest(manifest, this.#features.ids(), { requiredFeatureIds: this.#features.requiredIds() })
    const products = Array.isArray(manifest?.products) ? manifest.products : []
    for (const product of products) {
      for (const problem of this.#features.validateDeclaration(product)) issues.push({ path: `products.${product.id}.features`, message: problem })
    }
    for (const required of this.#features.requiredIds()) {
      for (const product of products) if (product.features[required]?.available !== true) issues.push({ path: `products.${product.id}.features.${required}`, message: `Required feature "${required}" must be declared available.` })
    }
    return issues
  }

  /** Fail before a pack module is evaluated when its static JSON manifest is incompatible. */
  assertManifestValid(manifest: DriverManifest): void {
    if (manifest?.apiVersion !== 3) {
      throw new DomainError('database/driver-api-incompatible', `Driver "${manifest?.id ?? '<unknown>'}" uses unsupported API version ${String(manifest?.apiVersion)}; this core accepts apiVersion 3.`, { driverId: manifest?.id, apiVersion: manifest?.apiVersion })
    }
    const issues = this.registrationIssues(manifest)
    if (issues.length > 0) throw new DomainError('database/driver-manifest-invalid', `Driver "${manifest.id}" has an invalid manifest: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`, { driverId: manifest.id, issues })
  }

  async #register(contribution: DriverContribution, source: DriverPackSource | undefined): Promise<() => Promise<void>> {
    return this.#registerPrepared(this.#prepareEntry(contribution, source))
  }

  #prepareEntry(contribution: DriverContribution, source: DriverPackSource | undefined): CatalogEntry {
    if (this.#closed) throw new DomainError('database/shutdown', 'The DriverCatalog is shutting down.')
    const manifest = contribution?.manifest
    if (manifest?.apiVersion !== 3) {
      throw new DomainError('database/driver-api-incompatible', `Driver "${manifest?.id ?? '<unknown>'}" uses unsupported API version ${String(manifest?.apiVersion)}; this core accepts apiVersion 3.`, { driverId: manifest?.id, apiVersion: manifest?.apiVersion })
    }
    if (typeof contribution.load !== 'function') throw new DomainError('database/driver-manifest-invalid', 'DriverContribution.load must be a function.')
    const issues = this.registrationIssues(manifest)
    if (issues.length > 0) {
      throw new DomainError('database/driver-manifest-invalid', `Driver "${manifest.id}" has an invalid manifest: ${issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ')}`, { driverId: manifest.id, issues })
    }
    return { contribution, manifest, source, runtimes: new Map(), state: 'available' }
  }

  #registerPrepared(entry: CatalogEntry): () => Promise<void> {
    if (this.#entries.has(entry.manifest.id)) throw new DomainError('database/already-exists', `Driver "${entry.manifest.id}" is already registered.`, { driverId: entry.manifest.id })
    this.#entries.set(entry.manifest.id, entry)
    return () => this.unregister(entry.manifest.id)
  }

  list(): DriverCatalogView {
    const packs: DriverPackView[] = []
    for (const entry of this.#entries.values()) {
      if (entry.state !== 'available') continue
      packs.push({
        id: entry.manifest.id, version: entry.manifest.version, label: entry.manifest.label,
        products: entry.manifest.products.map((manifest) => ({ manifest })),
        ...(entry.source === undefined ? {} : { source: entry.source }),
      })
    }
    packs.sort((a, b) => a.id.localeCompare(b.id))
    return { apiVersion: 3, packs }
  }

  hasProduct(driverId: string, productId: string): boolean {
    return this.#findEntry(driverId)?.manifest.products.some((product) => product.id === productId) === true
  }

  productManifest(driverId: string, productId: string): ProductManifest | undefined {
    return this.#findEntry(driverId)?.manifest.products.find((product) => product.id === productId)
  }

  driverVersion(driverId: string): string | undefined { return this.#findEntry(driverId)?.manifest.version }

  #findEntry(driverId: string): CatalogEntry | undefined {
    const entry = this.#entries.get(driverId)
    return entry?.state === 'available' ? entry : undefined
  }

  async load(driverId: string, productId: string): Promise<LoadedProduct> {
    const entry = this.#findEntry(driverId)
    if (entry === undefined) throw new DomainError('database/driver-unavailable', `Driver "${driverId}" is not installed or is shutting down.`, { driverId })
    const manifest = entry.manifest.products.find((product) => product.id === productId)
    if (manifest === undefined) throw new DomainError('database/product-not-found', `Driver "${driverId}" does not declare product "${productId}".`, { driverId, productId })
    let pending = entry.runtimes.get(productId)
    if (pending === undefined) {
      pending = (async () => {
        let loaded: unknown
        try { loaded = await entry.contribution.load(productId) } catch (error) {
          throw new DomainError('database/driver', `Driver "${driverId}" failed to load product "${productId}": ${error instanceof Error ? error.message : String(error)}`, { driverId, productId })
        }
        if (entry.state !== 'available') throw new DomainError('database/driver-unavailable', `Driver "${driverId}" was unregistered while loading.`, { driverId })
        if (!isProductRuntime(loaded)) throw new DomainError('database/driver-api-incompatible', `Driver "${driverId}" product "${productId}" returned an invalid runtime.`, { driverId, productId })
        return loaded
      })()
      entry.runtimes.set(productId, pending)
      pending.catch(() => { entry.runtimes.delete(productId) })
    }
    const runtime = await pending
    if (entry.state !== 'available') throw new DomainError('database/driver-unavailable', `Driver "${driverId}" is shutting down.`, { driverId })
    return { driverId, driverVersion: entry.manifest.version, manifest, runtime, entry }
  }

  async unregister(driverId: string): Promise<void> {
    const entry = this.#entries.get(driverId)
    if (entry === undefined) return
    if (entry.state === 'draining') return
    entry.state = 'draining'
    const failures: unknown[] = []
    for (const evict of [...this.#evictors]) {
      try { await evict(driverId) } catch (error) { failures.push(error) }
    }
    if (failures.length > 0) {
      entry.state = 'available'
      throw failures[0]
    }
    // Wait for loads already in flight to settle before releasing the manifest/runtime closures.
    await Promise.allSettled([...entry.runtimes.values()])
    entry.runtimes.clear()
    this.#entries.delete(driverId)
  }

  async shutdown(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    const ids = [...this.#entries.keys()]
    const failures: unknown[] = []
    for (const id of ids) { try { await this.unregister(id) } catch (error) { failures.push(error) } }
    if (failures.length > 0) throw failures[0]
  }
}

export function driverIdOfProduct(catalog: DriverCatalog, productId: string): string[] {
  return catalog.list().packs.filter((pack) => pack.products.some((product) => product.manifest.id === productId)).map((pack) => pack.id)
}
