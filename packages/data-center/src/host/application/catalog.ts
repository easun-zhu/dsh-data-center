/**
 * Catalog use cases over a short-lived browse lease. Results are cached per connection generation
 * for a bounded TTL and dropped on connection invalidation or successful DDL.
 */
import { OBJECT_KINDS, type ObjectKind, type ObjectRef, type RoutineSource } from '@dsh-data-center/driver-sdk/wire'
import type {
  CatalogDescription, CatalogDdl, CatalogList, CatalogListRequest, CatalogObjects, CatalogObjectsRequest,
  CatalogDescribeRequest, CatalogRoutineSourceRequest, CatalogRoutines, CatalogSearchHits, CatalogSearchRequest, RunSnapshot,
} from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { ConnectionResolver } from './connections.ts'
import type { CapabilityService } from './capabilities.ts'
import type { BrowseSessionPort } from '../runtime/browse-session-port.ts'
import type { SessionOperations } from '../runtime/session-operations.ts'
import type { SessionRuntimePort } from '../runtime/session-runtime-port.ts'
import { FEATURE_SLICES, type CoreFeatureId } from '../../shared/features.ts'
import type { RuntimeEnvironment } from '../runtime/environment.ts'
import { withRuntimeDeadline } from './runtime-time.ts'

interface CacheEntry { readonly expiresAt: number; readonly connectionId: string; readonly value: unknown }

export class CatalogService {
  readonly #resolver: ConnectionResolver
  readonly #capabilities: CapabilityService
  readonly #connections: SessionRuntimePort
  readonly #sessions: BrowseSessionPort
  readonly #config: () => RuntimeConfig
  readonly #environment: RuntimeEnvironment
  readonly #cache = new Map<string, CacheEntry>()
  readonly #epochs = new Map<string, number>()

  constructor(
    resolver: ConnectionResolver, capabilities: CapabilityService, connections: SessionRuntimePort,
    sessions: BrowseSessionPort, config: () => RuntimeConfig, environment: RuntimeEnvironment,
  ) {
    this.#resolver = resolver; this.#capabilities = capabilities; this.#connections = connections
    this.#sessions = sessions; this.#config = config; this.#environment = environment
  }

