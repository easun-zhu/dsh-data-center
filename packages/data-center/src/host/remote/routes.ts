/**
 * The concrete table of generated Remote methods. Validation, result checking and error mapping
 * are done by DatabaseRemoteBase; every function here delegates to an application service.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ApiKey } from '../../shared/api.ts'
import type { Config } from '../config.ts'
import type { OwnerRef } from '../../shared/types.ts'
import { DriverCatalog } from '../catalog.ts'
import { RuntimeKernel } from '../kernel.ts'
import { runtimeLimitsView } from '../config.ts'

export const WORKBENCH_VERSION = '0.3.0-v2'

export interface RemoteRoutes {
  [key: string]: unknown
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
    supervisor, resultStore, sources, transactionsManager, taskCenter, connections, connectionSessions, capabilities: _capabilities,
  } = kernel

  const diagnostics = async () => {
    const connectionMetrics = connections.metrics()
    return {
      at: Date.now(),
      openSessions: connectionMetrics.openSessions, busySessions: connectionMetrics.busySessions, idleSessions: connectionMetrics.idleSessions,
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

  const handlers: Record<ApiKey, (caller: OwnerRef, ...args: never[]) => unknown> = {
    async bootstrap() {
      return {
        version: WORKBENCH_VERSION, connections: await connectionService.list(), drivers: connectionService.catalogView(),
        preferences: preferences.get(), policy: await policy.get(), diagnostics: await diagnosticsView(),
      }
    },
    listDrivers() { return connectionService.catalogView() },
    listConnections() { return connectionService.list() },
    listConnectionSessions() { return connectionSessions.list() },
    connectConnection(_caller, connectionId, expectedRevision) {
      return connectionSessions.connect(connectionId as string, expectedRevision as number | undefined)
    },
    disconnectConnection(_caller, connectionId) { return kernel.disconnectConnection(connectionId as string) },
    async saveConnection(caller, input) {
      const view = await connectionService.save(input as never)
      await kernel.audit.append({ at: Date.now(), actor: actor(caller), action: 'connection.save', outcome: 'ok', detail: { connectionId: view.id } }).catch(() => undefined)
      return view
    },
    async deleteConnection(caller, connectionId) {
      await connectionService.delete(connectionId as never)
      await kernel.audit.append({ at: Date.now(), actor: actor(caller), action: 'connection.delete', outcome: 'ok', detail: { connectionId: String(connectionId) } }).catch(() => undefined)
    },
    testConnection(_caller, input) { return connectionService.test(input as never) },
    exportConnections() { return connectionService.exportConnections() },
    importConnections(_caller, file) { return connectionService.importConnections(file as never) },
    getCapabilities(_caller, target) { return query.getCapabilities(target as never) },
    getTargetSnapshot(_caller, target) { return query.getTargetSnapshot(target as never) },

    listNamespaces(_caller, request) { return catalogService.listNamespaces(request as never) },
    listObjects(_caller, request) { return catalogService.listObjects(request as never) },
    describeObject(_caller, request) { return catalogService.describeObject(request as never) },
    getDdl(_caller, request) { return catalogService.getDdl(request as never) },
    listRoutines(_caller, request) { return catalogService.listRoutines(request as never) },
    getRoutineSource(_caller, request) { return catalogService.getRoutineSource(request as never) },
    searchObjects(_caller, request) { return catalogService.searchObjects(request as never) },
    listServerSessions(_caller, request) { return catalogService.listServerSessions(request as never) },
    killServerSession(_caller, request) { return catalogService.killServerSession(request as never) },

    startRun(caller, request) { return query.startRun(request as never, actor(caller)) },
    watchRun(_caller, runId, afterSeq, signal) { return query.watch(runId as never, afterSeq as never, signal as never) },
    runStatus(_caller, runId, afterSeq) { return query.status(runId as never, afterSeq as never) },
    cancelRun(_caller, runId) { return query.cancel(runId as never) },
    resultPage(_caller, request) { return query.page(request as never) },
    fetchMore(_caller, request) { return query.fetchMore(request as never) },
    releaseResult(_caller, request) { return query.releaseResult(request as never) },
    releaseRunResults(_caller, runId) { return query.releaseRunResults(runId as never) },

    beginTransaction(caller, request) {
      const req = request as { target: never; owner?: { id?: string }; label?: string }
      const owner: OwnerRef = { kind: 'tab', id: req.owner?.id ?? `${actor(caller).kind}-${actor(caller).id}` }
      return transactions.begin(req.target, owner)
    },
    async commitTransaction(_caller, ref) {
      const view = await transactions.commit((ref as { transactionId: never }).transactionId)
      if (view.state === 'disposed') catalogService.invalidateConnection(view.target.connectionId)
      return view
    },
    rollbackTransaction(_caller, ref) { return transactions.rollback((ref as { transactionId: never }).transactionId) },
    listTransactions() { return transactions.list() },
    explain(_caller, request) { return explain.explain(request as never) },
    previewEdit(_caller, request) { return edit.preview(request as never) },
    previewEditBatch(_caller, request) { return edit.previewBatch(request as never) },
    applyEdit(_caller, request) { return edit.apply(request as never) },

    getPreferences() { return preferences.get() },
    savePreferences(_caller, patch) { return preferences.save(patch as never) },
    listHistory(_caller, request) { return preferences.listHistory(request as never) },
    clearHistory() { return preferences.clearHistory() },
    aiPolicy() { return policy.get() },
    updateAiPolicy(_caller, patch) { return policy.update(patch as never) },

    listSessionBindings(_caller, sessionId) { return bindings.list(sessionId as never) },
    bindSession(_caller, input) { return bindings.bind(input as never) },
    removeSessionBinding(_caller, sessionId, connectionId) { return bindings.remove(sessionId as never, connectionId as never) },

    startExport(caller, request) { return tasks.startExport(request as never, actor(caller)) },
    listTasks() { return tasks.list() },
    getTask(_caller, request) { return tasks.get((request as { taskId: never }).taskId) },
    watchTask(_caller, request, signal) {
      const req = request as { taskId: never; afterSeq: number }
      return tasks.watch(req.taskId, req.afterSeq, signal as never)
    },
    cancelTask(_caller, request) { return tasks.cancel((request as { taskId: never }).taskId) },
    listTaskArtifacts(_caller, request) { return { items: tasks.artifacts((request as { taskId: never }).taskId) } },
    deleteArtifact(_caller, request) { return tasks.deleteArtifact((request as { artifactId: string }).artifactId) },
    downloadArtifact(_caller, request, signal) { return tasks.download(request as never, signal as never) },
    diagnostics() { return diagnosticsView() },
  }

  return Object.assign(handlers, {
    kernel,
    shutdown: () => kernel.shutdown(),
  }) as RemoteRoutes
}
