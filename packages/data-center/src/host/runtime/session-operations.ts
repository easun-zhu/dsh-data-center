/**
 * Controlled operations available while one physical session lease is busy.
 *
 * The object is created per driver call and only exposes high-level methods. Raw DriverSession
 * objects and facet instances never leave the session runtime, so callers cannot retain a facet
 * and invoke it later outside capacity, cancellation, deadline or broken-session checks.
 */
import type {
  ContinueRequest, DriverSession, DialectRuntime, EditBuildRequest, ProbeResult, ResultSet, RowsChunk,
} from '@dsh-data-center/driver-sdk/runtime'
import type { CatalogFacet, ContinuationFacet, EditFacet, PlannerFacet, SessionAdminFacet, TransactionFacet } from '@dsh-data-center/driver-sdk/runtime'
import {
  checkedDdlText, checkedEditPlan, checkedNamespaces, checkedObjectDescription, checkedObjects, checkedPlanOutcome,
  checkedProbeResult, checkedResultSet, checkedRoutineSource, checkedRoutines, checkedRowsChunk, checkedServerSessions, checkedTransactionStatus,
} from './driver-output.ts'

export interface SessionOperations {
  probe(signal: AbortSignal): Promise<ProbeResult>
  /** The session-bound dialect (quoting, placeholders, literal rendering). */
  readonly dialect: DialectRuntime
  readonly continuation?: Pick<ContinuationFacet, 'fetch' | 'close'> & { readonly next?: ContinuationFacet['next'] }
  readonly transaction?: Pick<TransactionFacet, 'begin' | 'commit' | 'rollback' | 'status'>
  readonly catalog?: Pick<CatalogFacet, 'namespaces' | 'objects' | 'describe' | 'ddl' | 'routines' | 'routineSource' | 'search'>
  readonly planner?: Pick<PlannerFacet, 'explain'>
  readonly sessions?: Pick<SessionAdminFacet, 'list' | 'kill'>
  readonly edit?: Pick<EditFacet, 'build'> & { readonly buildBatch?: EditFacet['buildBatch'] }
}

export function sessionOperations(session: DriverSession): SessionOperations {
  const { continuation, transaction, catalog, planner, sessions, edit } = session.facets
  // Every value a facet resolves crosses `driver-output` before it reaches application code: a
  // malformed shape becomes a protocol failure and the session is marked broken by SessionRuntime.
  return {
    probe: async (signal) => checkedProbeResult(await session.probe(signal)),
    dialect: session.dialect,
    ...(continuation === undefined ? {} : {
      continuation: {
        fetch: async (request: ContinueRequest): Promise<RowsChunk> => checkedRowsChunk(await continuation.fetch(request)),
        ...(continuation.next === undefined ? {} : {
          next: async (): Promise<ResultSet | undefined> => {
            const next = await continuation.next!()
            return next === undefined ? undefined : checkedResultSet(next)
          },
        }),
        close: (): Promise<void> => continuation.close(),
      },
    }),
    ...(transaction === undefined ? {} : {
      transaction: {
        begin: (signal, options) => transaction.begin(signal, options),
        commit: (signal) => transaction.commit(signal),
        rollback: (signal) => transaction.rollback(signal),
        status: async () => checkedTransactionStatus(await transaction.status()),
      },
    }),
    ...(catalog === undefined ? {} : {
      catalog: {
        namespaces: async (signal) => checkedNamespaces(await catalog.namespaces(signal)),
        objects: async (namespace, options, signal) => checkedObjects(await catalog.objects(namespace, options, signal)),
        describe: async (ref, signal) => checkedObjectDescription(await catalog.describe(ref, signal)),
        ...(catalog.ddl === undefined ? {} : { ddl: async (ref, signal) => checkedDdlText(await catalog.ddl!(ref, signal)) }),
        ...(catalog.routines === undefined ? {} : { routines: async (namespace, options, signal) => checkedRoutines(await catalog.routines!(namespace, options, signal)) }),
        ...(catalog.routineSource === undefined ? {} : { routineSource: async (ref, signal) => checkedRoutineSource(await catalog.routineSource!(ref, signal)) }),
        ...(catalog.search === undefined ? {} : { search: async (text, namespace, limit, options, signal) => checkedObjects(await catalog.search!(text, namespace, limit, options, signal)) }),
      },
    }),
    ...(planner === undefined ? {} : {
      planner: { explain: async (sql, options) => checkedPlanOutcome(await planner.explain(sql, options)) },
    }),
    ...(sessions === undefined ? {} : {
      sessions: {
        list: async (signal) => checkedServerSessions(await sessions.list(signal)),
        kill: (id, options, signal) => sessions.kill(id, options, signal),
      },
    }),
    ...(edit === undefined ? {} : {
      edit: {
        build: async (request: EditBuildRequest) => checkedEditPlan(await edit.build(request)),
        ...(edit.buildBatch === undefined ? {} : { buildBatch: async (requests: readonly EditBuildRequest[]) => checkedEditPlan(await edit.buildBatch!(requests)) }),
      },
    }),
  }
}
