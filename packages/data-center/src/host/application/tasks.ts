import type {
  ArtifactChunk, DownloadArtifactRequest, ExportTaskRequest, OwnerRef, TaskArtifact, TaskId, TaskList,
  TaskStatusView, TaskView,
} from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import { LOCAL_ACTOR } from '../ownership.ts'
import type { TaskRuntimePort } from '../runtime/task-runtime-port.ts'
import type { CapabilityService } from './capabilities.ts'
import type { ConnectionResolver } from './connections.ts'
import { splitSql, sqlAuthoringForCapabilities } from './query-rules.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'

export class TaskService {
  readonly #resolver: ConnectionResolver
  readonly #capabilities: CapabilityService
  readonly #tasks: TaskRuntimePort
  constructor(resolver: ConnectionResolver, capabilities: CapabilityService, tasks: TaskRuntimePort) {
    this.#resolver = resolver; this.#capabilities = capabilities; this.#tasks = tasks
  }
  async startExport(request: ExportTaskRequest, actor: OwnerRef = LOCAL_ACTOR): Promise<TaskView> {
    const definition = await this.#resolver.resolve(request.target)
    const capabilities = await this.#capabilities.get(definition)
    this.#capabilities.assertSupported(capabilities, FEATURE_SLICES.query.execute)
    // Exports stream through the supervisor's continuation path; refuse before a task record exists.
    this.#capabilities.assertSupported(capabilities, FEATURE_SLICES.result.continue)
    const slices = splitSql(request.sql, sqlAuthoringForCapabilities(definition.manifest.authoring, capabilities.facts))
    if (slices.length !== 1) throw new DomainError('database/bad-request', 'An export accepts exactly one read statement.')
    if (slices[0]!.risk !== 'read') throw new DomainError('database/permission-denied', 'Only read statements can be exported.')
    if (request.format === 'insert' && (request.table === undefined || request.table.trim() === '')) throw new DomainError('database/bad-request', 'An INSERT export needs the target table name.')
    return this.#tasks.startExport({
      definition, owner: actor, sql: slices[0]!.sql, format: request.format,
      ...(request.filename === undefined ? {} : { filename: request.filename }),
      ...(request.maxRows === undefined ? {} : { maxRows: request.maxRows }),
      ...(request.table === undefined ? {} : { table: request.table }),
      ...(request.rowsPerInsert === undefined ? {} : { rowsPerInsert: request.rowsPerInsert }),
      title: `Export ${request.format.toUpperCase()}`,
    })
  }
  list(requester: OwnerRef = LOCAL_ACTOR): TaskList { return this.#tasks.list(requester) }
  get(taskId: TaskId, requester: OwnerRef = LOCAL_ACTOR): TaskStatusView { return this.#tasks.get(taskId, requester) }
  watch(taskId: TaskId, afterSeq: number, signal: AbortSignal, requester: OwnerRef = LOCAL_ACTOR): AsyncIterable<import('../../shared/types.ts').TaskEvent> { return this.#tasks.watch(taskId, afterSeq, signal, requester) }
  cancel(taskId: TaskId, requester: OwnerRef = LOCAL_ACTOR): Promise<TaskView> { return this.#tasks.cancel(taskId, requester) }
  artifacts(taskId: TaskId, requester: OwnerRef = LOCAL_ACTOR): readonly TaskArtifact[] { return this.#tasks.artifacts(taskId, requester) }
  deleteArtifact(artifactId: string, requester: OwnerRef = LOCAL_ACTOR): Promise<void> { return this.#tasks.deleteArtifact(artifactId, requester) }
  download(request: DownloadArtifactRequest, requester: OwnerRef, signal: AbortSignal): AsyncIterable<ArtifactChunk> { return this.#tasks.downloadArtifact({ ...request, requester }, signal) }
  restore(): Promise<void> { return this.#tasks.restore() }
  async shutdown(): Promise<void> { await this.#tasks.shutdown() }
}
