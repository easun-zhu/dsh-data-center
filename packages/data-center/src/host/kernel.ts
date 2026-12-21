/**
 * Runtime kernel: one composition root for repositories, DriverCatalog, ConnectionManager,
 * ExecutionSupervisor, ResultStore/ResultSourceManager, TransactionManager, TaskCenter and the
 * application services. It is the only owner of invalidation and shutdown ordering.
 */
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { DriverCatalog } from './catalog.ts'
import { runtimeOf, type Config, type RuntimeConfig } from './config.ts'
import { openDataCenterDomains, type DataCenterStores } from './storage/spec.ts'
import { BindingRepository, ConnectionRepository, HistoryRepository, PolicyRepository, TaskRepository, WorkspaceRepository } from './storage/repositories.ts'
import { DshCredentialStoreAdapter, credentialRecordKey, type CredentialStorePort } from './storage/credentials.ts'
import { ConnectionManager, type RuntimeLogger } from './runtime/connection-manager.ts'
import { ConnectionSessions } from './runtime/connection-sessions.ts'
import { DomainError } from './errors.ts'
import { CapabilityService } from './application/capabilities.ts'
import { ConnectionResolver, ConnectionService } from './application/connections.ts'
import { QueryService } from './application/query.ts'
import { TransactionService } from './application/transactions.ts'
import { CatalogService } from './application/catalog.ts'
import { ExplainService } from './application/explain.ts'
import { EditService } from './application/edit.ts'
import { PreferencesService } from './application/preferences.ts'
import { PolicyService } from './application/policy.ts'
import { BindingService } from './application/bindings.ts'
import { TaskService } from './application/tasks.ts'
import { ResultStore } from './runtime/result-store.ts'
import { ResultSourceManager } from './runtime/result-sources.ts'
import { TransactionManager } from './runtime/transactions.ts'
import { ExecutionSupervisor } from './runtime/execution-supervisor.ts'
import { TaskCenter } from './runtime/task-center.ts'
import type { RunSnapshot } from '../shared/types.ts'
import { FileAuditSink } from './application/audit.ts'

