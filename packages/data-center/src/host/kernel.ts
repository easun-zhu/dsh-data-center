/**
 * Runtime kernel: one composition root for repositories, DriverCatalog, SessionRuntime,
 * ExecutionSupervisor, ResultStore/ResultSourceManager, TransactionManager, TaskCenter and the
 * application services. It owns exactly three things: construction order, invalidation ordering and
 * shutdown ordering. Business rules (which DDL drops a catalog cache, which connection a credential
 * belongs to, what an audit entry looks like) live in the service that owns them.
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { DriverCatalog } from './catalog.ts'
import { runtimeOf, type Config, type RuntimeConfig } from './config.ts'
import { DATA_CENTER_DOMAIN_NAMES, openDataCenterDomains, type DataCenterStores } from './storage/spec.ts'
import {
  BindingRepository, ConnectionRepository, HistoryRepository, JdbcRepository, PolicyRepository, TaskRepository, WorkspaceRepository,
  createControlOutbox, createControlUnitOfWork, createWorkspaceOutbox, createWorkspaceUnitOfWork,
} from './storage/repositories.ts'
import { DshCredentialStoreAdapter, type CredentialStorePort } from './storage/credentials.ts'
import { SessionRuntime } from './runtime/session-runtime.ts'
import type { RuntimeLogger } from './runtime/environment.ts'
import { ConnectionSessions } from './runtime/connection-sessions.ts'
import { createRuntimeEnvironment, type RuntimeEnvironment } from './runtime/environment.ts'
import { WorkScheduler } from './runtime/work-scheduler.ts'
import { CapabilityService } from './application/capabilities.ts'
import { ConnectionResolver, ConnectionService } from './application/connections.ts'
import { JDBC_SNAPSHOT_FOLDER, JdbcRegistry } from './application/jdbc-drivers.ts'
import { QueryService } from './application/query.ts'
import { TransactionService } from './application/transactions.ts'
import { CatalogService } from './application/catalog.ts'
import { SessionAdminService } from './application/sessions.ts'
import { ExplainService } from './application/explain.ts'
import { EditService } from './application/edit.ts'
import { PreferencesService } from './application/preferences.ts'
import { ScriptsService } from './application/scripts.ts'
import { PolicyService } from './application/policy.ts'
import { BindingService } from './application/bindings.ts'
import { TaskService } from './application/tasks.ts'
import { ResultStore } from './runtime/result-store.ts'
import { ResultSourceManager } from './runtime/result-sources.ts'
import { TransactionManager } from './runtime/transactions.ts'
import { ExecutionSupervisor } from './runtime/execution-supervisor.ts'
import { QueryRuntime } from './runtime/query-runtime.ts'
import { TaskCenter } from './runtime/task-center.ts'
import { ArtifactStore } from './runtime/artifact-store.ts'
import type { RunSnapshot, TaskView } from '../shared/types.ts'
import { FileAuditSink } from './application/audit.ts'
import { DomainError, errorMessage } from './errors.ts'
import { DEFAULT_TERMINAL_PUBLICATION_POLICY, TerminalProcessor } from './terminal-processor.ts'
import { traceAwareLogger } from './observability/trace.ts'
import { AgentExecutionGuard } from './application/execution-guard.ts'

function loggerOf(ctx: Context): RuntimeLogger {
  const logger = (ctx as unknown as { logger?: Record<string, (message: string) => void> }).logger
  return {
    info: (message) => logger?.info?.(message),
    warn: (message) => logger?.warn?.(message),
    error: (message) => logger?.error?.(message),
    debug: (message) => logger?.debug?.(message),
  }
}

export function artifactRoot(ctx: Context): string {
  try {
    const home = (ctx as unknown as { get(name: string): unknown }).get('dshHomePath')
    if (typeof home === 'function') return join((home as (...parts: string[]) => string)('storages', 'dsh_data_center_tasks', 'artifacts'))
  } catch { /* fall through to the isolated temp directory */ }
  return join(tmpdir(), 'dsh-data-center-artifacts')
}

