/**
 * Catalog & server-session commands: detail reads, object search and session termination.
 * Views dispatch these instead of reaching the generated API client directly.
 */
import type { ObjectInfo, ObjectRef, RoutineInfo, RoutineSource, ServerSession } from '@dsh-data-center/driver-sdk/wire'
import type { TargetRequest } from '../../shared/types.ts'
import type { DatabaseApi } from '../generated-api.ts'

export interface CatalogCommands {
  getDdl(target: TargetRequest, object: ObjectRef): Promise<string>
  listRoutines(target: TargetRequest): Promise<readonly RoutineInfo[]>
  getRoutineSource(target: TargetRequest, object: ObjectRef): Promise<RoutineSource>
  /** `kinds` (manifest `ObjectKind`s) narrows the search server-side; absent searches every kind. */
  searchObjects(target: TargetRequest, text: string, limit: number, kinds?: readonly string[]): Promise<{ readonly items: readonly ObjectInfo[]; readonly maybeMore: boolean }>
  listServerSessions(target: TargetRequest): Promise<readonly ServerSession[]>
  /** `mode` defaults to `terminate` on the Host; `cancel` stops the running statement only where the product supports it. */
  killServerSession(target: TargetRequest, sessionId: string | number, mode?: 'cancel' | 'terminate'): Promise<void>
}

export function createCatalogCommands(deps: {
  readonly api: Pick<DatabaseApi, 'getDdl' | 'listRoutines' | 'getRoutineSource' | 'searchObjects' | 'listServerSessions' | 'killServerSession'>
}): CatalogCommands {
  return {
    getDdl: async (target, object) => (await deps.api.getDdl({ target, object })).ddl,
    listRoutines: async (target) => (await deps.api.listRoutines({ target })).items,
    getRoutineSource: (target, object) => deps.api.getRoutineSource({ target, object }),
    searchObjects: async (target, text, limit, kinds) => {
      const hits = await deps.api.searchObjects({ target, text, limit, ...(kinds === undefined ? {} : { kinds }) })
      return { items: hits.items, maybeMore: hits.maybeMore }
    },
    listServerSessions: async (target) => (await deps.api.listServerSessions({ target })).items,
    killServerSession: (target, sessionId, mode) => deps.api.killServerSession({ target, sessionId, ...(mode === undefined ? {} : { mode }) }),
  }
}
