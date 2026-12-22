/**
 * TaskCenter owns long-running exports: admission by the task quota, state, bounded events,
 * artifact files and restart reconciliation. The SQL itself runs as a supervisor run with a
 * streaming sink, so leases, cancellation, grace and destruction follow exactly one discipline.
 * UI and tools only observe; closing a stream never cancels a task.
 */
import { existsSync, mkdirSync, promises as fs } from 'node:fs'
import { join, resolve } from 'node:path'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import type {
  ArtifactChunk, DownloadArtifactRequest, ExportTaskRequest, OwnerRef, PersistedTaskRecord, RunFailure,
  RunId, TaskArtifact, TaskEvent, TaskId, TaskList, TaskState, TaskStatusView, TaskView,
} from '../../shared/types.ts'
import { DomainError, errorMessage } from '../errors.ts'
import { assertOwner, sameOwner } from '../ownership.ts'
import type { RuntimeConfig } from '../config.ts'
import type { TaskRepository } from '../storage/repositories.ts'
import type { ResolvedConnection } from './lease-table.ts'
import type { RuntimeEnvironment } from './environment.ts'
import type { ExecutionSupervisor } from './execution-supervisor.ts'
import { createExportWriter } from './export-writer.ts'
import type { WorkHandle, WorkScheduler } from './work-scheduler.ts'

const MB = 1024 * 1024
const CHUNK = 64 * 1024
/** Export tasks have no run deadline of their own; per-statement timeouts and cancellation still apply. */
const NO_RUN_DEADLINE = Number.MAX_SAFE_INTEGER

export interface ExportPlan {
  readonly definition: ResolvedConnection
  readonly owner: OwnerRef
  readonly sql: string
  readonly format: ExportTaskRequest['format']
  readonly filename?: string
  readonly maxRows?: number
  readonly title?: string
  /** INSERT target as typed by the user; required for `insert`. */
  readonly table?: string
  readonly rowsPerInsert?: number
}

interface TaskEntry {
  view: TaskView
  readonly events: TaskEvent[]
  nextSeq: number
  readonly notify: Set<() => void>
  work?: WorkHandle
  runId?: RunId
  /** Set by cancel() when the run has not been started yet; #run honours it before starting. */
  cancelRequested: boolean
  launched: boolean
  finishPromise?: Promise<void>
  persist: Promise<void>
  logBytes: number
}

type TaskEventInput<E extends TaskEvent = TaskEvent> = E extends unknown ? Omit<E, 'seq' | 'taskId' | 'at'> : never

function taskFailure(error: unknown): RunFailure {
  if (error instanceof DomainError) return { code: error.code, message: error.message }
  return { code: 'database/internal', message: errorMessage(error) }
}

export class TaskCenter {
  readonly #repo: TaskRepository
  readonly #supervisor: ExecutionSupervisor
  readonly #config: () => RuntimeConfig
  readonly #scheduler: RuntimeEnvironment['scheduler']
  readonly #ids: RuntimeEnvironment['ids']
  readonly #work: WorkScheduler
  readonly #artifactDir: string
  readonly #now: () => number
  readonly #logger: RuntimeEnvironment['logger']
  readonly #tasks = new Map<TaskId, TaskEntry>()
  readonly #plans = new Map<TaskId, ExportPlan>()
  readonly #artifacts = new Map<string, { readonly taskId: TaskId; readonly artifact: TaskArtifact; readonly path: string }>()
  readonly #workers = new Set<Promise<void>>()
  #active = 0
  #closed = false
  #counters = { created: 0, succeeded: 0, failed: 0, cancelled: 0, interrupted: 0, queueTimeouts: 0, artifactsDeleted: 0 }
  /** Application hook (audit) invoked after a terminal state is persisted. */
  onTerminal?: (task: TaskView) => void | Promise<void>

