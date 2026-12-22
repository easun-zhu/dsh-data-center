import type {
  ConnectionId, RunCancelResult, RunEvent, RunId, RunSnapshot, RunStart, RunStatusView, ResultPage, ResultPageRequest,
  ResultFetchRequest, ResultReleaseRequest, QueryRunRequest, TargetRequest, TargetSnapshot, EffectiveCapabilities,
  ResultId, TransactionId,
} from '../../shared/types.ts'
import { DomainError, errorMessage } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { ConnectionRepository, HistoryRepository, PolicyRepository, WorkspaceRepository } from '../storage/repositories.ts'
import { historyId, HISTORY_SQL_MAX_BYTES } from '../storage/repositories.ts'
import type { ConnectionResolver } from './connections.ts'
import type { CapabilityService } from './capabilities.ts'
import type { ExecutionSupervisor, SupervisorStatement } from '../runtime/execution-supervisor.ts'
import type { ResultStore } from '../runtime/result-store.ts'
import type { ResultSourceManager } from '../runtime/result-sources.ts'
import type { TransactionManager } from '../runtime/transactions.ts'
import { generationIdFor } from '../runtime/connection-manager.ts'
import { assertReadOnlyAllowed, policyDecision, splitSql } from './query-rules.ts'
import type { OwnerRef } from '../../shared/types.ts'
import type { CatalogService } from './catalog.ts'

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
  readonly #supervisor: ExecutionSupervisor
  readonly #store: ResultStore
  readonly #sources: ResultSourceManager
  readonly #transactions: TransactionManager
  readonly #records: ConnectionRepository
  readonly #policy: PolicyRepository
  readonly #workspace: WorkspaceRepository
  readonly #history: HistoryRepository
  readonly #config: () => RuntimeConfig
  readonly #logger: { warn?(message: string): void }
  readonly #catalog: CatalogService

  constructor(deps: {
    resolver: ConnectionResolver; capabilities: CapabilityService; supervisor: ExecutionSupervisor; store: ResultStore;
    sources: ResultSourceManager; transactions: TransactionManager; records: ConnectionRepository;
    policy: PolicyRepository; workspace: WorkspaceRepository; history: HistoryRepository; catalog: CatalogService;
    config: () => RuntimeConfig; logger?: { warn?(message: string): void }
  }) {
    this.#resolver = deps.resolver; this.#capabilities = deps.capabilities; this.#supervisor = deps.supervisor
    this.#store = deps.store; this.#sources = deps.sources; this.#transactions = deps.transactions
    this.#records = deps.records; this.#policy = deps.policy; this.#workspace = deps.workspace
    this.#history = deps.history; this.#config = deps.config; this.#logger = deps.logger ?? {}
    this.#catalog = deps.catalog
  }

  async getCapabilities(target: TargetRequest, bindingRole?: 'primary' | 'comparison'): Promise<EffectiveCapabilities> {
    const definition = await this.#resolver.resolve(target, bindingRole === undefined ? {} : { bindingRole })
    return this.#capabilities.get(definition)
  }

  async getTargetSnapshot(target: TargetRequest, bindingRole?: 'primary' | 'comparison'): Promise<TargetSnapshot> {
    const definition = await this.#resolver.resolve(target, bindingRole === undefined ? {} : { bindingRole })
    const capabilities = await this.#capabilities.get(definition)
    return {
      scope: definition.scope, generationId: generationIdFor(definition), connectionName: definition.connectionName,
      ...(definition.environment === undefined ? {} : { environment: definition.environment }),
      capabilities, catalogEpoch: this.#catalog.epochFor(definition.connectionId),
    }
  }

  async startRun(request: QueryRunRequest, actor: OwnerRef, options: { readonly bindingRole?: 'primary' | 'comparison'; readonly approvalDigest?: string } = {}): Promise<RunStart> {
    const definition = await this.#resolver.resolve(request.target, options.bindingRole === undefined ? {} : { bindingRole: options.bindingRole })
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, 'query.execute')
    const slices = splitSql(request.sql, definition.manifest.authoring)
    if (slices.length === 0) throw new DomainError('database/bad-request', 'There is no executable SQL statement.')
    if (definition.scope.access === 'read-only') assertReadOnlyAllowed(slices)
    if (actor.kind === 'agent') {
      const decision = policyDecision(slices, await this.#policy.get())
      if (!decision.allowed) throw new DomainError('database/policy-denied', `The AI policy does not allow ${decision.deniedCategory ?? 'this'} statements.`, { category: decision.deniedCategory })
    }
    const generationId = generationIdFor(definition)
    if (request.transactionId !== undefined) {
      const tx = this.#transactions.get(request.transactionId)
      if (tx === undefined || tx.state !== 'active') throw new DomainError('database/tx-lost', 'The transaction is no longer active.', { transactionId: request.transactionId })
      if (tx.generationId !== generationId || tx.target.connectionId !== definition.connectionId) {
        throw new DomainError('database/target-stale', 'The transaction was opened on a different target generation.', { transactionId: request.transactionId })
      }
    }
    const preferences = this.#workspace.preferences().results
    const maxRows = clamp(request.maxRows, preferences.maxRows, 1, MAX_ROWS_HARD)
    const fetchSize = clamp(request.fetchSize, preferences.fetchSize, 1, MAX_FETCH_HARD)
    const maxMb = clamp(request.maxMb, preferences.maxMb, 1, MAX_MB_HARD)
    const cfg = this.#config()
    const statements: SupervisorStatement[] = slices.map((slice) => ({ sql: slice.sql, category: slice.category, risk: slice.risk }))
    return this.#supervisor.startRun({
      definition, owner: actor, statements,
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

  status(runId: RunId, afterSeq: number): RunStatusView { return this.#supervisor.status(runId, afterSeq) }
  watch(runId: RunId, afterSeq: number, signal: AbortSignal): AsyncIterable<RunEvent> { return this.#supervisor.watch(runId, afterSeq, signal) }
  cancel(runId: RunId): RunCancelResult { return this.#supervisor.cancel(runId, 'user') }
  page(request: ResultPageRequest): ResultPage { return this.#store.page(request.resultId, request.offset, request.limit) }
  fetchMore(request: ResultFetchRequest): Promise<ResultPage> { return this.#sources.fetchMore(request.resultId, request.count) }
  async releaseResult(request: ResultReleaseRequest): Promise<void> {
    await this.#sources.release(request.resultId)
    this.#store.delete(request.resultId)
  }
  async releaseRunResults(runId: RunId): Promise<void> {
    for (const resultId of this.#store.listRun(runId)) {
      await this.#sources.release(resultId)
      this.#store.delete(resultId)
    }
  }

  /** Called by the kernel's single supervisor terminal hook. History is distinct from audit. */
  async recordTerminal(snapshot: RunSnapshot): Promise<void> {
    if (snapshot.owner.kind !== 'user') return
    try {
      if (!this.#workspace.preferences().historyEnabled) return
      const now = snapshot.finishedAt ?? Date.now()
      let sql = snapshot.statements.map((statement) => statement.sql).join(';\n')
      while (Buffer.byteLength(sql, 'utf8') > HISTORY_SQL_MAX_BYTES) sql = sql.slice(0, Math.floor(sql.length * 0.9))
      const connectionName = this.#records.get(snapshot.target.connectionId)?.name ?? snapshot.target.connectionId
      const errorKind = snapshot.terminal?.error?.kind ?? snapshot.terminal?.error?.code
      await this.#history.append({
        schemaVersion: 1, id: historyId(now), at: now, connectionId: snapshot.target.connectionId, connectionName, sql,
        durationMs: Math.max(0, now - snapshot.createdAt),
        outcome: snapshot.state === 'completed' ? 'completed' : snapshot.state === 'cancelled' ? 'cancelled' : 'failed',
        ...(errorKind === undefined ? {} : { errorKind }), truncated: snapshot.resultIds.some((id) => this.#store.get(id)?.truncated.length !== 0),
      })
    } catch (error) {
      this.#logger.warn?.(`db.history.append-failed: ${errorMessage(error)}`)
    }
  }
}
