import type { ExplainRequest, ExplainResult, OwnerRef } from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { SessionRuntimePort } from '../runtime/session-runtime-port.ts'
import type { ConnectionResolver } from './connections.ts'
import type { CapabilityService } from './capabilities.ts'
import { classifySql, splitSql } from './query-rules.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import type { AgentExecutionExpectation, AgentExecutionGuard } from './execution-guard.ts'

export interface ExplainExecutionOptions extends AgentExecutionExpectation {
  readonly actor?: OwnerRef
  readonly approvalDigest?: string
}

export class ExplainService {
  readonly #resolver: ConnectionResolver
  readonly #capabilities: CapabilityService
  readonly #connections: SessionRuntimePort
  readonly #config: () => RuntimeConfig
  readonly #guard: AgentExecutionGuard
  constructor(
    resolver: ConnectionResolver, capabilities: CapabilityService, connections: SessionRuntimePort,
    guard: AgentExecutionGuard, config: () => RuntimeConfig,
  ) {
    this.#resolver = resolver; this.#capabilities = capabilities; this.#connections = connections; this.#guard = guard; this.#config = config
  }

  async explain(request: ExplainRequest, options: ExplainExecutionOptions = {}): Promise<ExplainResult> {
    const definition = await this.#resolver.resolve(request.target, options.bindingRole === undefined ? {} : { bindingRole: options.bindingRole })
    this.#guard.assert(definition, options.actor ?? { kind: 'user', id: 'explain' }, options)
    const slices = splitSql(request.sql, definition.manifest.authoring)
    if (slices.length !== 1) throw new DomainError('database/bad-request', 'EXPLAIN accepts exactly one SQL statement.')
    const slice = slices[0]!
    const analyze = request.analyze === true
    const risk = classifySql(definition.manifest.authoring, slice.sql).risk
    if (analyze && risk !== 'read') throw new DomainError('database/policy-denied', 'EXPLAIN ANALYZE is only allowed for statements classified as read-only.', { risk })
    const capability = analyze ? FEATURE_SLICES.planner.analyze : FEATURE_SLICES.planner.estimated
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, capability)
    const outcome = await this.#connections.withSession(
      definition, 'browse', options.actor ?? { kind: 'user', id: 'explain' },
      async (session) => {
        const facet = session.planner
        if (facet === undefined) throw new DomainError('database/feature-unavailable', 'The driver does not provide a planner facet.', { featureId: capability, reason: 'unsupported' })
        return facet.explain(slice.sql, { analyze, signal: AbortSignal.timeout(Math.max(1_000, this.#config().query.statementTimeoutMs)) })
      },
    )
    return { ...outcome, analyze, scope: definition.scope, generationId: this.#connections.generationId(definition) }
  }
}
