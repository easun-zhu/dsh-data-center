/**
 * Table-edit commands: one flow owns the temporary read run used to load grid rows, the edit
 * preview and the digest-bound apply. The grid view only renders rows/inputs and dispatches here.
 */
import type { CellValue, ObjectRef, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import type {
  ResultEditBinding, ResultEditResolveRequest, RunEvent, TableEditApplyResult, TableEditBatchRequest, TableEditPreview, TargetRequest,
} from '../../shared/types.ts'
import type { DatabaseApi } from '../generated-api.ts'
import { t } from '../i18n.ts'
import { previewSelect } from '../workbench/sql.ts'

export interface TableRowsRequest {
  readonly target: TargetRequest
  readonly object: ObjectRef
  readonly authoring: SqlAuthoringProfile
  readonly maxRows: number
  readonly maxMb: number
  /** Explicit column list (described columns, including Oracle's ROWID identity pseudo-column). */
  readonly columns?: readonly string[]
}

export interface TableEditCommands {
  /** Resolves a result set to one editable table, or returns the Host's read-only reason. */
  resolveResult(request: ResultEditResolveRequest): Promise<ResultEditBinding>
  /** Starts the bounded read run, follows it to a terminal state, fetches the page and releases the result. */
  loadRows(request: TableRowsRequest, signal: AbortSignal): Promise<readonly (readonly CellValue[])[]>
  previewBatch(batch: TableEditBatchRequest): Promise<TableEditPreview>
  apply(request: { readonly previewId: string; readonly digest: string }): Promise<TableEditApplyResult>
}

function abortError(): Error {
  const error = new Error('The operation was aborted.')
  error.name = 'AbortError'
  return error
}

export function createTableEditCommands(deps: {
  readonly api: Pick<DatabaseApi, 'startRun' | 'cancelRun' | 'watchRun' | 'runStatus' | 'resultPage' | 'releaseRunResults' | 'previewEditBatch' | 'applyEdit' | 'resolveResultEdit'>
}): TableEditCommands {
  return {
    resolveResult: (request) => deps.api.resolveResultEdit(request),
    async loadRows(request, signal) {
      if (signal.aborted) throw abortError()
      const started = await deps.api.startRun({
        target: request.target, sql: previewSelect(request.authoring, request.object.namespace, request.object.name, request.columns),
        maxRows: request.maxRows, fetchSize: request.maxRows, maxMb: request.maxMb, cancelOnDetach: true,
      })
      const runId = started.runId
      const cancel = (): void => { void deps.api.cancelRun(runId).catch(() => undefined) }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        if (signal.aborted) { cancel(); throw abortError() }
        let terminal: Extract<RunEvent, { type: 'run/terminal' }> | undefined
        for await (const event of deps.api.watchRun(runId, 0, signal)) if (event.type === 'run/terminal') { terminal = event; break }
        if (signal.aborted) throw abortError()
        if (terminal === undefined) {
          const latest = await deps.api.runStatus(runId, 0)
          if (latest.run.terminal !== undefined) terminal = latest.run.terminal
          if (terminal === undefined) throw new Error(t('读取表数据未完成：{state}', { state: latest.run.state }))
        }
        if (terminal.state !== 'completed') throw new Error(terminal.error?.message ?? (terminal.state === 'cancelled' ? t('读取表数据被取消。') : t('读取表数据失败。')))
        const resultId = terminal.resultIds[0]
        if (resultId === undefined) return []
        const page = await deps.api.resultPage({ resultId, offset: 0, limit: request.maxRows })
        return page.rows
      } finally {
        signal.removeEventListener('abort', cancel)
        await deps.api.releaseRunResults(runId).catch(() => undefined)
      }
    },
    previewBatch: (batch) => deps.api.previewEditBatch(batch),
    apply: (request) => deps.api.applyEdit({ previewId: request.previewId, digest: request.digest }),
  }
}
