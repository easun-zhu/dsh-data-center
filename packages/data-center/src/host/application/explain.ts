import type { ExplainRequest, ExplainResult } from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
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
      // The planner call runs through ConnectionManager.use(): the lease is busy while it runs and a
      // raw driver failure is classified in exactly one place.
      const outcome = await this.#connections.use(lease, async (session) => {
        const facet = session.planner
        if (facet === undefined) throw new DomainError('database/feature-unavailable', 'The driver does not provide a planner facet.', { featureId: capability, reason: 'unsupported' })
        return facet.explain(slice.sql, { analyze, signal: AbortSignal.timeout(Math.max(1_000, this.#config().query.statementTimeoutMs)) })
      })
      return { ...outcome, analyze, scope: definition.scope, generationId: generationIdFor(definition) }
    } finally {
      await this.#connections.release(lease, this.#connections.isBroken(lease) ? 'destroyed' : 'released').catch(() => undefined)
    }
  }
}