  epochFor(connectionId: string): number { return this.#epochs.get(connectionId) ?? 0 }
  invalidateConnection(connectionId: string): void {
    this.#epochs.set(connectionId, this.epochFor(connectionId) + 1)
    for (const [key, entry] of this.#cache) if (entry.connectionId === connectionId) this.#cache.delete(key)
  }
  forgetConnection(connectionId: string): void {
    this.invalidateConnection(connectionId)
    this.#epochs.delete(connectionId)
  }
  invalidateDriver(driverId: string): void {
    // Cache keys are generation ids, not driver ids. Driver eviction is rare, so clearing the small
    // bounded list cache is safer than missing an entry whose namespace objects carry no driver id.
    this.#cache.clear()
  }

  /** A committed DDL statement in an autocommit run may have changed structure: drop that connection's list cache. */
  onRunTerminal(snapshot: RunSnapshot): void {
    if (snapshot.state !== 'completed' || snapshot.transactionId !== undefined) return
    if (snapshot.statements.some((statement) => statement.category === 'create' || statement.category === 'alter' || statement.category === 'drop')) {
      this.invalidateConnection(snapshot.target.connectionId)
    }
  }

  async #withCatalog<T>(target: CatalogListRequest['target'], bindingRole: 'primary' | 'comparison' | undefined, feature: CoreFeatureId, work: (catalog: NonNullable<SessionOperations['catalog']>, definition: Awaited<ReturnType<ConnectionResolver['resolve']>>) => Promise<T>): Promise<T> {
    const definition = await this.#resolver.resolve(target, bindingRole === undefined ? {} : { bindingRole })
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, feature)
    // Every metadata read runs through SessionRuntime.use(): the lease is busy while it runs and
    // a raw driver failure is classified (and retires a warm pin) in exactly one place.
    return this.#sessions.browse(definition, async (session) => {
      const facet = session.catalog
      if (facet === undefined) throw new DomainError('database/feature-unavailable', 'The driver does not provide a catalog facet.', { featureId: feature, reason: 'unsupported' })
      return work(facet, definition)
    })
  }

  #timed<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return withRuntimeDeadline(
      this.#environment,
      Math.max(1_000, Math.min(this.#config().query.statementTimeoutMs, 60_000)),
      work,
    )
  }

  async #cached<T>(key: string, connectionId: string, load: () => Promise<T>): Promise<T> {
    const hit = this.#cache.get(key)
    if (hit !== undefined && hit.expiresAt > this.#environment.clock.now()) return hit.value as T
    const value = await load()
    const ttl = this.#config().catalog.listCacheTtlMs
    if (ttl > 0) this.#cache.set(key, { expiresAt: this.#environment.clock.now() + ttl, connectionId, value })
    return value
  }

  async listNamespaces(request: CatalogListRequest): Promise<CatalogList> {
    const definition = await this.#resolver.resolve(request.target)
    const key = `${this.#connections.generationId(definition)}|namespaces`
    return this.#cached(key, definition.connectionId, async () => {
      const items = await this.#withCatalog(request.target, undefined, FEATURE_SLICES.catalog.browse, (facet) => this.#timed((signal) => facet.namespaces(signal)))
      const defaultNamespace = items.find((item) => item.isDefault === true)?.path.join('.')
      // A namespace path renders as its dotted name; products with one level give a single part.
      return {
        items: items.map((item) => item.path.join('.')),
        ...(defaultNamespace === undefined || defaultNamespace === '' ? {} : { defaultNamespace }),
      }
    })
  }

  async listObjects(request: CatalogObjectsRequest): Promise<CatalogObjects> {
    const definition = await this.#resolver.resolve(request.target)
    const namespace = request.namespace ?? definition.scope.namespace
    const kinds = kindsOf(request.kinds)
    const limit = Math.max(1, Math.min(request.limit ?? 5_000, 10_000))
    const key = `${this.#connections.generationId(definition)}|objects|${JSON.stringify(namespace)}|${JSON.stringify(kinds ?? null)}|${String(limit)}`
    return this.#cached(key, definition.connectionId, async () => {
      const items = await this.#withCatalog(request.target, undefined, FEATURE_SLICES.catalog.browse, (facet) => this.#timed((signal) => facet.objects(namespace, kinds === undefined ? {} : { kinds }, signal)))
      const matching = filterKinds(items, kinds)
      return { items: matching.slice(0, limit), ...(matching.length > limit ? { truncated: true } : {}) }
    })
  }

  async describeObject(request: CatalogDescribeRequest): Promise<CatalogDescription> {
    const definition = await this.#resolver.resolve(request.target)
    const ref = normalizeRef(request.object, definition.scope.namespace)
    return this.#withCatalog(request.target, undefined, FEATURE_SLICES.catalog.browse, async (facet, def) => {
      const object = await this.#timed((signal) => facet.describe(ref, signal))
      return { object, ddlAvailable: def.manifest.features[FEATURE_SLICES.catalog.ddl]?.available === true && typeof facet.ddl === 'function' }
    })
  }

  async getDdl(request: CatalogDescribeRequest): Promise<CatalogDdl> {
    const definition = await this.#resolver.resolve(request.target)
    const ref = normalizeRef(request.object, definition.scope.namespace)
    return this.#withCatalog(request.target, undefined, FEATURE_SLICES.catalog.ddl, async (facet) => {
      if (typeof facet.ddl !== 'function') throw new DomainError('database/feature-unavailable', 'The driver does not return DDL.', { featureId: FEATURE_SLICES.catalog.ddl, reason: 'unsupported' })
      return { ddl: await this.#timed((signal) => facet.ddl!(ref, signal)) }
    })
  }

  async listRoutines(request: CatalogListRequest): Promise<CatalogRoutines> {
    const definition = await this.#resolver.resolve(request.target)
    const namespace = definition.scope.namespace
    return this.#withCatalog(request.target, undefined, FEATURE_SLICES.catalog.routines, async (facet) => {
      if (typeof facet.routines !== 'function') throw new DomainError('database/feature-unavailable', 'The driver does not list routines.', { featureId: FEATURE_SLICES.catalog.routines, reason: 'unsupported' })
      return { items: await this.#timed((signal) => facet.routines!(namespace, {}, signal)) }
    })
  }

  async getRoutineSource(request: CatalogRoutineSourceRequest): Promise<RoutineSource> {
    const definition = await this.#resolver.resolve(request.target)
    const ref = normalizeRef(request.object, definition.scope.namespace)
    return this.#withCatalog(request.target, undefined, FEATURE_SLICES.catalog.routines, async (facet) => {
      if (typeof facet.routineSource !== 'function') throw new DomainError('database/feature-unavailable', 'The driver does not provide routine source.', { featureId: FEATURE_SLICES.catalog.routines, reason: 'unsupported' })
      return this.#timed((signal) => facet.routineSource!(ref, signal))
    })
  }

  async searchObjects(request: CatalogSearchRequest): Promise<CatalogSearchHits> {
    const definition = await this.#resolver.resolve(request.target)
    const limit = Math.max(1, Math.min(request.limit ?? 50, 200))
    const kinds = kindsOf(request.kinds)
    return this.#withCatalog(request.target, undefined, FEATURE_SLICES.catalog.search, async (facet) => {
      if (typeof facet.search !== 'function') throw new DomainError('database/feature-unavailable', 'The driver does not support object search.', { featureId: FEATURE_SLICES.catalog.search, reason: 'unsupported' })
      const items = await this.#timed((signal) => facet.search!(request.text.trim(), request.namespace ?? definition.scope.namespace, limit + 1, kinds === undefined ? {} : { kinds }, signal))
      const matching = filterKinds(items, kinds)
      return { items: matching.slice(0, limit), maybeMore: matching.length > limit }
    })
  }

}

/** Defensive Host-side filter: drivers should filter before LIMIT, but an older/faulty facet must not leak other kinds. */
function filterKinds<T extends { readonly kind: string }>(items: readonly T[], kinds: readonly string[] | undefined): readonly T[] {
  if (kinds === undefined) return items
  const wanted = new Set(kinds)
  return items.filter((item) => wanted.has(item.kind))
}

function normalizeRef(ref: ObjectRef, fallbackNamespace: readonly string[]): ObjectRef {
  return { namespace: ref.namespace.length > 0 ? [...ref.namespace] : [...fallbackNamespace], name: ref.name, ...(ref.kind === undefined ? {} : { kind: ref.kind }) }
}

/** The request's kind filter in the facet's vocabulary; a name outside the SDK's closed `ObjectKind` list is a client error. */
function kindsOf(kinds: readonly string[] | undefined): readonly ObjectKind[] | undefined {
  if (kinds === undefined) return undefined
  const unknown = kinds.filter((kind) => !(OBJECT_KINDS as readonly string[]).includes(kind))
  if (unknown.length > 0) throw new DomainError('database/bad-request', `Unknown object kind(s): ${unknown.join(', ')}. Known kinds: ${OBJECT_KINDS.join(', ')}.`, { kinds: unknown })
  return kinds as readonly ObjectKind[]
}
