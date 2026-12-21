/**
 * `ctx.database` (design §6): the Domain facade. Two kinds of entry that never interchange:
 *   - owner (workbench Remote): listConnections / saveConnection / deleteConnection / testConnection /
 *     connect / disconnect / connectionStates / listDatabases / listTables / describeTable / getDdl / listDbSessions /
 *     searchObjects / runManual / cancel / runStatus / resultPage / updateAiPolicy / bindSession — every one starts with requireOwner;
 *   - agent (tools, M2): `service.agent` (AgentGateway: prepare / execute / explain / inspect) with a caller the
 *     Host issues from the ToolRunContext through callerFromInvocation; the target connection comes from
 *     SessionBindings, never from an argument.
 * The manual execution path is the only path to user SQL: service.runManual → RunRunner → Connection.execute.
 * Browsing (库 / 表 / 列 / 索引 / DDL / 会话) runs adapter-internal metadata reads over BrowseConnections, never user SQL.
 */
import { randomUUID } from 'node:crypto'
import {
  RESULTS_DEFAULTS, RESULTS_RANGES,
  DomainError,
  type AiPolicy, type AiPolicySettings, type BrowseState, type ConnectionInput, type ConnectionView, type DatabaseObject,
  type DbSessionInfo, type ErrorInfo, type ExecutionLimits, type ObjectHit, type ObjectSearchRequest, type WorkbenchExplainRequest, type WorkbenchExplainResult, type ResultPage, type RoutineObject, type RoutineRef, type RoutineSource,
  type RunEvent, type RunId, type RunRequest, type RunStatus, type ServerInfo, type SessionBinding, type TableDescription,
  type ExportStreamEvent, type ExportStreamRequest, type ResultAppend, type ResultFetchEvent, type ResultsPreferences, type ResultRow, type StreamExportFormat,
  type TableEditPreview, type TableEditRequest, type TableEditResult, type TableObject, type TableRef, type TableRowPage, type TxEvent, type TxView,
} from '../../shared/index.ts'
import type { Connection } from '../ports/index.ts'
import { callerFromToolInvocation, requireOwner, SessionBindings, type AgentCaller, type Caller, type OwnerCaller, type SessionBindingStore, type ToolInvocationIdentity } from './authorization.ts'
import { AgentGateway } from './agent.ts'
import { assertTableRef, BrowseConnections, searchRequestOf } from './browse.ts'
import { ConnectionRegistry, type ConnectionRecord } from './connections.ts'
import { RunEvents } from './events.ts'
import { ExecutionHistory, type HistoryOutcome, type HistoryRun } from './history.ts'
import { createRowWriter, exportFilename, type RowWriter } from './export-writer.ts'
import { decideManual } from './policy.ts'
import type { PolicyRepository, PolicyService } from './policy.ts'
import { summarizePlan } from './plan-summary.ts'
import { ResultStore } from './result-store.ts'
import { ResultSources } from './result-sources.ts'
import { PerRunConnectionProvider } from './run-connection.ts'
import { RunRunner, toErrorInfo, type LeasedDbConnection } from './runner.ts'
import { RunRegistry } from './runs.ts'
import { analyzeSql, type AnalyzedStatement } from './sql-risk.ts'
import {
  TxManager, releaseAfterRun, type ConnectionCompletion, type LeasedConnection, type ReleaseOutcome, type TxConnectionProvider, type TxLeaseView, type TxOwner,
} from './tx-leases.ts'
import { applyTableEditPreview, buildTableEditPreview, editMetadataOf, rowsAsObjects, tableRowsSql, type EditStatementExecutor } from './table-edit.ts'

export interface DatabaseServiceDeps {
  readonly connections: ConnectionRegistry
  readonly policy: PolicyService
  readonly limits: ExecutionLimits
  readonly results?: ResultStore
  readonly runs?: RunRegistry
  readonly events?: RunEvents
  readonly bindings?: SessionBindings
  readonly bindingStore?: SessionBindingStore
  /** Execution history (M4 round 6, D29); absent in tests that construct the service without it — nothing is recorded then. */
  readonly history?: ExecutionHistory
  /**
   * The result-set preferences (M4 round 14), read per run like the history switch; absent, runs fetch
   * `limits.maxRows` rows and cut there, as before.
   */
  readonly resultsOptions?: () => Promise<ResultsPreferences | null | undefined>
  readonly sources?: ResultSources
  readonly now?: () => number
  readonly newId?: () => string
}

export const DEFAULT_LIMITS: Readonly<ExecutionLimits> = Object.freeze({
  maxRows: 1000,
  maxCellBytes: 2048,
  queryTimeoutMs: 60_000,
  txIdleMs: 300_000,
})

/** Rows the editing grid fetches at once (design §4 表详情 → 数据): DBeaver's default fetch size. */
export const TABLE_ROWS_PAGE = 200

/** The whole store may buffer four single-result byte budgets (user decision 2026-12-21: 10 万行 / 64 MB, 全局 4×). */
export const RESULTS_TOTAL_FACTOR = 4

/** Rows a streaming export pulls per batch (M4 round 14): the only memory the stream holds at a time. */
export const EXPORT_BATCH = 5_000

/** A stored or client-supplied preferences record as the run uses it: every field clamped into its range, absent fields default. */
export function resolveResultsPreferences(value: Partial<ResultsPreferences> | null | undefined): Readonly<ResultsPreferences> {
  const clamp = (field: keyof ResultsPreferences): number => {
    const raw = value?.[field]
    const [min, max] = RESULTS_RANGES[field]
    const fallback = RESULTS_DEFAULTS[field]
    return typeof raw === 'number' && Number.isFinite(raw) ? Math.min(max, Math.max(min, Math.trunc(raw))) : fallback
  }
  return Object.freeze({ fetchSize: clamp('fetchSize'), maxRows: clamp('maxRows'), maxMb: clamp('maxMb') })
}

function isFinal(event: RunEvent): event is Extract<RunEvent, { type: 'run/completed' | 'run/cancelled' | 'run/failed' }> {
  return event.type === 'run/completed' || event.type === 'run/cancelled' || event.type === 'run/failed'
}

/** How a run's final event settles its history row (D29): the state, plus the error code of a failure (a timeout is a failure). */
function historyOutcomeOf(event: Extract<RunEvent, { type: 'run/completed' | 'run/cancelled' | 'run/failed' }>): HistoryOutcome {
  switch (event.type) {
    case 'run/completed': return { state: 'completed' }
    case 'run/cancelled': return { state: 'cancelled' }
    case 'run/failed': return { state: 'failed', errorCode: event.error.code }
  }
}

