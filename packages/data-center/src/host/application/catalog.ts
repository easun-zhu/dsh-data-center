/**
 * Catalog use cases over a short-lived browse lease. Results are cached per connection generation
 * for a bounded TTL and dropped on connection invalidation or successful DDL.
 */
import type { ObjectRef, ObjectInfo, RoutineSource } from '@dsh-data-center/driver-sdk/wire'
import type {
  CatalogDescription, CatalogDdl, CatalogList, CatalogListRequest, CatalogObjects, CatalogObjectsRequest,
  CatalogDescribeRequest, CatalogRoutineSourceRequest, CatalogRoutines, CatalogSearchHits, CatalogSearchRequest, CatalogSessions, RunSnapshot, ServerSessionKillRequest,
} from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { ConnectionResolver } from './connections.ts'
import type { CapabilityService } from './capabilities.ts'
import type { ConnectionSessions } from '../runtime/connection-sessions.ts'
import type { SessionOperations } from '../runtime/session-operations.ts'
import type { SessionRuntimePort } from '../runtime/session-runtime-port.ts'
import { FEATURE_SLICES, type CoreFeatureId } from '../../shared/features.ts'

interface CacheEntry { readonly expiresAt: number; readonly connectionId: string; readonly value: unknown }

export class CatalogService {
  readonly #resolver: ConnectionResolver
  readonly #capabilities: CapabilityService
  readonly #connections: SessionRuntimePort
  readonly #sessions: ConnectionSessions
  readonly #config: () => RuntimeConfig
  readonly #cache = new Map<string, CacheEntry>()
  readonly #epochs = new Map<string, number>()

  constructor(resolver: ConnectionResolver, capabilities: CapabilityService, connections: SessionRuntimePort, sessions: ConnectionSessions, config: () => RuntimeConfig) {
    this.#resolver = resolver; this.#capabilities = capabilities; this.#connections = connections; this.#sessions = sessions; this.#config = config
  }

  epochFor(connectionId: string): number { return this.#epochs.get(connectionId) ?? 0 }
  invalidateConnection(connectionId: string): void {
    this.#epochs.set(connectionId, this.epochFor(connectionId) + 1)
    for (const [key, entry] of this.#cache) if (entry.connectionId === connectionId) this.#cache.delete(key)
  }
  invalidateDriver(driverId: string): void {
    for (const [key, entry] of this.#cache) {
      const match = entry.value !== null && typeof entry.value === 'object' && 'driverId' in entry.value && (entry.value as { driverId?: unknown }).driverId === driverId
      if (match || key.includes(driverId)) this.#cache.delete(key)
    }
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

  #signal(): AbortSignal { return AbortSignal.timeout(Math.max(1_000, Math.min(this.#config().query.statementTimeoutMs, 60_000))) }

  async #cached<T>(key: string, connectionId: string, load: () => Promise<T>): Promise<T> {
    const hit = this.#cache.get(key)
    if (hit !== undefined && hit.expiresAt > Date.now()) return hit.value as T
    const value = await load()
    const ttl = this.#config().catalog.listCacheTtlMs
    if (ttl > 0) this.#cache.set(key, { expiresAt: Date.now() + ttl, connectionId, value })
    return value
  }

  async listNamespaces(request: CatalogListRequest): Promise<CatalogList> {
    const definition = await this.#resolver.resolve(request.target)
    const key = `${this.#connections.generationId(definition)}|namespaces`
    return this.#cached(key, definition.connectionId, async () => {
      const items = await this.#withCatalog(request.target, undefined, FEATURE_SLICES.catalog.browse, (facet) => facet.namespaces(this.#signal()))
      return { items: items.map((item) => item.name) }
    })
  }

