/**
 * TaskCenter owns long-running exports: state, bounded events, cancellation, artifact files and
 * restart reconciliation. UI and tools only observe; closing a stream never cancels a task.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, promises as fs } from 'node:fs'
import { join, resolve } from 'node:path'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { clipboardValue } from '@dsh-data-center/driver-sdk/cells'
import type {
  ArtifactChunk, DownloadArtifactRequest, ExportTaskRequest, OwnerRef, PersistedTaskRecord, RunFailure,
  TaskArtifact, TaskEvent, TaskId, TaskList, TaskState, TaskStatusView, TaskView,
} from '../../shared/types.ts'
import { DomainError, driverFailure, errorMessage } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { TaskRepository } from '../storage/repositories.ts'
import { generationIdFor, type ConnectionManager, type Lease, type ResolvedConnection } from './connection-manager.ts'
import { withDeadline } from './deadline.ts'

const MB = 1024 * 1024
const FETCH = 5_000
const CHUNK = 64 * 1024

export interface ExportPlan {
  readonly definition: ResolvedConnection
  readonly owner: OwnerRef
  readonly sql: string
  readonly format: ExportTaskRequest['format']
  readonly filename?: string
  readonly maxRows?: number
  readonly title?: string
}

interface TaskEntry {
  view: TaskView
  readonly events: TaskEvent[]
  nextSeq: number
  readonly notify: Set<() => void>
  readonly abort: AbortController
  readonly forceCancel: Promise<void>
  readonly resolveForceCancel: () => void
  queueTimer?: ReturnType<typeof setTimeout>
  cancelGraceTimer?: ReturnType<typeof setTimeout>
  lease?: Lease
  inQueue: boolean
  launched: boolean
  forced: boolean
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
  readonly #connections: ConnectionManager
  readonly #config: () => RuntimeConfig
  readonly #artifactDir: string
  readonly #now: () => number
  readonly #logger: { warn?(message: string): void; error?(message: string): void }
  readonly #tasks = new Map<TaskId, TaskEntry>()
  readonly #queue: TaskEntry[] = []
  readonly #artifacts = new Map<string, { readonly taskId: TaskId; readonly artifact: TaskArtifact; readonly path: string }>()
  readonly #workers = new Set<Promise<void>>()
  #active = 0
  #closed = false
  #counters = { created: 0, succeeded: 0, failed: 0, cancelled: 0, interrupted: 0, queueTimeouts: 0, artifactsDeleted: 0 }
  /** Application hook (audit) invoked after a terminal state is persisted. */
  onTerminal?: (task: TaskView) => void | Promise<void>

  constructor(repo: TaskRepository, connections: ConnectionManager, config: () => RuntimeConfig, artifactDir: string, logger: { warn?(message: string): void; error?(message: string): void } = {}, now: () => number = Date.now) {
    this.#repo = repo
    this.#connections = connections
    this.#config = config
    this.#artifactDir = resolve(artifactDir)
    this.#logger = logger
    this.#now = now
    mkdirSync(this.#artifactDir, { recursive: true })
  }

  async restore(): Promise<void> {
    const cfg = this.#config()
    const now = this.#now()
    for (const record of this.#repo.list()) {
      const { schemaVersion: _version, ...view } = record
      let active = view.state === 'queued' || view.state === 'running' || view.state === 'stopping'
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
    await this.#cleanupExpiredArtifacts(now, cfg)
  }

  #newEntry(view: TaskView): TaskEntry {
    let resolveForceCancel!: () => void
    const forceCancel = new Promise<void>((resolve) => { resolveForceCancel = resolve })
    return {
      view, events: [], nextSeq: 1, notify: new Set(), abort: new AbortController(), forceCancel, resolveForceCancel,
      inQueue: false, launched: false, forced: false, persist: Promise.resolve(), logBytes: 0,
    }
  }

  #pathFor(artifactId: string): string { return join(this.#artifactDir, `${artifactId}.artifact`) }

  #require(taskId: TaskId): TaskEntry {
    const entry = this.#tasks.get(taskId)
    if (entry === undefined) throw new DomainError('database/task-not-found', `Task "${taskId}" was not found.`, { taskId })
    return entry
  }

  get(taskId: TaskId): TaskStatusView {
    const entry = this.#require(taskId)
    return { task: entry.view, events: [...entry.events], minSeq: entry.events[0]?.seq ?? entry.nextSeq, nextSeq: entry.nextSeq, resyncRequired: false }
  }

  list(): TaskList { return { tasks: [...this.#tasks.values()].map((entry) => entry.view).sort((a, b) => b.createdAt - a.createdAt) } }
  artifacts(taskId: TaskId): readonly TaskArtifact[] { return this.#require(taskId).view.artifacts }
  activeCount(): number { return this.#active }
  queuedCount(): number { return this.#queue.length }
  counters(): Readonly<Record<string, number>> { return { ...this.#counters } }

  async startExport(plan: ExportPlan): Promise<TaskView> {
    if (this.#closed) throw new DomainError('database/shutdown', 'The task center is shutting down.')
    const cfg = this.#config()
    if (this.#active >= cfg.tasks.maxConcurrent && this.#queue.length >= cfg.tasks.queueMax) {
      throw new DomainError('database/busy', 'Too many active and queued export tasks.')
    }
    const now = this.#now()
    const id = `task_${randomUUID()}` as TaskId
    const view: TaskView = {
      id, kind: 'export', title: plan.title ?? `Export ${plan.format.toUpperCase()}`, owner: plan.owner,
      scope: plan.definition.scope, generationId: generationIdFor(plan.definition), createdAt: now,
      state: 'queued', progress: 0, message: 'Queued', counters: {}, artifacts: [],
    }
    const entry = this.#newEntry(view)
    this.#tasks.set(id, entry)
    this.#plans.set(id, plan)
    this.#counters.created += 1
    this.#emit(entry, { type: 'task/state', state: 'queued', message: 'Queued', progress: 0 })
    await this.#persist(entry)
    if (this.#active < cfg.tasks.maxConcurrent) this.#launch(entry, plan)
    else {
      entry.inQueue = true
      this.#queue.push(entry)
      const timer = setTimeout(() => {
        if (entry.view.state !== 'queued' || entry.view.id === undefined) return
        const index = this.#queue.indexOf(entry)
        if (index >= 0) this.#queue.splice(index, 1)
        this.#counters.queueTimeouts += 1
        void this.#complete(entry, 'failed', { code: 'database/busy', message: 'Timed out waiting for an export task slot.' })
      }, cfg.tasks.queueWaitTimeoutMs)
      entry.queueTimer = timer
    }
    return entry.view
  }

  #launch(entry: TaskEntry, plan: ExportPlan): void {
    entry.inQueue = false
    entry.launched = true
    if (entry.queueTimer !== undefined) { clearTimeout(entry.queueTimer); entry.queueTimer = undefined }
    this.#active += 1
    const worker = this.#run(entry, plan).catch((error) => {
      this.#logger.error?.(`db.task.worker-failed: ${errorMessage(error)}`)
      if (!isTerminal(entry.view.state)) void this.#complete(entry, 'failed', { code: 'database/internal', message: errorMessage(error) })
    }).finally(() => { this.#workers.delete(worker) })
    this.#workers.add(worker)
    entry.finishPromise = worker
  }

  #pump(): void {
    const cfg = this.#config()
    while (!this.#closed && this.#active < cfg.tasks.maxConcurrent && this.#queue.length > 0) {
      const next = this.#queue.shift()!
      if (isTerminal(next.view.state)) continue
      // A queued task's plan is retained on its internal record by startExport's closure. The
      // queue is only filled from startExport, so launch is wired there with a weak map.
      const plan = this.#plans.get(next.view.id)
      if (plan !== undefined) this.#launch(next, plan)
    }
  }
  readonly #plans = new Map<TaskId, ExportPlan>()

  async #run(entry: TaskEntry, plan: ExportPlan): Promise<void> {
    let finalState: 'succeeded' | 'failed' | 'cancelled' = 'succeeded'
    let failure: RunFailure | undefined
    let lease: Lease | undefined
    let file: Awaited<ReturnType<typeof fs.open>> | undefined
    let tempPath: string | undefined
    let finalPath: string | undefined
    const artifactId = `art_${randomUUID()}`
    const safeName = sanitizeFilename(plan.filename ?? `export-${entry.view.id}.${plan.format === 'csv' ? 'csv' : 'jsonl'}`)
    try {
      this.#update(entry, { state: 'running', startedAt: this.#now(), message: 'Running', progress: 0 })
      this.#emit(entry, { type: 'task/state', state: 'running', message: 'Running', progress: 0 })
      await this.#persist(entry)
      lease = await this.#connections.acquire(plan.definition, 'task-run', plan.owner, entry.abort.signal)
      entry.lease = lease
      if (entry.abort.signal.aborted) throw new TaskCancelled()
      const initial = await this.#race(entry, this.#connections.execute(lease, {
        sql: plan.sql, maxRows: FETCH, fetchSize: FETCH, offset: 0, continuable: true, signal: entry.abort.signal,
      }))
      if (initial.columns.length === 0) throw new DomainError('database/bad-request', 'An export needs a statement that returns rows.')
      const columns = initial.columns
      const names = columns.map((column) => column.name)
      const maxRows = plan.maxRows ?? Number.MAX_SAFE_INTEGER
      let rowsWritten = 0
      let bytes = 0
      tempPath = `${this.#pathFor(artifactId)}.tmp`
      finalPath = this.#pathFor(artifactId)
      file = await fs.open(tempPath, 'w')
      const write = async (text: string | Buffer): Promise<void> => {
        const buffer = typeof text === 'string' ? Buffer.from(text, 'utf8') : text
        bytes += buffer.length
        if (bytes > this.#config().tasks.artifactMaxMb * MB) throw new DomainError('database/artifact-quota', 'The export exceeded the per-artifact size limit.')
        await file!.write(buffer)
      }
      const writeRows = async (rows: readonly (readonly CellValue[])[]): Promise<void> => {
        for (const row of rows) {
          if (rowsWritten >= maxRows) return
          if (plan.format === 'csv') {
            await write(`${row.map((cell, index) => csvCell(clipboardValue(cell), names[index] ?? '', columns[index]?.logicalType)).join(',')}\n`)
          } else {
            const object: Record<string, CellValue> = {}
            row.forEach((cell, index) => { object[names[index] ?? `column_${index + 1}`] = cell })
            await write(`${JSON.stringify(object)}\n`)
          }
          rowsWritten += 1
        }
      }
      if (plan.format === 'csv') await write(`${names.map((name) => csvCell(name)).join(',')}\n`)
      const appendRows = async (rows: readonly (readonly CellValue[])[]): Promise<void> => {
        const remaining = maxRows - rowsWritten
        await writeRows(rows.slice(0, Math.max(0, remaining)))
        this.#update(entry, { progress: 0.5, counters: { rows: rowsWritten, bytes }, message: `Exporting ${rowsWritten} rows` })
        await this.#persist(entry)
      }
      await appendRows(initial.rows)
      let hasMore = initial.hasMore && rowsWritten < maxRows
      const facet = this.#connections.continuationFacet(lease)
      while (hasMore) {
        if (entry.abort.signal.aborted) throw new TaskCancelled()
        if (facet === undefined) throw new DomainError('database/unsupported', 'The driver did not provide a continuation source for export.')
        const chunk = await this.#race(entry, facet.fetch({ maxRows: FETCH, fetchSize: FETCH, signal: entry.abort.signal }))
        await appendRows(chunk.rows)
        hasMore = chunk.hasMore && rowsWritten < maxRows
      }
      if (facet !== undefined) await facet.close().catch(() => undefined)
      if (entry.abort.signal.aborted) throw new TaskCancelled()
      await file.close(); file = undefined
      if (bytes > this.#config().tasks.artifactMaxMb * MB) throw new DomainError('database/artifact-quota', 'The export exceeded the per-artifact size limit.')
      const maxTotal = this.#config().tasks.artifactTotalMb * MB
      if (this.#artifactBytes() + bytes > maxTotal) throw new DomainError('database/artifact-quota', 'The artifact storage quota is full.')
      await fs.rename(tempPath, finalPath)
      tempPath = undefined
      const now = this.#now()
      const artifact: TaskArtifact = {
        id: artifactId as TaskArtifact['id'], taskId: entry.view.id, kind: 'export', filename: safeName,
        mime: plan.format === 'csv' ? 'text/csv;charset=utf-8' : 'application/x-ndjson;charset=utf-8',
        bytes, createdAt: now, expiresAt: now + this.#config().tasks.artifactTtlMs, state: 'ready',
      }
      this.#artifacts.set(artifact.id, { taskId: entry.view.id, artifact, path: finalPath })
      finalPath = undefined
      this.#update(entry, { artifacts: [artifact], counters: { rows: rowsWritten, bytes }, progress: 1 })
      this.#emit(entry, { type: 'task/artifact', artifact })
      finalState = 'succeeded'
      this.#update(entry, { message: `Exported ${rowsWritten} rows` })
    } catch (error) {
      if (file !== undefined) { await file.close().catch(() => undefined); file = undefined }
      const cancelled = error instanceof TaskCancelled || entry.view.state === 'stopping' || entry.abort.signal.aborted
      finalState = cancelled ? 'cancelled' : 'failed'
      failure = cancelled ? undefined : taskFailure(error instanceof DomainError || lease === undefined ? error : driverFailure(this.#connections.classifyError(lease, error)))
      if (tempPath !== undefined) await fs.rm(tempPath, { force: true }).catch(() => undefined)
      if (finalPath !== undefined) await fs.rm(finalPath, { force: true }).catch(() => undefined)
    }
    try {
      if (entry.cancelGraceTimer !== undefined) clearTimeout(entry.cancelGraceTimer)
      if (lease !== undefined) {
        entry.lease = undefined
        if (finalState === 'succeeded') await this.#connections.release(lease, 'released')
        else await this.#connections.destroy(lease, 'shutdown').catch(() => undefined)
      }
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

  async #race<T>(entry: TaskEntry, operation: Promise<T>): Promise<T> {
    return Promise.race([operation, entry.forceCancel.then(() => { throw new TaskCancelled() })])
  }

  async #complete(entry: TaskEntry, state: 'succeeded' | 'failed' | 'cancelled' | 'interrupted', failure?: RunFailure): Promise<void> {
    if (isTerminal(entry.view.state)) return
    const artifacts = state === 'succeeded' ? entry.view.artifacts : []
    this.#update(entry, { state, finishedAt: this.#now(), ...(failure === undefined ? {} : { error: failure }), artifacts, message: state === 'succeeded' ? entry.view.message : (failure?.message ?? entry.view.message) })
    this.#emit(entry, { type: 'task/terminal', state: state === 'succeeded' ? 'succeeded' : state, ...(failure === undefined ? {} : { error: failure }), artifacts })
    await this.#persist(entry)
    this.#plans.delete(entry.view.id)
    try { await Promise.resolve(this.onTerminal?.(entry.view)).catch(() => undefined) } catch { /* never alter task outcome */ }
    if (entry.launched) this.#pump()
  }

  #update(entry: TaskEntry, patch: Partial<TaskView>): void { entry.view = { ...entry.view, ...patch } }

  #emit(entry: TaskEntry, event: TaskEventInput): void {
    const full = { ...event, seq: entry.nextSeq++, taskId: entry.view.id, at: this.#now() } as TaskEvent
    entry.events.push(full)
    while (entry.events.length > 2048) entry.events.shift()
    const cfg = this.#config()
    while (entry.events.length > 1 && entry.events[0]!.at < this.#now() - Math.max(cfg.query.eventLogTtlMs, cfg.tasks.artifactTtlMs)) entry.events.shift()
    for (const wake of [...entry.notify]) wake()
  }

  #persist(entry: TaskEntry): Promise<void> {
    const snapshot: PersistedTaskRecord = { schemaVersion: 1, ...entry.view }
    entry.persist = entry.persist.catch(() => undefined).then(() => this.#repo.put(snapshot))
    return entry.persist
  }

  async *watch(taskId: TaskId, afterSeq: number, signal: AbortSignal): AsyncIterable<TaskEvent> {
    const entry = this.#require(taskId)
    let cursor = afterSeq
    let terminalSeen = false
    while (!terminalSeen) {
      if (signal.aborted) return
      if (cursor < (entry.events[0]?.seq ?? entry.nextSeq) - 1) {
        throw new DomainError('database/events-resync-required', 'Some task events were evicted; read the task snapshot again.', { taskId, minSeq: entry.events[0]?.seq ?? entry.nextSeq })
      }
      for (const event of entry.events.filter((candidate) => candidate.seq > cursor)) {
        cursor = event.seq
        yield event
        if (event.type === 'task/terminal') { terminalSeen = true; break }
      }
      if (terminalSeen) return
      if (isTerminal(entry.view.state)) return
      await new Promise<void>((resolve) => {
        const wake = (): void => { entry.notify.delete(wake); signal.removeEventListener('abort', wake); resolve() }
        entry.notify.add(wake)
        signal.addEventListener('abort', wake, { once: true })
      })
    }
  }

  async cancel(taskId: TaskId): Promise<TaskView> {
    const entry = this.#require(taskId)
    if (isTerminal(entry.view.state)) return entry.view
    if (entry.inQueue && entry.view.state === 'queued') {
      const index = this.#queue.indexOf(entry)
      if (index >= 0) this.#queue.splice(index, 1)
      await this.#complete(entry, 'cancelled')
      return entry.view
    }
    if (entry.view.state === 'running' && !entry.abort.signal.aborted) {
      this.#update(entry, { state: 'stopping', message: 'Stopping' })
      this.#emit(entry, { type: 'task/state', state: 'stopping', message: 'Stopping', progress: entry.view.progress })
      entry.abort.abort()
      if (entry.lease !== undefined) this.#connections.fenceLease(entry.lease, 'user')
      entry.cancelGraceTimer = setTimeout(() => {
        if (isTerminal(entry.view.state)) return
        entry.forced = true
        if (entry.lease !== undefined) void this.#connections.destroy(entry.lease, 'shutdown').catch(() => undefined)
        entry.resolveForceCancel()
      }, Math.max(1, this.#config().query.cancelGraceMs))
      await this.#persist(entry)
    }
    return entry.view
  }

  /** Tasks whose target generation is being invalidated are cancelled before their leases drain. */
  async cancelForConnection(connectionId: string): Promise<void> {
    const affected = [...this.#tasks.values()].filter((entry) => !isTerminal(entry.view.state) && entry.view.scope.connectionId === connectionId)
    await Promise.all(affected.map((entry) => this.cancel(entry.view.id).catch(() => undefined)))
  }

  async deleteArtifact(artifactId: string): Promise<void> {
    const hit = this.#artifacts.get(artifactId)
    if (hit === undefined) throw new DomainError('database/artifact-not-found', `Artifact "${artifactId}" was not found or has expired.`, { artifactId })
    const entry = this.#tasks.get(hit.taskId)
    if (entry !== undefined) {
      this.#update(entry, { artifacts: entry.view.artifacts.filter((artifact) => artifact.id !== artifactId) })
      await this.#persist(entry)
    }
    this.#artifacts.delete(artifactId)
    await fs.rm(hit.path, { force: true }).catch(() => undefined)
    this.#counters.artifactsDeleted += 1
  }

  async *downloadArtifact(request: DownloadArtifactRequest, signal: AbortSignal): AsyncIterable<ArtifactChunk> {
    const hit = this.#artifacts.get(request.artifactId)
    if (hit === undefined) throw new DomainError('database/artifact-not-found', `Artifact "${request.artifactId}" was not found.`, { artifactId: request.artifactId })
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

  async #cleanupExpiredArtifacts(now: number, _cfg: RuntimeConfig): Promise<void> {
    for (const [id, hit] of [...this.#artifacts]) {
      if (hit.artifact.expiresAt <= now) await this.#removeExpiredArtifact(id, hit.path)
    }
  }

  async sweep(now = this.#now()): Promise<void> { await this.#cleanupExpiredArtifacts(now, this.#config()) }

  async shutdown(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    for (const entry of [...this.#queue]) await this.#complete(entry, 'cancelled')
    this.#queue.length = 0
    const active = [...this.#tasks.values()].filter((entry) => !isTerminal(entry.view.state))
    await Promise.all(active.map((entry) => this.cancel(entry.view.id)))
    await withDeadline(Promise.allSettled([...this.#workers]), this.#config().query.cancelGraceMs + 1_500)
    for (const entry of this.#tasks.values()) { if (entry.queueTimer !== undefined) clearTimeout(entry.queueTimer); if (entry.cancelGraceTimer !== undefined) clearTimeout(entry.cancelGraceTimer) }
    await Promise.allSettled([...this.#tasks.values()].map((entry) => entry.persist))
  }
}

class TaskCancelled extends Error {}

function isTerminal(state: TaskState): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled' || state === 'interrupted'
}

function csvCell(value: string, _name = '', _type?: ColumnMetadata['logicalType']): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

function sanitizeFilename(value: string): string {
  const cleaned = value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().slice(0, 160)
  return cleaned === '' ? 'export.dat' : cleaned
}
