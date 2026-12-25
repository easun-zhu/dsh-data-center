import type {
  OwnerRef, QueryRunOptions, ResultFetchRequest, ResultId, ResultPage, ResultPageRequest, ResultReleaseRequest,
  ResultSetInfo, RiskLevel, RunCancelResult, RunEvent, RunId, RunSnapshot, RunStart, RunStatusView,
  StatementCategory, TransactionId,
} from '../../shared/types.ts'
import type { CellValue } from '@dsh-data-center/driver-sdk/wire'
import type { ResolvedConnection } from './lease-table.ts'

export interface QueryRuntimeStatement {
  readonly sql: string
  readonly category: StatementCategory
  readonly risk: RiskLevel
  /** Bound parameter values; only parameterised edit statements use them today. */
  readonly params?: readonly CellValue[]
  /** From the authoring profile: a successful run of this statement ends an open transaction. */
  readonly endsTransaction?: boolean
}

export interface QueryRuntimePlan {
  readonly definition: ResolvedConnection
  readonly owner: OwnerRef
  /** Original user script. Every execution re-splits this text with the live session authoring. */
  readonly sourceSql?: string
  readonly statements: readonly QueryRuntimeStatement[]
  readonly options: QueryRunOptions
  readonly transactionId?: TransactionId
  readonly approvalDigest?: string
}

export interface QueryResultStats {
  readonly rows: number
  readonly bytes: number
  readonly truncated: boolean
}

/**
 * Complete application-facing query/result runtime boundary.
 *
 * It owns cross-manager orchestration that must not leak into services: transaction target
 * validation before a run, result ownership checks, source release plus buffer deletion, and
 * terminal result statistics. Services describe the desired operation and never hold a runtime
 * manager or mutate a result/source pair independently.
 */
export interface QueryRuntimePort {
  generationId(definition: ResolvedConnection): string
  startRun(plan: QueryRuntimePlan): Promise<RunStart>
  status(runId: RunId, afterSeq: number, requester?: OwnerRef): RunStatusView
  watch(runId: RunId, afterSeq: number, signal: AbortSignal, requester?: OwnerRef): AsyncIterable<RunEvent>
  cancel(runId: RunId, requester?: OwnerRef): RunCancelResult
  waitForTerminal(runId: RunId, requester?: OwnerRef): Promise<RunSnapshot>
  resultInfo(resultId: ResultId, requester?: OwnerRef): ResultSetInfo
  page(request: ResultPageRequest, requester?: OwnerRef): ResultPage
  fetchMore(request: ResultFetchRequest, requester?: OwnerRef): Promise<ResultPage>
  releaseResult(request: ResultReleaseRequest, requester?: OwnerRef): Promise<void>
  releaseRunResults(runId: RunId, requester?: OwnerRef): Promise<void>
  resultStats(resultIds: readonly ResultId[]): QueryResultStats
}
