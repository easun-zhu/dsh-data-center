/**
 * The concrete table of Remote methods. Validation, result checking, error mapping and auditing are
 * done by DatabaseRemoteBase; every function here delegates to an application service. Parameter
 * order and types are checked against the generated `RemoteHandlers`, so no cast remains.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../config.ts'
import type { DriverPackSource, OwnerRef } from '../../shared/types.ts'
import pkg from '../../../package.json' with { type: 'json' }
import { DriverCatalog } from '../catalog.ts'
import { RuntimeKernel } from '../kernel.ts'
import { runtimeLimitsView } from '../config.ts'
import { RuntimeConfigService, type ConfigEditorPort } from '../application/runtime-config.ts'
import type { RemoteHandlers } from './generated-controller.ts'
import { withAuditDetail } from './audit-extra.ts'

export const WORKBENCH_VERSION: string = pkg.version

export type RemoteRoutes = RemoteHandlers & {
  readonly kernel: RuntimeKernel
  shutdown(): Promise<void>
}

function actor(caller: OwnerRef | undefined): OwnerRef {
  return caller ?? { kind: 'user', id: 'local' }
}

/** The facts an audit entry records about a driver pack's origin without widening the typed RPC result. */
function sourceAuditDetail(source: DriverPackSource): Record<string, string> {
  return source.kind === 'node-pack'
    ? { path: source.path, contentDigest: source.digest }
    : { path: source.jars[0]?.path ?? '', contentDigest: source.digest, driverClass: source.driverClass, jars: String(source.jars.length) }
}