  constructor(
    repo: TaskRepository,
    supervisor: ExecutionSupervisor,
    config: () => RuntimeConfig,
    environment: RuntimeEnvironment,
    work: WorkScheduler,
    artifactDir: string,
  ) {
    this.#repo = repo
    this.#supervisor = supervisor
    this.#config = config
    this.#scheduler = environment.scheduler
    this.#ids = environment.ids
    this.#work = work
    this.#artifactDir = resolve(artifactDir)
    this.#logger = environment.logger
    this.#now = () => environment.clock.now()
    mkdirSync(this.#artifactDir, { recursive: true })
  }

  async restore(): Promise<void> {
    const now = this.#now()
    for (const record of this.#repo.list()) {
      const { schemaVersion: _version, ...view } = record
      const active = view.state === 'queued' || view.state === 'running' || view.state === 'stopping'
      let next: TaskView = { ...view, artifacts: [] }
      for (const artifact of view.artifacts) {
        const path = this.#pathFor(artifact.id)
        if (artifact.expiresAt <= now || !existsSync(path)) { await fs.rm(path, { force: true }).catch(() => undefined); continue }
        next = { ...next, artifacts: [...next.artifacts, artifact] }
        this.#artifacts.set(artifact.id, { taskId: view.id, artifact, path })
      }
      if (active) {
        next = { ...next, state: 'interrupted', message: 'Interrupted by a host restart; no SQL was resumed.', finishedAt: now }
        this.#counters.interrupted += 1
      }
      const entry = this.#newEntry(next)
      this.#tasks.set(next.id, entry)
      if (active) await this.#persist(entry)
    }
    await this.#cleanupExpiredArtifacts(now)
  }

  #newEntry(view: TaskView): TaskEntry {
    return { view, events: [], nextSeq: 1, notify: new Set(), cancelRequested: false, launched: false, persist: Promise.resolve(), logBytes: 0 }
  }

  #pathFor(artifactId: string): string { return join(this.#artifactDir, `${artifactId}.artifact`) }