function loggerOf(ctx: Context): RuntimeLogger & { info?(message: string): void } {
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

export class RuntimeKernel {
  readonly records: ConnectionRepository
  readonly policyRepo: PolicyRepository
  readonly bindingsRepo: BindingRepository
  readonly workspaceRepo: WorkspaceRepository
  readonly historyRepo: HistoryRepository
  readonly tasksRepo: TaskRepository
  readonly credentials: CredentialStorePort
  readonly catalog: DriverCatalog
  readonly connections: ConnectionManager
  readonly connectionSessions: ConnectionSessions
  readonly capabilities: CapabilityService
  readonly resolver: ConnectionResolver
  readonly connectionService: ConnectionService
  readonly query: QueryService
  readonly resultStore: ResultStore
  readonly sources: ResultSourceManager
  readonly transactionsManager: TransactionManager
  readonly transactions: TransactionService
  readonly supervisor: ExecutionSupervisor
  readonly catalogService: CatalogService
  readonly explain: ExplainService
  readonly edit: EditService
  readonly preferences: PreferencesService
  readonly policy: PolicyService
  readonly bindings: BindingService
  readonly taskCenter: TaskCenter
  readonly tasks: TaskService
  readonly audit: FileAuditSink
  readonly config: () => RuntimeConfig
  readonly #stores: DataCenterStores
  readonly #unsubscribe: (() => void)[]
  #sweeper?: ReturnType<typeof setInterval>
  #shutdown?: Promise<void>
  #invalidations = new Map<string, Promise<void>>()
  #closed = false

  private constructor(ctx: Context, config: Config, catalog: DriverCatalog, stores: DataCenterStores, credentials: CredentialStorePort) {
    const runtimeConfig = (): RuntimeConfig => runtimeOf(config)
    const logger = loggerOf(ctx)
    this.config = runtimeConfig
    this.catalog = catalog
    this.#stores = stores
    this.credentials = credentials
    this.records = new ConnectionRepository(stores)
    this.policyRepo = new PolicyRepository(stores)
    this.bindingsRepo = new BindingRepository(stores)
    this.workspaceRepo = new WorkspaceRepository(stores)
    this.historyRepo = new HistoryRepository(stores)
    this.tasksRepo = new TaskRepository(stores)
    this.connections = new ConnectionManager(runtimeConfig, logger)
    this.capabilities = new CapabilityService(this.connections, runtimeConfig)
    this.resolver = new ConnectionResolver(this.records, credentials, catalog)
    this.connectionSessions = new ConnectionSessions(this.resolver, this.connections, runtimeConfig, logger)
    this.connectionService = new ConnectionService(this.records, credentials, catalog, this.resolver, this.connections, this.capabilities, runtimeConfig, logger)
    let sources: ResultSourceManager | undefined
    this.resultStore = new ResultStore(runtimeConfig, (ids) => { void sources?.invalidateResults(ids, 'expired') }, Date.now)
    // Bind the expiry callback to the actual result→lease relationship after construction.
    this.sources = new ResultSourceManager(this.connections, this.resultStore, runtimeConfig, logger, Date.now)
    sources = this.sources
    this.transactionsManager = new TransactionManager(this.connections, runtimeConfig, logger, Date.now)
    this.supervisor = new ExecutionSupervisor(this.connections, this.resultStore, this.sources, this.transactionsManager, runtimeConfig, logger, Date.now)
    this.catalogService = new CatalogService(this.resolver, this.capabilities, this.connections, this.connectionSessions, runtimeConfig)
    this.query = new QueryService({
      resolver: this.resolver, capabilities: this.capabilities, supervisor: this.supervisor, store: this.resultStore,
      sources: this.sources, transactions: this.transactionsManager, records: this.records, policy: this.policyRepo,
      workspace: this.workspaceRepo, history: this.historyRepo, config: runtimeConfig, logger,
    })
    this.query.catalog = this.catalogService
    this.transactions = new TransactionService(this.resolver, this.capabilities, this.transactionsManager)
    this.explain = new ExplainService(this.resolver, this.capabilities, this.connections, runtimeConfig)
    this.edit = new EditService({ resolver: this.resolver, capabilities: this.capabilities, connections: this.connections, transactions: this.transactionsManager, supervisor: this.supervisor, workspace: this.workspaceRepo, config: runtimeConfig })
    this.preferences = new PreferencesService(this.workspaceRepo, this.historyRepo, runtimeConfig)
    this.policy = new PolicyService(this.policyRepo)
    this.bindings = new BindingService(this.bindingsRepo, this.records)
    this.taskCenter = new TaskCenter(this.tasksRepo, this.connections, runtimeConfig, artifactRoot(ctx), logger, Date.now)
    this.tasks = new TaskService(this.resolver, this.capabilities, this.taskCenter)
    this.audit = new FileAuditSink(join(artifactRoot(ctx), '..', 'audit.jsonl'))
    this.#unsubscribe = []
    this.connectionService.onChanged = (connectionId) => this.invalidateConnection(connectionId, 'target-invalidated')
    this.supervisor.onTerminal = async (snapshot) => {
      await this.query.recordTerminal(snapshot)
      await this.#auditRun(snapshot)
      await this.afterRunTerminal(snapshot)
    }
    this.taskCenter.onTerminal = async (task) => {
      await this.audit.append({
        at: Date.now(), actor: task.owner, action: `task.${task.kind}`, scope: task.scope, outcome: task.state === 'succeeded' ? 'ok' : task.state === 'cancelled' ? 'cancelled' : 'failed',
        durationMs: task.finishedAt === undefined ? undefined : task.finishedAt - task.createdAt, rows: task.counters.rows, bytes: task.counters.bytes,
        ...(task.error?.code === undefined ? {} : { errorKind: task.error.code }),
      }).catch((error) => logger.warn?.(`db.audit.task-write-failed: ${String(error)}`))
    }
    this.#unsubscribe.push(catalog.onEvict((driverId) => this.invalidateDriver(driverId)))
    this.#unsubscribe.push(credentials.onRecordUpdated((key) => { this.#credentialChanged(key, false) }))
    this.#unsubscribe.push(credentials.onReferenceUpdated((ref) => { this.#credentialChanged(ref, true) }))
    this.#sweeper = setInterval(() => { void this.sweep().catch((error) => logger.warn?.(`db.sweep-failed: ${String(error)}`)) }, 1_000)
    ;(this.#sweeper as unknown as { unref?: () => void }).unref?.()
  }

  static async open(ctx: Context, config: Config, catalog: DriverCatalog): Promise<RuntimeKernel> {
    const storageDomain = (ctx as unknown as { storageDomain?: { open(spec: unknown): Promise<unknown> } }).storageDomain
    if (storageDomain === undefined) throw new Error('dsh-storage-domain is required.')
    const stores = await openDataCenterDomains(storageDomain)
    try {
      const credentials = new DshCredentialStoreAdapter(ctx)
      const kernel = new RuntimeKernel(ctx, config, catalog, stores, credentials)
      await kernel.taskCenter.restore()
      return kernel
    } catch (error) {
      await stores.close().catch(() => undefined)
      throw error
    }
  }

  #credentialChanged(subject: string, reference: boolean): void {
    void this.audit.append({ at: Date.now(), actor: { kind: 'system', id: 'credentials' }, action: reference ? 'credential.reference-changed' : 'credential.record-changed', outcome: 'observed' })
      .catch(() => undefined)
    for (const record of this.records.list()) {
      let hit = false
      for (const [slot, binding] of Object.entries(record.secretBindings)) {
        if (!reference && binding.kind === 'record' && credentialRecordKey(record.id, slot) === subject) hit = true
        if (reference && binding.kind === 'env' && binding.ref === subject) hit = true
      }
      if (hit) void this.invalidateConnection(record.id, 'target-invalidated')
    }
  }

  async invalidateConnection(connectionId: string, reason: 'target-invalidated' | 'connection-changed' | 'shutdown' = 'target-invalidated'): Promise<void> {
    const previous = this.#invalidations.get(connectionId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(() => this.#doInvalidateConnection(connectionId, reason))
    this.#invalidations.set(connectionId, next)
    try { await next } finally { if (this.#invalidations.get(connectionId) === next) this.#invalidations.delete(connectionId) }
  }

  async #doInvalidateConnection(connectionId: string, reason: 'target-invalidated' | 'connection-changed' | 'shutdown'): Promise<void> {
    this.capabilities.invalidateConnection(connectionId)
    this.catalogService.invalidateConnection(connectionId)
    this.edit.invalidateConnection(connectionId)
    const pin = this.connectionSessions.invalidateConnection(connectionId, reason === 'shutdown' ? 'shutdown' : 'target-invalidated')
    const runCancel = this.supervisor.cancelRunsForConnection(connectionId, reason === 'shutdown' ? 'shutdown' : 'target-invalidated')
    const taskCancel = this.taskCenter.cancelForConnection(connectionId)
    const tx = this.transactionsManager.invalidateConnection(connectionId)
    const src = this.sources.invalidateConnection(connectionId)
    const conn = this.connections.beginInvalidateConnection(connectionId, 'target-invalidated')
    await Promise.allSettled([pin, runCancel, taskCancel, tx, src, conn])
  }

  /** Explicit disconnect: close the warm session and settle every operation-owned lease, but keep the saved record and runtime available for a fresh on-demand connect. */
  async disconnectConnection(connectionId: string): Promise<void> {
    if (this.records.get(connectionId) === undefined) throw new DomainError('database/connection-not-found', `Connection "${connectionId}" was not found.`, { connectionId })
    this.capabilities.invalidateConnection(connectionId)
    this.catalogService.invalidateConnection(connectionId)
    this.edit.invalidateConnection(connectionId)
    const pin = this.connectionSessions.disconnect(connectionId)
    const runCancel = this.supervisor.cancelRunsForConnection(connectionId, 'user')
    const taskCancel = this.taskCenter.cancelForConnection(connectionId)
    const tx = this.transactionsManager.invalidateConnection(connectionId)
    const src = this.sources.invalidateConnection(connectionId)
    await Promise.allSettled([pin, runCancel, taskCancel, tx, src])
  }

  async invalidateDriver(driverId: string): Promise<void> {
    this.capabilities.invalidateDriver(driverId)
    this.catalogService.invalidateDriver(driverId)
    this.edit.invalidateAll()
    const connectionIds = new Set(this.records.list().filter((record) => record.driverId === driverId).map((record) => record.id))
    await Promise.all([...connectionIds].map((id) => this.invalidateConnection(id, 'target-invalidated')))
    await this.connections.evictDriver(driverId)
  }

  async afterRunTerminal(snapshot: RunSnapshot): Promise<void> {
    if (snapshot.state !== 'completed' || snapshot.transactionId !== undefined) return
    if (snapshot.statements.some((statement) => statement.category === 'create' || statement.category === 'alter' || statement.category === 'drop')) {
      this.catalogService.invalidateConnection(snapshot.target.connectionId)
    }
  }

  async #auditRun(snapshot: RunSnapshot): Promise<void> {
    const rows = snapshot.resultIds.reduce((sum, id) => sum + (this.resultStore.get(id)?.rowCount ?? 0), 0)
    const bytes = snapshot.resultIds.reduce((sum, id) => sum + (this.resultStore.get(id)?.byteCount ?? 0), 0)
    try {
      await this.audit.append({
        at: snapshot.finishedAt ?? Date.now(), actor: snapshot.owner,
        action: snapshot.owner.kind === 'agent' ? 'run.agent-execute' : 'run.execute', scope: snapshot.target,
        ...(snapshot.approvalDigest === undefined ? {} : { approvalDigest: snapshot.approvalDigest }),
        outcome: snapshot.state === 'completed' ? 'ok' : snapshot.state === 'cancelled' ? 'cancelled' : 'failed',
        durationMs: Math.max(0, (snapshot.finishedAt ?? Date.now()) - snapshot.createdAt), rows, bytes,
        ...(snapshot.terminal?.error?.code === undefined ? {} : { errorKind: snapshot.terminal.error.code }),
      })
    } catch { /* logger unavailable here; audit failure is surfaced at shutdown.flush */ }
  }

  async sweep(now = Date.now()): Promise<void> {
    await this.connectionSessions.sweep(now)
    this.resultStore.sweep(now)
    await this.sources.sweep(now)
    await this.transactionsManager.sweep(now)
    await this.supervisor.sweep(now)
    await this.taskCenter.sweep(now)
  }

  shutdown(): Promise<void> {
    if (this.#shutdown !== undefined) return this.#shutdown
    this.#shutdown = this.#doShutdown()
    return this.#shutdown
  }

  async #doShutdown(): Promise<void> {
    if (this.#sweeper !== undefined) clearInterval(this.#sweeper)
    this.#closed = true
    await Promise.allSettled([this.supervisor.shutdown(), this.taskCenter.shutdown()])
    await this.sources.shutdown().catch(() => undefined)
    await this.transactionsManager.shutdown().catch(() => undefined)
    await this.connectionSessions.shutdown().catch(() => undefined)
    await this.connections.shutdown().catch(() => undefined)
    await this.preferences.flush().catch(() => undefined)
    for (const unsubscribe of this.#unsubscribe.splice(0)) { try { await Promise.resolve(unsubscribe()) } catch { /* best effort during shutdown */ } }
    await this.audit.flush().catch(() => undefined)
    await this.#stores.close()
  }
}
