/**
 * Effective capabilities = declarative manifest + live probe, cached per generation.
 * Client consumes the result; Host re-checks the same state at every entry point.
 */
import type { ProductManifest, ProbeResult, FeatureState, EffectiveCapabilities, DriverId, ProductId } from '@dsh-data-center/driver-sdk/wire'
import { DomainError } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { ResolvedConnection } from '../runtime/lease-table.ts'
import type { SessionRuntimePort } from '../runtime/session-runtime-port.ts'
import { FEATURE_SLICES, type CoreFeatureId } from '../../shared/features.ts'
import type { RuntimeEnvironment } from '../runtime/environment.ts'

interface CacheEntry { readonly value: EffectiveCapabilities; readonly connectionId: string; readonly driverId: string }

export class CapabilityService {
  readonly #connections: SessionRuntimePort
  readonly #config: () => RuntimeConfig
  readonly #environment: RuntimeEnvironment
  readonly #cache = new Map<string, CacheEntry>()
  readonly #inflight = new Map<string, { readonly promise: Promise<EffectiveCapabilities>; readonly connectionId: string; readonly driverId: string }>()
  #epoch = 0

  constructor(connections: SessionRuntimePort, config: () => RuntimeConfig, environment: RuntimeEnvironment) {
    this.#connections = connections
    this.#config = config
    this.#environment = environment
  }

  async get(definition: ResolvedConnection): Promise<EffectiveCapabilities> {
    const id = this.#connections.generationId(definition)
    const hit = this.#cache.get(id)
    if (hit !== undefined) return hit.value
    const running = this.#inflight.get(id)
    if (running !== undefined) return running.promise
    return this.#startProbe(definition, id)
  }

  #startProbe(definition: ResolvedConnection, id: string): Promise<EffectiveCapabilities> {
    const epoch = this.#epoch
    const promise = this.#probeAndCache(definition, id, epoch)
    this.#inflight.set(id, { promise, connectionId: definition.connectionId, driverId: definition.scope.driverId })
    void promise.finally(() => { if (this.#inflight.get(id)?.promise === promise) this.#inflight.delete(id) }).catch(() => undefined)
    return promise
  }

  /** Public fresh probe (used by connections.test and get). */
  async probe(definition: ResolvedConnection): Promise<EffectiveCapabilities> {
    const id = this.#connections.generationId(definition)
    return this.#startProbe(definition, id)
  }

  async #probeAndCache(definition: ResolvedConnection, id: string, epoch: number): Promise<EffectiveCapabilities> {
    const timeout = Math.max(1, Math.min(this.#config().query.statementTimeoutMs, 30_000))
    const probe: ProbeResult = await this.#connections.probeDefinition(
      definition,
      { kind: 'user', id: 'capability-probe' },
      new AbortController().signal,
      timeout,
    )
    const value = this.#merge(definition, probe)
    if (epoch === this.#epoch) this.#cache.set(id, { value, connectionId: definition.connectionId, driverId: definition.scope.driverId })
    return value
  }

  #merge(definition: ResolvedConnection, probe: ProbeResult): EffectiveCapabilities {
    const manifest: ProductManifest = definition.manifest
    const features: Record<string, FeatureState> = {}
    for (const [key, declared] of Object.entries(manifest.features)) {
      const live = probe.features[key]
      if (!declared.available) {
        features[key] = live?.state === 'unavailable' ? live : { state: 'unavailable', reason: 'unsupported' }
      } else if (live !== undefined) {
        features[key] = live.state === 'supported' && declared.limits !== undefined && live.limits === undefined
          ? { ...live, limits: declared.limits } : live
      } else {
        features[key] = declared.limits === undefined ? { state: 'supported' } : { state: 'supported', limits: declared.limits }
      }
    }
    const query = features[FEATURE_SLICES.query.execute]
    const versionSupported = !(query?.state === 'unavailable' && query.reason === 'version')
    return {
      driverId: definition.scope.driverId as DriverId, productId: definition.scope.productId as ProductId,
      productLabel: manifest.label, driverVersion: definition.driverVersion, serverVersion: probe.serverVersion,
      versionSupported, facts: probe.facts, features, probedAt: this.#environment.clock.now(),
    }
  }

  invalidateConnection(connectionId: string): void {
    this.#epoch += 1
    for (const [id, entry] of this.#cache) if (entry.connectionId === connectionId) this.#cache.delete(id)
    for (const [id, entry] of this.#inflight) if (entry.connectionId === connectionId) this.#inflight.delete(id)
  }
  invalidateDriver(driverId: string): void {
    this.#epoch += 1
    for (const [id, entry] of this.#cache) if (entry.driverId === driverId) this.#cache.delete(id)
    for (const [id, entry] of this.#inflight) if (entry.driverId === driverId) this.#inflight.delete(id)
  }
  invalidateAll(): void { this.#epoch += 1; this.#cache.clear(); this.#inflight.clear() }

  assertSupported(effective: EffectiveCapabilities, featureId: CoreFeatureId, message?: string): void {
    const state = effective.features[featureId]
    if (state?.state === 'supported') return
    const reason = state?.state === 'unavailable' ? state.reason : 'unknown'
    throw new DomainError('database/feature-unavailable', message ?? `The feature "${featureId}" is not available for this target.`, { featureId, reason })
  }
}
