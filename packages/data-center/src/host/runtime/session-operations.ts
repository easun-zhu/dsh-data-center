/**
 * Controlled operations available while one physical session lease is busy.
 *
 * The object is created per driver call and only exposes high-level methods. Raw DriverSession
 * objects and facet instances never leave the session runtime, so callers cannot retain a facet
 * and invoke it later outside capacity, cancellation, deadline or broken-session checks.
 *
 * Every signal a caller hands to a facet method is merged with the lease's own abort signal: when
 * the lease is fenced or destroyed, the in-flight driver call sees the abort at once instead of
 * waiting for the caller's signal (or a timeout) to notice.
 */
import type {
  ContinueRequest, DriverSession, DialectRuntime, EditBuildRequest, ProbeResult, ResultSet, RowsChunk, SqlAuthoringProfile,
} from '@dsh-data-center/driver-sdk/runtime'
import type { CatalogFacet, ContinuationFacet, EditFacet, PlannerFacet, SessionAdminFacet, TransactionFacet } from '@dsh-data-center/driver-sdk/runtime'
import {
  checkedCommitOutcome, checkedDdlText, checkedEditPlan, checkedNamespaces, checkedObjectDescription, checkedObjects, checkedPlanOutcome,
  checkedProbeResult, checkedResultSet, checkedRoutineSource, checkedRoutines, checkedRowsChunk, checkedServerSessions, checkedTransactionStatus,
} from './driver-output.ts'

export interface SessionOperations {
  probe(signal: AbortSignal): Promise<ProbeResult>
  /** The session-bound dialect (quoting, placeholders, literal rendering). */
  readonly dialect: DialectRuntime
  readonly authoring: SqlAuthoringProfile
  readonly continuation?: Pick<ContinuationFacet, 'fetch' | 'close'> & { readonly next?: ContinuationFacet['next'] }
  readonly transaction?: Pick<TransactionFacet, 'begin' | 'commit' | 'rollback' | 'status'> & Pick<TransactionFacet, 'savepoint' | 'rollbackTo'>
  readonly catalog?: Pick<CatalogFacet, 'namespaces' | 'objects' | 'describe' | 'ddl' | 'routines' | 'routineSource' | 'search'>
  readonly planner?: Pick<PlannerFacet, 'explain'>
  readonly sessions?: Pick<SessionAdminFacet, 'list' | 'kill'>
  readonly edit?: Pick<EditFacet, 'build'> & { readonly buildBatch?: EditFacet['buildBatch'] }
}

/**
 * `leaseSignal` is the lease's abort signal (already merged with anything the caller of `use`
 * passed); every facet signal becomes `AbortSignal.any([leaseSignal, callerSignal])`.
 */
export function sessionOperations(session: DriverSession, leaseSignal?: AbortSignal): SessionOperations {
  const { continuation, transaction, catalog, planner, sessions, edit } = session.facets
  const merge = (signal: AbortSignal | undefined): AbortSignal => {
    if (leaseSignal === undefined) return signal ?? new AbortController().signal
    return signal === undefined ? leaseSignal : AbortSignal.any([leaseSignal, signal])
  }
  // Every value a facet resolves crosses `driver-output` before it reaches application code: a
  // malformed shape becomes a protocol failure and the session is marked broken by SessionRuntime.
  return {
    probe: async (signal) => checkedProbeResult(await session.probe(merge(signal))),
    dialect: session.dialect,
    authoring: session.authoring,
    ...(continuation === undefined ? {} : {
      continuation: {
        fetch: async (request: ContinueRequest): Promise<RowsChunk> => checkedRowsChunk(await continuation.fetch({ ...request, signal: merge(request.signal) })),
        ...(continuation.next === undefined ? {} : {
          next: async (signal?: AbortSignal): Promise<ResultSet | undefined> => {
            const next = await continuation.next!(merge(signal))
            return next === undefined ? undefined : checkedResultSet(next)
          },
        }),
        close: (signal?: AbortSignal): Promise<void> => continuation.close(merge(signal)),
      },
    }),
    ...(transaction === undefined ? {} : {
      transaction: {
        begin: (signal, options) => transaction.begin(merge(signal), options),
        commit: async (signal) => checkedCommitOutcome(await transaction.commit(merge(signal))),
        rollback: (signal) => transaction.rollback(merge(signal)),
        status: async () => checkedTransactionStatus(await transaction.status()),
        ...(transaction.savepoint === undefined ? {} : { savepoint: (name: string, signal: AbortSignal) => transaction.savepoint!(name, merge(signal)) }),
        ...(transaction.rollbackTo === undefined ? {} : { rollbackTo: (name: string, signal: AbortSignal) => transaction.rollbackTo!(name, merge(signal)) }),
      },
    }),
    ...(catalog === undefined ? {} : {
      catalog: {
        namespaces: async (signal) => checkedNamespaces(await catalog.namespaces(merge(signal))),
        objects: async (namespace, options, signal) => checkedObjects(await catalog.objects(namespace, options, merge(signal))),
        describe: async (ref, signal) => checkedObjectDescription(await catalog.describe(ref, merge(signal))),
        ...(catalog.ddl === undefined ? {} : { ddl: async (ref, signal) => checkedDdlText(await catalog.ddl!(ref, merge(signal))) }),
        ...(catalog.routines === undefined ? {} : { routines: async (namespace, options, signal) => checkedRoutines(await catalog.routines!(namespace, options, merge(signal))) }),
        ...(catalog.routineSource === undefined ? {} : { routineSource: async (ref, signal) => checkedRoutineSource(await catalog.routineSource!(ref, merge(signal))) }),
        ...(catalog.search === undefined ? {} : { search: async (text, namespace, limit, options, signal) => checkedObjects(await catalog.search!(text, namespace, limit, options, merge(signal))) }),
      },
    }),
    ...(planner === undefined ? {} : {
      planner: { explain: async (sql, options) => checkedPlanOutcome(await planner.explain(sql, { ...options, signal: merge(options.signal) })) },
    }),
    ...(sessions === undefined ? {} : {
      sessions: {
        list: async (signal) => checkedServerSessions(await sessions.list(merge(signal))),
        kill: (id, options, signal) => sessions.kill(id, options, merge(signal)),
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
