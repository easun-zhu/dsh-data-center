/**
 * ExecutionSupervisor owns every run worker, its ordered event journal and its terminal state —
 * interactive runs and task (export) runs alike. RPC streams and tools are only subscribers:
 * returning from a stream never runs resource cleanup. A run either stores its final result in the
 * ResultStore (interactive) or streams every batch to a task-owned sink (export); the lease,
 * cancel, grace and terminal discipline are identical for both.
 */
import { randomUUID } from 'node:crypto'
import { DRIVER_ERROR_KINDS, type CellValue, type DriverErrorKind } from '@dsh-data-center/driver-sdk/wire'
import type {
  CancelReason, LeaseDisposition, OwnerRef, QueryRunOptions, ResultId, RiskLevel, RunCancelResult, RunEvent,
  RunFailure, RunId, RunSnapshot, RunStart, RunState, RunStatusView, StatementCategory, StatementSummary,
  TargetScope, TransactionId, TruncatedReason,
} from '../../shared/types.ts'
import { DomainError, driverFailure, errorMessage } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import { DeadlineScheduler, MAX_TIMER_MS, type DeadlineHandle } from './deadline.ts'
import { generationIdFor, type ConnectionManager, type FenceReason, type Lease, type ResolvedConnection } from './connection-manager.ts'
import type { ResultStore } from './result-store.ts'
import type { ResultSourceManager } from './result-sources.ts'
import type { TransactionManager, TransactionPermit } from './transactions.ts'

const MB = 1024 * 1024
const STREAM_FETCH = 500

export interface SupervisorStatement {
  readonly sql: string
  readonly category: StatementCategory
  readonly risk: RiskLevel
  readonly params?: readonly CellValue[]
}

/**
 * Where a run's rows go. Interactive runs use the ResultStore (budgeted, continuable by the UI).
 * A streaming run hands every batch to the sink and keeps fetching until the sink says stop or the
 * cursor is exhausted; it never touches the ResultStore and leaves no continuable source behind.
 */
export type RunSink = { readonly kind: 'result-store' } | {
  readonly kind: 'stream'
  /** Consume one batch; resolve false to stop fetching (the cursor is then closed by the run). */
  write(rows: readonly (readonly CellValue[])[], columns: readonly { readonly name: string }[]): Promise<boolean>
}

export interface SupervisorPlan {
  readonly definition: ResolvedConnection
  readonly owner: OwnerRef
  readonly statements: readonly SupervisorStatement[]
  readonly options: QueryRunOptions
  readonly transactionId?: TransactionId
  readonly approvalDigest?: string
  readonly sink?: RunSink
}

type EventInput<E extends RunEvent = RunEvent> = E extends unknown ? Omit<E, 'seq' | 'runId' | 'at'> : never

interface MutableStatement {
  index: number
  sql: string
  category: StatementCategory
  risk: RiskLevel
  status: StatementSummary['status']
  resultId?: ResultId
  affectedRows?: number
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
  readonly createdAt: number
  startedAt?: number
  finishedAt?: number
  state: RunState
  events: RunEvent[]
  nextSeq: number
  resultIds: ResultId[]
  statements: MutableStatement[]
  terminal?: Extract<RunEvent, { type: 'run/terminal' }>
  abort: AbortController
  cancelReason?: CancelReason
  cancelGraceTimer?: DeadlineHandle
  queueTimer?: DeadlineHandle
  runTimer?: DeadlineHandle
  statementTimer?: DeadlineHandle
  lease?: Lease
  txPermit?: TransactionPermit
  handedOff: boolean
  forcedCancel: boolean
  resolveForceCancel: () => void
  readonly forceCancel: Promise<void>
  readonly notify: Set<() => void>
  readonly terminalPromise: Promise<RunSnapshot>
  resolveTerminal: (snapshot: RunSnapshot) => void
  currentIndex: number
  inQueue: boolean
  launched: boolean
  finishing: boolean
}

class CancellationSignal extends Error {}

