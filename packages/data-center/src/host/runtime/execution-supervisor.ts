/**
 * ExecutionSupervisor owns every run worker, its ordered event journal and its terminal state —
 * interactive runs and task (export) runs alike. RPC streams and tools are only subscribers:
 * returning from a stream never runs resource cleanup. A run either stores its final result in the
 * ResultStore (interactive) or streams every batch to a task-owned sink (export); the lease,
 * cancel, grace and terminal discipline are identical for both.
 */
import { DRIVER_ERROR_KINDS, type CellValue, type DriverErrorDetails, type DriverErrorKind, type StatementOutcome } from '@dsh-data-center/driver-sdk/wire'
import type { DialectRuntime, ResultSet, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/runtime'
import type {
  CancelReason, LeaseDisposition, ObservedDiagnostic, OwnerRef, QueryRunOptions, ResultId, RiskLevel, RunCancelResult, RunEvent,
  RunFailure, RunId, RunSnapshot, RunStart, RunState, RunStatusView, StatementCategory, StatementSummary,
  TargetScope, TransactionId, TruncatedReason,
} from '../../shared/types.ts'
import { DomainError, errorMessage } from '../errors.ts'
import { assertOwner } from '../ownership.ts'
import type { RuntimeConfig } from '../config.ts'
import { MAX_TIMER_MS, type DeadlineHandle } from './deadline.ts'
import type { RuntimeEnvironment } from './environment.ts'
import { EventJournal, type EventJournalLimits } from './event-journal.ts'
import type { TerminalSink } from '../terminal-processor.ts'
import type { FenceReason, Lease, ResolvedConnection } from './lease-table.ts'
import type { SessionRuntime } from './session-runtime.ts'
import type { ResultStore } from './result-store.ts'
import { deriveMaxCellBytes } from './result-store.ts'
import type { ResultSourceManager } from './result-sources.ts'
import type { TransactionManager, TransactionPermit } from './transactions.ts'
import type { WorkHandle, WorkScheduler } from './work-scheduler.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import { currentTraceId, newTraceId } from '../observability/trace.ts'
import { classifySql, splitSql } from '../application/query-rules.ts'

const MB = 1024 * 1024
const STREAM_FETCH = 500

export interface SupervisorStatement {
  readonly sql: string
  readonly category: StatementCategory
  readonly risk: RiskLevel
  readonly params?: readonly CellValue[]
  /** Known up front from the authoring profile: a successful run of this statement ends an open transaction. */
  readonly endsTransaction?: boolean
}

/**
 * Where a run's rows go. Interactive runs use the ResultStore (budgeted, continuable by the UI).
 * A streaming run hands every batch to the sink and keeps fetching until the sink says stop or the
 * cursor is exhausted; it never touches the ResultStore and leaves no continuable source behind.
 */
export type RunSink = { readonly kind: 'result-store' } | {
  readonly kind: 'stream'
  /** Called once the run holds its lease, before the first batch: hands over the session-bound SQL facts. */
  bind?(context: { readonly dialect: DialectRuntime; readonly authoring: SqlAuthoringProfile }): void
  /** Called once the statement's results are known: how many rows result sets it produced (the sink receives only the first). */
  resultSets?(count: number): void
  /** Consume one batch; resolve false to stop fetching (the cursor is then closed by the run). */
  write(rows: readonly (readonly CellValue[])[], columns: readonly { readonly name: string }[]): Promise<boolean>
}

export interface SupervisorPlan {
  readonly definition: ResolvedConnection
  readonly owner: OwnerRef
  /** Original user script, retained so a live lexical change cannot hide a boundary in an old slice. */
  readonly sourceSql?: string
  readonly statements: readonly SupervisorStatement[]
  readonly options: QueryRunOptions
  readonly transactionId?: TransactionId
  readonly approvalDigest?: string
  readonly sink?: RunSink
  /** Explicit trace override; otherwise the calling trace scope (or a new id) is captured. */
  readonly traceId?: string
}

type EventInput<E extends RunEvent = RunEvent> = E extends unknown ? Omit<E, 'seq' | 'runId' | 'at' | 'traceId'> : never

interface MutableStatement {
  index: number
  sql: string
  category: StatementCategory
  risk: RiskLevel
  status: StatementSummary['status']
  endsTransaction?: boolean
  resultId?: ResultId
  resultIds?: ResultId[]
  affectedRows?: number
  changedRows?: number
  commandTag?: string
  outParams?: Readonly<Record<string, CellValue>>
  diagnostics?: ObservedDiagnostic[]
  rowCount?: number
  durationMs?: number
  error?: RunFailure
}

interface RunRecord {
  readonly id: RunId
  readonly plan: SupervisorPlan
  readonly definition: ResolvedConnection
  readonly target: TargetScope
  readonly generationId: string
  readonly traceId: string
  readonly createdAt: number
  startedAt?: number
  finishedAt?: number
  state: RunState
  readonly journal: EventJournal<RunEvent>
  resultIds: ResultId[]
  statements: MutableStatement[]
  terminal?: Extract<RunEvent, { type: 'run/terminal' }>
  abort: AbortController
  cancelReason?: CancelReason
  cancelGraceTimer?: DeadlineHandle
  runTimer?: DeadlineHandle
  statementTimer?: DeadlineHandle
  work?: WorkHandle
  lease?: Lease
  txPermit?: TransactionPermit
  handedOff: boolean
  forcedCancel: boolean
  resolveForceCancel: () => void
  readonly forceCancel: Promise<void>
  readonly terminalPromise: Promise<RunSnapshot>
  resolveTerminal: (snapshot: RunSnapshot) => void
  rejectTerminal: (error: unknown) => void
  currentIndex: number
  launched: boolean
  finishing: boolean
}

class CancellationSignal extends Error {}

function runFailureFromDomain(error: DomainError): RunFailure {
  const details = error.details as { kind?: unknown; driverCode?: unknown; sqlState?: unknown; retryable?: unknown; details?: unknown }
  return {
    code: error.code, message: error.message,
    ...(typeof details.kind === 'string' && (DRIVER_ERROR_KINDS as readonly string[]).includes(details.kind) ? { kind: details.kind as DriverErrorKind } : {}),
    ...(typeof details.driverCode === 'string' ? { driverCode: details.driverCode } : {}),
    ...(typeof details.sqlState === 'string' ? { sqlState: details.sqlState } : {}),
    ...(typeof details.retryable === 'boolean' ? { retryable: details.retryable } : {}),
    ...(driverDetailsOf(details.details)),
  }
}

/** The structured server facts (`constraint`, `table`, `column`, `hint`, `position`) when the driver attached a well-formed record. */
function driverDetailsOf(value: unknown): { details?: DriverErrorDetails } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const record = value as Record<string, unknown>
  const out: Record<string, string | number> = {}
  for (const key of ['constraint', 'table', 'column', 'hint'] as const) if (typeof record[key] === 'string') out[key] = record[key] as string
  if (typeof record.position === 'number' && Number.isInteger(record.position) && record.position > 0) out.position = record.position
  return Object.keys(out).length === 0 ? {} : { details: out as unknown as DriverErrorDetails }
}

