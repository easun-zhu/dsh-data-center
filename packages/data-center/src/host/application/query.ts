import type {
  RunCancelResult, RunEvent, RunId, RunSnapshot, RunStart, RunStatusView, ResultPage, ResultPageRequest,
  ResultFetchRequest, ResultReleaseRequest, QueryRunRequest, TargetRequest, TargetSnapshot, EffectiveCapabilities,
} from '../../shared/types.ts'
import { DomainError, errorMessage } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { ConnectionRepository, HistoryRepository, PolicyRepository, WorkspaceRepository } from '../storage/repositories.ts'
import { historyIdForRun, HISTORY_SQL_MAX_BYTES } from '../storage/repositories.ts'
import type { ConnectionResolver } from './connections.ts'
import type { CapabilityService } from './capabilities.ts'
import { assertReadOnlyAllowed, policyDecision, splitSql, sqlAuthoringForCapabilities } from './query-rules.ts'
import type { OwnerRef } from '../../shared/types.ts'
import type { CatalogService } from './catalog.ts'
import type { QueryRuntimePort, QueryRuntimeStatement } from '../runtime/query-runtime-port.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import type { AgentExecutionGuard } from './execution-guard.ts'
import type { RuntimeEnvironment } from '../runtime/environment.ts'

const MAX_ROWS_HARD = 1_000_000
const MAX_FETCH_HARD = 5_000
const MAX_MB_HARD = 4_096

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  const numeric = value ?? fallback
  if (!Number.isFinite(numeric)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(numeric)))
}

export class QueryService {
  readonly #resolver: ConnectionResolver
  readonly #capabilities: CapabilityService
  readonly #runtime: QueryRuntimePort
  readonly #records: ConnectionRepository
  readonly #policy: PolicyRepository
  readonly #workspace: WorkspaceRepository
  readonly #history: HistoryRepository
  readonly #config: () => RuntimeConfig
  readonly #logger: { warn?(message: string): void }
  readonly #catalog: CatalogService
  readonly #guard: AgentExecutionGuard
  readonly #environment: RuntimeEnvironment

  constructor(deps: {
    resolver: ConnectionResolver; capabilities: CapabilityService; runtime: QueryRuntimePort; records: ConnectionRepository;
    policy: PolicyRepository; workspace: WorkspaceRepository; history: HistoryRepository; catalog: CatalogService;
    guard: AgentExecutionGuard; config: () => RuntimeConfig; environment: RuntimeEnvironment; logger?: { warn?(message: string): void }
  }) {
    this.#resolver = deps.resolver; this.#capabilities = deps.capabilities; this.#runtime = deps.runtime
    this.#records = deps.records; this.#policy = deps.policy; this.#workspace = deps.workspace
    this.#history = deps.history; this.#config = deps.config; this.#logger = deps.logger ?? {}
    this.#catalog = deps.catalog
    this.#guard = deps.guard
    this.#environment = deps.environment
  }

  async getCapabilities(target: TargetRequest, bindingRole?: 'primary' | 'comparison'): Promise<EffectiveCapabilities> {
    const definition = await this.#resolver.resolve(target, bindingRole === undefined ? {} : { bindingRole })
    return this.#capabilities.get(definition)
  }

  async getTargetSnapshot(target: TargetRequest, bindingRole?: 'primary' | 'comparison'): Promise<TargetSnapshot> {
    const definition = await this.#resolver.resolve(target, bindingRole === undefined ? {} : { bindingRole })
    const capabilities = await this.#capabilities.get(definition)
    return {
      scope: definition.scope, generationId: this.#runtime.generationId(definition), connectionName: definition.connectionName,
      ...(definition.environment === undefined ? {} : { environment: definition.environment }),
      capabilities, catalogEpoch: this.#catalog.epochFor(definition.connectionId),
    }
  }