function runFailureFromDomain(error: DomainError): RunFailure {
  const details = error.details as { kind?: unknown; driverCode?: unknown; sqlState?: unknown; retryable?: unknown }
  return {
    code: error.code, message: error.message,
    ...(typeof details.kind === 'string' && (DRIVER_ERROR_KINDS as readonly string[]).includes(details.kind) ? { kind: details.kind as DriverErrorKind } : {}),
    ...(typeof details.driverCode === 'string' ? { driverCode: details.driverCode } : {}),
    ...(typeof details.sqlState === 'string' ? { sqlState: details.sqlState } : {}),
    ...(typeof details.retryable === 'boolean' ? { retryable: details.retryable } : {}),
  }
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
function isFatalDriverFailure(failure: RunFailure | undefined): boolean {
  if (failure === undefined) return false
  return failure.code === 'database/timeout' || failure.code === 'database/cancelled' || failure.code === 'database/shutdown'
    || failure.kind === 'disconnect' || failure.kind === 'protocol' || failure.kind === 'unknown' || failure.kind === 'cancelled' || failure.kind === 'timeout'
}

export class ExecutionSupervisor {
  readonly #connections: ConnectionManager
  readonly #store: ResultStore
  readonly #sources: ResultSourceManager
  readonly #transactions: TransactionManager
  readonly #config: () => RuntimeConfig
  readonly #now: () => number
  readonly #logger: { warn?(message: string): void; error?(message: string): void; info?(message: string): void }
  readonly #scheduler: DeadlineScheduler
  readonly #runs = new Map<RunId, RunRecord>()
  readonly #queue: RunRecord[] = []
  readonly #workers = new Set<Promise<void>>()
  #activeWorkers = 0
  #closed = false
  #counters = { started: 0, completed: 0, failed: 0, cancelled: 0, queued: 0, forcedDestroyed: 0 }
  /** Application hooks (history/audit) attach here; failures never affect the terminal transition. */
  onTerminal?: (snapshot: RunSnapshot) => void | Promise<void>

  constructor(connections: ConnectionManager, store: ResultStore, sources: ResultSourceManager, transactions: TransactionManager, config: () => RuntimeConfig, scheduler: DeadlineScheduler, logger: { warn?(message: string): void; error?(message: string): void; info?(message: string): void } = {}, now: () => number = Date.now) {
    this.#connections = connections
    this.#store = store
    this.#sources = sources
    this.#transactions = transactions
    this.#config = config
    this.#logger = logger
    this.#now = now
    this.#scheduler = scheduler
  }

  startRun(plan: SupervisorPlan): Promise<RunStart> {
    if (this.#closed) return Promise.reject(new DomainError('database/shutdown', 'The database runtime is shutting down.'))
    if (plan.statements.length === 0) return Promise.reject(new DomainError('database/bad-request', 'A run needs at least one SQL statement.'))
    const streaming = plan.sink?.kind === 'stream'
    if (streaming && (plan.statements.length !== 1 || plan.transactionId !== undefined)) {
      return Promise.reject(new DomainError('database/bad-request', 'A streaming run executes exactly one autocommit statement.'))
    }
    if (streaming && plan.definition.manifest.features['result.continue']?.available !== true) {
      return Promise.reject(new DomainError('database/unsupported', 'This product cannot stream a result; it needs the result.continue capability.', { featureId: 'result.continue', reason: 'unsupported' }))
    }
    const cfg = this.#config()
    if (this.#activeWorkers >= cfg.query.maxActiveRuns && this.#queue.length >= cfg.query.maxQueuedRuns) {
      return Promise.reject(new DomainError('database/busy', 'Too many active and queued runs.', { active: this.#activeWorkers, queued: this.#queue.length }))
    }
    const now = this.#now()
    const id = `run_${randomUUID()}` as RunId
    let resolveTerminal!: (snapshot: RunSnapshot) => void
    const terminalPromise = new Promise<RunSnapshot>((resolve) => { resolveTerminal = resolve })
    let resolveForceCancel!: () => void
    const forceCancel = new Promise<void>((resolve) => { resolveForceCancel = resolve })
    const run: RunRecord = {
      id, plan, definition: plan.definition, target: plan.definition.scope, generationId: generationIdFor(plan.definition),
      createdAt: now, state: 'queued', events: [], nextSeq: 1, resultIds: [],
      statements: plan.statements.map((statement, index) => ({ index, sql: statement.sql, category: statement.category, risk: statement.risk, status: 'pending' })),
      abort: new AbortController(), handedOff: false, forcedCancel: false, resolveForceCancel, forceCancel,
      notify: new Set(), terminalPromise, resolveTerminal, currentIndex: -1, inQueue: false,
      launched: false, finishing: false,
    }
    this.#runs.set(id, run)
    this.#emit(run, { type: 'run/queued' })
    if (this.#activeWorkers < cfg.query.maxActiveRuns) {
      this.#launch(run)
    } else {
      run.inQueue = true
      this.#queue.push(run)
      this.#counters.queued += 1
      run.queueTimer = this.#scheduler.setTimeout(() => { void this.#queueTimedOut(run) }, cfg.query.queueWaitTimeoutMs)
    }
    return Promise.resolve({ runId: id, state: run.inQueue ? 'queued' : 'running' })
  }

  #launch(run: RunRecord): void {
    run.inQueue = false
    run.launched = true
    run.queueTimer?.clear()
    run.queueTimer = undefined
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
  }

  #pumpQueue(): void {
    if (this.#closed) return
    const cfg = this.#config()
    while (this.#activeWorkers < cfg.query.maxActiveRuns && this.#queue.length > 0) {
      const next = this.#queue.shift()!
      if (next.terminal !== undefined) continue
      if (next.state !== 'queued') continue
      this.#launch(next)
    }
  }

  #queueTimedOut(run: RunRecord): void {
    if (run.state !== 'queued' || run.terminal !== undefined) return
    const index = this.#queue.indexOf(run)
    if (index >= 0) this.#queue.splice(index, 1)
    this.#terminalize(run, 'failed', 'released', { code: 'database/busy', message: 'Timed out waiting for a run slot.' })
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
        const permit = await this.#transactions.checkout(run.plan.transactionId, run.abort.signal)
        run.txPermit = permit
        run.lease = permit.lease
      } else {
        const lease = await this.#connections.acquire(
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
        run.currentIndex = index
        summary.status = 'running'
        const started = this.#now()
        this.#emit(run, { type: 'statement/started', index })
        run.statementTimer = this.#scheduler.setTimeout(() => { void this.#requestCancel(run, 'timeout') }, run.plan.options.statementTimeoutMs)
        const isLast = index === run.plan.statements.length - 1
        const streaming = run.plan.sink?.kind === 'stream'
        const continuable = isLast && run.plan.transactionId === undefined && run.plan.definition.manifest.features['result.continue']?.available === true
        let outcome
        try {
          outcome = await Promise.race([
            this.#connections.execute(lease, {
              sql: planned.sql, ...(planned.params === undefined ? {} : { params: planned.params }),
              maxRows: streaming ? STREAM_FETCH : Math.min(run.plan.options.maxRows, run.plan.options.fetchSize), fetchSize: streaming ? STREAM_FETCH : run.plan.options.fetchSize, offset: 0,
              continuable, signal: run.abort.signal,
            }),
            run.forceCancel.then(() => { throw new CancellationSignal() }),
          ])
        } finally {
          run.statementTimer?.clear()
          run.statementTimer = undefined
        }
        if (run.cancelReason !== undefined) {
          if (outcome.continuation) await this.#connections.continuationFacet(lease)?.close().catch(() => undefined)
          throw new CancellationSignal()
        }
        summary.status = 'completed'
        summary.durationMs = this.#now() - started
        if (outcome.affectedRows !== undefined) summary.affectedRows = outcome.affectedRows
        summary.rowCount = outcome.rows.length
        if (streaming && outcome.columns.length > 0 && isLast) {
          summary.rowCount = await this.#stream(run, lease, outcome)
          // Cancellation may have been requested while batches were streaming; never report it as a completion.
          if (run.cancelReason !== undefined) throw new CancellationSignal()
        } else if (outcome.columns.length > 0) {
          const result = this.#store.create({
            runId: run.id, statementIndex: index, columns: outcome.columns, scope: run.target, generationId: run.generationId,
            ...(outcome.affectedRows === undefined ? {} : { affectedRows: outcome.affectedRows }),
            maxRows: run.plan.options.maxRows, maxBytes: run.plan.options.maxBytes, ttlMs: this.#config().results.ttlMs,
            totalLimitBytes: Math.max(32 * MB, run.plan.options.maxBytes * 4), now: this.#now(),
          })
          const resultId = result.resultId
          summary.resultId = resultId
          run.resultIds.push(resultId)
          this.#emit(run, { type: 'result/created', index, resultId })
          this.#store.append(resultId, outcome.rows)
          let hasMore = outcome.hasMore
          let handedOff = false
          const continuation = outcome.continuation ? this.#connections.continuationFacet(lease) : undefined
          if (hasMore) {
            const feature = run.plan.definition.manifest.features['result.continue']
            const limitMode = feature?.limits !== null && typeof feature?.limits === 'object' ? (feature.limits as { mode?: unknown }).mode : undefined
            const mode = limitMode === 'offset' ? 'offset' : 'cursor'
            if (continuable && continuation !== undefined && feature?.available === true && this.#store.hasRowRoom(resultId)) {
              try {
                this.#sources.attach(resultId, lease, continuation, mode)
                run.lease = undefined
                run.handedOff = true
                handedOff = true
              } catch (error) {
                run.lease = lease
                throw error
              }
            } else {
              const reason: TruncatedReason = !this.#store.hasRowRoom(resultId) ? (this.#store.limitReason(resultId) ?? 'row-limit') : 'statement-limit'
              this.#store.addTruncated(resultId, reason)
              hasMore = false
            }
          }
          if (!handedOff) {
            if (continuation !== undefined) {
              try { await continuation.close() } catch (error) { this.#logger.warn?.(`db.result.cursor-close-failed: ${errorMessage(error)}`) }
            }
            this.#store.setSource(resultId, { hasMore: false, sourceClosed: true, sourceState: 'closed', activeFetch: false })
          }
          const completedInfo = this.#store.info(resultId)
          const truncated = [...completedInfo.truncated]
          this.#emit(run, {
            type: 'statement/completed', index, status: 'completed', rowCount: outcome.rows.length, hasMore: this.#store.info(resultId).hasMore,
            ...(outcome.affectedRows === undefined ? {} : { affectedRows: outcome.affectedRows }), truncated,
          })
        } else {
          this.#emit(run, {
            type: 'statement/completed', index, status: 'completed', rowCount: summary.rowCount, hasMore: false, truncated: [],
            ...(outcome.affectedRows === undefined ? {} : { affectedRows: outcome.affectedRows }),
          })
        }
        if (run.plan.transactionId !== undefined) this.#transactions.noteStatement(run.plan.transactionId, 1)
        } catch (error) {
          // stopOnError=false: a statement's own failure (syntax, constraint, …) is recorded and the batch
          // continues; cancellation and session-fatal failures still end the run here.
          const failure = failureOf(error)
          if (run.plan.options.stopOnError !== false || run.cancelReason !== undefined || error instanceof CancellationSignal || isFatalDriverFailure(failure)) throw error
          this.#markCurrentFailed(run, failure)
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
        // Bounded by the ConnectionManager: a driver that cannot close never pins this worker.
        await this.#connections.release(lease, disposition)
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
  async #stream(run: RunRecord, lease: Lease, first: { readonly rows: readonly (readonly CellValue[])[]; readonly hasMore: boolean; readonly columns: readonly { readonly name: string }[] }): Promise<number> {
    const sink = run.plan.sink
    if (sink?.kind !== 'stream') throw new DomainError('database/internal', 'Streaming run without a sink.')
    let total = first.rows.length
    let more = await sink.write(first.rows, first.columns)
    let hasMore = first.hasMore
    const facet = this.#connections.continuationFacet(lease)
    try {
      while (more && hasMore && run.cancelReason === undefined) {
        if (facet === undefined) throw new DomainError('database/unsupported', 'The driver did not provide a continuation source for streaming.', { featureId: 'result.continue', reason: 'unsupported' })
        const chunk = await Promise.race([
          this.#connections.use(lease, () => facet.fetch({ maxRows: STREAM_FETCH, fetchSize: STREAM_FETCH, signal: run.abort.signal })),
          run.forceCancel.then(() => { throw new CancellationSignal() }),
        ])
        if (chunk.rows.length > 0) { total += chunk.rows.length; more = await sink.write(chunk.rows, first.columns) }
        hasMore = chunk.hasMore && chunk.rows.length > 0
      }
    } finally {
      if (facet !== undefined) await facet.close().catch((error) => { this.#logger.warn?.(`db.result.cursor-close-failed: ${errorMessage(error)}`) })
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

  #emit(run: RunRecord, event: EventInput): void {
    const full = { ...event, seq: run.nextSeq++, runId: run.id, at: this.#now() } as RunEvent
    run.events.push(full)
    this.#trimEvents(run)
    for (const wake of [...run.notify]) wake()
  }

  #trimEvents(run: RunRecord): void {
    const cfg = this.#config()
    while (run.events.length > cfg.query.eventLogEntries && run.events.length > 1) run.events.shift()
    const ttl = run.terminal === undefined ? cfg.query.eventLogTtlMs : Math.max(cfg.query.eventLogTtlMs, cfg.results.ttlMs)
    const cutoff = this.#now() - ttl
    while (run.events.length > 1 && run.events[0]!.at < cutoff && run.events[0] !== run.terminal) run.events.shift()
  }

  #terminalize(run: RunRecord, state: 'completed' | 'failed' | 'cancelled', leaseDisposition: LeaseDisposition, failure?: RunFailure): void {
    if (run.terminal !== undefined) return
    run.state = state
    run.finishedAt = this.#now()
    const terminal: Extract<RunEvent, { type: 'run/terminal' }> = {
      seq: run.nextSeq++, runId: run.id, at: this.#now(), type: 'run/terminal', state, leaseDisposition,
      resultIds: [...run.resultIds], statements: run.statements.map((summary) => ({ ...summary, sql: summary.sql })),
      ...(failure === undefined ? {} : { error: failure }),
    }
    run.terminal = terminal
    run.events.push(terminal)
    this.#trimEvents(run)
    run.queueTimer?.clear()
    run.queueTimer = undefined
    for (const wake of [...run.notify]) wake()
    if (state === 'completed') this.#counters.completed += 1
    else if (state === 'cancelled') this.#counters.cancelled += 1
    else this.#counters.failed += 1
    const rows = terminal.statements.reduce((sum, statement) => sum + (statement.rowCount ?? 0), 0)
    this.#logger.info?.(`db.run.finish: run=${run.id} state=${state} lease=${leaseDisposition} statements=${terminal.statements.length} rows=${rows} durationMs=${Math.max(0, (run.finishedAt ?? this.#now()) - run.createdAt)}${failure === undefined ? '' : ` error=${failure.code}`}`)
    if (run.launched) this.#activeWorkers = Math.max(0, this.#activeWorkers - 1)
    const snapshot = this.#snapshot(run)
    run.resolveTerminal(snapshot)
    try { void Promise.resolve(this.onTerminal?.(snapshot)).catch((error) => this.#logger.warn?.(`db.run.terminal-hook-failed: ${errorMessage(error)}`)) }
    catch (error) { this.#logger.warn?.(`db.run.terminal-hook-failed: ${errorMessage(error)}`) }
    this.#pumpQueue()
  }

  #snapshot(run: RunRecord): RunSnapshot {
    return {
      runId: run.id, state: run.state, target: run.target, generationId: run.generationId, createdAt: run.createdAt,
      ...(run.startedAt === undefined ? {} : { startedAt: run.startedAt }), ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
      resultIds: [...run.resultIds],
      statements: run.statements.map((summary) => ({ ...summary, sql: summary.sql })),
      ...(run.terminal === undefined ? {} : { terminal: run.terminal }),
      ...(run.plan.transactionId === undefined ? {} : { transactionId: run.plan.transactionId }), owner: run.plan.owner,
      ...(run.plan.approvalDigest === undefined ? {} : { approvalDigest: run.plan.approvalDigest }),
    }
  }

  #minSeq(run: RunRecord): number { return run.events[0]?.seq ?? run.nextSeq }

  status(runId: RunId, afterSeq = 0): RunStatusView {
    const run = this.#runs.get(runId)
    if (run === undefined) throw new DomainError('database/run-not-found', `Run "${runId}" was not found.`, { runId })
    const minSeq = this.#minSeq(run)
    const resync = afterSeq < minSeq - 1
    return {
      run: this.#snapshot(run), events: run.events.filter((event) => event.seq > afterSeq), minSeq,
      nextSeq: run.nextSeq, resyncRequired: resync,
    }
  }

  async *watch(runId: RunId, afterSeq: number, signal: AbortSignal): AsyncIterable<RunEvent> {
    let cursor = afterSeq
    let terminalSeen = false
    const run = this.#runs.get(runId)
    if (run === undefined) throw new DomainError('database/run-not-found', `Run "${runId}" was not found.`, { runId })
    let cleanup: (() => void) | undefined
    try {
      while (!terminalSeen && !signal.aborted) {
        // Subscribe before reading the journal: an event emitted while the consumer is handling
        // a yielded event resolves this promise, and the next iteration re-reads from the cursor.
        let wake!: () => void
        const notified = new Promise<void>((resolve) => {
          wake = (): void => { run.notify.delete(wake); signal.removeEventListener('abort', wake); resolve() }
          run.notify.add(wake)
          signal.addEventListener('abort', wake, { once: true })
        })
        const stop = (): void => { run.notify.delete(wake); signal.removeEventListener('abort', wake) }
        cleanup = stop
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
          await notified
        } finally {
          stop()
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

  cancel(runId: RunId, reason: CancelReason = 'user'): RunCancelResult {
    const run = this.#runs.get(runId)
    if (run === undefined) throw new DomainError('database/run-not-found', `Run "${runId}" was not found.`, { runId })
    if (run.terminal !== undefined) return { accepted: false, state: run.state }
    this.#logger.info?.(`db.run.cancel: run=${runId} reason=${reason} state=${run.state}`)
    if (run.inQueue && run.state === 'queued') {
      const index = this.#queue.indexOf(run)
      if (index >= 0) this.#queue.splice(index, 1)
      const cancel = cancellationFailure(reason)
      this.#terminalize(run, cancel.state, 'released', cancel.failure)
      return { accepted: true, state: run.state }
    }
    if (run.finishing) return { accepted: false, state: run.state }
    void this.#requestCancel(run, reason)
    return { accepted: true, state: run.state }
  }

  /** Fence every run of a target before ConnectionManager drains its generations. */
  async cancelRunsForConnection(connectionId: string, reason: CancelReason = 'target-invalidated'): Promise<void> {
    for (const run of [...this.#runs.values()]) {
      if (run.terminal !== undefined || run.target.connectionId !== connectionId) continue
      if (run.inQueue && run.state === 'queued') this.cancel(run.id, reason)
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
      if (run.plan.transactionId !== undefined) {
        void this.#transactions.lose(run.plan.transactionId, cancellationFailure(reason).failure, reason).catch(() => undefined)
      } else if (run.lease !== undefined) {
        this.#connections.fenceLease(run.lease, reason)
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
      try { await this.#connections.destroy(lease, 'shutdown') } catch (error) { this.#logger.warn?.(`db.run.force-cancel-failed: ${errorMessage(error)}`) }
    }
    run.resolveForceCancel()
  }

  /** Wait for a run's terminal snapshot (bounded by its own cancels/timeouts). */
  waitForTerminal(runId: RunId): Promise<RunSnapshot> {
    const run = this.#runs.get(runId)
    if (run === undefined) return Promise.reject(new DomainError('database/run-not-found', `Run "${runId}" was not found.`, { runId }))
    return run.terminalPromise
  }

  activeCount(): number { return this.#activeWorkers }
  queuedCount(): number { return this.#queue.length }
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
    const failure: RunFailure = { code: 'database/shutdown', message: 'The database runtime was shut down.' }
    for (const queued of [...this.#queue]) {
      if (queued.terminal === undefined) {
        this.#markCurrentFailed(queued, failure)
        this.#terminalize(queued, 'failed', 'released', failure)
      }
    }
    this.#queue.length = 0
    const active = [...this.#runs.values()].filter((run) => run.terminal === undefined)
    await Promise.all(active.map((run) => this.#requestCancel(run, 'shutdown')))
    const cfg = this.#config()
    const budget = cfg.query.cancelGraceMs + cfg.connections.closeTimeoutMs * 2
    const settled = await this.#scheduler.race(Promise.allSettled([...this.#workers]), budget)
    if (!settled.ok) this.#logger.error?.(`db.shutdown.workers-timeout: ${this.#workers.size} run worker(s) did not settle within ${budget} ms; their sessions are destroyed by the connection manager`)
    for (const run of this.#runs.values()) {
      run.queueTimer?.clear()
      run.runTimer?.clear()
      run.statementTimer?.clear()
      run.cancelGraceTimer?.clear()
    }
  }
}

export type { FenceReason }
