/**
 * Controlled operations available while one physical session lease is busy.
 *
 * The object is created per driver call and only exposes high-level methods. Raw DriverSession
 * objects and facet instances never leave the session runtime, so callers cannot retain a facet
 * and invoke it later outside capacity, cancellation, deadline or broken-session checks.
 */
import type {
  ContinueRequest, DriverSession, EditBuildRequest, ProbeResult, RowsChunk,
} from '@dsh-data-center/driver-sdk/runtime'
import type { CatalogFacet, ContinuationFacet, EditFacet, PlannerFacet, SessionAdminFacet, TransactionFacet } from '@dsh-data-center/driver-sdk/runtime'

export interface SessionOperations {
  probe(signal: AbortSignal): Promise<ProbeResult>
  readonly continuation?: Pick<ContinuationFacet, 'fetch' | 'close'>
  readonly transaction?: Pick<TransactionFacet, 'begin' | 'commit' | 'rollback' | 'inTransaction'>
  readonly catalog?: Pick<CatalogFacet, 'namespaces' | 'objects' | 'describe' | 'ddl' | 'routines' | 'routineSource' | 'search'>
  readonly planner?: Pick<PlannerFacet, 'explain'>
  readonly sessions?: Pick<SessionAdminFacet, 'list' | 'kill'>
  readonly edit?: Pick<EditFacet, 'build'>
}

export function sessionOperations(session: DriverSession): SessionOperations {
  const continuation = session.continuation
  const transaction = session.transaction
  const catalog = session.catalog
  const planner = session.planner
  const sessions = session.sessions
  const edit = session.edit
  return {
    probe: (signal) => session.probe(signal),
    ...(continuation === undefined ? {} : {
      continuation: {
        fetch: (request: ContinueRequest): Promise<RowsChunk> => continuation.fetch(request),
        close: (): Promise<void> => continuation.close(),
      },
    }),
    ...(transaction === undefined ? {} : {
      transaction: {
        begin: (signal) => transaction.begin(signal),
        commit: (signal) => transaction.commit(signal),
        rollback: (signal) => transaction.rollback(signal),
        inTransaction: () => transaction.inTransaction(),
      },
    }),
    ...(catalog === undefined ? {} : {
      catalog: {
        namespaces: (signal) => catalog.namespaces(signal),
        objects: (namespace, signal) => catalog.objects(namespace, signal),
        describe: (ref, signal) => catalog.describe(ref, signal),
        ...(catalog.ddl === undefined ? {} : { ddl: (ref, signal) => catalog.ddl!(ref, signal) }),
        ...(catalog.routines === undefined ? {} : { routines: (namespace, signal) => catalog.routines!(namespace, signal) }),
        ...(catalog.routineSource === undefined ? {} : { routineSource: (ref, signal) => catalog.routineSource!(ref, signal) }),
        ...(catalog.search === undefined ? {} : { search: (text, namespace, limit, signal) => catalog.search!(text, namespace, limit, signal) }),
      },
    }),
    ...(planner === undefined ? {} : {
      planner: { explain: (sql, options) => planner.explain(sql, options) },
    }),
    ...(sessions === undefined ? {} : {
      sessions: {
        list: (signal) => sessions.list(signal),
        kill: (id, signal) => sessions.kill(id, signal),
      },
    }),
    ...(edit === undefined ? {} : {
      edit: { build: (request: EditBuildRequest) => edit.build(request) },
    }),
  }
}