  async listObjects(request: CatalogObjectsRequest): Promise<CatalogObjects> {
    const definition = await this.#resolver.resolve(request.target)
    const namespace = request.namespace ?? definition.scope.namespace
    const key = `${this.#connections.generationId(definition)}|objects|${JSON.stringify(namespace)}`
    return this.#cached(key, definition.connectionId, async () => {
      const items = await this.#withCatalog(request.target, undefined, FEATURE_SLICES.catalog.browse, (facet) => facet.objects(namespace, this.#signal()))
      const limit = Math.max(1, Math.min(request.limit ?? 5_000, 10_000))
      return { items: items.slice(0, limit), ...(items.length > limit ? { truncated: true } : {}) }
    })
  }

  async describeObject(request: CatalogDescribeRequest): Promise<CatalogDescription> {
    const definition = await this.#resolver.resolve(request.target)
    const ref = normalizeRef(request.object, definition.scope.namespace)
    return this.#withCatalog(request.target, undefined, FEATURE_SLICES.catalog.browse, async (facet, def) => {
      const object = await facet.describe(ref, this.#signal())
      return { object, ddlAvailable: def.manifest.features[FEATURE_SLICES.catalog.ddl]?.available === true && typeof facet.ddl === 'function' }
    })
  }

  async getDdl(request: CatalogDescribeRequest): Promise<CatalogDdl> {
    const definition = await this.#resolver.resolve(request.target)
    const ref = normalizeRef(request.object, definition.scope.namespace)
    return this.#withCatalog(request.target, undefined, FEATURE_SLICES.catalog.ddl, async (facet) => {
      if (typeof facet.ddl !== 'function') throw new DomainError('database/feature-unavailable', 'The driver does not return DDL.', { featureId: FEATURE_SLICES.catalog.ddl, reason: 'unsupported' })
      return { ddl: await facet.ddl(ref, this.#signal()) }
    })
  }

  async listRoutines(request: CatalogListRequest): Promise<CatalogRoutines> {
    const definition = await this.#resolver.resolve(request.target)
    const namespace = definition.scope.namespace
    return this.#withCatalog(request.target, undefined, FEATURE_SLICES.catalog.routines, async (facet) => {
      if (typeof facet.routines !== 'function') throw new DomainError('database/feature-unavailable', 'The driver does not list routines.', { featureId: FEATURE_SLICES.catalog.routines, reason: 'unsupported' })
      return { items: await facet.routines(namespace, this.#signal()) }
    })
  }

  async getRoutineSource(request: CatalogRoutineSourceRequest): Promise<RoutineSource> {
    const definition = await this.#resolver.resolve(request.target)
    const ref = normalizeRef(request.object, definition.scope.namespace)
    return this.#withCatalog(request.target, undefined, FEATURE_SLICES.catalog.routines, async (facet) => {
      if (typeof facet.routineSource !== 'function') throw new DomainError('database/feature-unavailable', 'The driver does not provide routine source.', { featureId: FEATURE_SLICES.catalog.routines, reason: 'unsupported' })
      return facet.routineSource(ref, this.#signal())
    })
  }

  async searchObjects(request: CatalogSearchRequest): Promise<CatalogSearchHits> {
    const definition = await this.#resolver.resolve(request.target)
    const limit = Math.max(1, Math.min(request.limit ?? 50, 200))
    return this.#withCatalog(request.target, undefined, FEATURE_SLICES.catalog.search, async (facet) => {
      if (typeof facet.search !== 'function') throw new DomainError('database/feature-unavailable', 'The driver does not support object search.', { featureId: FEATURE_SLICES.catalog.search, reason: 'unsupported' })
      const items = await facet.search(request.text.trim(), request.namespace ?? definition.scope.namespace, limit + 1, this.#signal())
      return { items: items.slice(0, limit), maybeMore: items.length > limit }
    })
  }

  /** Live server-side sessions for the v2 target. Read-only catalog metadata never outlives this short lease. */
  async listServerSessions(request: CatalogListRequest): Promise<CatalogSessions> {
    const definition = await this.#resolver.resolve(request.target)
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, FEATURE_SLICES.sessions.list)
    return this.#sessions.browse(definition, async (session) => {
      const facet = session.sessions
      if (facet === undefined) throw new DomainError('database/feature-unavailable', 'The driver does not provide session administration.', { featureId: FEATURE_SLICES.sessions.list, reason: 'unsupported' })
      return { items: await facet.list(this.#signal()) }
    })
  }

  /** Kill one other server session. The current workbench connection is always refused, even if a driver would allow it. */
  async killServerSession(request: ServerSessionKillRequest): Promise<void> {
    const definition = await this.#resolver.resolve(request.target)
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, FEATURE_SLICES.sessions.kill)
    if (definition.scope.access === 'read-only') throw new DomainError('database/permission-denied', 'This connection is read-only; it cannot end server sessions.')
    // Killing a session is an administration write, so it never borrows the warm browse pin.
    await this.#connections.withSession(
      definition, 'browse', { kind: 'user', id: 'server-sessions' },
      async (session) => {
        const facet = session.sessions
        if (facet === undefined) throw new DomainError('database/feature-unavailable', 'The driver does not provide session administration.', { featureId: FEATURE_SLICES.sessions.kill, reason: 'unsupported' })
        const sessions = await facet.list(this.#signal())
        if (sessions.some((candidate) => String(candidate.id) === String(request.sessionId) && candidate.self === true)) {
          throw new DomainError('database/permission-denied', 'The current workbench session cannot end itself.')
        }
        await facet.kill(request.sessionId, this.#signal())
      },
    )
  }
}

function normalizeRef(ref: ObjectRef, fallbackNamespace: readonly string[]): ObjectRef {
  return { namespace: ref.namespace.length > 0 ? [...ref.namespace] : [...fallbackNamespace], name: ref.name, ...(ref.kind === undefined ? {} : { kind: ref.kind }) }
}