/** The trusted JAR copies of the JDBC drivers: `<home>/storages/dsh_data_center_jdbc/<digest>/<name>` (an isolated temp directory without a home). */
export function jdbcRoot(ctx: Context): string {
  try {
    const home = (ctx as unknown as { get(name: string): unknown }).get('dshHomePath')
    if (typeof home === 'function') return join((home as (...parts: string[]) => string)('storages', JDBC_SNAPSHOT_FOLDER))
  } catch { /* fall through to the isolated temp directory */ }
  return join(tmpdir(), 'dsh-data-center-jdbc')
}

/** Everything a shutdown step may report; the kernel logs each one instead of swallowing it. */
function reportSettled(logger: RuntimeLogger, step: string, results: PromiseSettledResult<unknown>[]): void {
  for (const result of results) if (result.status === 'rejected') logger.warn?.(`db.shutdown.${step}-failed: ${errorMessage(result.reason)}`)
}

export class RuntimeKernel {
  readonly records: ConnectionRepository
  readonly policyRepo: PolicyRepository
  readonly bindingsRepo: BindingRepository
  readonly workspaceRepo: WorkspaceRepository
  readonly historyRepo: HistoryRepository
  readonly tasksRepo: TaskRepository
  readonly credentials: CredentialStorePort
  readonly catalog: DriverCatalog
  readonly sessionRuntime: SessionRuntime
  readonly connectionSessions: ConnectionSessions
  readonly capabilities: CapabilityService
  readonly resolver: ConnectionResolver
  readonly connectionService: ConnectionService
  readonly jdbcRepo: JdbcRepository
  /** The JDBC driver registry: persisted configurations, inspection tickets, external `jdbc` packs. */
  readonly jdbc: JdbcRegistry
  readonly query: QueryService
  readonly queryRuntime: QueryRuntime
  readonly resultStore: ResultStore
  readonly sources: ResultSourceManager
  readonly transactionsManager: TransactionManager
  readonly transactions: TransactionService
  readonly supervisor: ExecutionSupervisor
  readonly catalogService: CatalogService
  readonly sessionAdmin: SessionAdminService
  readonly explain: ExplainService
  readonly edit: EditService
  readonly preferences: PreferencesService
  readonly scripts: ScriptsService
  readonly policy: PolicyService
  readonly bindings: BindingService
  readonly taskCenter: TaskCenter
  readonly tasks: TaskService
  readonly artifacts: ArtifactStore
  readonly executionGuard: AgentExecutionGuard
  readonly audit: FileAuditSink
  readonly config: () => RuntimeConfig
  readonly environment: RuntimeEnvironment
  readonly workScheduler: WorkScheduler
  readonly controlOutbox: ReturnType<typeof createControlOutbox>
  readonly workspaceOutbox: ReturnType<typeof createWorkspaceOutbox>
  readonly terminalProcessor: TerminalProcessor
  readonly #logger: RuntimeLogger
  readonly #scheduler: RuntimeEnvironment['scheduler']
  readonly #stores: DataCenterStores
  readonly #unsubscribe: (() => void)[]
  #sweeper?: ReturnType<RuntimeEnvironment['scheduler']['setInterval']>
  #sweeping = false
  #shutdown?: Promise<void>
  #invalidations = new Map<string, Promise<void>>()

