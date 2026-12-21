import type { ExplainRequest, ExplainResult } from '../../shared/types.ts'
import { DomainError, driverFailure } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import { generationIdFor, type ConnectionManager } from '../runtime/connection-manager.ts'
import type { ConnectionResolver } from './connections.ts'
import type { CapabilityService } from './capabilities.ts'
import { classifySql, splitSql } from './query-rules.ts'

export class ExplainService {
  readonly #resolver: ConnectionResolver
  readonly #capabilities: CapabilityService
  readonly #connections: ConnectionManager
  readonly #config: () => RuntimeConfig
  constructor(resolver: ConnectionResolver, capabilities: CapabilityService, connections: ConnectionManager, config: () => RuntimeConfig) {
    this.#resolver = resolver; this.#capabilities = capabilities; this.#connections = connections; this.#config = config
  }

  async explain(request: ExplainRequest): Promise<ExplainResult> {
    const definition = await this.#resolver.resolve(request.target)
    const slices = splitSql(request.sql, definition.manifest.authoring)
    if (slices.length !== 1) throw new DomainError('database/bad-request', 'EXPLAIN accepts exactly one SQL statement.')
    const slice = slices[0]!
    const analyze = request.analyze === true
    const risk = classifySql(definition.manifest.authoring, slice.sql).risk
    if (analyze && risk !== 'read') throw new DomainError('database/policy-denied', 'EXPLAIN ANALYZE is only allowed for statements classified as read-only.', { risk })
    const capability = analyze ? 'planner.analyze' : 'planner.estimated'
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, capability)
    const lease = await this.#connections.acquire(definition, 'browse', { kind: 'user', id: 'explain' })
    try {
      const facet = this.#connections.plannerFacet(lease)
      if (facet === undefined) throw new DomainError('database/feature-unavailable', 'The driver does not provide a planner facet.', { featureId: capability, reason: 'unsupported' })
      this.#connections.setBusy(lease, true)
      try {
        const outcome = await facet.explain(slice.sql, { analyze, signal: AbortSignal.timeout(Math.max(1_000, this.#config().query.statementTimeoutMs)) })
        return { ...outcome, analyze, scope: definition.scope, generationId: generationIdFor(definition) }
      } catch (error) {
        if (error instanceof DomainError) throw error
        throw driverFailure(this.#connections.classifyError(lease, error))
      } finally { this.#connections.setBusy(lease, false) }
    } finally { await this.#connections.release(lease, 'released').catch(() => undefined) }
  }
}