  async startRun(request: QueryRunRequest, actor: OwnerRef, options: {
    readonly bindingRole?: 'primary' | 'comparison'
    readonly approvalDigest?: string
    readonly expectedGenerationId?: string
    readonly expectedPolicyRevision?: number
  } = {}): Promise<RunStart> {
    const definition = await this.#resolver.resolve(request.target, options.bindingRole === undefined ? {} : { bindingRole: options.bindingRole })
    this.#guard.assert(definition, actor, options)
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, FEATURE_SLICES.query.execute)
    const slices = splitSql(request.sql, sqlAuthoringForCapabilities(definition.manifest.authoring, capabilities.facts))
    if (slices.length === 0) throw new DomainError('database/bad-request', 'There is no executable SQL statement.')
    if (definition.scope.access === 'read-only') assertReadOnlyAllowed(slices)
    if (actor.kind === 'agent') {
      const decision = policyDecision(slices, await this.#policy.get())
      if (!decision.allowed) throw new DomainError('database/policy-denied', `The AI policy does not allow ${decision.deniedCategory ?? 'this'} statements.`, { category: decision.deniedCategory })
    }
    const preferences = this.#workspace.preferences().results
    const maxRows = clamp(request.maxRows, preferences.maxRows, 1, MAX_ROWS_HARD)
    const fetchSize = clamp(request.fetchSize, preferences.fetchSize, 1, MAX_FETCH_HARD)
    const maxMb = clamp(request.maxMb, preferences.maxMb, 1, MAX_MB_HARD)
    const cfg = this.#config()
    const statements: QueryRuntimeStatement[] = slices.map((slice) => ({
      sql: slice.sql, category: slice.category, risk: slice.risk,
      ...(slice.endsTransaction ? { endsTransaction: true } : {}),
    }))
    return this.#runtime.startRun({
      definition, owner: actor, sourceSql: request.sql, statements,
      options: {
        maxRows, fetchSize, maxBytes: maxMb * 1024 * 1024,
        statementTimeoutMs: cfg.query.statementTimeoutMs, runTimeoutMs: cfg.query.runTimeoutMs, cancelGraceMs: cfg.query.cancelGraceMs,
        cancelOnDetach: request.cancelOnDetach ?? actor.kind === 'user',
        ...(request.stopOnError === undefined ? {} : { stopOnError: request.stopOnError }),
      },
      ...(request.transactionId === undefined ? {} : { transactionId: request.transactionId }),
      ...(options.approvalDigest === undefined ? {} : { approvalDigest: options.approvalDigest }),
    })
  }

  status(runId: RunId, afterSeq: number, requester?: OwnerRef): RunStatusView { return this.#runtime.status(runId, afterSeq, requester) }
  watch(runId: RunId, afterSeq: number, signal: AbortSignal, requester?: OwnerRef): AsyncIterable<RunEvent> { return this.#runtime.watch(runId, afterSeq, signal, requester) }
  cancel(runId: RunId, requester?: OwnerRef): RunCancelResult { return this.#runtime.cancel(runId, requester) }
  page(request: ResultPageRequest, requester?: OwnerRef): ResultPage { return this.#runtime.page(request, requester) }
  fetchMore(request: ResultFetchRequest, requester?: OwnerRef): Promise<ResultPage> { return this.#runtime.fetchMore(request, requester) }
  releaseResult(request: ResultReleaseRequest, requester?: OwnerRef): Promise<void> { return this.#runtime.releaseResult(request, requester) }
  releaseRunResults(runId: RunId, requester?: OwnerRef): Promise<void> { return this.#runtime.releaseRunResults(runId, requester) }

  /** Called by the kernel's single supervisor terminal hook. History is distinct from audit. */
  async recordTerminal(snapshot: RunSnapshot): Promise<void> {
    if (snapshot.owner.kind !== 'user') return
    try {
      if (!this.#workspace.preferences().historyEnabled) return
      const now = snapshot.finishedAt ?? this.#environment.clock.now()
      let sql = snapshot.statements.map((statement) => statement.sql).join(';\n')
      while (Buffer.byteLength(sql, 'utf8') > HISTORY_SQL_MAX_BYTES) sql = sql.slice(0, Math.floor(sql.length * 0.9))
      const connectionName = this.#records.get(snapshot.target.connectionId)?.name ?? snapshot.target.connectionId
      await this.#history.append({
        schemaVersion: 2, id: historyIdForRun(snapshot.runId, now), at: now, traceId: snapshot.traceId, connectionId: snapshot.target.connectionId, connectionName, sql,
        durationMs: Math.max(0, now - snapshot.createdAt),
        outcome: snapshot.state === 'completed' ? 'completed' : snapshot.state === 'cancelled' ? 'cancelled' : 'failed',
        ...(snapshot.terminal?.error === undefined ? {} : { error: snapshot.terminal.error }), truncated: this.#runtime.resultStats(snapshot.resultIds).truncated,
      })
    } catch (error) {
      this.#logger.warn?.(`db.history.append-failed: ${errorMessage(error)}`)
    }
  }
}
