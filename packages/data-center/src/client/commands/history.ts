/** User execution history commands: paged listing and single-entry deletion. */
import type { HistoryList, HistoryListRequest, HistoryRecord } from '../../shared/types.ts'
import type { DatabaseApi } from '../generated-api.ts'

export interface HistoryCommands {
  list(request: HistoryListRequest): Promise<HistoryList>
  remove(id: HistoryRecord['id']): Promise<void>
}

export function createHistoryCommands(deps: { readonly api: Pick<DatabaseApi, 'listHistory' | 'deleteHistory'> }): HistoryCommands {
  return {
    list: (request) => deps.api.listHistory(request),
    remove: (id) => deps.api.deleteHistory(id),
  }
}