function validateRunRequest(req: RunRequest): void {
  if (req === null || typeof req !== 'object') throw new DomainError('database/invalid-request', 'A run request is required.')
  if (typeof req.connectionId !== 'string' || req.connectionId === '') {
    throw new DomainError('database/invalid-request', 'connectionId is required.', { field: 'connectionId' })
  }
  if (typeof req.sql !== 'string' || req.sql.trim() === '') {
    throw new DomainError('database/invalid-request', 'sql is required.', { field: 'sql' })
  }
  if (req.maxRows !== undefined && (!Number.isInteger(req.maxRows) || req.maxRows < 1)) {
    throw new DomainError('database/invalid-request', 'maxRows must be a positive integer.', { field: 'maxRows' })
  }
  if (req.database !== undefined && (typeof req.database !== 'string' || req.database.trim() === '')) {
    throw new DomainError('database/invalid-request', 'database must be a non-empty name when supplied.', { field: 'database' })
  }
  // Host-owned fields a client must never send (D8): the request type has no room for them, so this is a guard.
  for (const field of ['origin', 'sessionId', 'agentId', 'txId']) {
    if (field in req) throw new DomainError('database/invalid-request', `"${field}" is Host-owned and cannot be supplied.`, { field })
  }
  if (req.tabId !== undefined && (typeof req.tabId !== 'string' || req.tabId === '')) {
    throw new DomainError('database/invalid-request', 'tabId must be a non-empty string when supplied.', { field: 'tabId' })
  }
}

function requireTabId(tabId: unknown): asserts tabId is string {
  if (typeof tabId !== 'string' || tabId === '') {
    throw new DomainError('database/invalid-request', 'A SQL tab id is required.', { field: 'tabId' })
  }
}

/** Only the owner's editor-tab leases are the client's business; a table edit's lease is internal. */
function txViewOf(lease: TxLeaseView): TxView | undefined {
  if (lease.owner.kind !== 'editor-tab') return undefined
  return Object.freeze({
    tabId: lease.owner.tabId, connectionId: lease.connectionId, database: lease.database, startedAt: lease.startedAt, statements: lease.statements, busy: lease.busy,
  })
}

function txViewsOf(leases: readonly TxLeaseView[]): readonly TxView[] {
  return Object.freeze(leases.map(txViewOf).filter((view): view is TxView => view !== undefined))
}

export class DatabaseService {
  readonly #connections: ConnectionRegistry
  readonly #policy: PolicyService
  readonly #limits: ExecutionLimits
  readonly #results: ResultStore
  readonly #runs: RunRegistry
  readonly #events: RunEvents
  readonly #runner: RunRunner
  readonly #sources: ResultSources
  readonly #resultsOptions: (() => Promise<ResultsPreferences | null | undefined>) | undefined
  readonly #provider: PerRunConnectionProvider
  readonly #tx: TxManager
  readonly #browse: BrowseConnections
  readonly #bindings: SessionBindings
  readonly #bindingStore: SessionBindingStore | undefined
  /** Execution history (D29); undefined = nothing is recorded. */
  readonly #history: ExecutionHistory | undefined
  readonly #newId: () => string
  readonly #now: () => number
  readonly #sweep: NodeJS.Timeout
  /** The Agent entry (design §6 `prepareAgent / executeAgent`, §10): read-only handle, see agent.ts. */
  readonly agent: AgentGateway

