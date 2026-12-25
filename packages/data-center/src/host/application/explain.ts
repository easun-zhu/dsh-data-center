import type { ExplainRequest, ExplainResult, OwnerRef } from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { SessionRuntimePort } from '../runtime/session-runtime-port.ts'
import type { ConnectionResolver } from './connections.ts'
import type { CapabilityService } from './capabilities.ts'
import { classifySql, splitSql, sqlAuthoringForCapabilities } from './query-rules.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import type { AgentExecutionExpectation, AgentExecutionGuard } from './execution-guard.ts'
import type { RuntimeEnvironment } from '../runtime/environment.ts'
import { withRuntimeDeadline } from './runtime-time.ts'

export interface ExplainExecutionOptions extends AgentExecutionExpectation {
  readonly actor?: OwnerRef
  readonly approvalDigest?: string
}

export class ExplainService {
  readonly #resolver: ConnectionResolver
  readonly #capabilities: CapabilityService
  readonly #connections: SessionRuntimePort
  readonly #config: () => RuntimeConfig
  readonly #environment: RuntimeEnvironment
  readonly #guard: AgentExecutionGuard
  constructor(
    resolver: ConnectionResolver, capabilities: CapabilityService, connections: SessionRuntimePort,
    guard: AgentExecutionGuard, config: () => RuntimeConfig, environment: RuntimeEnvironment,
  ) {
    this.#resolver = resolver; this.#capabilities = capabilities; this.#connections = connections
    this.#guard = guard; this.#config = config; this.#environment = environment
  }

  async explain(request: ExplainRequest, options: ExplainExecutionOptions = {}): Promise<ExplainResult> {
    const definition = await this.#resolver.resolve(request.target, options.bindingRole === undefined ? {} : { bindingRole: options.bindingRole })
    this.#guard.assert(definition, options.actor ?? { kind: 'user', id: 'explain' }, options)
    const capability = request.analyze === true ? FEATURE_SLICES.planner.analyze : FEATURE_SLICES.planner.estimated
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, capability)
    const authoring = sqlAuthoringForCapabilities(definition.manifest.authoring, capabilities.facts)
    const slices = splitSql(request.sql, authoring)
    if (slices.length !== 1) throw new DomainError('database/bad-request', 'EXPLAIN accepts exactly one SQL statement.')
    const slice = slices[0]!
    const analyze = request.analyze === true
    const risk = classifySql(authoring, slice.sql).risk
    if (analyze && risk !== 'read') throw new DomainError('database/policy-denied', 'EXPLAIN ANALYZE is only allowed for statements classified as read-only.', { risk })
    const outcome = await this.#connections.withSession(
      definition, 'browse', options.actor ?? { kind: 'user', id: 'explain' },
      async (session) => {
        const facet = session.planner
        if (facet === undefined) throw new DomainError('database/feature-unavailable', 'The driver does not provide a planner facet.', { featureId: capability, reason: 'unsupported' })
        return withRuntimeDeadline(
          this.#environment,
          Math.max(1_000, this.#config().query.statementTimeoutMs),
          (signal) => facet.explain(slice.sql, {
            analyze,
            ...(request.params === undefined ? {} : { params: request.params }),
            ...(request.verbose === undefined ? {} : { verbose: request.verbose }),
            ...(request.buffers === undefined ? {} : { buffers: request.buffers }),
            ...(request.costs === undefined ? {} : { costs: request.costs }),
            ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
            signal,
          }),
        )
      },
    )
    return { ...outcome, analyze, scope: definition.scope, generationId: this.#connections.generationId(definition) }
  }
}
