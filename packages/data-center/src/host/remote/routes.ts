/**
 * The concrete table of Remote methods. Validation, result checking, error mapping and auditing are
 * done by DatabaseRemoteBase; every function here delegates to an application service. Parameter
 * order and types are checked against the generated `RemoteHandlers`, so no cast remains.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../config.ts'
import type { OwnerRef } from '../../shared/types.ts'
import pkg from '../../../package.json' with { type: 'json' }
import { DriverCatalog } from '../catalog.ts'
import { RuntimeKernel } from '../kernel.ts'
import { runtimeLimitsView } from '../config.ts'
import type { RemoteHandlers } from './generated-controller.ts'

export const WORKBENCH_VERSION: string = pkg.version

export type RemoteRoutes = RemoteHandlers & {
  readonly kernel: RuntimeKernel
  shutdown(): Promise<void>
}

function actor(caller: OwnerRef | undefined): OwnerRef {
  return caller ?? { kind: 'user', id: 'local' }
}

export async function openRemoteRoutes(ctx: Context, config: Config): Promise<RemoteRoutes> {
  // `apply(ctx)` provides the catalog and starts this controller as its child while the parent
  // fiber is still loading. A strict `ctx.get()` only exposes services from active fibers, so read
  // the value this same plugin tree just provided without that timing restriction.
  const catalog = (ctx as unknown as { get(name: string, strict?: boolean): unknown }).get('dataCenterCatalog', false) as DriverCatalog | undefined
  if (catalog === undefined) throw new Error('DriverCatalog is not mounted by the dsh-data-center Host entry.')
  const kernel = await RuntimeKernel.open(ctx, config, catalog)
  const {
    connectionService, query, transactions, catalogService, explain, edit, preferences, policy, bindings, tasks,
    supervisor, resultStore, sources, transactionsManager, taskCenter, connections, connectionSessions,
  } = kernel

  const diagnostics = async () => {
    const connectionMetrics = connections.metrics()
    return {
      at: Date.now(),
      openSessions: connectionMetrics.openSessions, busySessions: connectionMetrics.busySessions, idleSessions: connectionMetrics.idleSessions,
      zombieSessions: connectionMetrics.zombieSessions,
      activeRuns: supervisor.activeCount(), queuedRuns: supervisor.queuedCount(),
      resultSources: sources.activeCount(), activeTransactions: transactionsManager.activeCount(), taskQueue: taskCenter.queuedCount(),
      generations: connectionMetrics.generations,
      counters: {
        ...connectionMetrics.counters, ...supervisor.counters(), ...transactionsManager.counters(), ...taskCenter.counters(),
        results: resultStore.size,
      },
    }
  }
  const diagnosticsView = async () => ({
    metrics: await diagnostics(), config: runtimeLimitsView(kernel.config()),
    drivers: connectionService.catalogView(), version: WORKBENCH_VERSION,
  })

  const handlers: RemoteHandlers = {
    async bootstrap() {
      return {
        version: WORKBENCH_VERSION, connections: await connectionService.list(), drivers: connectionService.catalogView(),
        preferences: preferences.get(), policy: await policy.get(), diagnostics: await diagnosticsView(),
      }
    },
    async listDrivers() { return connectionService.catalogView() },
    async listConnections() { return connectionService.list() },
    async listConnectionSessions() { return connectionSessions.list() },
    connectConnection(_caller, connectionId, expectedRevision) { return connectionSessions.connect(connectionId, expectedRevision) },
    disconnectConnection(_caller, connectionId) { return kernel.disconnectConnection(connectionId) },
    saveConnection(_caller, input) { return connectionService.save(input) },
    deleteConnection(_caller, connectionId) { return connectionService.delete(connectionId) },
    testConnection(_caller, input) { return connectionService.test(input) },
    exportConnections() { return connectionService.exportConnections() },
    importConnections(_caller, file, options) { return connectionService.importConnections(file, options) },
    getCapabilities(_caller, target) { return query.getCapabilities(target) },
    getTargetSnapshot(_caller, target) { return query.getTargetSnapshot(target) },

    listNamespaces(_caller, request) { return catalogService.listNamespaces(request) },
    listObjects(_caller, request) { return catalogService.listObjects(request) },
    describeObject(_caller, request) { return catalogService.describeObject(request) },
    getDdl(_caller, request) { return catalogService.getDdl(request) },
    listRoutines(_caller, request) { return catalogService.listRoutines(request) },
    getRoutineSource(_caller, request) { return catalogService.getRoutineSource(request) },
    searchObjects(_caller, request) { return catalogService.searchObjects(request) },
    listServerSessions(_caller, request) { return catalogService.listServerSessions(request) },
    killServerSession(_caller, request) { return catalogService.killServerSession(request) },

    startRun(caller, request) { return query.startRun(request, actor(caller)) },
    watchRun(_caller, runId, afterSeq, signal) { return query.watch(runId, afterSeq, signal) },
    async runStatus(_caller, runId, afterSeq) { return query.status(runId, afterSeq) },
    async cancelRun(_caller, runId) { return query.cancel(runId) },
    async resultPage(_caller, request) { return query.page(request) },
    async fetchMore(_caller, request) { return query.fetchMore(request) },
    releaseResult(_caller, request) { return query.releaseResult(request) },
    releaseRunResults(_caller, runId) { return query.releaseRunResults(runId) },

    beginTransaction(caller, request) {
      const owner: OwnerRef = { kind: 'tab', id: request.owner?.id ?? `${actor(caller).kind}-${actor(caller).id}` }
      return transactions.begin(request.target, owner)
    },
    async commitTransaction(_caller, ref) {
      const view = await transactions.commit(ref.transactionId)
      if (view.state === 'disposed') catalogService.invalidateConnection(view.target.connectionId)
      return view
    },
    rollbackTransaction(_caller, ref) { return transactions.rollback(ref.transactionId) },
    async listTransactions() { return transactions.list() },
    watchTransactions(_caller, afterSeq, signal) { return transactions.watch(afterSeq, signal) },
    explain(_caller, request) { return explain.explain(request) },
    previewEdit(_caller, request) { return edit.preview(request) },
    previewEditBatch(_caller, request) { return edit.previewBatch(request) },
    applyEdit(_caller, request) { return edit.apply(request) },

    async getPreferences() { return preferences.get() },
    savePreferences(_caller, patch) { return preferences.save(patch) },
    async listHistory(_caller, request) { return preferences.listHistory(request) },
    deleteHistory(_caller, id) { return preferences.deleteHistory(id) },
    clearHistory() { return preferences.clearHistory() },
    aiPolicy() { return policy.get() },
    updateAiPolicy(_caller, patch) { return policy.update(patch) },

    async listSessionBindings(_caller, sessionId) { return bindings.list(sessionId) },
    bindSession(_caller, input) { return bindings.bind(input) },
    removeSessionBinding(_caller, sessionId, connectionId) { return bindings.remove(sessionId, connectionId) },

    startExport(caller, request) { return tasks.startExport(request, actor(caller)) },
    async listTasks() { return tasks.list() },
    async getTask(_caller, request) { return tasks.get(request.taskId) },
    watchTask(_caller, request, signal) { return tasks.watch(request.taskId, request.afterSeq, signal) },
    cancelTask(_caller, request) { return tasks.cancel(request.taskId) },
    async listTaskArtifacts(_caller, request) { return { items: tasks.artifacts(request.taskId) } },
    deleteArtifact(_caller, request) { return tasks.deleteArtifact(request.artifactId) },
    downloadArtifact(caller, request, signal) { return tasks.download(request, caller, signal) },
    diagnostics() { return diagnosticsView() },
  }

  return Object.assign(handlers, { kernel, shutdown: () => kernel.shutdown() })
}