  constructor(deps: DatabaseServiceDeps) {
    this.#connections = deps.connections
    this.#policy = deps.policy
    this.#limits = deps.limits
    this.#results = deps.results ?? new ResultStore()
    this.#runs = deps.runs ?? new RunRegistry()
    this.#events = deps.events ?? new RunEvents()
    this.#newId = deps.newId ?? randomUUID
    this.#now = deps.now ?? Date.now
    this.#history = deps.history
    this.#resultsOptions = deps.resultsOptions
    this.#sources = deps.sources ?? new ResultSources({ results: this.#results, now: this.#now })
    this.#runner = new RunRunner({ results: this.#results, now: this.#now, sources: this.#sources })
    this.#provider = new PerRunConnectionProvider(deps.connections)
    this.#tx = new TxManager(this.#provider, { idleMs: this.#limits.txIdleMs, now: this.#now })
    // Idle transactions roll back by themselves (D12): the sweep runs on the Host clock and the mirror hears of it.
    // The idle sweeps (tx leases 5 min, result sources 5 min) and the run bookkeeping (30 min, the result store's TTL —
    // a run whose results are gone needs no status left to release).
    this.#sweep = setInterval(() => {
      void this.#tx.sweepIdle().catch(() => undefined)
      void this.#sources.sweepIdle().catch(() => undefined)
      this.#runs.sweep(30 * 60_000)
    }, 30_000)
    this.#sweep.unref?.()
    this.#browse = new BrowseConnections({ open: async (id) => this.#connections.open(await this.#connections.get(id)) })
    this.#bindings = deps.bindings ?? new SessionBindings()
    this.#bindingStore = deps.bindingStore
    this.agent = new AgentGateway({
      connections: deps.connections, policy: deps.policy, bindings: this.#bindings, browse: this.#browse,
      provider: this.#provider, runner: this.#runner, results: this.#results, limits: this.#limits, newId: this.#newId,
      sources: this.#sources,
    })
  }

  /* ---------- conversation ↔ connection bindings (design §5.2, D15 / D21) ---------- */

  /** Owner (workbench Remote): binds a new conversation's primary connection, optionally narrowed to one database; the primary never changes (D15). */
  async bindSession(caller: Caller, sessionId: string, connectionId: string, database: string | null = null): Promise<SessionBinding> {
    requireOwner(caller)
    return this.#bind(sessionId, connectionId, database)
  }

  /**
   * Owner (workbench Remote): puts a connection into the conversation's target set — the `@<connection>`
   * mention picked in the composer (D21). It becomes the primary when the conversation has none;
   * otherwise a read-only comparison connection. The same connection again only changes its database scope.
   */
  async addSessionConnection(caller: Caller, sessionId: string, connectionId: string, database: string | null = null): Promise<SessionBinding> {
    requireOwner(caller)
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new DomainError('database/invalid-request', 'sessionId is required to bind a conversation.', { field: 'sessionId' })
    }
    const record = await this.#connections.get(connectionId) // connection-not-found before anything is written
    if (database !== null) await this.#requireVisibleDatabase(record, database)
    const existing = this.#bindings.bindingsOf(sessionId).find((binding) => binding.connectionId === connectionId)
    const bound = Object.freeze({
      sessionId, connectionId, database,
      boundAt: existing?.boundAt ?? this.#now(),
      role: existing?.role ?? (this.#bindings.bindingOf(sessionId) === undefined ? 'primary' as const : 'comparison' as const),
    })
    await this.#bindingStore?.put(bound)
    return this.#bindings.add(sessionId, connectionId, bound.boundAt, database)
  }

  /** Owner (workbench Remote): drops a comparison connection (D21); the primary stays (D15). */
  async removeSessionConnection(caller: Caller, sessionId: string, connectionId: string): Promise<void> {
    requireOwner(caller)
    if (!this.#bindings.remove(sessionId, connectionId)) {
      throw new DomainError('database/invalid-request', 'The primary connection of a conversation cannot be removed; start a new conversation instead.', {
        field: 'connectionId', connectionId,
      })
    }
    await this.#bindingStore?.remove(sessionId, connectionId)
  }

  /** Owner (workbench Remote): narrows or widens one bound connection of the conversation to a database (M3 round 1); default = the primary. */
  async setSessionDatabase(caller: Caller, sessionId: string, database: string | null, connectionId?: string | null): Promise<SessionBinding> {
    requireOwner(caller)
    const current = this.#bindings.bindingsOf(sessionId).find((binding) => connectionId === undefined || connectionId === null ? binding.role === 'primary' : binding.connectionId === connectionId)
    if (current === undefined) {
      throw new DomainError('database/connection-not-bound', 'This conversation has no bound database connection.', { field: 'sessionId' })
    }
    if (database !== null) await this.#requireVisibleDatabase(await this.#connections.get(current.connectionId), database)
    const next = Object.freeze({ ...current, database })
    await this.#bindingStore?.put(next)
    return this.#bindings.setDatabase(sessionId, database, current.connectionId)
  }

  /** A narrowed conversation must name a database the account can see on that connection (design §6: 库列表). */
  async #requireVisibleDatabase(record: ConnectionRecord, database: string): Promise<void> {
    const visible = await this.#browse.listDatabases(record.id)
    if (!visible.some((candidate) => candidate.name === database)) {
      throw new DomainError('database/object-not-found', `No database is named "${database}" on connection "${record.name}".`, {
        database, databases: visible.map((candidate) => candidate.name),
      })
    }
  }

  async #bind(sessionId: string, connectionId: string, database: string | null): Promise<SessionBinding> {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      throw new DomainError('database/invalid-request', 'sessionId is required to bind a conversation.', { field: 'sessionId' })
    }
    const record = await this.#connections.get(connectionId) // connection-not-found before anything is written
    if (database !== null) await this.#requireVisibleDatabase(record, database)
    const existing = this.#bindings.connectionOf(sessionId)
    if (existing !== undefined) {
      if (existing === connectionId) return this.#bindings.bind(sessionId, connectionId, 0, database)
      throw new DomainError('database/invalid-request', 'This conversation is already bound to another connection; start a new conversation to switch.', {
        field: 'connectionId', connectionId: existing,
      })
    }
    const boundAt = this.#now()
    const bound = Object.freeze({ sessionId, connectionId, boundAt, database, role: 'primary' as const })
    await this.#bindingStore?.put(bound)
    return this.#bindings.bind(sessionId, connectionId, boundAt, database)
  }

  sessionBindings(): readonly SessionBinding[] {
    return this.#bindings.entries()
  }

  /** The tools entry (Host code) issues the Agent caller inside the Domain's own module instance. */
  callerFromInvocation(invocation: ToolInvocationIdentity): AgentCaller {
    return callerFromToolInvocation(invocation)
  }

  /* ---------- owner: connections ---------- */

  async listConnections(): Promise<readonly ConnectionView[]> {
    return this.#connections.list()
  }

  async saveConnection(caller: Caller, input: ConnectionInput, password?: string): Promise<ConnectionView> {
    requireOwner(caller)
    const saved = await this.#connections.save(input, password)
    // Host/port/credentials may have changed: whatever was held open for the old record is stale.
    await this.#browse.forget(saved.id)
    return saved
  }

  async deleteConnection(caller: Caller, id: string): Promise<void> {
    requireOwner(caller)
    await this.#browse.forget(id)
    await this.#connections.delete(id)
  }

  async testConnection(caller: Caller, input: ConnectionInput, password?: string, signal?: AbortSignal): Promise<ServerInfo> {
    requireOwner(caller)
    return this.#connections.test(input, password, signal)
  }

  /* ---------- owner: browsing (库 / 表 / 列 / 索引 / DDL / 会话) over the held browse connection ---------- */

  /** Opens the browse connection; resolves with the state even when opening failed (the UI shows the error). */
  async connect(caller: Caller, id: string, signal?: AbortSignal): Promise<BrowseState> {
    requireOwner(caller)
    return this.#browse.connect(id, signal)
  }

  async disconnect(caller: Caller, id: string): Promise<void> {
    requireOwner(caller)
    await this.#browse.disconnect(id)
  }

  /** States of every connection that is not plain "disconnected" (the client merges them after a reload). */
  async connectionStates(caller: Caller): Promise<Readonly<Record<string, BrowseState>>> {
    requireOwner(caller)
    return this.#browse.states()
  }

  async listDatabases(caller: Caller, id: string): Promise<readonly DatabaseObject[]> {
    requireOwner(caller)
    return this.#browse.listDatabases(id)
  }

  async listTables(caller: Caller, id: string, database: string): Promise<readonly TableObject[]> {
    requireOwner(caller)
    return this.#browse.listTables(id, database)
  }

  async describeTable(caller: Caller, id: string, ref: TableRef): Promise<TableDescription> {
    requireOwner(caller)
    return this.#browse.describeTable(id, ref)
  }

  async getDdl(caller: Caller, id: string, ref: TableRef): Promise<string> {
    requireOwner(caller)
    return this.#browse.getDdl(id, ref)
  }

  /** Stored procedures and functions of one database (M3); `database/unsupported` where the product has none. */
  async listProcedures(caller: Caller, id: string, database: string): Promise<readonly RoutineObject[]> {
    requireOwner(caller)
    return this.#browse.listProcedures(id, database)
  }

  /** The server's own source text of one routine (M3). */
  async getRoutineSource(caller: Caller, id: string, ref: RoutineRef): Promise<RoutineSource> {
    requireOwner(caller)
    return this.#browse.getRoutineSource(id, ref)
  }

  /** Owner (workbench Remote): tables, views and routines whose name contains the text, over the connection's databases (M4 round 6, D28). */
  async searchObjects(caller: Caller, id: string, req: ObjectSearchRequest): Promise<readonly ObjectHit[]> {
    requireOwner(caller)
    const { text, limit } = searchRequestOf(req)
    return this.#browse.searchObjects(id, text, { limit })
  }

  async listDbSessions(caller: Caller, id: string): Promise<readonly DbSessionInfo[]> {
    requireOwner(caller)
    return this.#browse.listSessions(id)
  }

  /** Owner: ends another server session (M3 会话管理); the listing connection's own session is refused. */
  async killDbSession(caller: Caller, id: string, sessionId: number): Promise<void> {
    requireOwner(caller)
    if (!Number.isInteger(sessionId) || sessionId < 0) {
      throw new DomainError('database/invalid-request', 'sessionId must be a non-negative integer.', { field: 'sessionId' })
    }
    await this.#browse.killSession(id, sessionId)
  }

  /* ---------- owner: managed transactions (design D12, M3): a lease is addressed by its tab, never by an id ---------- */

  /** Owner: the tab's transaction starts on a pinned connection of `connectionId`, opened in `database`. */
  async beginTx(caller: Caller, tabId: string, connectionId: string, database: string | null = null): Promise<TxView> {
    requireOwner(caller)
    requireTabId(tabId)
    if (database !== null && (typeof database !== 'string' || database.trim() === '')) {
      throw new DomainError('database/invalid-request', 'database must be a non-empty name when supplied.', { field: 'database' })
    }
    const record = await this.#connections.get(connectionId)
    const owner: TxOwner = { kind: 'editor-tab', tabId }
    // One transaction per tab (the toolbar has one 提交 / 回滚 pair per tab): a second begin is refused by name.
    if (this.#tx.txOf(owner) !== undefined) {
      throw new DomainError('database/tx-busy', 'This editor tab already holds a transaction; commit or roll it back first.', {
        tabId, reason: 'already-holds-transaction',
      })
    }
    await this.#tx.begin(owner, record.id, database ?? undefined)
    const view = txViewOf(this.#tx.txOf(owner)!)
    if (view === undefined) throw new DomainError('database/tx-uncertain', 'The transaction could not be observed after it began.', { tabId })
    return view
  }

  /** Owner: commits the tab's transaction and releases its connection; `tx-not-found` when the tab holds none. */
  async commitTx(caller: Caller, tabId: string): Promise<void> {
    await this.#finishTx(caller, tabId, 'commit')
  }

  /** Owner: rolls the tab's transaction back (also what a closing tab does). */
  async rollbackTx(caller: Caller, tabId: string): Promise<void> {
    await this.#finishTx(caller, tabId, 'rollback')
  }

  /** Every transaction the owner's SQL tabs hold right now (the mirror after a reload). */
  async transactions(caller: Caller): Promise<readonly TxView[]> {
    requireOwner(caller)
    return txViewsOf(this.#tx.list())
  }

  /** `tx/*` events for the Remote `watch` stream; table-edit leases are not reported. */
  onTxEvent(listener: (event: TxEvent) => void): () => void {
    return this.#tx.onEvent((event) => {
      const tx = txViewOf(event.lease)
      if (tx === undefined) return
      const snapshot = txViewsOf(this.#tx.list())
      if (event.type === 'begun' || event.type === 'changed') {
        listener(Object.freeze({ type: event.type === 'begun' ? 'tx/begun' : 'tx/changed', tx, snapshot }))
        return
      }
      listener(Object.freeze({ type: `tx/${event.type}`, tabId: tx.tabId, connectionId: tx.connectionId, snapshot }))
    })
  }

  async #finishTx(caller: Caller, tabId: string, action: 'commit' | 'rollback'): Promise<void> {
    requireOwner(caller)
    requireTabId(tabId)
    const owner: TxOwner = { kind: 'editor-tab', tabId }
    const lease = this.#tx.txOf(owner)
    if (lease === undefined) {
      throw new DomainError('database/tx-not-found', 'This editor tab holds no transaction.', { tabId })
    }
    await this.#tx[action](lease.id, owner)
  }

  /* ---------- owner: manual run (the only road to a driver) ---------- */

  async *runManual(caller: Caller, req: RunRequest, signal: AbortSignal): AsyncIterable<RunEvent> {
    yield* this.#run(caller, req, signal, true)
  }

  /**
   * The manual road (design §6). `inHistory` decides whether the run lands in the execution history (D29):
   * the editor's runs do; the grid's own SELECT (readTableRows) does not — it is the plugin's statement,
   * not the user's. The row is written as `running` once the request passed its checks and the connection
   * exists, and settled on the final event or on the refusal, so a refused script is history as well.
   */
  async *#run(caller: Caller, req: RunRequest, signal: AbortSignal, inHistory: boolean): AsyncIterable<RunEvent> {
    const owner: OwnerCaller = requireOwner(caller)
    validateRunRequest(req)
    const runId = this.#newId()
    const record = await this.#connections.get(req.connectionId)
    const history: HistoryRun | undefined = !inHistory || this.#history === undefined
      ? undefined
      : await this.#history.begin({ connectionId: record.id, database: req.database ?? record.database, sql: req.sql })
    // A run on a tab that holds a transaction (M3) stays on the pinned connection: the lease decides
    // the connection and the database, and nothing is released until the user commits or rolls back.
    const txOwner: TxOwner | undefined = req.tabId === undefined ? undefined : { kind: 'editor-tab', tabId: req.tabId }
    const held = txOwner === undefined ? undefined : this.#tx.txOf(txOwner)
    let handedToRunner = false
    let fresh: LeasedDbConnection | undefined
    let forward: (() => void) | undefined
    try {
      // Inside the try so the refusal reaches the history row like every other one; the catch rethrows it as is.
      if (held !== undefined) this.#assertRunOnLease(held, record, req.database)
      if (held === undefined) fresh = await this.#provider.acquire(record.id, req.database)
      // A fresh run reads its capabilities from its own connection; a lease run from the pinned connection
      // it is about to use — neither opens a second dial for a probe.
      const capabilities = fresh !== undefined
        ? await fresh.connection.effectiveCapabilities()
        : await (this.#tx.peek(held!.id, txOwner!) as LeasedDbConnection).connection.effectiveCapabilities()
      const statements = analyzeSql(req.sql, capabilities.product.engine, { stringEscapes: capabilities.stringEscapes })
      if (statements.length === 0) throw new DomainError('database/invalid-request', 'The script contains no statement.', { field: 'sql' })
      let decision = decideManual(statements, { readOnly: capabilities.readOnly })
      // Raw BEGIN/COMMIT in a script get a lease of their own (D12); on a tab that already holds one they are refused.
      if (held !== undefined && decision.outcome === 'allow' && decision.requiresScriptLease) {
        decision = Object.freeze({ outcome: 'deny', reasons: Object.freeze([Object.freeze({ code: 'raw-transaction-control' as const })]) })
      }
      if (decision.outcome === 'deny') {
        throw new DomainError('database/policy-denied', 'The connection refuses this script.', {
          connectionId: record.id,
          readOnly: capabilities.readOnly,
          reasons: decision.reasons,
          statements: statements.map((statement, index) => ({ index, categories: statement.categories, locks: statement.locks })),
        })
      }
      // How much a statement fetches first and how much one result may hold (M4 round 14, 续取): the
      // user's results preferences, read per run like the history switch; a request's `maxRows` can only
      // lower the budget. Without preferences the run fetches `limits.maxRows` and cuts there, as before.
      const { fetchSize: maxRows, budget } = this.#runBudget(req, await this.#preferences())
      const stopOnError = req.stopOnError ?? true
      const initial = statements.map((statement, index) => ({
        index, rawSql: statement.rawSql, categories: [...statement.categories], status: 'pending' as const,
      }))
      // One controller for the whole run: the caller's transport signal and the registry's cancel()
      // both reach it; the runner adds its own timeout on top.
      const controller = new AbortController()
      forward = (): void => { controller.abort(signal.reason ?? 'user') }
      if (signal.aborted) forward()
      else signal.addEventListener('abort', forward, { once: true })
      this.#runs.start(runId, record.id, initial, controller, req.database ?? record.database)
      handedToRunner = true
      const runInput = (leased: LeasedDbConnection, release: (completion: ConnectionCompletion) => Promise<ReleaseOutcome>) => ({
        runId, connectionId: record.id, leased, statements, maxRows, budget, stopOnError,
        timeoutMs: this.#limits.queryTimeoutMs, signal: controller.signal, release,
      })
      const pinned = held!
      const run = fresh !== undefined
         ? this.#runner.run(runInput(fresh, (completion) => releaseAfterRun(this.#provider, fresh!, completion)))
         : this.#runOnLease(pinned, txOwner!, runInput)
      for await (const event of run) {
        if (isFinal(event)) {
          this.#runs.finish(runId, event.status)
          await history?.finish(historyOutcomeOf(event))
        }
        this.#events.emit(event)
        yield event
      }
    } catch (error) {
      // A refusal before the runner (policy, shape, lease) or a bug after it: the history row says failed, with the code.
      await history?.finish({ state: 'failed', errorCode: toErrorInfo(error).code })
      if (!handedToRunner) {
        if (fresh !== undefined) await releaseAfterRun(this.#provider, fresh, 'unknown').catch(() => 'destroyed' as const)
        throw error
      }
      // The runner reports its own failures as events; anything else here is a bug worth surfacing.
      const info: ErrorInfo = toErrorInfo(error)
      const status: RunStatus = Object.freeze({
        runId, connectionId: record.id, state: 'failed', startedAt: this.#now(),
        statements: this.#runs.status(runId)?.statements ?? [], error: info, release: 'destroyed',
      })
      this.#runs.finish(runId, status)
      const event: RunEvent = { type: 'run/failed', runId, error: info, status }
      this.#events.emit(event)
      yield event
    } finally {
      if (forward !== undefined) signal.removeEventListener('abort', forward)
    }
  }

  /**
   * A run on a lease must target what the lease pinned: another connection, or another database than
   * the pinned connection was opened in, would silently run somewhere else than the user is looking at.
   */
  #assertRunOnLease(held: TxLeaseView, record: ConnectionRecord, database: string | undefined): void {
    const tabId = held.owner.kind === 'editor-tab' ? held.owner.tabId : ''
    if (held.connectionId !== record.id) {
      throw new DomainError('database/tx-busy', 'This editor tab holds a transaction on another connection; commit or roll it back first.', {
        tabId, reason: 'other-connection', connectionId: record.id, heldConnectionId: held.connectionId,
      })
    }
    const leaseDatabase = held.database ?? record.database
    const runDatabase = database ?? record.database
    if (leaseDatabase !== runDatabase) {
      throw new DomainError('database/tx-busy', 'This editor tab holds a transaction in another database; commit or roll it back first.', {
        tabId, reason: 'other-database', database: runDatabase, heldDatabase: leaseDatabase,
      })
    }
  }

  /**
   * How much a run fetches first and how much one result may hold: the preferences as read (a provider
   * that fails reads as "no preferences", never a refusal). Without a provider at all — tests, and the
   · agent road — the run fetches `limits.maxRows` rows and cuts there, exactly as before 续取.
   */
  #runBudget(req: RunRequest, stored: ResultsPreferences | null | undefined): { fetchSize: number; budget: { maxRows: number; maxBytes: number } } {
    if (this.#resultsOptions === undefined) {
      const maxRows = Math.min(req.maxRows ?? this.#limits.maxRows, this.#limits.maxRows)
      return { fetchSize: maxRows, budget: { maxRows, maxBytes: 8 * 1024 * 1024 } }
    }
    const preferences = resolveResultsPreferences(stored)
    const maxRows = Math.min(req.maxRows ?? preferences.maxRows, preferences.maxRows)
    const budget = { maxRows, maxBytes: preferences.maxMb * 1024 * 1024 }
    this.#results.configureTotalBytes(Math.max(budget.maxBytes * RESULTS_TOTAL_FACTOR, 32 * 1024 * 1024))
    return { fetchSize: Math.min(preferences.fetchSize, maxRows), budget }
  }

  /** The result preferences as stored; a provider that fails reads as "no preferences" — the run takes the defaults, never a refusal. */
  async #preferences(): Promise<ResultsPreferences | null | undefined> {
    return this.#resultsOptions?.().catch(() => undefined)
  }

  /**
   * The lease stays busy for the whole run (a second run on the tab waits), and the pinned connection
   * stays with it: only a run that left the driver state unknown (a cancelled or timed-out statement)
   * ends the lease — rolled back if the driver still can, destroyed either way — and only once the
   * lease is idle again, since a busy lease refuses to be discarded.
   */
  async *#runOnLease(
    held: TxLeaseView,
    owner: TxOwner,
    input: (leased: LeasedDbConnection, release: (completion: ConnectionCompletion) => Promise<ReleaseOutcome>) => Parameters<RunRunner['run']>[0],
  ): AsyncIterable<RunEvent> {
    let unknown = false
    yield* this.#tx.withLeaseIterable(held.id, owner, (connection) =>
      this.#runner.run(input(connection as LeasedDbConnection, async (completion) => {
        if (completion !== 'unknown') return 'released'
        unknown = true
        return 'destroyed'
      })))
    if (unknown) await this.#tx.discard(held.id, owner)
  }

  async cancel(caller: Caller, runId: RunId): Promise<boolean> {
    requireOwner(caller)
    return this.#runs.cancel(runId)
  }

  async runStatus(caller: Caller, runId: RunId): Promise<RunStatus> {
    requireOwner(caller)
    const status = this.#runs.status(runId)
    if (status === undefined) throw new DomainError('database/invalid-request', 'Unknown run.', { field: 'runId', runId })
    return status
  }

  async resultPage(caller: Caller, _runId: RunId, resultId: string, cursor?: string | null, limit?: number): Promise<ResultPage> {
    requireOwner(caller)
    this.#results.sweepExpired()
    const page = this.#results.page(resultId, cursor ?? undefined, limit ?? 200)
    const description = this.#results.description(resultId)
    return Object.freeze({
      ...page, hasMore: this.#sources.hasMore(resultId),
      ...(description.truncationReason === undefined ? {} : { truncationReason: description.truncationReason }),
    })
  }

  /* ---------- owner: 续取 — the rows after the first batch (M4 round 14) ---------- */

  /** One batch of `count` rows (the user's 每次取回 by default) appended to the result; the client pulls them with resultPage. */
  async resultFetchMore(caller: Caller, _runId: RunId, resultId: string, count?: number, signal: AbortSignal = new AbortController().signal): Promise<ResultAppend> {
    requireOwner(caller)
    const size = count ?? resolveResultsPreferences(await this.#preferences()).fetchSize
    return this.#sources.fetchMore(resultId, size, signal)
  }

  /** 「查看全部」: batches until the source ends or the budget is hit; one event per batch, for the progress line. */
  async *resultFetchAll(caller: Caller, _runId: RunId, resultId: string, signal: AbortSignal = new AbortController().signal): AsyncIterable<ResultFetchEvent> {
    requireOwner(caller)
    const batch = Math.max(resolveResultsPreferences(await this.#preferences()).fetchSize, 2_000)
    yield* this.#sources.fetchAll(resultId, batch, signal)
  }

  /** Ends a result's source and drops its rows (the client closed the tab); a run with no result left gives its connection back. */
  async releaseResult(caller: Caller, runId: RunId, resultId: string): Promise<void> {
    requireOwner(caller)
    await this.#sources.release(resultId)
    if (this.#sources.hasOpen(runId)) return
    await this.#sources.releaseRun(runId)
  }

  /** Every result of a run is gone (replaced by a new run, cleared): sources, rows and the held connection go. */
  async releaseResults(caller: Caller, runId: RunId): Promise<void> {
    requireOwner(caller)
    for (const report of this.#runs.status(runId)?.statements ?? []) {
      if (report.resultId !== undefined) await this.#sources.release(report.resultId)
    }
    await this.#sources.releaseRun(runId)
  }

  /**
   * The streaming export (M4 round 14): the result's statement again, on a dedicated connection, off a
   * cursor in batches — the file's bytes go out as they are written, so a table of any size exports
   * within one batch of memory and never touches the result budget. The statement is classified and
   * admitted like a run; only a plain read streams. The first batch is under the query timeout, the
   * rest under the caller's signal (the client's 取消).
   */
  async *exportStream(caller: Caller, req: ExportStreamRequest, signal: AbortSignal = new AbortController().signal): AsyncIterable<ExportStreamEvent> {
    requireOwner(caller)
    if (req === null || typeof req !== 'object') throw new DomainError('database/invalid-request', 'An export request is required.')
    if (typeof req.runId !== 'string' || req.runId === '') throw new DomainError('database/invalid-request', 'runId is required.', { field: 'runId' })
    if (typeof req.resultId !== 'string' || req.resultId === '') throw new DomainError('database/invalid-request', 'resultId is required.', { field: 'resultId' })
    if (req.format !== 'csv' && req.format !== 'json' && req.format !== 'insert') {
      throw new DomainError('database/invalid-request', 'This format cannot be streamed; it needs the whole result.', { field: 'format', format: req.format })
    }
    if (req.table !== undefined && typeof req.table !== 'string') throw new DomainError('database/invalid-request', 'table must be a string when supplied.', { field: 'table' })
    if (req.format === 'insert' && (req.table === undefined || req.table.trim() === '')) {
      throw new DomainError('database/invalid-request', 'INSERT export needs a table name.', { field: 'table' })
    }
    const status = this.#runs.status(req.runId)
    const report = status?.statements.find((statement) => statement.resultId === req.resultId)
    if (status === undefined || report === undefined) {
      throw new DomainError('database/result-expired', 'The result is no longer available. Run the query again.', { resultId: req.resultId })
    }
    const record = await this.#connections.get(status.connectionId)
    const leased = await this.#provider.acquire(record.id, this.#runs.databaseOf(req.runId))
    const startedAt = this.#now()
    const controller = new AbortController()
    const forward = (): void => { controller.abort(signal.reason ?? 'user') }
    if (signal.aborted) forward()
    else signal.addEventListener('abort', forward, { once: true })
    const timer = setTimeout(() => controller.abort('timeout'), this.#limits.queryTimeoutMs)
    timer.unref?.()
    let completion: ConnectionCompletion = 'clean'
    let writer: RowWriter | undefined
    try {
      const caps = await leased.connection.effectiveCapabilities()
      const statements = analyzeSql(report.rawSql, caps.product.engine, { stringEscapes: caps.stringEscapes })
      if (statements.length !== 1) throw new DomainError('database/invalid-request', 'The exported statement could not be re-read as one statement.', { field: 'sql' })
      const statement = statements[0]!
      const plainRead = !statement.locks && statement.categories.length > 0 && statement.categories.every((category) => category === 'read')
      if (!plainRead) throw new DomainError('database/invalid-request', 'Only a plain read can be exported as a stream.', { field: 'sql', categories: statement.categories })
      const decision = decideManual([statement], { readOnly: caps.readOnly })
      if (decision.outcome === 'deny') {
        throw new DomainError('database/policy-denied', 'The connection refuses this statement.', { connectionId: record.id, readOnly: caps.readOnly, reasons: decision.reasons })
      }
      let rows = 0
      let bytes = 0
      const flush = (): ExportStreamEvent[] => {
        if (buffer === '') return []
        const data = Buffer.from(buffer, 'utf8').toString('base64')
        bytes += Buffer.byteLength(buffer, 'utf8')
        buffer = ''
        return [Object.freeze({ type: 'export/chunk', data })]
      }
      let buffer = ''
      for await (const batch of this.#runner.stream({ leased, sql: statement.rawSql, batch: EXPORT_BATCH, signal: controller.signal })) {
        clearTimeout(timer)
        if (rows === 0 && buffer === '' && bytes === 0) {
          writer = createRowWriter(req.format, batch.columns, { engine: record.engine, ...(req.table === undefined ? {} : { table: req.table }) })
          buffer = writer.head()
          yield Object.freeze({ type: 'export/started', columns: batch.columns, ...exportFilename(req.format, new Date(startedAt)) })
        }
        const active = writer
        if (active === undefined) throw new DomainError('database/internal', 'The export writer was not created.', {})
        for (const row of batch.rows) buffer += active.row(row)
        rows += batch.rows.length
        yield* flush()
      }
      if (writer === undefined) throw new DomainError('database/invalid-request', 'The statement returned no result set.', {})
      buffer += writer.tail()
      yield* flush()
      yield Object.freeze({ type: 'export/done', rows, bytes, durationMs: this.#now() - startedAt })
    } catch (error) {
      // A stream cut short leaves the driver state in doubt only when a statement was interrupted.
      completion = controller.signal.aborted ? 'unknown' : 'clean'
      throw error
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', forward)
      await releaseAfterRun(this.#provider, leased, completion).catch(() => 'destroyed' as const)
    }
  }

  /* ---------- owner: EXPLAIN from the toolbar (M3 计划树) ---------- */

  /**
   * The toolbar's EXPLAIN: the active tab's single statement through the planner facet, on a dedicated
   * connection. An estimated plan admits what servers explain — reads and writes; ANALYZE really runs the
   * statement, so it admits plain reads only (design §8). The connection is released like a run's: a plan
   * that was interrupted or failed leaves the driver state unknown and the connection destroyed.
     */
  async explainManual(caller: Caller, req: WorkbenchExplainRequest, signal: AbortSignal = new AbortController().signal): Promise<WorkbenchExplainResult> {
    requireOwner(caller)
    if (req === null || typeof req !== 'object') throw new DomainError('database/invalid-request', 'An explain request is required.')
    if (typeof req.connectionId !== 'string' || req.connectionId === '') throw new DomainError('database/invalid-request', 'connectionId is required.', { field: 'connectionId' })
    if (typeof req.sql !== 'string' || req.sql.trim() === '') throw new DomainError('database/invalid-request', 'sql is required.', { field: 'sql' })
    if (req.analyze !== undefined && typeof req.analyze !== 'boolean') throw new DomainError('database/invalid-request', 'analyze must be a boolean.', { field: 'analyze' })
    if (req.database !== undefined && (typeof req.database !== 'string' || req.database.trim() === '')) {
      throw new DomainError('database/invalid-request', 'database must be a non-empty name when supplied.', { field: 'database' })
    }
    const record = await this.#connections.get(req.connectionId)
    const leased = await this.#provider.acquire(record.id, req.database)
    // One controller for the plan: the caller's signal and the query timeout both reach the planner.
    const controller = new AbortController()
    const forward = (): void => { controller.abort(signal.reason ?? 'user') }
    if (signal.aborted) forward()
    else signal.addEventListener('abort', forward, { once: true })
    const timer = setTimeout(() => controller.abort('timeout'), this.#limits.queryTimeoutMs)
    timer.unref?.()
    let completion: ConnectionCompletion = 'clean'
    let asked = false
    try {
      const caps = await leased.connection.effectiveCapabilities()
      const statements = analyzeSql(req.sql, caps.product.engine, { stringEscapes: caps.stringEscapes })
      if (statements.length !== 1) {
        throw new DomainError('database/invalid-request', 'EXPLAIN takes exactly one statement.', { field: 'sql', count: statements.length })
      }
      const statement = statements[0]!
      const analyze = req.analyze === true
      if (analyze && !caps.explainAnalyze) {
        throw new DomainError('database/version-unsupported', 'This server cannot EXPLAIN ANALYZE; ask for the estimated plan.', {
          capability: 'explainAnalyze', product: caps.product.displayName, version: caps.version,
        })
      }
      const plainRead = !statement.locks && statement.categories.length > 0 && statement.categories.every((category) => category === 'read')
      const explainable = statement.categories.length > 0 && statement.categories.every((category) => category === 'read' || category === 'insert' || category === 'update' || category === 'delete')
      if (!explainable) {
        throw new DomainError('database/invalid-request', 'This statement cannot be explained.', { field: 'sql', categories: statement.categories })
      }
      if (analyze && !plainRead) {
        throw new DomainError('database/policy-denied', 'EXPLAIN ANALYZE runs the statement; it is for plain reads only. Writes go through a normal run.', {
          connectionId: record.id, reasons: [{ code: 'analyze-write', category: statement.categories.find((category) => category !== 'read') ?? 'other' }],
        })
      }
      const decision = decideManual([statement], { readOnly: caps.readOnly })
      if (decision.outcome === 'deny') {
        throw new DomainError('database/policy-denied', 'The connection refuses this statement.', { connectionId: record.id, readOnly: caps.readOnly, reasons: decision.reasons })
      }
      const planner = leased.connection.planner
      if (planner === undefined) throw new DomainError('database/unsupported', 'This connection does not support EXPLAIN.', { capability: 'EXPLAIN' })
      asked = true
      const outcome = await planner.explain(statement.rawSql, { analyze, signal: controller.signal })
      const summary = outcome.format === 'json' ? summarizePlan(caps.product.engine, outcome.plan) : undefined
      return Object.freeze({
        connectionId: record.id, sql: statement.rawSql, analyze, format: outcome.format, plan: outcome.plan,
        ...(summary === undefined ? {} : { summary }), durationMs: outcome.durationMs,
      } satisfies WorkbenchExplainResult)
    } catch (error) {
      // A plan the server was asked for and did not deliver leaves the driver state open to doubt.
      completion = asked ? (controller.signal.aborted ? 'unknown' : 'dirty') : 'clean'
      throw error
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', forward)
      await releaseAfterRun(this.#provider, leased, completion).catch(() => 'destroyed' as const)
    }
  }

  /* ---------- owner: table data editing (design D17, M3) ---------- */

  /**
   * The first rows of one table for the editing grid: `SELECT * FROM db.table LIMIT n` over the only
   * road (runManual → runner), returned as column → value objects instead of events.
   */
  async readTableRows(caller: Caller, connectionId: string, ref: TableRef, options: { readonly limit?: number } = {}, signal: AbortSignal = new AbortController().signal): Promise<TableRowPage> {
    requireOwner(caller)
    assertTableRef(ref)
    const record = await this.#connections.get(connectionId)
    const limit = Math.min(options.limit ?? TABLE_ROWS_PAGE, this.#limits.maxRows)
    const sql = tableRowsSql(record.engine, ref, limit)
    const events: RunEvent[] = []
    // The grid's read is the plugin's statement, not the user's: it takes the same road without a history row (D29).
    for await (const event of this.#run(caller, { connectionId: record.id, sql, maxRows: limit, database: ref.database }, signal, false)) events.push(event)
    const final = events.find(isFinal)
    if (final === undefined) throw new DomainError('database/internal', 'The table read ended without a final status.', {})
    if (final.type !== 'run/completed') {
      const info: ErrorInfo = final.type === 'run/failed' ? final.error : { code: 'database/cancelled', message: 'The table read was cancelled.', details: { runId: final.runId } }
      throw new DomainError(info.code, info.message, info.details)
    }
    const resultId = final.status.statements[0]?.resultId
    const created = events.find((event) => event.type === 'result/created')
    const columns = created !== undefined && created.type === 'result/created' ? created.columns : undefined
    if (resultId === undefined || columns === undefined) {
      throw new DomainError('database/invalid-request', 'The table returned no result set.', { database: ref.database, table: ref.table })
    }
    const page = this.#results.page(resultId, undefined, limit)
    const table = Object.freeze({ columns, rows: rowsAsObjects(columns, page.rows), truncated: page.truncated, durationMs: final.durationMs })
    // The grid reads a table once: its result and the source the capped read left open go at once, so the
    // connection is not held for a result nobody continues.
    await this.#sources.release(resultId)
    return table
  }

  /** Owner (workbench Remote): the parameterized statements an edit set would run; nothing is executed. */
  async previewTableEdit(caller: Caller, req: TableEditRequest): Promise<TableEditPreview> {
    requireOwner(caller)
    return this.#previewTableEdit(req)
  }

  /**
   * Owner (workbench Remote): runs exactly what was previewed. The preview is derived again from the
   * request (metadata re-read) and must carry the digest the client was shown, else `database/edit-stale`;
   * the apply itself is one managed transaction, rolled back on any statement not matching one row.
   */
  async applyTableEdit(caller: Caller, req: TableEditRequest, signal: AbortSignal = new AbortController().signal): Promise<TableEditResult> {
    requireOwner(caller)
    const preview = await this.#previewTableEdit(req)
    if (req.previewDigest !== preview.digest) {
      throw new DomainError('database/edit-stale', 'The table or the edit changed after the preview; preview the edit again.', {
        expected: typeof req.previewDigest === 'string' ? req.previewDigest : null, actual: preview.digest,
      })
    }
    const executor: EditStatementExecutor = {
      execute: async (connection, statement) => {
        // The lease is the registry's connection wrapper (PerRunConnectionProvider), which still exposes the driver facets.
        return this.#runner.executeEdit(connection as LeasedDbConnection, statement, signal)
      },
    }
    const owner: TxOwner = { kind: 'table-edit', editId: this.#newId() }
    return applyTableEditPreview(preview, this.#tx, owner, executor, req.ref.database)
  }

  /** Validates the request shape and derives the preview from live metadata; the connection must allow writes. */
  async #previewTableEdit(req: TableEditRequest): Promise<TableEditPreview> {
    if (req === null || typeof req !== 'object') throw new DomainError('database/invalid-request', 'An edit request is required.')
    if (typeof req.connectionId !== 'string' || req.connectionId === '') {
      throw new DomainError('database/invalid-request', 'connectionId is required.', { field: 'connectionId' })
    }
    assertTableRef(req.ref)
    if (req.confirmedKey !== undefined && (!Array.isArray(req.confirmedKey) || req.confirmedKey.some((name) => typeof name !== 'string'))) {
      throw new DomainError('database/invalid-request', 'confirmedKey must be a list of column names.', { field: 'confirmedKey' })
    }
    const record = await this.#connections.get(req.connectionId)
    const capabilities = await this.#browse.capabilities(record.id)
    if (capabilities.readOnly) {
      throw new DomainError('database/policy-denied', 'This connection is read-only; table edits are refused.', { connectionId: record.id, readOnly: true })
    }
    const description = await this.#browse.describeTable(record.id, req.ref)
    const metadata = editMetadataOf(description, req.confirmedKey)
    return buildTableEditPreview({ connectionId: record.id, engine: capabilities.product.engine }, metadata, req.operations)
  }

  /* ---------- owner: live AI policy (D10) ---------- */

  aiPolicy(): Readonly<AiPolicy> {
    return this.#policy.snapshot()
  }

  async updateAiPolicy(caller: Caller, patch: Partial<AiPolicySettings>): Promise<Readonly<AiPolicy>> {
    return this.#policy.update(caller, patch)
  }

  /* ---------- lifecycle ---------- */

  onEvent(listener: (event: RunEvent) => void): () => void {
    return this.#events.onEvent(listener)
  }

  /** The result sources of this service (M4 round 14): what the client continues results through. */
  get resultSources(): ResultSources {
    return this.#sources
  }

  activeRuns(): number {
    return this.#runs.activeCount()
  }

  async shutdown(): Promise<void> {
    clearInterval(this.#sweep)
    this.#runs.cancelAll()
    await this.#tx.shutdown()
    await this.#browse.shutdown()
    await this.#sources.closeAll()
    this.#results.sweepExpired()
  }
}

export type { PolicyRepository, ConnectionRecord }
