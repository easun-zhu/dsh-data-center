/**
 * Background tasks (export streams) and their artifacts. The tasks overlay polls the Host every
 * second while it is open; polls are sequence-guarded and a `cancelTask` invalidates the in-flight
 * poll so its stale list cannot undo the "stopping" state the cancel just confirmed. Destructive
 * actions ask through the shared confirm dialog; downloads stream through the injected FileSink
 * (never merging every chunk in memory when the environment can write directly to a file).
 */
import type { ExportTaskRequest, TaskArtifact, TaskStatusView, TaskView } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import { artifactIdOf, taskIdOf } from '../ids.ts'
import { t } from '../i18n.ts'
import { base64ToBytes } from '@dsh-data-center/driver-sdk/cells'
import type { DatabaseApi } from '../generated-api.ts'
import { createStateStore, retainArray, Sequence, type StateStore } from './store.ts'
import type { UiStore } from './uiStore.ts'
import { MAX_BUFFERED_DOWNLOAD_BYTES, type FileSinkFactory } from './file-sink.ts'

export interface TaskState {
  readonly tasks: readonly TaskView[]
  readonly error: UiError | undefined
  readonly loading: boolean
}

export interface TaskStoreDependencies {
  readonly api: Pick<DatabaseApi, 'startExport' | 'listTasks' | 'getTask' | 'cancelTask' | 'deleteArtifact' | 'downloadArtifact'>
  readonly ui: Pick<UiStore, 'confirm' | 'notify' | 'setOverlay'>
  /** The target of the SQL tab that starts an export; undefined when the tab is gone. */
  readonly exportTarget: (tabId: string) => { readonly target: ExportTaskRequest['target']; readonly sql: string } | undefined
  readonly onError: (tabId: string, error: UiError) => void
  /** Destination factory for downloaded artifacts; injected so the store stays DOM-free. */
  readonly fileSink: FileSinkFactory
}

export interface TaskStore {
  readonly store: StateStore<TaskState>
  reload(): Promise<void>
  /** One task's current view plus its bounded event log, for the task log overlay. */
  getTask(taskId: string): Promise<TaskStatusView>
  /** 1 s poll while the tasks overlay is open; starting twice is a no-op. */
  startPolling(): void
  stopPolling(): void
  polling(): boolean
  cancelTask(taskId: string): Promise<void>
  deleteArtifact(artifact: TaskArtifact): Promise<void>
  downloadArtifact(artifact: TaskArtifact): Promise<void>
  startExport(tabId: string, format: ExportTaskRequest['format'], sqlOverride?: string, options?: { readonly table?: string; readonly rowsPerInsert?: number }): Promise<void>
}

const POLL_MS = 1000

export const ROWS_PER_INSERT_DEFAULT = 100
export const ROWS_PER_INSERT_MIN = 1
export const ROWS_PER_INSERT_MAX = 1000
export const ROWS_PER_INSERT_ISSUE = `每批 INSERT 行数须为 ${ROWS_PER_INSERT_MIN}–${ROWS_PER_INSERT_MAX} 的整数`

export function isValidRowsPerInsert(value: number): boolean {
  return Number.isInteger(value) && value >= ROWS_PER_INSERT_MIN && value <= ROWS_PER_INSERT_MAX
}

/** Parses the INSERT batch size typed in the UI; undefined means invalid (empty, non-integer or out of range). */
export function parseRowsPerInsert(raw: string): number | undefined {
  const text = raw.trim()
  if (!/^\d+$/.test(text)) return undefined
  const value = Number(text)
  return isValidRowsPerInsert(value) ? value : undefined
}