  #require(taskId: TaskId): TaskEntry {
    const entry = this.#tasks.get(taskId)
    if (entry === undefined) throw new DomainError('database/task-not-found', `Task "${taskId}" was not found.`, { taskId })
    return entry
  }

  get(taskId: TaskId, requester?: OwnerRef): TaskStatusView {
    const entry = this.#require(taskId)
    if (requester !== undefined) assertOwner(entry.view.owner, requester, 'task', taskId)
    const minSeq = entry.events[0]?.seq ?? entry.nextSeq
    return { task: entry.view, events: [...entry.events], minSeq, nextSeq: entry.nextSeq, resyncRequired: false }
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
      state: 'queued', progress: 0, message: 'Queued', counters: {}, artifacts: [],
    }
    const entry = this.#newEntry(view)
    this.#tasks.set(id, entry)
    this.#plans.set(id, plan)
    this.#counters.created += 1
    this.#emit(entry, { type: 'task/state', state: 'queued', message: 'Queued', progress: 0 })
    await this.#persist(entry)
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
      if (!isTerminal(entry.view.state)) void this.#complete(entry, 'failed', { code: 'database/internal', message: errorMessage(error) })
    }).finally(() => { this.#workers.delete(worker) })
    this.#workers.add(worker)
    entry.finishPromise = worker
    return worker
  }

  #discardWork(entry: TaskEntry, reason: 'cancelled' | 'timeout' | 'shutdown'): void {
    if (isTerminal(entry.view.state)) return
    if (reason === 'timeout') {
      this.#counters.queueTimeouts += 1
      entry.finishPromise = this.#complete(entry, 'failed', { code: 'database/busy', message: 'Timed out waiting for an export task slot.' })
    } else {
      entry.finishPromise = this.#complete(entry, 'cancelled')
    }
  }

  /** The export body: one supervisor run streams every batch into the artifact file; this method only owns the file and the task view. */
  async #run(entry: TaskEntry, plan: ExportPlan): Promise<void> {
    let finalState: 'succeeded' | 'failed' | 'cancelled' = 'succeeded'
    let failure: RunFailure | undefined
    let file: Awaited<ReturnType<typeof fs.open>> | undefined
    let tempPath: string | undefined
    let finalPath: string | undefined
    const artifactId = this.#ids.next('art')
    const writer = createExportWriter(plan.format, plan.definition.runtime.dialect, { ...(plan.table === undefined ? {} : { table: plan.table }), ...(plan.rowsPerInsert === undefined ? {} : { rowsPerInsert: plan.rowsPerInsert }) })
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
      let bytes = 0
      tempPath = `${this.#pathFor(artifactId)}.tmp`
      finalPath = this.#pathFor(artifactId)
      file = await fs.open(tempPath, 'w')
      const write = async (text: string | Buffer): Promise<void> => {
        const buffer = typeof text === 'string' ? Buffer.from(text, 'utf8') : text
        bytes += buffer.length
        if (bytes > cfg.tasks.artifactMaxMb * MB) throw new DomainError('database/artifact-quota', 'The export exceeded the per-artifact size limit.')
        await file!.write(buffer)
      }
      let headerWritten = false
      const sink = {
        kind: 'stream' as const,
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
            this.#update(entry, { progress: 0.5, counters: { rows: rowsWritten, bytes }, message: `Exporting ${rowsWritten} rows` })
            await this.#persist(entry)
          }
          return rowsWritten < maxRows
        },
      }
      const started = this.#supervisor.startAdmittedRun({
        definition: plan.definition, owner: { kind: 'task', id: taskId },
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
        await file.close(); file = undefined
        if (bytes > cfg.tasks.artifactMaxMb * MB) throw new DomainError('database/artifact-quota', 'The export exceeded the per-artifact size limit.')
        if (this.#artifactBytes() + bytes > cfg.tasks.artifactTotalMb * MB) throw new DomainError('database/artifact-quota', 'The artifact storage quota is full.')
        await fs.rename(tempPath, finalPath)
        tempPath = undefined
        const now = this.#now()
        const artifact: TaskArtifact = {
          id: artifactId as TaskArtifact['id'], taskId, kind: 'export', filename: safeName,
          mime: writer.mime,
          bytes, createdAt: now, expiresAt: now + cfg.tasks.artifactTtlMs, state: 'ready',
        }
        this.#artifacts.set(artifact.id, { taskId, artifact, path: finalPath })
        finalPath = undefined
        this.#update(entry, { artifacts: [artifact], counters: { rows: rowsWritten, bytes }, progress: 1 })
        this.#emit(entry, { type: 'task/artifact', artifact })
        this.#update(entry, { message: `Exported ${rowsWritten} rows` })
      }
    } catch (error) {
      const cancelled = error instanceof TaskCancelled || entry.view.state === 'stopping'
      finalState = cancelled ? 'cancelled' : 'failed'
      failure = cancelled ? undefined : taskFailure(error)
    }
    // Cancelled or failed: no artifact, no half-written file. (A task cancelled through its run ends
    // here with state 'cancelled' rather than through the catch above.)
    if (finalState !== 'succeeded') {
      if (file !== undefined) { await file.close().catch(() => undefined); file = undefined }
      if (tempPath !== undefined) await fs.rm(tempPath, { force: true }).catch(() => undefined)
      if (finalPath !== undefined) await fs.rm(finalPath, { force: true }).catch(() => undefined)
    }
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

  #artifactBytes(): number {
    let total = 0
    for (const { artifact } of this.#artifacts.values()) total += artifact.bytes
    return total
  }

  async #complete(entry: TaskEntry, state: 'succeeded' | 'failed' | 'cancelled' | 'interrupted', failure?: RunFailure): Promise<void> {
    if (isTerminal(entry.view.state)) return
    const artifacts = state === 'succeeded' ? entry.view.artifacts : []
    this.#update(entry, { state, finishedAt: this.#now(), ...(failure === undefined ? {} : { error: failure }), artifacts, message: state === 'succeeded' ? entry.view.message : (failure?.message ?? entry.view.message) })
    this.#emit(entry, { type: 'task/terminal', state, ...(failure === undefined ? {} : { error: failure }), artifacts })
    await this.#persist(entry)
    this.#plans.delete(entry.view.id)
    try {
      await Promise.resolve(this.onTerminal?.(entry.view)).catch((error) => { this.#logger.warn?.(`db.task.terminal-hook-failed: ${errorMessage(error)}`) })
    } catch (error) { this.#logger.warn?.(`db.task.terminal-hook-failed: ${errorMessage(error)}`) }
  }

  #update(entry: TaskEntry, patch: Partial<TaskView>): void { entry.view = { ...entry.view, ...patch } }

  #emit(entry: TaskEntry, event: TaskEventInput): void {
    const full = { ...event, seq: entry.nextSeq++, taskId: entry.view.id, at: this.#now() } as TaskEvent
    entry.events.push(full)
    if (full.type === 'task/state') this.#logger.info?.(`db.task.transition: task=${entry.view.id} kind=${entry.view.kind} state=${full.state} progress=${full.progress}`)
    const cfg = this.#config()
    // Bounded by entries and bytes: whichever limit is hit first drops the oldest event and marks the log lossy.
    entry.logBytes += JSON.stringify(full).length
    while (entry.events.length > 1 && (entry.events.length > cfg.query.eventLogEntries || entry.logBytes > cfg.tasks.logBytes || entry.events[0]!.at < this.#now() - Math.max(cfg.query.eventLogTtlMs, cfg.tasks.artifactTtlMs))) {
      const dropped = entry.events.shift()!
      entry.logBytes -= JSON.stringify(dropped).length
    }
    for (const wake of [...entry.notify]) wake()
  }

  #persist(entry: TaskEntry): Promise<void> {
    const snapshot: PersistedTaskRecord = { schemaVersion: 1, ...entry.view }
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
        let wake!: () => void
        const notified = new Promise<void>((resolve) => {
          wake = (): void => { entry.notify.delete(wake); signal.removeEventListener('abort', wake); resolve() }
          entry.notify.add(wake)
          signal.addEventListener('abort', wake, { once: true })
        })
        const stop = (): void => { entry.notify.delete(wake); signal.removeEventListener('abort', wake) }
        cleanup = stop
        try {
          const minSeq = entry.events[0]?.seq ?? entry.nextSeq
          if (cursor < minSeq - 1) {
            throw new DomainError('database/events-resync-required', 'Some task events were evicted; read the task snapshot again.', { taskId, minSeq })
          }
          const pending = entry.events.filter((candidate) => candidate.seq > cursor)
          if (pending.length > 0) {
            for (const event of pending) {
              cursor = event.seq
              yield event
              if (event.type === 'task/terminal') { terminalSeen = true; break }
              if (signal.aborted) return
            }
            if (terminalSeen) return
            continue
          }
          if (isTerminal(entry.view.state) || signal.aborted) return
          await notified
        } finally {
          stop()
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
    if (entry !== undefined) {
      this.#update(entry, { artifacts: entry.view.artifacts.filter((artifact) => artifact.id !== artifactId) })
      await this.#persist(entry)
    }
    this.#artifacts.delete(artifactId)
    await fs.rm(hit.path, { force: true }).catch(() => undefined)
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
    if (hit.artifact.expiresAt <= this.#now()) {
      await this.#removeExpiredArtifact(hit.artifact.id, hit.path)
      throw new DomainError('database/artifact-expired', 'The artifact has expired.', { artifactId: request.artifactId })
    }
    const size = hit.artifact.bytes
    let offset = Math.max(0, Math.min(request.offset ?? 0, size))
    const handle = await fs.open(hit.path, 'r')
    try {
      while (offset < size) {
        if (signal.aborted) return
        const length = Math.min(CHUNK, size - offset)
        const buffer = Buffer.alloc(length)
        const { bytesRead } = await handle.read(buffer, 0, length, offset)
        if (bytesRead <= 0) break
        offset += bytesRead
        yield { artifact: hit.artifact, offset: offset - bytesRead, nextOffset: offset, done: offset >= size, base64: buffer.subarray(0, bytesRead).toString('base64') }
      }
      if (size === 0) yield { artifact: hit.artifact, offset: 0, nextOffset: 0, done: true, base64: '' }
    } finally { await handle.close() }
  }

  async #removeExpiredArtifact(artifactId: string, path: string): Promise<void> {
    if (!this.#artifacts.delete(artifactId)) return
    await fs.rm(path, { force: true }).catch(() => undefined)
    for (const entry of this.#tasks.values()) {
      if (entry.view.artifacts.some((artifact) => artifact.id === artifactId)) {
        this.#update(entry, { artifacts: entry.view.artifacts.filter((artifact) => artifact.id !== artifactId) })
        await this.#persist(entry)
      }
    }
    this.#counters.artifactsDeleted += 1
  }

  async #cleanupExpiredArtifacts(now: number): Promise<void> {
    for (const [id, hit] of [...this.#artifacts]) {
      if (hit.artifact.expiresAt <= now) await this.#removeExpiredArtifact(id, hit.path)
    }
  }

  async sweep(now = this.#now()): Promise<void> { await this.#cleanupExpiredArtifacts(now) }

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
