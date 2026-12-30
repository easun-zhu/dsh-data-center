/**
 * TaskCenter owns long-running exports: admission by the task quota, state, bounded events and
 * restart reconciliation. Artifact bytes live in the independent ArtifactStore (tmp/final,
 * quota reservation, TTL, reference-counted deletion); TaskCenter only decides which artifacts
 * belong to which task and who may read them. The SQL itself runs as a supervisor run with a
 * streaming sink, so leases, cancellation, grace and destruction follow exactly one discipline.
 * UI and tools only observe; closing a stream never cancels a task.
 */
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import type { DialectRuntime, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/runtime'
import type {
  ArtifactChunk, DownloadArtifactRequest, OwnerRef, PersistedTaskRecord, RunFailure,
  RunId, TaskArtifact, TaskEvent, TaskId, TaskList, TaskState, TaskStatusView, TaskView,
} from '../../shared/types.ts'
import { DomainError, errorMessage } from '../errors.ts'
import { assertOwner, sameOwner } from '../ownership.ts'
import type { RuntimeConfig } from '../config.ts'
import type { TaskRepository } from '../storage/repositories.ts'
import type { RuntimeEnvironment } from './environment.ts'
import { EventJournal, type EventJournalLimits } from './event-journal.ts'
import type { TerminalSink } from '../terminal-processor.ts'
import type { ExecutionSupervisor } from './execution-supervisor.ts'
import { createExportWriter } from './export-writer.ts'
import type { WorkHandle, WorkScheduler } from './work-scheduler.ts'
import type { ArtifactStore, ArtifactWrite } from './artifact-store.ts'
import type { ExportPlan, TaskRuntimePort } from './task-runtime-port.ts'
import { currentTraceId, newTraceId } from '../observability/trace.ts'

/** Export tasks have no run deadline of their own; per-statement timeouts and cancellation still apply. */
const NO_RUN_DEADLINE = Number.MAX_SAFE_INTEGER

interface TaskEntry {
  view: TaskView
  readonly journal: EventJournal<TaskEvent>
  work?: WorkHandle
  runId?: RunId
  /** Set by cancel() when the run has not been started yet; #run honours it before starting. */
  cancelRequested: boolean
  launched: boolean
  finishPromise?: Promise<void>
  persist: Promise<void>
}

type TaskEventInput<E extends TaskEvent = TaskEvent> = E extends unknown ? Omit<E, 'seq' | 'taskId' | 'at' | 'traceId'> : never

function taskFailure(error: unknown): RunFailure {
  if (error instanceof DomainError) return { code: error.code, message: error.message }
  return { code: 'database/internal', message: errorMessage(error) }
}

export class TaskCenter implements TaskRuntimePort {
  readonly #repo: TaskRepository
  readonly #supervisor: ExecutionSupervisor
  readonly #config: () => RuntimeConfig
  readonly #scheduler: RuntimeEnvironment['scheduler']
  readonly #ids: RuntimeEnvironment['ids']
  readonly #work: WorkScheduler
  readonly #terminals: TerminalSink
  readonly #artifacts: ArtifactStore
  readonly #now: () => number
  readonly #logger: RuntimeEnvironment['logger']
  readonly #tasks = new Map<TaskId, TaskEntry>()
  readonly #plans = new Map<TaskId, ExportPlan>()
  readonly #workers = new Set<Promise<void>>()
  #active = 0
  #closed = false
  #counters = { created: 0, succeeded: 0, failed: 0, cancelled: 0, interrupted: 0, queueTimeouts: 0, artifactsDeleted: 0 }
  constructor(
    repo: TaskRepository,
    supervisor: ExecutionSupervisor,
    config: () => RuntimeConfig,
    environment: RuntimeEnvironment,
    work: WorkScheduler,
    artifacts: ArtifactStore,
    terminals: TerminalSink,
  ) {
    this.#repo = repo
    this.#supervisor = supervisor
    this.#config = config
    this.#scheduler = environment.scheduler
    this.#ids = environment.ids
    this.#work = work
    this.#terminals = terminals
    this.#artifacts = artifacts
    this.#logger = environment.logger
    this.#now = () => environment.clock.now()
  }

  async restore(): Promise<void> {
    const now = this.#now()
    const records = this.#repo.list()
    const references = records.flatMap((record) => record.artifacts.map((artifact) => ({ taskId: record.id, artifact })))
    const recovered = await this.#artifacts.restore(references)
    const removed = new Set(recovered.removed)
    for (const record of records) {
      const { schemaVersion: _version, ...view } = record
      const active = view.state === 'queued' || view.state === 'running' || view.state === 'stopping'
      const artifacts = view.artifacts.filter((artifact) => !removed.has(artifact.id))
      let next: TaskView = { ...view, artifacts }
      if (active) {
        next = { ...next, state: 'interrupted', message: 'Interrupted by a host restart; no SQL was resumed.', finishedAt: now }
        this.#counters.interrupted += 1
      }
      const entry = this.#newEntry(next)
      this.#tasks.set(next.id, entry)
      if (!active && artifacts.length !== view.artifacts.length) await this.#persist(entry)
      if (active) {
        this.#emit(entry, { type: 'task/terminal', state: 'interrupted', artifacts: next.artifacts })
        // The durable outbox owns both terminal task persistence and audit. A crash or storage
        // outage between the append and those handlers is recovered by TerminalProcessor.
        await this.#terminals.publishTaskTerminal(entry.view)
      }
    }
  }

  #newEntry(view: TaskView): TaskEntry {
    return { view, journal: new EventJournal(() => this.#now()), cancelRequested: false, launched: false, persist: Promise.resolve() }
  }

  #require(taskId: TaskId): TaskEntry {
    const entry = this.#tasks.get(taskId)
    if (entry === undefined) throw new DomainError('database/task-not-found', `Task "${taskId}" was not found.`, { taskId })
    return entry
  }

  get(taskId: TaskId, requester?: OwnerRef): TaskStatusView {
    const entry = this.#require(taskId)
    if (requester !== undefined) assertOwner(entry.view.owner, requester, 'task', taskId)
    const journal = entry.journal.read(0)
    return { task: entry.view, events: journal.events, minSeq: journal.minSeq, nextSeq: journal.nextSeq, resyncRequired: false }
  }

  list(requester?: OwnerRef): TaskList {
    return {
      tasks: [...this.#tasks.values()].map((entry) => entry.view)
        .filter((view) => requester === undefined || sameOwner(view.owner, requester))
        .sort((a, b) => b.createdAt - a.createdAt),
    }
  }
  artifacts(taskId: TaskId, requester?: OwnerRef): readonly TaskArtifact[] {
    const entry = this.#require(taskId)
    if (requester !== undefined) assertOwner(entry.view.owner, requester, 'task', taskId)
    return entry.view.artifacts
  }
  activeCount(): number { return this.#active }
  queuedCount(): number { return this.#work.queued('tasks') }
  counters(): Readonly<Record<string, number>> { return { ...this.#counters } }

  async startExport(plan: ExportPlan): Promise<TaskView> {
    if (this.#closed) throw new DomainError('database/shutdown', 'The task center is shutting down.')
    const cfg = this.#config()
    const demands = [
      { pool: 'tasks', limit: cfg.tasks.maxConcurrent },
      { pool: 'runs', limit: cfg.query.maxActiveRuns },
    ] as const
    if (!this.#work.canSubmit('tasks', cfg.tasks.queueMax, demands)) {
      throw new DomainError('database/busy', 'Too many active and queued export tasks.')
    }
    const now = this.#now()
    const id = this.#ids.next('task') as TaskId
    const view: TaskView = {
      id, kind: 'export', title: plan.title ?? `Export ${plan.format.toUpperCase()}`, owner: plan.owner,
      scope: plan.definition.scope, generationId: this.#supervisor.generationId(plan.definition), createdAt: now,
      traceId: plan.traceId ?? currentTraceId() ?? newTraceId(),
      state: 'queued', progress: 0, message: 'Queued', counters: {}, artifacts: [],
    }
    const entry = this.#newEntry(view)
    // Do not expose an uncommitted task in memory: a failed initial write must be a clean rejection.
    await this.#repo.put({ schemaVersion: 2, ...view })
    this.#tasks.set(id, entry)
    this.#plans.set(id, plan)
    this.#counters.created += 1
    this.#emit(entry, { type: 'task/state', state: 'queued', message: 'Queued', progress: 0 })
    try {
      entry.work = this.#work.submit({
        id, queueGroup: 'tasks', queueMax: cfg.tasks.queueMax, waitTimeoutMs: cfg.tasks.queueWaitTimeoutMs,
        demands,
        start: () => this.#launch(entry, plan),
        discard: (reason) => this.#discardWork(entry, reason),
      })
    } catch (error) {
      await this.#complete(entry, 'cancelled').catch(() => undefined)
      throw error
    }
    return entry.view
  }

  #launch(entry: TaskEntry, plan: ExportPlan): Promise<void> {
    entry.launched = true
    this.#active += 1
    const worker = this.#run(entry, plan).catch((error) => {
      this.#logger.error?.(`db.task.worker-failed: ${errorMessage(error)}`)
      if (!isTerminal(entry.view.state)) {
        void this.#complete(entry, 'failed', { code: 'database/internal', message: errorMessage(error) }).catch((finishError: unknown) => {
          this.#logger.error?.(`db.task.finish-failed: ${errorMessage(finishError)}`)
        })
      }
    }).finally(() => { this.#workers.delete(worker) })
    this.#workers.add(worker)
    entry.finishPromise = worker
    return worker
  }

  #discardWork(entry: TaskEntry, reason: 'cancelled' | 'timeout' | 'shutdown'): void {
    if (isTerminal(entry.view.state)) return
    if (reason === 'timeout') {
      this.#counters.queueTimeouts += 1
      entry.finishPromise = this.#finishDiscarded(entry, 'failed', { code: 'database/busy', message: 'Timed out waiting for an export task slot.' })
    } else {
      entry.finishPromise = this.#finishDiscarded(entry, 'cancelled')
    }
  }

  #finishDiscarded(entry: TaskEntry, state: 'failed' | 'cancelled', failure?: RunFailure): Promise<void> {
    return this.#complete(entry, state, failure).catch((error: unknown) => {
      this.#logger.error?.(`db.task.finish-failed: task=${entry.view.id} error=${errorMessage(error)}`)
    })
  }

  /** The export body: one supervisor run streams every batch into an ArtifactStore write; this method only owns the task view. */
  async #run(entry: TaskEntry, plan: ExportPlan): Promise<void> {
    let finalState: 'succeeded' | 'failed' | 'cancelled' = 'succeeded'
    let failure: RunFailure | undefined
    let output: ArtifactWrite | undefined
    // Literal rendering depends on session state (sql_mode, NLS), so the writer takes the dialect of
    // the run's own session; the supervisor hands it over through the sink before the first batch.
    let boundDialect: DialectRuntime | undefined
    let boundAuthoring: SqlAuthoringProfile | undefined
    let resultSets = 1
    const exportSettings = this.#config().exports
    const writer = createExportWriter(plan.format, () => {
      if (boundDialect === undefined || boundAuthoring === undefined) throw new DomainError('database/internal', 'The export sink was not bound to a session dialect.')
      return {
        quoteIdentifier: (name) => boundDialect!.quoteIdentifier(name),
        literal: (cell, column) => boundDialect!.literal(cell, column),
        identifierStyle: {
          identifierQuote: boundAuthoring.identifierQuote,
          ...(boundAuthoring.identifierFolding === undefined ? {} : { identifierFolding: boundAuthoring.identifierFolding }),
          ...(boundAuthoring.identifierExtraChars === undefined ? {} : { identifierExtraChars: boundAuthoring.identifierExtraChars }),
          ...(boundAuthoring.identifierLeadingUnderscore === undefined ? {} : { identifierLeadingUnderscore: boundAuthoring.identifierLeadingUnderscore }),
          keywords: boundAuthoring.keywords,
          ...(boundAuthoring.reservedKeywords === undefined ? {} : { reservedKeywords: boundAuthoring.reservedKeywords }),
        },
      }
    }, {
      ...(plan.table === undefined ? {} : { table: plan.table }), ...(plan.rowsPerInsert === undefined ? {} : { rowsPerInsert: plan.rowsPerInsert }), statement: plan.sql,
      csvFormulaGuard: exportSettings.csvFormulaGuard, csvNullText: exportSettings.csvNullText,
    })
    const safeName = sanitizeFilename(plan.filename ?? `export-${entry.view.id}.${writer.extension}`)
    const taskId = entry.view.id
    try {
      if (entry.cancelRequested) throw new TaskCancelled()
      this.#update(entry, { state: 'running', startedAt: this.#now(), message: 'Running', progress: 0 })
      this.#emit(entry, { type: 'task/state', state: 'running', message: 'Running', progress: 0 })
      await this.#persist(entry)
      const cfg = this.#config()
      const maxRows = plan.maxRows ?? Number.MAX_SAFE_INTEGER
      let rowsWritten = 0
      output = await this.#artifacts.beginWrite({ taskId, filename: safeName, mime: writer.mime })
      const write = async (text: string): Promise<void> => { await output!.write(text) }
      let headerWritten = false
      const sink = {
        kind: 'stream' as const,
        bind: (context: { readonly dialect: DialectRuntime; readonly authoring: SqlAuthoringProfile }): void => {
          boundDialect = context.dialect
          boundAuthoring = context.authoring
        },
        resultSets: (count: number): void => { resultSets = count },
        write: async (rows: readonly (readonly CellValue[])[], columns: readonly ColumnMetadata[]): Promise<boolean> => {
          if (!headerWritten) { await write(writer.head(columns)); headerWritten = true }
          let wrote = 0
          for (const row of rows) {
            if (rowsWritten >= maxRows) break
            await write(writer.row(row, columns, rowsWritten))
            rowsWritten += 1
            wrote += 1
          }
          if (wrote > 0) {
            this.#update(entry, { progress: 0.5, counters: { rows: rowsWritten, bytes: output!.bytes }, message: `Exporting ${rowsWritten} rows` })
            await this.#persist(entry)
          }
          return rowsWritten < maxRows
        },
      }
      const started = this.#supervisor.startAdmittedRun({
        definition: plan.definition, owner: { kind: 'task', id: taskId },
        traceId: entry.view.traceId,
        statements: [{ sql: plan.sql, category: 'read', risk: 'read' }],
        options: {
          statementTimeoutMs: cfg.query.statementTimeoutMs, runTimeoutMs: NO_RUN_DEADLINE, cancelGraceMs: cfg.query.cancelGraceMs,
          maxRows: Number.MAX_SAFE_INTEGER, fetchSize: 500, maxBytes: Number.MAX_SAFE_INTEGER, cancelOnDetach: false,
        },
        sink,
      })
      entry.runId = started.runId
      if (entry.cancelRequested) void this.#supervisor.cancel(started.runId, 'user')
      const snapshot = await this.#supervisor.waitForTerminal(started.runId)
      entry.runId = undefined
      if (snapshot.state !== 'completed') {
        finalState = snapshot.state === 'cancelled' ? 'cancelled' : 'failed'
        failure = snapshot.terminal?.error ?? { code: 'database/internal', message: 'The export run did not complete.' }
      } else if (rowsWritten === 0) {
        throw new DomainError('database/bad-request', 'An export needs a statement that returns rows.')
      } else {
        await write(writer.tail(rowsWritten))
        // Values the dialect had no literal for (INSERT exports) were written as NULL; the writer
        // reports one line per affected column, which becomes a warning log line each so the fact
        // is visible in the task log without opening the artifact.
        const notes = writer.notes?.() ?? []
        const artifact = await output.commit()
        output = undefined
        this.#update(entry, { artifacts: [artifact], counters: { rows: rowsWritten, bytes: artifact.bytes }, progress: 1 })
        this.#emit(entry, { type: 'task/artifact', artifact })
        for (const text of notes) this.#emit(entry, { type: 'task/log', level: 'warn', text })
        // Only the first result set of a multi-result statement is written; the task says so.
        const exported = resultSets > 1 ? `Exported ${rowsWritten} rows (the statement returned ${resultSets} result sets; only the first was exported)` : `Exported ${rowsWritten} rows`
        this.#update(entry, { message: notes.length === 0 ? exported : `${exported}; ${notes.length} column(s) had values written as NULL` })
      }
    } catch (error) {
      const cancelled = error instanceof TaskCancelled || entry.view.state === 'stopping'
      finalState = cancelled ? 'cancelled' : 'failed'
      failure = cancelled ? undefined : taskFailure(error)
    }
    // Cancelled or failed: abort the write, which closes and deletes the temp file and releases its
    // reservation. A task cancelled through its run ends here with state 'cancelled' rather than
    // through the catch above.
    if (output !== undefined) await output.abort().catch(() => undefined)
    try {
      if (finalState === 'succeeded') this.#counters.succeeded += 1
      else if (finalState === 'cancelled') this.#counters.cancelled += 1
      else this.#counters.failed += 1
      if (entry.launched) this.#active = Math.max(0, this.#active - 1)
      await this.#complete(entry, finalState, failure)
    } catch (error) {
      this.#logger.error?.(`db.task.finish-failed: ${errorMessage(error)}`)
    }
  }

  async #complete(entry: TaskEntry, state: 'succeeded' | 'failed' | 'cancelled' | 'interrupted', failure?: RunFailure): Promise<void> {
    if (isTerminal(entry.view.state)) return
    const artifacts = state === 'succeeded' ? entry.view.artifacts : []
    this.#update(entry, { state, finishedAt: this.#now(), ...(failure === undefined ? {} : { error: failure }), artifacts, message: state === 'succeeded' ? entry.view.message : (failure?.message ?? entry.view.message) })
    this.#emit(entry, { type: 'task/terminal', state, ...(failure === undefined ? {} : { error: failure }), artifacts })
    this.#plans.delete(entry.view.id)
    // The control outbox stores the complete terminal TaskView first. Its ordered handler persists
    // the tasks-domain snapshot and writes audit, retrying both without a split-write failure window.
    await this.#terminals.publishTaskTerminal(entry.view)
  }

  /** Called by TerminalProcessor after a task terminal is durable in the control outbox. */
  async applyTerminal(task: TaskView): Promise<void> {
    if (!isTerminal(task.state)) throw new DomainError('database/internal', `Task "${task.id}" is not terminal.`, { taskId: task.id })
    const snapshot: PersistedTaskRecord = { schemaVersion: 2, ...task }
    const entry = this.#tasks.get(task.id)
    if (entry === undefined) {
      await this.#repo.put(snapshot)
      return
    }
    entry.view = task
    entry.persist = entry.persist.catch(() => undefined).then(() => this.#repo.put(snapshot))
    await entry.persist
  }

  #update(entry: TaskEntry, patch: Partial<TaskView>): void { entry.view = { ...entry.view, ...patch } }

  #emit(entry: TaskEntry, event: TaskEventInput): void {
    const full = entry.journal.append(
      (seq, at) => ({ ...event, seq, taskId: entry.view.id, at, traceId: entry.view.traceId }) as TaskEvent,
      this.#journalLimits(),
    )
    if (full.type === 'task/state') this.#logger.info?.(`db.task.transition: task=${entry.view.id} kind=${entry.view.kind} state=${full.state} progress=${full.progress}`)
  }

  #journalLimits(): EventJournalLimits<TaskEvent> {
    const cfg = this.#config()
    return {
      maxEntries: cfg.query.eventLogEntries,
      maxBytes: cfg.tasks.logBytes,
      ttlMs: Math.max(cfg.query.eventLogTtlMs, cfg.tasks.artifactTtlMs),
      sizeOf: (event) => JSON.stringify(event).length,
      keep: (event) => event.type === 'task/terminal',
    }
  }

  #persist(entry: TaskEntry): Promise<void> {
    const snapshot: PersistedTaskRecord = { schemaVersion: 2, ...entry.view }
    entry.persist = entry.persist.catch(() => undefined).then(() => this.#repo.put(snapshot))
    return entry.persist
  }

  async *watch(taskId: TaskId, afterSeq: number, signal: AbortSignal, requester?: OwnerRef): AsyncIterable<TaskEvent> {
    const entry = this.#require(taskId)
    if (requester !== undefined) assertOwner(entry.view.owner, requester, 'task', taskId)
    let cursor = afterSeq
    let terminalSeen = false
    let cleanup: (() => void) | undefined
    try {
      while (!terminalSeen && !signal.aborted) {
        // Subscribe before reading the journal: a task event emitted while the consumer is
        // handling a yielded event resolves this promise and the next iteration re-reads.
        const waiter = entry.journal.wait(signal)
        cleanup = waiter.cancel
        try {
          const journal = entry.journal.read(cursor)
          if (journal.resyncRequired) {
            throw new DomainError('database/events-resync-required', 'Some task events were evicted; read the task snapshot again.', { taskId, minSeq: journal.minSeq })
          }
          if (journal.events.length > 0) {
            for (const event of journal.events) {
              cursor = event.seq
              yield event
              if (event.type === 'task/terminal') { terminalSeen = true; break }
              if (signal.aborted) return
            }
            if (terminalSeen) return
            continue
          }
          if (isTerminal(entry.view.state) || signal.aborted) return
          await waiter.promise
        } finally {
          waiter.cancel()
          cleanup = undefined
        }
      }
    } finally {
      cleanup?.()
    }
  }

  /** Cancellation is idempotent; a running task is stopped through its supervisor run, never by touching a lease here. */
  async cancel(taskId: TaskId, requester?: OwnerRef): Promise<TaskView> {
    const entry = this.#require(taskId)
    if (requester !== undefined) assertOwner(entry.view.owner, requester, 'task', taskId)
    if (isTerminal(entry.view.state)) return entry.view
    if (entry.view.state === 'queued') {
      entry.cancelRequested = true
      if (entry.work?.cancel() === true) return entry.view
    }
    entry.cancelRequested = true
    if (entry.view.state === 'running') {
      this.#update(entry, { state: 'stopping', message: 'Stopping' })
      this.#emit(entry, { type: 'task/state', state: 'stopping', message: 'Stopping', progress: entry.view.progress })
      await this.#persist(entry)
    }
    if (entry.runId !== undefined) this.#supervisor.cancel(entry.runId, 'user')
    return entry.view
  }

  /** Tasks whose target generation is being invalidated are cancelled before the supervisor fences their runs. */
  async cancelForConnection(connectionId: string): Promise<void> {
    const affected = [...this.#tasks.values()].filter((entry) => !isTerminal(entry.view.state) && entry.view.scope.connectionId === connectionId)
    await Promise.all(affected.map((entry) => this.cancel(entry.view.id).catch(() => undefined)))
  }

  async deleteArtifact(artifactId: string, requester?: OwnerRef): Promise<void> {
    const hit = this.#artifacts.get(artifactId)
    if (hit === undefined) throw new DomainError('database/artifact-not-found', `Artifact "${artifactId}" was not found or has expired.`, { artifactId })
    const entry = this.#tasks.get(hit.taskId)
    if (requester !== undefined) {
      if (entry === undefined) throw new DomainError('database/permission-denied', 'The artifact owner cannot be verified.', { artifactId })
      assertOwner(entry.view.owner, requester, 'artifact', artifactId)
    }
    const removed = await this.#artifacts.remove(artifactId)
    if (removed === undefined) throw new DomainError('database/artifact-not-found', `Artifact "${artifactId}" was not found or has expired.`, { artifactId })
    if (entry !== undefined) {
      this.#update(entry, { artifacts: entry.view.artifacts.filter((artifact) => artifact.id !== artifactId) })
      await this.#persist(entry)
    }
    this.#counters.artifactsDeleted += 1
  }

  /** Stream an artifact in chunks. Only the task's owner may download it; another owner gets permission-denied. */
  async *downloadArtifact(request: DownloadArtifactRequest, signal: AbortSignal): AsyncIterable<ArtifactChunk> {
    const hit = this.#artifacts.get(request.artifactId)
    if (hit === undefined) throw new DomainError('database/artifact-not-found', `Artifact "${request.artifactId}" was not found.`, { artifactId: request.artifactId })
    const owner = this.#tasks.get(hit.taskId)?.view.owner
    if (owner === undefined || request.requester === undefined) {
      throw new DomainError('database/permission-denied', 'Artifact access requires a verified owner.', { artifactId: request.artifactId })
    }
    assertOwner(owner, request.requester, 'artifact', request.artifactId)
    try {
      yield* this.#artifacts.download(request.artifactId, {
        ...(request.offset === undefined ? {} : { offset: request.offset }), signal,
      })
    } catch (error) {
      if (error instanceof DomainError && error.code === 'database/artifact-expired') await this.#dropArtifactReference(request.artifactId)
      throw error
    }
  }

  /** Drops an artifact the store already removed (expiry discovered on access or sweep) from its task view. */
  async #dropArtifactReference(artifactId: string): Promise<void> {
    let matched = false
    for (const entry of this.#tasks.values()) {
      if (!entry.view.artifacts.some((artifact) => artifact.id === artifactId)) continue
      matched = true
      this.#update(entry, { artifacts: entry.view.artifacts.filter((artifact) => artifact.id !== artifactId) })
      await this.#persist(entry)
    }
    if (matched) this.#counters.artifactsDeleted += 1
  }

  async sweep(now = this.#now()): Promise<void> {
    for (const artifact of await this.#artifacts.removeExpired(now)) await this.#dropArtifactReference(artifact.id)
    // Terminal tasks are history, not permanent state: keep them for the longer of the event-log
    // and artifact retention windows (while any artifact is still alive), then drop the entry and
    // its persisted record. Without this, every export ever started would stay in memory and
    // storage forever.
    const cfg = this.#config()
    const retention = Math.max(cfg.query.eventLogTtlMs, cfg.tasks.artifactTtlMs)
    for (const [id, entry] of [...this.#tasks]) {
      const view = entry.view
      if (!isTerminal(view.state) || view.finishedAt === undefined) continue
      if (now - view.finishedAt <= retention || view.artifacts.length > 0) continue
      // Let the last snapshot write finish so the delete cannot be undone by a late put().
      await entry.persist.catch(() => undefined)
      await this.#repo.delete(id)
      this.#tasks.delete(id)
    }
  }

  /** Bounded: queued tasks are cancelled, running ones through the supervisor; never throws. */
  async shutdown(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    this.#work.shutdown()
    const active = [...this.#tasks.values()].filter((entry) => !isTerminal(entry.view.state))
    await Promise.all(active.map((entry) => this.cancel(entry.view.id)))
    const cfg = this.#config()
    const budget = cfg.query.cancelGraceMs + cfg.connections.closeTimeoutMs * 2
    const settled = await this.#scheduler.race(Promise.allSettled([...this.#workers]), budget)
    if (!settled.ok) this.#logger.error?.(`db.shutdown.task-workers-timeout: ${this.#workers.size} task worker(s) did not settle within ${budget} ms`)
    const finishing = [...this.#tasks.values()].flatMap((entry) => entry.finishPromise === undefined ? [] : [entry.finishPromise])
    if (finishing.length > 0) {
      const completed = await this.#scheduler.race(Promise.allSettled(finishing), budget)
      if (!completed.ok) this.#logger.error?.(`db.shutdown.task-terminals-timeout: ${finishing.length} task terminal(s) were not recorded within ${budget} ms`)
    }
    await Promise.allSettled([...this.#tasks.values()].map((entry) => entry.persist))
  }
}

class TaskCancelled extends Error {}

function isTerminal(state: TaskState): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled' || state === 'interrupted'
}

function sanitizeFilename(value: string): string {
  const cleaned = value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().slice(0, 160)
  return cleaned === '' ? 'export.dat' : cleaned
}
