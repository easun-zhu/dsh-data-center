import type {
  ArtifactChunk, DownloadArtifactRequest, ExportTaskRequest, OwnerRef, TaskArtifact, TaskEvent, TaskId, TaskList, TaskStatusView, TaskView,
} from '../../shared/types.ts'
import type { ResolvedConnection } from './lease-table.ts'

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
  /** Explicit trace override; otherwise the calling trace scope (or a new id) is captured. */
  readonly traceId?: string
}

/**
 * Application-facing export task runtime boundary. TaskCenter owns admission, the streaming run,
 * artifact lifecycle and restart reconciliation; application code only dispatches commands.
 */
export interface TaskRuntimePort {
  startExport(plan: ExportPlan): Promise<TaskView>
  list(requester?: OwnerRef): TaskList
  get(taskId: TaskId, requester?: OwnerRef): TaskStatusView
  watch(taskId: TaskId, afterSeq: number, signal: AbortSignal, requester?: OwnerRef): AsyncIterable<TaskEvent>
  cancel(taskId: TaskId, requester?: OwnerRef): Promise<TaskView>
  artifacts(taskId: TaskId, requester?: OwnerRef): readonly TaskArtifact[]
  deleteArtifact(artifactId: string, requester?: OwnerRef): Promise<void>
  downloadArtifact(request: DownloadArtifactRequest, signal: AbortSignal): AsyncIterable<ArtifactChunk>
  restore(): Promise<void>
  shutdown(): Promise<void>
}