function failureOf(error: unknown): RunFailure {
  if (error instanceof DomainError) return runFailureFromDomain(error)
  return { code: 'database/internal', message: errorMessage(error) }
}

function cancellationFailure(reason: CancelReason): { readonly state: 'failed' | 'cancelled'; readonly failure: RunFailure } {
  switch (reason) {
    case 'timeout': return { state: 'failed', failure: { code: 'database/timeout', message: 'The statement or the run timed out.' } }
    case 'target-invalidated': return { state: 'failed', failure: { code: 'database/target-stale', message: 'The target changed while this run was active.' } }
    case 'shutdown': return { state: 'failed', failure: { code: 'database/shutdown', message: 'The database runtime was shut down.' } }
    case 'user': case 'client-disconnected': return { state: 'cancelled', failure: { code: 'database/cancelled', message: 'The run was cancelled.' } }
  }
}

/** Failures after which a transaction's state is unknown and must be lost rather than left open. */
/** True when the primary result is a read that left a cursor open on the continuation facet. */
function cursorOpen(outcome: StatementOutcome): boolean {
  const primary = outcome.results[0]
  return primary?.kind === 'rows' && primary.hasMore
}

/** Server messages of every result set of an outcome, with stable Host event identity. */
function collectDiagnostics(outcome: StatementOutcome, eventPrefix: string): ObservedDiagnostic[] {
  const diagnostics: ObservedDiagnostic[] = []
  for (const set of outcome.results) {
    for (const warning of set.warnings) diagnostics.push({ ...warning, eventId: `${eventPrefix}:d${diagnostics.length}` })
  }
  return diagnostics
}

function isFatalDriverFailure(failure: RunFailure | undefined): boolean {
  if (failure === undefined) return false
  return failure.code === 'database/timeout' || failure.code === 'database/cancelled' || failure.code === 'database/shutdown'
    || failure.kind === 'disconnect' || failure.kind === 'protocol' || failure.kind === 'unknown' || failure.kind === 'cancelled' || failure.kind === 'timeout'
}

export class ExecutionSupervisor {
  readonly #sessionRuntime: SessionRuntime
  readonly #store: ResultStore
  readonly #sources: ResultSourceManager
  readonly #transactions: TransactionManager
  readonly #config: () => RuntimeConfig
  readonly #now: () => number
  readonly #logger: RuntimeEnvironment['logger']
  readonly #scheduler: RuntimeEnvironment['scheduler']
  readonly #ids: RuntimeEnvironment['ids']
  readonly #work: WorkScheduler
  readonly #terminals: TerminalSink
  readonly #runs = new Map<RunId, RunRecord>()
  readonly #workers = new Set<Promise<void>>()
  readonly #publications = new Set<Promise<void>>()
  #activeWorkers = 0
  #closed = false
  #counters = { started: 0, completed: 0, failed: 0, cancelled: 0, queued: 0, forcedDestroyed: 0 }
  constructor(
    sessionRuntime: SessionRuntime,
    store: ResultStore,
    sources: ResultSourceManager,
    transactions: TransactionManager,
    config: () => RuntimeConfig,
    environment: RuntimeEnvironment,
    work: WorkScheduler,
    terminals: TerminalSink,
  ) {
    this.#sessionRuntime = sessionRuntime
    this.#store = store
    this.#sources = sources
    this.#transactions = transactions
    this.#config = config
    this.#logger = environment.logger
    this.#now = () => environment.clock.now()
    this.#scheduler = environment.scheduler
    this.#ids = environment.ids
    this.#work = work
    this.#terminals = terminals
  }

