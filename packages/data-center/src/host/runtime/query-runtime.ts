import type {
  OwnerRef, ResultFetchRequest, ResultId, ResultPage, ResultPageRequest, ResultReleaseRequest, ResultSetInfo,
  RunCancelResult, RunEvent, RunId, RunSnapshot, RunStart, RunStatusView, TransactionId,
} from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import { assertOwner } from '../ownership.ts'
import type { ResolvedConnection } from './lease-table.ts'
import type { ExecutionSupervisor } from './execution-supervisor.ts'
import type { QueryResultStats, QueryRuntimePlan, QueryRuntimePort } from './query-runtime-port.ts'
import type { ResultSourceManager } from './result-sources.ts'
import type { ResultStore } from './result-store.ts'
import type { TransactionManager } from './transactions.ts'

/**
 * The only adapter allowed to coordinate run, result-store, result-source and transaction
 * managers for query use cases. Each method is one complete runtime transaction; callers cannot
 * release a source without deleting its buffer or inspect a result without the same owner check.
 */
export class QueryRuntime implements QueryRuntimePort {
  readonly #supervisor: ExecutionSupervisor
  readonly #store: ResultStore
  readonly #sources: ResultSourceManager
  readonly #transactions: TransactionManager

  constructor(deps: {
    supervisor: ExecutionSupervisor
    store: ResultStore
    sources: ResultSourceManager
    transactions: TransactionManager
  }) {
    this.#supervisor = deps.supervisor
    this.#store = deps.store
    this.#sources = deps.sources
    this.#transactions = deps.transactions
  }

  generationId(definition: ResolvedConnection): string {
    return this.#supervisor.generationId(definition)
  }

  startRun(plan: QueryRuntimePlan): Promise<RunStart> {
    if (plan.transactionId !== undefined) this.#assertTransaction(plan.transactionId, plan.definition, plan.owner)
    return this.#supervisor.startRun(plan)
  }

  status(runId: RunId, afterSeq: number, requester?: OwnerRef): RunStatusView {
    return this.#supervisor.status(runId, afterSeq, requester)
  }

  watch(runId: RunId, afterSeq: number, signal: AbortSignal, requester?: OwnerRef): AsyncIterable<RunEvent> {
    return this.#supervisor.watch(runId, afterSeq, signal, requester)
  }

  cancel(runId: RunId, requester?: OwnerRef): RunCancelResult {
    return this.#supervisor.cancel(runId, 'user', requester)
  }

  waitForTerminal(runId: RunId, requester?: OwnerRef): Promise<RunSnapshot> {
    if (requester !== undefined) this.#supervisor.status(runId, 0, requester)
    return this.#supervisor.waitForTerminal(runId)
  }

  resultInfo(resultId: ResultId, requester?: OwnerRef): ResultSetInfo {
    if (requester !== undefined) assertOwner(this.#store.ownerOf(resultId), requester, 'result', resultId)
    return this.#store.info(resultId)
  }

  page(request: ResultPageRequest, requester?: OwnerRef): ResultPage {
    if (requester !== undefined) assertOwner(this.#store.ownerOf(request.resultId), requester, 'result', request.resultId)
    return this.#store.page(request.resultId, request.offset, request.limit)
  }

  fetchMore(request: ResultFetchRequest, requester?: OwnerRef): Promise<ResultPage> {
    if (requester !== undefined) assertOwner(this.#store.ownerOf(request.resultId), requester, 'result', request.resultId)
    return this.#sources.fetchMore(request.resultId, request.count)
  }

  async releaseResult(request: ResultReleaseRequest, requester?: OwnerRef): Promise<void> {
    if (requester !== undefined) assertOwner(this.#store.ownerOf(request.resultId), requester, 'result', request.resultId)
    await this.#sources.release(request.resultId)
    this.#store.delete(request.resultId)
  }

  async releaseRunResults(runId: RunId, requester?: OwnerRef): Promise<void> {
    if (requester !== undefined) this.#supervisor.status(runId, 0, requester)
    for (const resultId of this.#store.listRun(runId)) {
      await this.#sources.release(resultId)
      this.#store.delete(resultId)
    }
  }

  resultStats(resultIds: readonly ResultId[]): QueryResultStats {
    let rows = 0
    let bytes = 0
    let truncated = false
    for (const resultId of resultIds) {
      const info = this.#store.get(resultId)
      if (info === undefined) continue
      rows += info.rowCount
      bytes += info.byteCount
      truncated ||= info.truncated.length !== 0
    }
    return { rows, bytes, truncated }
  }

  #assertTransaction(transactionId: TransactionId, definition: ResolvedConnection, owner: OwnerRef): void {
    const generationId = this.#supervisor.generationId(definition)
    const transaction = this.#transactions.get(transactionId)
    if (transaction === undefined || transaction.state !== 'active') {
      throw new DomainError('database/tx-lost', 'The transaction is no longer active.', { transactionId })
    }
    assertOwner(transaction.owner, owner, 'transaction', transactionId)
    if (transaction.generationId !== generationId || transaction.target.connectionId !== definition.connectionId) {
      throw new DomainError('database/target-stale', 'The transaction was opened on a different target generation.', { transactionId })
    }
  }
}