export async function openRemoteRoutes(ctx: Context, config: Config): Promise<RemoteRoutes> {
  // `apply(ctx)` provides the catalog and starts this controller as its child while the parent
  // fiber is still loading. A strict `ctx.get()` only exposes services from active fibers, so read
  // the value this same plugin tree just provided without that timing restriction.
  const catalog = (ctx as unknown as { get(name: string, strict?: boolean): unknown }).get('dataCenterCatalog', false) as DriverCatalog | undefined
  if (catalog === undefined) throw new Error('DriverCatalog is not mounted by the dsh-data-center Host entry.')
  const kernel = await RuntimeKernel.open(ctx, config, catalog)
  const {
    connectionService, query, transactions, catalogService, sessionAdmin, explain, edit, preferences, scripts, policy, bindings, tasks,
    supervisor, resultStore, sources, transactionsManager, taskCenter, sessionRuntime, connectionSessions, terminalProcessor,
  } = kernel

  const diagnostics = async () => {
    const connectionMetrics = sessionRuntime.metrics()
    return {
      at: kernel.environment.clock.now(),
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
  // Deployment limits are persisted by the DSH config editor against this plugin's own Loader row.
  // A child fiber inherits its row entry (cordis-plugin-loader sets `fiber.entry` from the parent
  // scope), so the controller's scope resolves the row; both lookups stay lazy until a save.
  const scope = ctx as unknown as { fiber?: { entry?: unknown }; get(name: string): unknown }
  const runtimeConfig = new RuntimeConfigService(kernel.config, {
    entry: () => scope.fiber?.entry,
    editor: () => {
      try { return (scope.get('configEditor') as ConfigEditorPort | undefined) ?? undefined } catch { return undefined }
    },
  })

  const handlers: RemoteHandlers = {
    async bootstrap() {
      return {
        version: WORKBENCH_VERSION, connections: await connectionService.list(), drivers: connectionService.catalogView(),
        preferences: preferences.get(), policy: await policy.get(), diagnostics: await diagnosticsView(),
      }
    },
    async listDrivers() { return connectionService.catalogView() },
    // Inspection is read-only; loading consumes the one-time ticket after the owner's trust decision.
    inspectExternalDriver(caller, req) { return connectionService.inspectExternalDriver(req.path, caller) },
    async loadExternalDriver(caller, req) {
      const before = new Set(connectionService.catalogView().packs.map((pack) => pack.id))
      const view = await connectionService.loadExternalDriver(req, caller)
      const added = view.packs.find((pack) => !before.has(pack.id) && pack.source !== undefined)?.source
      return added === undefined ? view : withAuditDetail(view, sourceAuditDetail(added))
    },
    async unloadExternalDriver(_caller, req) {
      const source = connectionService.catalogView().packs.find((pack) => pack.id === req.driverId)?.source
      const view = await connectionService.unloadExternalDriver(req.driverId)
      return source === undefined ? view : withAuditDetail(view, sourceAuditDetail(source))
    },
    jdbcSettings() { return kernel.jdbc.settings() },
    inspectJdbcDriver(caller, req) { return kernel.jdbc.inspect(req, caller) },
    testJdbcDriver(caller, req) { return kernel.jdbc.testLoad(req, caller) },
    testJavaRuntime(_caller, req) { return kernel.jdbc.javaRuntime(req) },
    async saveJdbcDriver(caller, req) {
      const view = await kernel.jdbc.save(req, caller)
      const presented = req.input.jars.map((jar) => jar.digest)
      const saved = view.drivers.find((driver) => driver.jars.some((jar) => presented.includes(jar.digest)))
      return saved === undefined ? view : withAuditDetail(view, { path: saved.jars[0]?.path ?? '', contentDigest: saved.jars.map((jar) => jar.digest).sort().join(':'), driverId: saved.id })
    },
    unloadJdbcDriver(caller, req) {
      const before = kernel.jdbcRepo.current().jdbc.find((driver) => driver.id === req.driverId)
      return kernel.jdbc.unload(req.driverId).then((view) => withAuditDetail(view, { driverId: req.driverId, contentDigest: before?.jars.map((jar) => jar.digest).sort().join(':') ?? '' }))
    },
    setJavaSettings(_caller, req) { return kernel.jdbc.setJavaSettings(req) },
    async listConnections() { return connectionService.list() },
    async listConnectionSessions() { return connectionSessions.list() },
    connectConnection(_caller, connectionId, expectedRevision) { return connectionSessions.connect(connectionId, expectedRevision) },
    disconnectConnection(_caller, connectionId) { return kernel.disconnectConnection(connectionId) },
    saveConnection(_caller, input) { return connectionService.save(input) },
    deleteConnection(_caller, connectionId, expectedRevision) { return connectionService.delete(connectionId, expectedRevision) },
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
    listServerSessions(_caller, request) { return sessionAdmin.listServerSessions(request) },
    killServerSession(_caller, request) { return sessionAdmin.killServerSession(request) },

    startRun(caller, request) { return query.startRun(request, actor(caller)) },
    watchRun(caller, runId, afterSeq, signal) { return query.watch(runId, afterSeq, signal, actor(caller)) },
    async runStatus(caller, runId, afterSeq) { return query.status(runId, afterSeq, actor(caller)) },
    async cancelRun(caller, runId) { return query.cancel(runId, actor(caller)) },
    async resultPage(caller, request) { return query.page(request, actor(caller)) },
    async fetchMore(caller, request) { return query.fetchMore(request, actor(caller)) },
    releaseResult(caller, request) { return query.releaseResult(request, actor(caller)) },
    releaseRunResults(caller, runId) { return query.releaseRunResults(runId, actor(caller)) },

    beginTransaction(caller, request) {
      return transactions.begin(request.target, actor(caller), {
        ...(request.isolation === undefined ? {} : { isolation: request.isolation }),
        ...(request.readOnly === undefined ? {} : { readOnly: request.readOnly }),
      })
    },
    savepointTransaction(caller, request) { return transactions.savepoint(request, actor(caller)) },
    rollbackToSavepoint(caller, request) { return transactions.rollbackTo(request, actor(caller)) },
    commitTransaction(caller, ref) { return transactions.commit(ref.transactionId, actor(caller)) },
    rollbackTransaction(caller, ref) { return transactions.rollback(ref.transactionId, actor(caller)) },
    async listTransactions(caller) { return transactions.list(actor(caller)) },
    watchTransactions(caller, afterSeq, signal) { return transactions.watch(afterSeq, signal, actor(caller)) },
    watchControl(_caller, afterSeq, signal) { return terminalProcessor.watch(afterSeq, signal) },
    explain(_caller, request) { return explain.explain(request) },
    previewEdit(caller, request) { return edit.preview(request, actor(caller)) },
    previewEditBatch(caller, request) { return edit.previewBatch(request, actor(caller)) },
    applyEdit(caller, request) { return edit.apply(request, actor(caller)) },
    resolveResultEdit(_caller, request) { return edit.resolveResult(request) },

    async getPreferences() { return preferences.get() },
    savePreferences(_caller, patch) { return preferences.save(patch) },
    async updateRuntimeLimits(_caller, patch) { return runtimeConfig.update(patch) },
    async listHistory(_caller, request) { return preferences.listHistory(request) },
    deleteHistory(_caller, id) { return preferences.deleteHistory(id) },
    clearHistory() { return preferences.clearHistory() },
    listScripts() { return scripts.list() },
    readScript(_caller, path) { return scripts.read(path) },
    writeScript(_caller, path, content) { return scripts.write(path, content) },
    aiPolicy() { return policy.get() },
    updateAiPolicy(_caller, patch, expectedRevision) { return policy.update(patch, expectedRevision) },

    async listSessionBindings(_caller, sessionId) { return bindings.list(sessionId) },
    bindSession(_caller, input) { return bindings.bind(input) },
    removeSessionBinding(_caller, sessionId, connectionId) { return bindings.remove(sessionId, connectionId) },

    startExport(caller, request) { return tasks.startExport(request, actor(caller)) },
    async listTasks(caller) { return tasks.list(actor(caller)) },
    async getTask(caller, request) { return tasks.get(request.taskId, actor(caller)) },
    watchTask(caller, request, signal) { return tasks.watch(request.taskId, request.afterSeq, signal, actor(caller)) },
    cancelTask(caller, request) { return tasks.cancel(request.taskId, actor(caller)) },
    async listTaskArtifacts(caller, request) { return { items: tasks.artifacts(request.taskId, actor(caller)) } },
    deleteArtifact(caller, request) { return tasks.deleteArtifact(request.artifactId, actor(caller)) },
    downloadArtifact(caller, request, signal) { return tasks.download(request, caller, signal) },
    diagnostics() { return diagnosticsView() },
  }

  return Object.assign(handlers, { kernel, shutdown: () => kernel.shutdown() })
}