  /** Runtime-owned target identity; callers never derive public IDs from target material. */
  generationId(definition: ResolvedConnection): string { return this.#sessionRuntime.generationId(definition) }

  startRun(plan: SupervisorPlan): Promise<RunStart> {
    const rejection = this.#validatePlan(plan)
    if (rejection !== undefined) return Promise.reject(rejection)
    const cfg = this.#config()
    const demands = [{ pool: 'runs', limit: cfg.query.maxActiveRuns }] as const
    if (!this.#work.canSubmit('runs', cfg.query.maxQueuedRuns, demands)) {
      return Promise.reject(new DomainError('database/busy', 'Too many active and queued runs.', { active: this.#activeWorkers, queued: this.#work.queued('runs') }))
    }
    const run = this.#createRun(plan)
    try {
      run.work = this.#work.submit({
        id: run.id, queueGroup: 'runs', queueMax: cfg.query.maxQueuedRuns, waitTimeoutMs: cfg.query.queueWaitTimeoutMs,
        demands,
        start: () => this.#launch(run),
        discard: (reason) => this.#discardWork(run, reason),
      })
    } catch (error) {
      this.#runs.delete(run.id)
      throw error
    }
    if (run.work.state === 'queued') this.#counters.queued += 1
    return Promise.resolve({ runId: run.id, state: run.state === 'running' ? 'running' : 'queued' })
  }

  /**
   * Launch a run whose `runs` capacity was already reserved by the shared WorkScheduler (used by
   * TaskCenter, whose export work atomically reserves both the task and run pools).
   */
  startAdmittedRun(plan: SupervisorPlan): RunStart {
    if (this.#closed) throw new DomainError('database/shutdown', 'The database runtime is shutting down.')
    const rejection = this.#validatePlan(plan)
    if (rejection !== undefined) throw rejection
    const run = this.#createRun(plan)
    this.#launch(run)
    return { runId: run.id, state: run.state === 'running' ? 'running' : 'queued' }
  }

  #validatePlan(plan: SupervisorPlan): DomainError | undefined {
    if (this.#closed) return new DomainError('database/shutdown', 'The database runtime is shutting down.')
    if (plan.statements.length === 0) return new DomainError('database/bad-request', 'A run needs at least one SQL statement.')
    const streaming = plan.sink?.kind === 'stream'
    if (streaming && (plan.statements.length !== 1 || plan.transactionId !== undefined)) {
      return new DomainError('database/bad-request', 'A streaming run executes exactly one autocommit statement.')
    }
    if (streaming && plan.definition.manifest.features[FEATURE_SLICES.result.continue]?.available !== true) {
      return new DomainError('database/unsupported', 'This product cannot stream a result; it needs the result.continue capability.', { featureId: FEATURE_SLICES.result.continue, reason: 'unsupported' })
    }
    return undefined
  }

  #createRun(plan: SupervisorPlan): RunRecord {
    const now = this.#now()
    const id = this.#ids.next('run') as RunId
    const traceId = plan.traceId ?? currentTraceId() ?? newTraceId()
    let resolveTerminal!: (snapshot: RunSnapshot) => void
    let rejectTerminal!: (error: unknown) => void
    const terminalPromise = new Promise<RunSnapshot>((resolve, reject) => { resolveTerminal = resolve; rejectTerminal = reject })
    // Waiters that never call waitForTerminal must not turn a shutdown abandonment into an
    // unhandled rejection; consumers still observe the rejection through terminalPromise.
    void terminalPromise.catch(() => undefined)
    let resolveForceCancel!: () => void
    const forceCancel = new Promise<void>((resolve) => { resolveForceCancel = resolve })
    const run: RunRecord = {
      id, plan, definition: plan.definition, target: plan.definition.scope, generationId: this.#sessionRuntime.generationId(plan.definition),
      traceId, createdAt: now, state: 'queued', journal: new EventJournal(() => this.#now()), resultIds: [],
      statements: plan.statements.map((statement, index) => ({
        index, sql: statement.sql, category: statement.category, risk: statement.risk, status: 'pending',
        ...(statement.endsTransaction === undefined ? {} : { endsTransaction: statement.endsTransaction }),
      })),
      abort: new AbortController(), handedOff: false, forcedCancel: false, resolveForceCancel, forceCancel,
      terminalPromise, resolveTerminal, rejectTerminal, currentIndex: -1, launched: false, finishing: false,
    }
    this.#runs.set(id, run)
    this.#emit(run, { type: 'run/queued' })
    return run
  }

  #launch(run: RunRecord): Promise<void> {
    run.launched = true
    this.#activeWorkers += 1
    this.#counters.started += 1
    const worker = this.#execute(run).catch((error) => {
      // #execute handles normal errors itself; this is a last-resort failure of the supervisor.
      this.#logger.error?.(`db.run.worker-failed: ${errorMessage(error)}`)
      if (run.terminal === undefined) {
        void this.#sources.invalidateResults(run.resultIds, 'closed').catch(() => undefined)
        this.#terminalize(run, 'failed', 'destroyed', { code: 'database/internal', message: errorMessage(error) })
      }
    }).finally(() => { this.#workers.delete(worker) })
    this.#workers.add(worker)
    return worker
  }

  #discardWork(run: RunRecord, reason: 'cancelled' | 'timeout' | 'shutdown'): void {
    if (run.terminal !== undefined) return
    if (reason === 'timeout') {
      this.#terminalize(run, 'failed', 'released', { code: 'database/busy', message: 'Timed out waiting for a run slot.' })
      return
    }
    if (reason === 'shutdown') {
      this.#terminalize(run, 'failed', 'released', { code: 'database/shutdown', message: 'The database runtime shut down.' })
      return
    }
    const cancel = cancellationFailure(run.cancelReason ?? 'user')
    this.#terminalize(run, cancel.state, 'released', cancel.failure)
  }

  async #execute(run: RunRecord): Promise<void> {
    let terminalState: 'completed' | 'failed' | 'cancelled' = 'completed'
    let failure: RunFailure | undefined
    let disposition: LeaseDisposition = 'released'
    try {
      run.state = 'running'
      run.startedAt = this.#now()
      this.#emit(run, { type: 'run/started', generationId: run.generationId })
      // A plan may opt out of the run deadline by asking for more than any timer can represent.
      if (run.plan.options.runTimeoutMs < MAX_TIMER_MS) run.runTimer = this.#scheduler.setTimeout(() => { void this.#requestCancel(run, 'timeout') }, run.plan.options.runTimeoutMs)

      if (run.plan.transactionId !== undefined) {
        const permit = await this.#transactions.checkout(run.plan.transactionId, run.abort.signal, run.plan.owner)
        run.txPermit = permit
        run.lease = permit.lease
      } else {
        const lease = await this.#sessionRuntime.acquire(
          run.definition, run.plan.owner.kind === 'task' ? 'task-run' : 'ephemeral-run', run.plan.owner, run.abort.signal,
        )
        run.lease = lease
      }
      if (run.cancelReason !== undefined) throw new CancellationSignal()

      for (let index = 0; index < run.plan.statements.length; index += 1) {
        if (run.cancelReason !== undefined) throw new CancellationSignal()
        try {
        const planned = run.plan.statements[index]!
        const summary = run.statements[index]!
        const lease = run.lease
        if (lease === undefined) throw new DomainError('database/internal', 'The run lost its session lease.')
        // Session facts can change between statements (for example `SET sql_mode` in a script).
        // Re-run the exact classification with the live authoring facts before every execution;
        // an escalating risk/category invalidates the prepared statement instead of trusting it.
        const liveAuthoring = this.#sessionRuntime.authoringOf(lease)
        const liveSlices = splitSql(run.plan.sourceSql ?? planned.sql, liveAuthoring)
        if (run.plan.sourceSql !== undefined) {
          // Re-split the whole script, not just the previously chosen slice. A mode change can turn
          // bytes that used to be inside a string into a separator followed by a new statement.
          const matches = liveSlices.length === run.plan.statements.length && liveSlices.every((slice, at) => {
            const expected = run.plan.statements[at]!
            return slice.sql === expected.sql && slice.category === expected.category && slice.risk === expected.risk
          })
          if (!matches) {
            throw new DomainError('database/approval-stale', 'The live SQL boundaries or classification changed with the session lexical settings; re-run the script.', {
              plannedStatements: run.plan.statements.length, liveStatements: liveSlices.length,
              plannedCategory: planned.category, liveCategories: liveSlices.map((slice) => slice.category),
            })
          }
        } else {
          const actual = liveSlices.length === 1 ? classifySql(liveAuthoring, planned.sql) : undefined
          if (liveSlices.length !== 1 || liveSlices[0]!.sql !== planned.sql || actual === undefined
            || actual.risk !== planned.risk || actual.category !== planned.category) {
            throw new DomainError('database/approval-stale', 'The SQL classification changed with the session lexical settings; re-run the statement.', {
              plannedCategory: planned.category, liveCategories: liveSlices.map((slice) => slice.category),
              plannedRisk: planned.risk, liveRisks: liveSlices.map((slice) => slice.risk),
            })
          }
        }
        run.currentIndex = index
        summary.status = 'running'
        const started = this.#now()
        this.#emit(run, { type: 'statement/started', index })
        run.statementTimer = this.#scheduler.setTimeout(() => { void this.#requestCancel(run, 'timeout') }, run.plan.options.statementTimeoutMs)
        const isLast = index === run.plan.statements.length - 1
        const streaming = run.plan.sink?.kind === 'stream'
        const continuable = isLast && run.plan.transactionId === undefined && run.plan.definition.manifest.features[FEATURE_SLICES.result.continue]?.available === true
        let outcome
        try {
          outcome = await Promise.race([
            this.#sessionRuntime.execute(lease, {
              sql: planned.sql, ...(planned.params === undefined ? {} : { params: planned.params }),
              maxRows: streaming ? STREAM_FETCH : Math.min(run.plan.options.maxRows, run.plan.options.fetchSize), fetchSize: streaming ? STREAM_FETCH : run.plan.options.fetchSize, offset: 0,
              continuable,
              // The driver bounds the statement itself (server-side timeout) and cuts any single value
              // at an eighth of the result budget; core still races its own deadline.
              timeoutMs: run.plan.options.statementTimeoutMs,
              maxBytes: run.plan.options.maxBytes,
              ...(deriveMaxCellBytes(run.plan.options.maxBytes) === undefined ? {} : { maxCellBytes: deriveMaxCellBytes(run.plan.options.maxBytes) }),
              signal: run.abort.signal,
            }),
            run.forceCancel.then(() => { throw new CancellationSignal() }),
          ])
        } finally {
          run.statementTimer?.clear()
          run.statementTimer = undefined
        }
        if (run.cancelReason !== undefined) {
          if (cursorOpen(outcome)) await this.#sessionRuntime.closeContinuation(lease).catch(() => undefined)
          throw new CancellationSignal()
        }
        // One statement yields at least one result: a read's rows, a DML/DDL status, or several of
        // either (`CALL`, anonymous blocks). Every rows result becomes a result set of its own
        // (same statement, increasing resultIndex); a status result anywhere supplies the affected-row
        // count; OUT parameters and server messages go into the statement summary.
        const primary = outcome.results[0]!
        const status = outcome.results.find((set): set is Extract<typeof set, { kind: 'status' }> => set.kind === 'status')
        const rowsResults = outcome.results.filter((set): set is Extract<typeof set, { kind: 'rows' }> => set.kind === 'rows')
        const rowsResult = rowsResults[0]
        const affectedRows = status?.affectedRows
        const commandTag = primary.commandTag
        const diagnostics = collectDiagnostics(outcome, `${run.id}:statement:${index}`)
        summary.status = 'completed'
        summary.durationMs = this.#now() - started
        if (affectedRows !== undefined) summary.affectedRows = affectedRows
        if (status?.changedRows !== undefined) summary.changedRows = status.changedRows
        summary.commandTag = commandTag
        if (outcome.outParams !== undefined) summary.outParams = outcome.outParams
        if (diagnostics.length > 0) summary.diagnostics = diagnostics
        summary.rowCount = rowsResult?.rows.length ?? 0
        summary.resultIds = []
        const recordCreated = (resultId: ResultId, resultIndex: number): void => {
          if (summary.resultIds === undefined) summary.resultIds = []
          summary.resultIds.push(resultId)
          if (resultIndex === 0) summary.resultId = resultId
          run.resultIds.push(resultId)
          this.#emit(run, { type: 'result/created', index, resultId, resultIndex })
        }
        if (rowsResult !== undefined && streaming && isLast) {
          // An export streams the primary result set; later sets of a multi-result statement are
          // not part of the file and are reported.
          if (run.plan.sink?.kind === 'stream') run.plan.sink.resultSets?.(rowsResults.length)
          summary.rowCount = await this.#stream(run, lease, rowsResult, diagnostics)
          if (diagnostics.length > 0) summary.diagnostics = diagnostics
          if (rowsResults.length > 1) {
            this.#logger.warn?.(`db.export.multi-result: statement ${String(index)} returned ${String(rowsResults.length)} result sets; only the first was exported`)
          }
          // Cancellation may have been requested while batches were streaming; never report it as a completion.
          if (run.cancelReason !== undefined) throw new CancellationSignal()
        } else if (rowsResult !== undefined) {
          const created: { resultId: ResultId; hasMore: boolean }[] = []
          rowsResults.forEach((set, resultIndex) => {
            const result = this.#store.create({
              runId: run.id, owner: run.plan.owner, statementIndex: index, resultIndex, columns: set.columns, scope: run.target, generationId: run.generationId,
              ...(affectedRows === undefined ? {} : { affectedRows }), commandTag,
              maxRows: run.plan.options.maxRows, maxBytes: run.plan.options.maxBytes, ttlMs: this.#config().results.ttlMs,
              totalLimitBytes: Math.max(32 * MB, run.plan.options.maxBytes * 4), now: this.#now(),
            })
            const resultId = result.resultId
            recordCreated(resultId, resultIndex)
            const appended = this.#store.append(resultId, set.rows)
            // The store's verdict ends a set: a row that did not fit is a cut, whatever the driver says.
            created.push({ resultId, hasMore: set.hasMore && appended.truncated.length === 0 })
          })
          const pending = created.filter((entry) => entry.hasMore)
          let hasMore = pending.length > 0
          let handedOff = false
          // `hasMore` is the only continuation switch; the facet check guards a driver that set it without a cursor.
          const continuation = hasMore && this.#sessionRuntime.hasContinuation(lease)
          if (hasMore) {
            const feature = run.plan.definition.manifest.features[FEATURE_SLICES.result.continue]
            const limitMode = feature?.limits !== null && typeof feature?.limits === 'object' ? (feature.limits as { mode?: unknown }).mode : undefined
            const nextResultSet = feature?.limits !== null && typeof feature?.limits === 'object' ? (feature.limits as { nextResultSet?: unknown }).nextResultSet === true : false
            const mode = limitMode === 'offset' ? 'offset' : 'cursor'
            // The cursor sits on the first set that still has rows; later pending sets ride on it through `next()`,
            // and a set the driver reveals only after the queue drains is created on the same statement.
            const active = pending[0]!
            let spawned = created.length
            const spawn = (set: ResultSet): ResultId => {
              const result = this.#store.create({
                runId: run.id, owner: run.plan.owner, statementIndex: index, resultIndex: spawned++, columns: set.kind === 'rows' ? set.columns : [],
                scope: run.target, generationId: run.generationId, commandTag: set.commandTag,
                ...(set.kind === 'status' ? { affectedRows: set.affectedRows } : {}),
                maxRows: run.plan.options.maxRows, maxBytes: run.plan.options.maxBytes, ttlMs: this.#config().results.ttlMs,
                totalLimitBytes: Math.max(32 * MB, run.plan.options.maxBytes * 4), now: this.#now(),
              })
              if (set.kind === 'rows') this.#store.append(result.resultId, [])
              recordCreated(result.resultId, result.resultIndex)
              return result.resultId
            }
            if (continuable && continuation && feature?.available === true && this.#store.hasRowRoom(active.resultId)) {
              try {
                this.#sources.attach(active.resultId, lease, mode, pending.slice(1).map((entry) => entry.resultId),
                  this.#sessionRuntime.hasNext(lease) && nextResultSet ? spawn : undefined)
                run.lease = undefined
                run.handedOff = true
                handedOff = true
              } catch (error) {
                run.lease = lease
                throw error
              }
            } else {
              for (const entry of pending) {
                const reason: TruncatedReason = !this.#store.hasRowRoom(entry.resultId) ? (this.#store.limitReason(entry.resultId) ?? 'row-limit') : 'statement-limit'
                this.#store.addTruncated(entry.resultId, reason)
                this.#store.setSource(entry.resultId, { hasMore: false, sourceClosed: true, sourceState: 'closed', activeFetch: false })
              }
              hasMore = false
            }
          }
          if (!handedOff) {
            if (continuation) {
              try { await this.#sessionRuntime.closeContinuation(lease) } catch (error) { this.#logger.warn?.(`db.result.cursor-close-failed: ${errorMessage(error)}`) }
            }
            for (const entry of created) this.#store.setSource(entry.resultId, { hasMore: false, sourceClosed: true, sourceState: 'closed', activeFetch: false })
          } else {
            // Sets that arrived complete are closed at once; only the pending ones stay open.
            for (const entry of created.filter((candidate) => !candidate.hasMore)) {
              this.#store.setSource(entry.resultId, { hasMore: false, sourceClosed: true, sourceState: 'closed', activeFetch: false })
            }
          }
          const truncated = created.flatMap((entry) => this.#store.info(entry.resultId).truncated)
          const anyHasMore = created.some((entry) => this.#store.info(entry.resultId).hasMore)
          this.#emit(run, {
            type: 'statement/completed', index, status: 'completed', rowCount: summary.rowCount, hasMore: anyHasMore,
            commandTag, ...(affectedRows === undefined ? {} : { affectedRows }), ...(status?.changedRows === undefined ? {} : { changedRows: status.changedRows }),
            resultIds: created.map((entry) => entry.resultId), ...(outcome.outParams === undefined ? {} : { outParams: outcome.outParams }),
            ...(diagnostics.length === 0 ? {} : { diagnostics }), truncated: [...new Set(truncated)],
          })
        } else {
          this.#emit(run, {
            type: 'statement/completed', index, status: 'completed', rowCount: summary.rowCount, hasMore: false, truncated: [],
            commandTag, ...(affectedRows === undefined ? {} : { affectedRows }), ...(status?.changedRows === undefined ? {} : { changedRows: status.changedRows }),
            resultIds: [], ...(outcome.outParams === undefined ? {} : { outParams: outcome.outParams }), ...(diagnostics.length === 0 ? {} : { diagnostics }),
          })
        }
        // Server truth after the statement: an implicit commit (DDL) ends the transaction here.
        await this.#recheckTransaction(run, lease)
        } catch (error) {
          // stopOnError=false: a statement's own failure (syntax, constraint, …) is recorded and the batch
          // continues; cancellation and session-fatal failures still end the run here.
          const failure = failureOf(error)
          if (run.cancelReason !== undefined || error instanceof CancellationSignal || isFatalDriverFailure(failure)) throw error
          if (run.plan.options.stopOnError !== false) {
            // The statement failed but the session is intact: a failed statement may still have aborted
            // the transaction block, and the view should say so before the user decides what to do.
            if (run.lease !== undefined) await this.#recheckTransaction(run, run.lease, 0)
            throw error
          }
          this.#markCurrentFailed(run, failure)
          if (run.lease !== undefined) await this.#recheckTransaction(run, run.lease, 0)
        }
      }
    } catch (error) {
      if (run.cancelReason !== undefined) {
        const cancel = cancellationFailure(run.cancelReason)
        terminalState = cancel.state
        failure = cancel.failure
      } else {
        terminalState = 'failed'
        failure = failureOf(error)
      }
      this.#markCurrentFailed(run, failure)
      if (run.plan.transactionId !== undefined && isFatalDriverFailure(failure)) {
        await this.#transactions.lose(run.plan.transactionId, failure, run.cancelReason ?? 'target-invalidated').catch((loseError) => { this.#logger.warn?.(`db.tx.lose-failed: ${errorMessage(loseError)}`) })
      }
    }
    try {
      run.finishing = true
      run.runTimer?.clear()
      run.statementTimer?.clear()
      run.cancelGraceTimer?.clear()
      for (const summary of run.statements) {
        if (summary.status === 'pending') summary.status = 'skipped'
        if (summary.status === 'running') { summary.status = 'failed'; summary.error = failure }
      }
      if (run.txPermit !== undefined) {
        run.txPermit.finish()
        run.txPermit = undefined
        run.lease = undefined
      } else if (run.lease !== undefined) {
        const lease = run.lease
        run.lease = undefined
        disposition = run.forcedCancel || (terminalState === 'failed' && isFatalDriverFailure(failure)) ? 'destroyed' : 'released'
        // Bounded by SessionRuntime: a driver that cannot close never pins this worker.
        await this.#sessionRuntime.release(lease, disposition)
      }
      // A failed or cancelled run never keeps a continuable source, even if the handoff already happened.
      if (run.handedOff && terminalState !== 'completed') {
        await this.#sources.invalidateResults(run.resultIds, 'closed').catch(() => undefined)
        run.handedOff = false
        disposition = 'destroyed'
      }
      if (run.handedOff) disposition = 'held-for-result-feed'
      this.#terminalize(run, terminalState, disposition, failure)
    } catch (error) {
      this.#logger.error?.(`db.run.finish-failed: ${errorMessage(error)}`)
      if (run.terminal === undefined) {
        void this.#sources.invalidateResults(run.resultIds, 'closed').catch(() => undefined)
        this.#terminalize(run, 'failed', 'destroyed', { code: 'database/internal', message: errorMessage(error) })
      }
    }
  }

  /** Stream every remaining batch to the sink; the cursor is always closed here, never handed off. Returns the total row count. */
  async #stream(run: RunRecord, lease: Lease, first: { readonly rows: readonly (readonly CellValue[])[]; readonly hasMore: boolean; readonly columns: readonly { readonly name: string }[] }, diagnostics: ObservedDiagnostic[] = []): Promise<number> {
    const sink = run.plan.sink
    if (sink?.kind !== 'stream') throw new DomainError('database/internal', 'Streaming run without a sink.')
    sink.bind?.({ dialect: this.#sessionRuntime.dialectOf(lease), authoring: this.#sessionRuntime.authoringOf(lease) })
    let total = first.rows.length
    let more = await sink.write(first.rows, first.columns)
    let hasMore = first.hasMore
    const hasContinuation = this.#sessionRuntime.hasContinuation(lease)
    const maxCellBytes = deriveMaxCellBytes(run.plan.options.maxBytes)
    try {
      while (more && hasMore && run.cancelReason === undefined) {
        if (!hasContinuation) throw new DomainError('database/unsupported', 'The driver did not provide a continuation source for streaming.', { featureId: FEATURE_SLICES.result.continue, reason: 'unsupported' })
        const chunk = await Promise.race([
          this.#sessionRuntime.use(lease, (session) => {
            const continuation = session.continuation
            if (continuation === undefined) throw new DomainError('database/unsupported', 'The driver did not provide a continuation source for streaming.', { featureId: FEATURE_SLICES.result.continue, reason: 'unsupported' })
            const remainingRunMs = Math.max(1, (run.startedAt ?? this.#now()) + run.plan.options.runTimeoutMs - this.#now())
            return continuation.fetch({
              maxRows: STREAM_FETCH, fetchSize: STREAM_FETCH, maxBytes: run.plan.options.maxBytes,
              timeoutMs: Math.max(1, Math.min(run.plan.options.statementTimeoutMs, remainingRunMs)),
              ...(maxCellBytes === undefined ? {} : { maxCellBytes }), signal: run.abort.signal,
            })
          }),
          run.forceCancel.then(() => { throw new CancellationSignal() }),
        ])
        if (chunk.warnings !== undefined) {
          for (const warning of chunk.warnings) diagnostics.push({ ...warning, eventId: `${run.id}:statement:${String(run.currentIndex)}:stream:d${diagnostics.length}` })
        }
        if (chunk.rows.length > 0) { total += chunk.rows.length; more = await sink.write(chunk.rows, first.columns) }
        hasMore = chunk.hasMore && chunk.rows.length > 0
      }
    } finally {
      if (hasContinuation) await this.#sessionRuntime.closeContinuation(lease).catch((error) => { this.#logger.warn?.(`db.result.cursor-close-failed: ${errorMessage(error)}`) })
    }
    return total
  }

  #markCurrentFailed(run: RunRecord, failure: RunFailure): void {
    const current = run.statements[run.currentIndex]
    if (current === undefined || current.status !== 'running') return
    current.status = 'failed'
    current.error = failure
    this.#emit(run, { type: 'statement/failed', index: current.index, error: failure })
  }

  /**
   * Server truth after a statement of a managed transaction: an aborted transaction block is flagged
   * in the view, and a statement that ended the transaction on its own (DDL on a product that commits
   * implicitly) disposes it right here. The run keeps the lease and goes on in autocommit, releasing
   * the lease itself when it finishes; a status the driver cannot report fails the run like a
   * statement failure, because the transaction's state is then unknown. `count` is 0 after a failed
   * statement: only statements that completed count.
   */
  async #recheckTransaction(run: RunRecord, lease: Lease, count = 1): Promise<void> {
    const transactionId = run.plan.transactionId
    if (transactionId === undefined || run.txPermit === undefined) return
    try {
      const status = await this.#sessionRuntime.use(lease, async (session) => {
        const transaction = session.transaction
        if (transaction === undefined) throw new DomainError('database/internal', 'The session lost its transaction facet.')
        return transaction.status()
      })
      if (await this.#transactions.noteStatement(transactionId, count, status)) {
        run.txPermit.finish()
        run.txPermit = undefined
      }
    } catch (error) {
      // A status read that fails is not a reason to keep the last known transaction state. Mark it
      // lost and destroy the physical session so no later statement can commit an untracked block.
      const failure = failureOf(error)
      await this.#transactions.lose(transactionId, failure, 'shutdown').catch((loseError) => {
        this.#logger.warn?.(`db.tx.lose-after-status-failed: ${errorMessage(loseError)}`)
      })
      throw error
    }
  }

  #emit(run: RunRecord, event: EventInput): void {
    run.journal.append(
      (seq, at) => ({ ...event, seq, runId: run.id, at, traceId: run.traceId }) as RunEvent,
      this.#journalLimits(run.terminal !== undefined),
    )
  }

  #trimEvents(run: RunRecord): void {
    run.journal.trim(this.#journalLimits(run.terminal !== undefined))
  }

  #journalLimits(terminal: boolean): EventJournalLimits<RunEvent> {
    const cfg = this.#config()
    return {
      maxEntries: cfg.query.eventLogEntries,
      ttlMs: terminal ? Math.max(cfg.query.eventLogTtlMs, cfg.results.ttlMs) : cfg.query.eventLogTtlMs,
      keep: (event) => event.type === 'run/terminal',
    }
  }

  #terminalize(run: RunRecord, state: 'completed' | 'failed' | 'cancelled', leaseDisposition: LeaseDisposition, failure?: RunFailure): void {
    if (run.terminal !== undefined) return
    run.state = state
    run.finishedAt = this.#now()
    const terminalInput: EventInput<Extract<RunEvent, { type: 'run/terminal' }>> = {
      type: 'run/terminal', state, leaseDisposition,
      resultIds: [...run.resultIds], statements: run.statements.map((summary) => ({ ...summary, sql: summary.sql })),
      ...(failure === undefined ? {} : { error: failure }),
    }
    const terminal = run.journal.append(
      (seq, at) => ({ ...terminalInput, seq, runId: run.id, at, traceId: run.traceId }) as Extract<RunEvent, { type: 'run/terminal' }>,
      this.#journalLimits(true),
    ) as Extract<RunEvent, { type: 'run/terminal' }>
    run.terminal = terminal
    if (state === 'completed') this.#counters.completed += 1
    else if (state === 'cancelled') this.#counters.cancelled += 1
    else this.#counters.failed += 1
    const rows = terminal.statements.reduce((sum, statement) => sum + (statement.rowCount ?? 0), 0)
    this.#logger.info?.(`db.run.finish: run=${run.id} state=${state} lease=${leaseDisposition} statements=${terminal.statements.length} rows=${rows} durationMs=${Math.max(0, (run.finishedAt ?? this.#now()) - run.createdAt)}${failure === undefined ? '' : ` error=${failure.code}`}`)
    if (run.launched) this.#activeWorkers = Math.max(0, this.#activeWorkers - 1)
    const snapshot = this.#snapshot(run)
    // The terminal becomes observable to waiters only after its outbox record is durable. A
    // storage failure retries inside TerminalProcessor; the promise rejects only when shutdown
    // abandons the wait, and then waitForTerminal rejects instead of reporting a lost terminal.
    const publication = this.#terminals.publishRunTerminal(snapshot).then(
      () => { run.resolveTerminal(snapshot) },
      (error: unknown) => {
        this.#logger.error?.(`db.run.terminal-unrecorded: run=${run.id} error=${errorMessage(error)}`)
        run.rejectTerminal(error)
      },
    )
    this.#publications.add(publication)
    void publication.finally(() => { this.#publications.delete(publication) })
  }

  #snapshot(run: RunRecord): RunSnapshot {
    return {
      runId: run.id, state: run.state, target: run.target, generationId: run.generationId, traceId: run.traceId, createdAt: run.createdAt,
      ...(run.startedAt === undefined ? {} : { startedAt: run.startedAt }), ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
      resultIds: [...run.resultIds],
      statements: run.statements.map((summary) => ({ ...summary, sql: summary.sql })),
      ...(run.terminal === undefined ? {} : { terminal: run.terminal }),
      ...(run.plan.transactionId === undefined ? {} : { transactionId: run.plan.transactionId }), owner: run.plan.owner,
      ...(run.plan.approvalDigest === undefined ? {} : { approvalDigest: run.plan.approvalDigest }),
    }
  }

  status(runId: RunId, afterSeq = 0, requester?: OwnerRef): RunStatusView {
    const run = this.#runs.get(runId)
    if (run === undefined) throw new DomainError('database/run-not-found', `Run "${runId}" was not found.`, { runId })
    if (requester !== undefined) assertOwner(run.plan.owner, requester, 'run', runId)
    const journal = run.journal.read(afterSeq)
    return {
      run: this.#snapshot(run), events: journal.events, minSeq: journal.minSeq,
      nextSeq: journal.nextSeq, resyncRequired: journal.resyncRequired,
    }
  }

  async *watch(runId: RunId, afterSeq: number, signal: AbortSignal, requester?: OwnerRef): AsyncIterable<RunEvent> {
    let cursor = afterSeq
    let terminalSeen = false
    const run = this.#runs.get(runId)
    if (run === undefined) throw new DomainError('database/run-not-found', `Run "${runId}" was not found.`, { runId })
    if (requester !== undefined) assertOwner(run.plan.owner, requester, 'run', runId)
    let cleanup: (() => void) | undefined
    try {
      while (!terminalSeen && !signal.aborted) {
        // Subscribe before reading the journal: an event emitted while the consumer is handling
        // a yielded event resolves this promise, and the next iteration re-reads from the cursor.
        const waiter = run.journal.wait(signal)
        cleanup = waiter.cancel
        try {
          const status = this.status(runId, cursor)
          if (status.resyncRequired) {
            throw new DomainError('database/events-resync-required', 'Some run events were evicted; reconcile with runStatus.', { runId, minSeq: status.minSeq })
          }
          if (status.events.length > 0) {
            for (const event of status.events) {
              cursor = event.seq
              yield event
              if (event.type === 'run/terminal') { terminalSeen = true; break }
              if (signal.aborted) return
            }
            if (terminalSeen) return
            continue
          }
          if (status.run.terminal !== undefined || signal.aborted) return
          await waiter.promise
        } finally {
          waiter.cancel()
          cleanup = undefined
        }
      }
    } finally {
      cleanup?.()
      if (!terminalSeen && run.plan.options.cancelOnDetach) {
        void this.cancel(runId, 'client-disconnected')
      }
    }
  }

  cancel(runId: RunId, reason: CancelReason = 'user', requester?: OwnerRef): RunCancelResult {
    const run = this.#runs.get(runId)
    if (run === undefined) throw new DomainError('database/run-not-found', `Run "${runId}" was not found.`, { runId })
    if (requester !== undefined) assertOwner(run.plan.owner, requester, 'run', runId)
    if (run.terminal !== undefined) return { accepted: false, state: run.state }
    this.#logger.info?.(`db.run.cancel: run=${runId} reason=${reason} state=${run.state}`)
    if (run.state === 'queued') {
      run.cancelReason = reason
      if (run.work?.cancel() === true) return { accepted: true, state: run.state }
    }
    if (run.finishing) return { accepted: false, state: run.state }
    void this.#requestCancel(run, reason)
    return { accepted: true, state: run.state }
  }

  /** Fence every run of a target before SessionRuntime drains its generations. */
  async cancelRunsForConnection(connectionId: string, reason: CancelReason = 'target-invalidated'): Promise<void> {
    for (const run of [...this.#runs.values()]) {
      if (run.terminal !== undefined || run.target.connectionId !== connectionId) continue
      if (run.state === 'queued') this.cancel(run.id, reason)
      else await this.#requestCancel(run, reason)
    }
  }

  async #requestCancel(run: RunRecord, reason: CancelReason): Promise<void> {
    if (run.terminal !== undefined || run.finishing) return
    if (run.cancelReason === undefined) {
      run.cancelReason = reason
      run.state = 'stopping'
      this.#emit(run, { type: 'run/stopping', reason })
      run.abort.abort()
      // A run whose transaction ended implicitly holds its lease directly, like an autocommit run.
      if (run.plan.transactionId !== undefined && run.txPermit !== undefined) {
        void this.#transactions.lose(run.plan.transactionId, cancellationFailure(reason).failure, reason).catch(() => undefined)
      } else if (run.lease !== undefined) {
        this.#sessionRuntime.fenceLease(run.lease, reason)
      }
      const grace = Math.max(1, run.plan.options.cancelGraceMs)
      run.cancelGraceTimer = this.#scheduler.setTimeout(() => { void this.#forceCancel(run) }, grace)
    }
  }

  async #forceCancel(run: RunRecord): Promise<void> {
    if (run.terminal !== undefined) return
    run.forcedCancel = true
    this.#counters.forcedDestroyed += 1
    const lease = run.lease
    if (lease !== undefined) {
      try { await this.#sessionRuntime.destroy(lease, 'shutdown') } catch (error) { this.#logger.warn?.(`db.run.force-cancel-failed: ${errorMessage(error)}`) }
    }
    run.resolveForceCancel()
  }

  /**
   * Wait for a run's terminal snapshot (bounded by its own cancels/timeouts). The promise resolves
   * only once the terminal outbox record is durable; it rejects if shutdown abandons recording it.
   */
  waitForTerminal(runId: RunId): Promise<RunSnapshot> {
    const run = this.#runs.get(runId)
    if (run === undefined) return Promise.reject(new DomainError('database/run-not-found', `Run "${runId}" was not found.`, { runId }))
    return run.terminalPromise
  }

  activeCount(): number { return this.#activeWorkers }
  queuedCount(): number { return this.#work.queued('runs') }
  counters(): Readonly<Record<string, number>> { return { ...this.#counters } }

  async sweep(now = this.#now()): Promise<void> {
    const cfg = this.#config()
    for (const run of [...this.#runs.values()]) {
      this.#trimEvents(run)
      if (run.terminal !== undefined) {
        const retention = Math.max(cfg.query.eventLogTtlMs, cfg.results.ttlMs)
        if (now - (run.finishedAt ?? now) > retention && this.#store.listRun(run.id).length === 0) this.#runs.delete(run.id)
      }
    }
  }

  /** Bounded: cancel everything, wait for the grace plus one close, and never throw. */
  async shutdown(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    this.#work.shutdown()
    const active = [...this.#runs.values()].filter((run) => run.terminal === undefined)
    await Promise.all(active.map((run) => this.#requestCancel(run, 'shutdown')))
    const cfg = this.#config()
    const budget = cfg.query.cancelGraceMs + cfg.connections.closeTimeoutMs * 2
    const settled = await this.#scheduler.race(Promise.allSettled([...this.#workers]), budget)
    if (!settled.ok) this.#logger.error?.(`db.shutdown.workers-timeout: ${this.#workers.size} run worker(s) did not settle within ${budget} ms; their sessions are destroyed by the connection manager`)
    const pending = [...this.#publications]
    if (pending.length > 0) {
      const recorded = await this.#scheduler.race(Promise.allSettled(pending), budget)
      if (!recorded.ok) this.#logger.error?.(`db.shutdown.run-terminals-timeout: ${this.#publications.size} run terminal(s) were not durably recorded within ${budget} ms`)
    }
    for (const run of this.#runs.values()) {
      run.runTimer?.clear()
      run.statementTimer?.clear()
      run.cancelGraceTimer?.clear()
    }
  }
}

export type { FenceReason }
