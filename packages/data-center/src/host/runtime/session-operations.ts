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
import {
  checkedDdlText, checkedEditPlan, checkedNamespaces, checkedObjectDescription, checkedObjects, checkedPlanOutcome,
  checkedProbeResult, checkedRoutineSource, checkedRoutines, checkedRowsChunk, checkedServerSessions, checkedTransactionState,
} from './driver-output.ts'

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
  const { continuation, transaction, catalog, planner, sessions, edit } = session.facets
  // Every value a facet resolves crosses `driver-output` before it reaches application code: a
  // malformed shape becomes a protocol failure and the session is marked broken by SessionRuntime.
  return {
    probe: async (signal) => checkedProbeResult(await session.probe(signal)),
    ...(continuation === undefined ? {} : {
      continuation: {
        fetch: async (request: ContinueRequest): Promise<RowsChunk> => checkedRowsChunk(await continuation.fetch(request)),
        close: (): Promise<void> => continuation.close(),
      },
    }),
    ...(transaction === undefined ? {} : {
      transaction: {
        begin: (signal) => transaction.begin(signal),
        commit: (signal) => transaction.commit(signal),
        rollback: (signal) => transaction.rollback(signal),
        inTransaction: async () => checkedTransactionState(await transaction.inTransaction()),
      },
    }),
    ...(catalog === undefined ? {} : {
      catalog: {
        namespaces: async (signal) => checkedNamespaces(await catalog.namespaces(signal)),
        objects: async (namespace, signal) => checkedObjects(await catalog.objects(namespace, signal)),
        describe: async (ref, signal) => checkedObjectDescription(await catalog.describe(ref, signal)),
        ...(catalog.ddl === undefined ? {} : { ddl: async (ref, signal) => checkedDdlText(await catalog.ddl!(ref, signal)) }),
        ...(catalog.routines === undefined ? {} : { routines: async (namespace, signal) => checkedRoutines(await catalog.routines!(namespace, signal)) }),
        ...(catalog.routineSource === undefined ? {} : { routineSource: async (ref, signal) => checkedRoutineSource(await catalog.routineSource!(ref, signal)) }),
        ...(catalog.search === undefined ? {} : { search: async (text, namespace, limit, signal) => checkedObjects(await catalog.search!(text, namespace, limit, signal)) }),
      },
    }),
    ...(planner === undefined ? {} : {
      planner: { explain: async (sql, options) => checkedPlanOutcome(await planner.explain(sql, options)) },
    }),
    ...(sessions === undefined ? {} : {
      sessions: {
        list: async (signal) => checkedServerSessions(await sessions.list(signal)),
        kill: (id, signal) => sessions.kill(id, signal),
      },
    }),
    ...(edit === undefined ? {} : {
      edit: { build: async (request: EditBuildRequest) => checkedEditPlan(await edit.build(request)) },
    }),
  }
}