  private constructor(ctx: Context, config: Config, catalog: DriverCatalog, stores: DataCenterStores, credentials: CredentialStorePort) {
    const runtimeConfig = (): RuntimeConfig => runtimeOf(config)
    // Every log line emitted while serving a traced invocation ends with `trace=<id>`.
    const logger = traceAwareLogger(loggerOf(ctx))
    this.config = runtimeConfig
    this.#logger = logger
    this.environment = createRuntimeEnvironment({ logger })
    this.workScheduler = new WorkScheduler(this.environment.capacity, this.environment.scheduler)
    this.#scheduler = this.environment.scheduler
    this.catalog = catalog
    this.#stores = stores
    this.credentials = credentials
    const now = () => this.environment.clock.now()
    const controlUow = createControlUnitOfWork(stores)
    const workspaceUow = createWorkspaceUnitOfWork(stores)
    this.controlOutbox = createControlOutbox(controlUow, now)
    this.workspaceOutbox = createWorkspaceOutbox(workspaceUow, now)
    this.terminalProcessor = new TerminalProcessor({
      control: this.controlOutbox, workspace: this.workspaceOutbox, environment: this.environment,
      maxJournalEntries: runtimeConfig().query.eventLogEntries,
      publicationPolicy: {
        ...DEFAULT_TERMINAL_PUBLICATION_POLICY,
        shutdownBudgetMs: runtimeConfig().query.cancelGraceMs + runtimeConfig().connections.closeTimeoutMs * 2,
      },
      handlers: {
        connectionSaved: async (connectionId, obsoleteCredentialKeys) => {
          await this.invalidateConnection(connectionId, 'target-invalidated')
          for (const key of obsoleteCredentialKeys) await this.credentials.deleteRecord(key)
        },
        connectionDeleted: async (connectionId, credentialKeys) => {
          await this.invalidateConnection(connectionId, 'target-invalidated')
          this.catalogService.forgetConnection(connectionId)
          for (const key of credentialKeys) await this.credentials.deleteRecord(key)
        },
        credentialChanged: async (subject, reference) => {
          await this.audit.append({
            at: this.environment.clock.now(), actor: { kind: 'system', id: 'credentials' },
            action: reference ? 'credential.reference-changed' : 'credential.record-changed', outcome: 'observed',
          })
          for (const connectionId of this.connectionService.connectionsForCredential(subject, reference)) {
            await this.invalidateConnection(connectionId, 'target-invalidated')
          }
        },
        bindingChanged: async () => undefined,
        policyChanged: async () => undefined,
        catalogInvalidated: async (connectionId) => { this.catalogService.invalidateConnection(connectionId) },
        workspaceChanged: async () => undefined,
        runTerminal: async (snapshot) => {
          await this.query.recordTerminal(snapshot)
          await this.#auditRun(snapshot)
          this.catalogService.onRunTerminal(snapshot)
        },
        taskTerminal: async (task) => {
          await this.taskCenter.applyTerminal(task)
          await this.#auditTask(task)
        },
      },
    })
    this.records = new ConnectionRepository(controlUow, now)
    this.policyRepo = new PolicyRepository(controlUow, now)
    this.bindingsRepo = new BindingRepository(controlUow, now)
    this.workspaceRepo = new WorkspaceRepository(workspaceUow, now)
    this.historyRepo = new HistoryRepository(stores)
    this.tasksRepo = new TaskRepository(stores)
    this.sessionRuntime = new SessionRuntime(runtimeConfig, this.environment, this.workScheduler)
    this.executionGuard = new AgentExecutionGuard(this.bindingsRepo, this.policyRepo, this.sessionRuntime)
    this.capabilities = new CapabilityService(this.sessionRuntime, runtimeConfig, this.environment)
    this.resolver = new ConnectionResolver(this.records, credentials, catalog, this.environment)
    this.connectionSessions = new ConnectionSessions(this.resolver, this.sessionRuntime, this.terminalProcessor, runtimeConfig, this.environment)
    this.connectionService = new ConnectionService(
      this.records, credentials, catalog, this.resolver, this.capabilities, this.terminalProcessor, this.environment, logger,
    )
    this.jdbcRepo = new JdbcRepository(controlUow)
    this.jdbc = new JdbcRegistry(this.jdbcRepo, catalog, this.environment, logger, jdbcRoot(ctx))
    this.resultStore = new ResultStore(runtimeConfig, this.environment)
    this.sources = new ResultSourceManager(this.sessionRuntime, this.resultStore, runtimeConfig, this.environment)
    this.transactionsManager = new TransactionManager(this.sessionRuntime, runtimeConfig, this.environment, this.terminalProcessor)
    this.supervisor = new ExecutionSupervisor(
      this.sessionRuntime, this.resultStore, this.sources, this.transactionsManager,
      runtimeConfig, this.environment, this.workScheduler, this.terminalProcessor,
    )
    this.queryRuntime = new QueryRuntime({
      supervisor: this.supervisor, store: this.resultStore, sources: this.sources, transactions: this.transactionsManager,
    })
    this.artifacts = new ArtifactStore(artifactRoot(ctx), runtimeConfig, this.environment)
    this.taskCenter = new TaskCenter(
      this.tasksRepo, this.supervisor, runtimeConfig, this.environment, this.workScheduler, this.artifacts,
      this.terminalProcessor,
    )
    this.catalogService = new CatalogService(
      this.resolver, this.capabilities, this.sessionRuntime, this.connectionSessions, runtimeConfig, this.environment,
    )
    this.sessionAdmin = new SessionAdminService(
      this.resolver, this.capabilities, this.sessionRuntime, this.connectionSessions, runtimeConfig, this.environment,
    )
    this.query = new QueryService({
      resolver: this.resolver, capabilities: this.capabilities, runtime: this.queryRuntime, records: this.records, policy: this.policyRepo,
      workspace: this.workspaceRepo, history: this.historyRepo, config: runtimeConfig, environment: this.environment,
      logger, catalog: this.catalogService, guard: this.executionGuard,
    })
    this.transactions = new TransactionService(this.resolver, this.capabilities, this.transactionsManager)
    this.explain = new ExplainService(
      this.resolver, this.capabilities, this.sessionRuntime, this.executionGuard, runtimeConfig, this.environment,
    )
    this.edit = new EditService({
      resolver: this.resolver, capabilities: this.capabilities, connections: this.sessionRuntime,
      transactions: this.transactionsManager, runtime: this.queryRuntime, workspace: this.workspaceRepo,
      config: runtimeConfig, environment: this.environment, logger,
    })
    this.preferences = new PreferencesService(this.workspaceRepo, this.historyRepo, runtimeConfig)
    this.scripts = new ScriptsService(() => this.preferences.get().preferences.scriptsFolder)
    this.policy = new PolicyService(this.policyRepo)
    this.bindings = new BindingService(this.bindingsRepo, this.records, this.environment)
    this.tasks = new TaskService(this.resolver, this.capabilities, this.taskCenter)
    this.audit = new FileAuditSink(join(artifactRoot(ctx), '..', 'audit.jsonl'), 64 * 1024 * 1024, (message) => { logger.warn?.(message) })
    this.#unsubscribe = []
    this.#unsubscribe.push(catalog.onEvict((driverId) => this.invalidateDriver(driverId)))
    this.#unsubscribe.push(credentials.onRecordUpdated((key) => {
      void this.terminalProcessor.publishCredentialChanged(key, false).catch((error: unknown) => {
        logger.error?.(`db.outbox.credential-publish-failed: ${errorMessage(error)}`)
      })
    }))
    this.#unsubscribe.push(credentials.onReferenceUpdated((ref) => {
      void this.terminalProcessor.publishCredentialChanged(ref, true).catch((error: unknown) => {
        logger.error?.(`db.outbox.credential-publish-failed: ${errorMessage(error)}`)
      })
    }))
  }

  static async open(ctx: Context, config: Config, catalog: DriverCatalog): Promise<RuntimeKernel> {
    const storageDomain = (ctx as unknown as { storageDomain?: { open(spec: unknown): Promise<unknown> } }).storageDomain
    if (storageDomain === undefined) throw new Error('dsh-storage-domain is required.')
    const stores = await openDataCenterDomains(storageDomain)
    let kernel: RuntimeKernel | undefined
    try {
      const credentials = new DshCredentialStoreAdapter(ctx)
      kernel = new RuntimeKernel(ctx, config, catalog, stores, credentials)
      await kernel.connectionService.recoverCredentialIntents()
      await kernel.terminalProcessor.start()
      await kernel.taskCenter.restore()
      // The `driver-jdbc` bundle attaches its provider through the slot core provided in `apply`;
      // a bundle that loaded before this kernel kept it queued, so bind first, then replay.
      const jdbcSlot = (ctx as unknown as { get(name: string): unknown }).get('dataCenterJdbc') as { bind?(registry: JdbcRegistry): void } | undefined
      jdbcSlot?.bind?.(kernel.jdbc)
      await kernel.jdbc.replay()
      kernel.#startSweeper()
      loggerOf(ctx).info?.(`db.kernel.open: domains=${DATA_CENTER_DOMAIN_NAMES.length} drivers=${catalog.list().packs.length}`)
      return kernel
    } catch (error) {
      if (kernel !== undefined) await kernel.shutdown().catch((closeError) => { loggerOf(ctx).warn?.(`db.open.rollback-failed: ${errorMessage(closeError)}`) })
      else await stores.close().catch((closeError) => { loggerOf(ctx).warn?.(`db.open.rollback-failed: ${errorMessage(closeError)}`) })
      throw error
    }
  }

  #startSweeper(): void {
    this.#sweeper ??= this.#scheduler.setInterval(() => {
      void this.sweep().catch((error) => { this.#logger.warn?.(`db.sweep-failed: ${errorMessage(error)}`) })
    }, 1_000)
  }

  /** Invalidation and explicit disconnect share one settle path; only the connection-level drain differs. */
  async #settleConnection(connectionId: string, reason: 'user' | 'target-invalidated' | 'shutdown', drain: boolean): Promise<void> {
    this.capabilities.invalidateConnection(connectionId)
    this.catalogService.invalidateConnection(connectionId)
    this.edit.invalidateConnection(connectionId)
    const pin = this.connectionSessions.invalidateConnection(connectionId, reason)
    const runCancel = this.supervisor.cancelRunsForConnection(connectionId, reason)
    const taskCancel = this.taskCenter.cancelForConnection(connectionId)
    const tx = this.transactionsManager.invalidateConnection(connectionId)
    const src = this.sources.invalidateConnection(connectionId)
    const conn = drain ? this.sessionRuntime.beginInvalidateConnection(connectionId, reason) : Promise.resolve()
    const results = await Promise.allSettled([pin, runCancel, taskCancel, tx, src, conn])
    reportSettled(this.#logger, `settle:${reason}`, results)
  }

  async invalidateConnection(connectionId: string, reason: 'target-invalidated' | 'connection-changed' | 'shutdown' = 'target-invalidated'): Promise<void> {
    // Serialized per connection so a save arriving during a drain cannot observe a half-settled state.
    const previous = this.#invalidations.get(connectionId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(() => this.#settleConnection(connectionId, reason === 'shutdown' ? 'shutdown' : 'target-invalidated', true))
    this.#invalidations.set(connectionId, next)
    try { await next } finally { if (this.#invalidations.get(connectionId) === next) this.#invalidations.delete(connectionId) }
  }

  /** Explicit disconnect: close the warm session and settle every operation-owned lease; the saved record and its generation stay. */
  async disconnectConnection(connectionId: string): Promise<void> {
    if (this.records.get(connectionId) === undefined) throw new DomainError('database/connection-not-found', `Connection "${connectionId}" was not found.`, { connectionId })
    await this.#settleConnection(connectionId, 'user', false)
  }

  async invalidateDriver(driverId: string): Promise<void> {
    this.capabilities.invalidateDriver(driverId)
    this.catalogService.invalidateDriver(driverId)
    this.edit.invalidateAll()
    const connectionIds = new Set(this.records.list().filter((record) => record.driverId === driverId).map((record) => record.id))
    const results = await Promise.allSettled([...connectionIds].map((id) => this.invalidateConnection(id, 'target-invalidated')))
    reportSettled(this.#logger, 'evict-driver', results)
    await this.sessionRuntime.evictDriver(driverId)
  }

  async #auditRun(snapshot: RunSnapshot): Promise<void> {
    const { rows, bytes } = this.queryRuntime.resultStats(snapshot.resultIds)
    await this.audit.append({
      at: snapshot.finishedAt ?? this.environment.clock.now(), traceId: snapshot.traceId, actor: snapshot.owner,
      action: snapshot.owner.kind === 'agent' ? 'run.agent-execute' : 'run.execute', scope: snapshot.target,
      ...(snapshot.approvalDigest === undefined ? {} : { approvalDigest: snapshot.approvalDigest }),
      outcome: snapshot.state === 'completed' ? 'ok' : snapshot.state === 'cancelled' ? 'cancelled' : 'failed',
      durationMs: Math.max(0, (snapshot.finishedAt ?? this.environment.clock.now()) - snapshot.createdAt), rows, bytes,
      ...(snapshot.terminal?.error?.code === undefined ? {} : { errorKind: snapshot.terminal.error.code }),
    })
  }

  async #auditTask(task: TaskView): Promise<void> {
    await this.audit.append({
      at: task.finishedAt ?? this.environment.clock.now(), traceId: task.traceId, actor: task.owner, action: `task.${task.kind}`, scope: task.scope,
      outcome: task.state === 'succeeded' ? 'ok' : task.state === 'cancelled' ? 'cancelled' : 'failed',
      durationMs: task.finishedAt === undefined ? undefined : task.finishedAt - task.createdAt, rows: task.counters.rows, bytes: task.counters.bytes,
      ...(task.error?.code === undefined ? {} : { errorKind: task.error.code }),
    })
  }

  /**
   * One sweep per second drives every TTL. Re-entrant calls are skipped: a sweep that outlives its
   * interval (a driver slow to close) never stacks up behind itself.
   */
  async sweep(now = this.environment.clock.now()): Promise<void> {
    if (this.#sweeping) return
    this.#sweeping = true
    try {
      await this.connectionService.recoverCredentialIntents()
      await this.connectionSessions.sweep(now)
      this.edit.sweep()
      const expired = this.resultStore.sweep(now)
      if (expired.length > 0) await this.sources.invalidateResults(expired, 'expired')
      await this.sources.sweep(now)
      await this.transactionsManager.sweep(now)
      await this.supervisor.sweep(now)
      await this.taskCenter.sweep(now)
    } finally { this.#sweeping = false }
  }

  shutdown(): Promise<void> {
    if (this.#shutdown !== undefined) return this.#shutdown
    this.#shutdown = this.#doShutdown()
    return this.#shutdown
  }

  async #doShutdown(): Promise<void> {
    this.#sweeper?.clear()
    this.#sweeper = undefined
    // Stop new work first, then close what it owned, outermost owner first.
    this.workScheduler.shutdown()
    const stops = await Promise.allSettled([this.supervisor.shutdown(), this.taskCenter.shutdown()])
    reportSettled(this.#logger, 'stop', stops)
    const outbox = await Promise.allSettled([this.terminalProcessor.shutdown()])
    reportSettled(this.#logger, 'outbox', outbox)
    const closes = await Promise.allSettled([this.sources.shutdown(), this.transactionsManager.shutdown(), this.connectionSessions.shutdown()])
    reportSettled(this.#logger, 'close', closes)
    const drained = await Promise.allSettled([this.sessionRuntime.shutdown(), this.jdbc.close()])
    reportSettled(this.#logger, 'drain', drained)
    const flushed = await Promise.allSettled([this.preferences.flush(), this.audit.flush()])
    reportSettled(this.#logger, 'flush', flushed)
    for (const unsubscribe of this.#unsubscribe.splice(0)) {
      try { await Promise.resolve(unsubscribe()) } catch (error) { this.#logger.warn?.(`db.shutdown.unsubscribe-failed: ${errorMessage(error)}`) }
    }
    try { await this.#stores.close() } catch (error) { this.#logger.warn?.(`db.shutdown.storage-close-failed: ${errorMessage(error)}`) }
    this.environment.dispose()
    this.#logger.info?.('db.shutdown.done')
  }
}