export function createTaskStore(deps: TaskStoreDependencies): TaskStore {
  const state = createStateStore<TaskState>({ tasks: [], error: undefined, loading: false })
  const sequence = new Sequence()
  let timer: ReturnType<typeof setInterval> | undefined

  const reload = async (): Promise<void> => {
    const token = sequence.begin('list')
    state.update((current) => (current.loading ? current : { ...current, loading: true }))
    try {
      const items = (await deps.api.listTasks()).tasks
      if (!sequence.isCurrent('list', token)) return
      state.update((current) => ({ ...current, tasks: retainArray(current.tasks, items), error: undefined, loading: false }))
    } catch (cause) {
      if (!sequence.isCurrent('list', token)) return
      state.update((current) => ({ ...current, error: toUiError(cause), loading: false }))
    }
  }
  const patchTask = (taskId: string, patch: (task: TaskView) => TaskView): void => {
    state.update((current) => ({ ...current, tasks: current.tasks.map((task) => task.id === taskId ? patch(task) : task) }))
  }

  return {
    store: state,
    reload,
    getTask: (taskId) => deps.api.getTask({ taskId: taskIdOf(taskId) }),
    startPolling: () => {
      if (timer !== undefined) return
      void reload()
      timer = setInterval(() => { void reload() }, POLL_MS)
    },
    stopPolling: () => {
      if (timer === undefined) return
      clearInterval(timer)
      timer = undefined
      sequence.invalidate('list')
    },
    polling: () => timer !== undefined,
    cancelTask: async (taskId) => {
      try {
        await deps.api.cancelTask({ taskId: taskIdOf(taskId) })
        // The cancel result is newer than any poll in flight: drop that poll instead of letting it undo "stopping".
        sequence.invalidate('list')
        patchTask(taskId, (task) => ({ ...task, state: 'stopping' }))
      } catch (cause) { state.update((current) => ({ ...current, error: toUiError(cause) })) }
    },
    deleteArtifact: async (artifact) => {
      const accepted = await deps.ui.confirm({ title: t('删除任务产物'), confirmLabel: t('删除'), cancelLabel: t('取消'), danger: true, lines: [t('删除产物文件「{filename}」？', { filename: artifact.filename }), t('删除后不能再下载；导出任务本身的记录仍然保留。')] })
      if (!accepted) return
      try {
        await deps.api.deleteArtifact({ artifactId: artifactIdOf(artifact.id) })
        state.update((current) => ({ ...current, tasks: current.tasks.map((task) => ({ ...task, artifacts: task.artifacts.filter((candidate) => candidate.id !== artifact.id) })) }))
      } catch (cause) { state.update((current) => ({ ...current, error: toUiError(cause) })) }
    },
    downloadArtifact: async (artifact) => {
      const megabytes = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`
      if (!deps.fileSink.streaming && artifact.bytes > MAX_BUFFERED_DOWNLOAD_BYTES) {
        state.update((current) => ({
          ...current,
          error: {
            code: 'client/download-too-large',
            message: t('产物大小 {size} 超过当前浏览器可缓冲下载上限 {limit}，请使用支持流式保存文件的浏览器。', {
              size: megabytes(artifact.bytes), limit: megabytes(MAX_BUFFERED_DOWNLOAD_BYTES),
            }),
          },
        }))
        return
      }
      try {
        let sink
        try {
          sink = await deps.fileSink.open({ filename: artifact.filename, mime: artifact.mime, bytes: artifact.bytes })
        } catch (cause) {
          // Closing the OS save dialog is a user choice, not a failed download.
          if (cause instanceof Error && cause.name === 'AbortError') return
          throw cause
        }
        const controller = new AbortController()
        let total = 0
        try {
          for await (const chunk of deps.api.downloadArtifact({ artifactId: artifact.id }, controller.signal)) {
            const bytes = base64ToBytes(chunk.base64)
            total += bytes.length
            await sink.write(bytes)
          }
          if (total !== artifact.bytes) throw new Error(t('下载字节数 {actual} 与产物登记 {expected} 不一致。', { actual: total, expected: artifact.bytes }))
          await sink.close()
        } catch (cause) {
          await sink.abort().catch(() => undefined)
          throw cause
        }
      } catch (cause) { state.update((current) => ({ ...current, error: toUiError(cause) })) }
    },
    startExport: async (tabId, format, sqlOverride, options) => {
      const source = deps.exportTarget(tabId)
      if (source === undefined) { deps.onError(tabId, { code: 'client/no-target', message: t('请先给这个 SQL 标签绑定连接目标。') }); return }
      const sql = sqlOverride ?? source.sql
      if (sql.trim() === '') { deps.onError(tabId, { code: 'client/validation', message: t('没有可导出的 SQL。') }); return }
      if (format === 'insert' && options?.rowsPerInsert !== undefined && !isValidRowsPerInsert(options.rowsPerInsert)) {
        deps.onError(tabId, { code: 'client/validation', message: t('每批 INSERT 行数须为 {min}–{max} 的整数', { min: ROWS_PER_INSERT_MIN, max: ROWS_PER_INSERT_MAX }) })
        return
      }
      try {
        const task = await deps.api.startExport({ target: source.target, sql, format, ...(options?.table === undefined ? {} : { table: options.table }), ...(options?.rowsPerInsert === undefined ? {} : { rowsPerInsert: options.rowsPerInsert }) })
        state.update((current) => ({ ...current, tasks: [task, ...current.tasks.filter((candidate) => candidate.id !== task.id)], error: undefined }))
        deps.ui.setOverlay('tasks')
        deps.ui.notify(t('已创建导出任务 {id}', { id: task.id }))
      } catch (cause) { deps.onError(tabId, toUiError(cause)) }
    },
  }
}
