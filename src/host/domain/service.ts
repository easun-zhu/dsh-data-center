/**
 * `ctx.database` (design §6): the Domain facade. Two kinds of entry that never interchange:
 *   - owner (workbench Remote): listConnections / saveConnection / deleteConnection / testConnection /
 *     connect / disconnect / connectionStates / listDatabases / listTables / describeTable / getDdl / listDbSessions /
 *     runManual / cancel / runStatus / resultPage / updateAiPolicy / bindSession — every one starts with requireOwner;
 *   - agent (tools, M2): `service.agent` (AgentGateway: prepare / execute / explain / inspect) with a caller the
 *     Host issues from the ToolRunContext through callerFromInvocation; the target connection comes from
 *     SessionBindings, never from an argument.
 * The manual execution path is the only path to user SQL: service.runManual → RunRunner → Connection.execute.
 * Browsing (库 / 表 / 列 / 索引 / DDL / 会话) runs adapter-internal metadata reads over BrowseConnections, never user SQL.
 */
import { randomUUID } from 'node:crypto'
import {
  DomainError,
  type AiPolicy, type AiPolicySettings, type BrowseState, type ConnectionInput, type ConnectionView, type DatabaseObject,
  type DbSessionInfo, type ErrorInfo, type ExecutionLimits, type ResultPage, type RunEvent, type RunId, type RunRequest,
  type RunStatus, type ServerInfo, type SessionBinding, type TableDescription, type TableEditPreview, type TableEditRequest, type TableEditResult,
  type TableObject, type TableRef, type TableRowPage,
} from '../../shared/index.ts'
import type { Connection } from '../ports/index.ts'
import { callerFromToolInvocation, requireOwner, SessionBindings, type AgentCaller, type Caller, type OwnerCaller, type SessionBindingStore, type ToolInvocationIdentity } from './authorization.ts'
import { AgentGateway } from './agent.ts'
import { assertTableRef, BrowseConnections } from './browse.ts'
import { ConnectionRegistry, type ConnectionRecord } from './connections.ts'
import { RunEvents } from './events.ts'
import { decideManual } from './policy.ts'
import type { PolicyRepository, PolicyService } from './policy.ts'
import { ResultStore } from './result-store.ts'
import { PerRunConnectionProvider } from './run-connection.ts'
import { RunRunner, toErrorInfo, type LeasedDbConnection } from './runner.ts'
import { RunRegistry } from './runs.ts'
import { analyzeSql, type AnalyzedStatement } from './sql-risk.ts'
import { TxManager, releaseAfterRun, type ConnectionCompletion, type LeasedConnection, type ReleaseOutcome, type TxConnectionProvider, type TxOwner } from './tx-leases.ts'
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

function isFinal(event: RunEvent): event is Extract<RunEvent, { type: 'run/completed' | 'run/cancelled' | 'run/failed' }> {
  return event.type === 'run/completed' || event.type === 'run/cancelled' || event.type === 'run/failed'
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
}

export class DatabaseService {
  readonly #connections: ConnectionRegistry
  readonly #policy: PolicyService
  readonly #limits: ExecutionLimits
  readonly #results: ResultStore
  readonly #runs: RunRegistry
  readonly #events: RunEvents
  readonly #runner: RunRunner
  readonly #provider: PerRunConnectionProvider
  readonly #tx: TxManager
  readonly #browse: BrowseConnections
  readonly #bindings: SessionBindings
  readonly #bindingStore: SessionBindingStore | undefined
  readonly #newId: () => string
  readonly #now: () => number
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
    this.#runner = new RunRunner({ results: this.#results, now: this.#now })
    this.#provider = new PerRunConnectionProvider(deps.connections)
    this.#tx = new TxManager(this.#provider, { idleMs: this.#limits.txIdleMs, now: this.#now })
    this.#browse = new BrowseConnections({ open: async (id) => this.#connections.open(await this.#connections.get(id)) })
    this.#bindings = deps.bindings ?? new SessionBindings()
    this.#bindingStore = deps.bindingStore
    this.agent = new AgentGateway({
      connections: deps.connections, policy: deps.policy, bindings: this.#bindings, browse: this.#browse,
      provider: this.#provider, runner: this.#runner, results: this.#results, limits: this.#limits, newId: this.#newId,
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

  async listDbSessions(caller: Caller, id: string): Promise<readonly DbSessionInfo[]> {
    requireOwner(caller)
    return this.#browse.listSessions(id)
  }

  /* ---------- owner: manual run (the only road to a driver) ---------- */

  async *runManual(caller: Caller, req: RunRequest, signal: AbortSignal): AsyncIterable<RunEvent> {
    const owner: OwnerCaller = requireOwner(caller)
    validateRunRequest(req)
    const runId = this.#newId()
    const record = await this.#connections.get(req.connectionId)
    const leased = await this.#provider.acquire(record.id, req.database)
    let handedToRunner = false
    try {
      const capabilities = await leased.connection.effectiveCapabilities()
      const statements = analyzeSql(req.sql, capabilities.product.engine, { stringEscapes: capabilities.stringEscapes })
      if (statements.length === 0) throw new DomainError('database/invalid-request', 'The script contains no statement.', { field: 'sql' })
      const decision = decideManual(statements, { readOnly: capabilities.readOnly })
      if (decision.outcome === 'deny') {
        throw new DomainError('database/policy-denied', 'The connection refuses this script.', {
          connectionId: record.id,
          readOnly: capabilities.readOnly,
          reasons: decision.reasons,
          statements: statements.map((statement, index) => ({ index, categories: statement.categories, locks: statement.locks })),
        })
      }
      const maxRows = Math.min(req.maxRows ?? this.#limits.maxRows, this.#limits.maxRows)
      const stopOnError = req.stopOnError ?? true
      const initial = statements.map((statement, index) => ({
        index, rawSql: statement.rawSql, categories: [...statement.categories], status: 'pending' as const,
      }))
      // One controller for the whole run: the caller's transport signal and the registry's cancel()
      // both reach it; the runner adds its own timeout on top.
      const controller = new AbortController()
      const forward = (): void => { controller.abort(signal.reason ?? 'user') }
      if (signal.aborted) forward()
      else signal.addEventListener('abort', forward, { once: true })
      this.#runs.start(runId, record.id, initial, controller)
      handedToRunner = true
      const release = (completion: ConnectionCompletion): Promise<ReleaseOutcome> => releaseAfterRun(this.#provider, leased, completion)
      const run = this.#runner.run({
        runId, connectionId: record.id, leased, statements, maxRows, stopOnError,
        timeoutMs: this.#limits.queryTimeoutMs, signal: controller.signal, release,
      })
      for await (const event of run) {
        if (isFinal(event)) this.#runs.finish(runId, event.status)
        this.#events.emit(event)
        yield event
      }
      signal.removeEventListener('abort', forward)
    } catch (error) {
      if (!handedToRunner) {
        await releaseAfterRun(this.#provider, leased, 'unknown').catch(() => 'destroyed' as const)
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
    }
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
    return this.#results.page(resultId, cursor ?? undefined, limit ?? 200)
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
    for await (const event of this.runManual(caller, { connectionId: record.id, sql, maxRows: limit, database: ref.database }, signal)) events.push(event)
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
    return Object.freeze({ columns, rows: rowsAsObjects(columns, page.rows), truncated: page.truncated, durationMs: final.durationMs })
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

  activeRuns(): number {
    return this.#runs.activeCount()
  }

  async shutdown(): Promise<void> {
    this.#runs.cancelAll()
    await this.#tx.shutdown()
    await this.#browse.shutdown()
    this.#results.sweepExpired()
  }
}

export type { PolicyRepository, ConnectionRecord }
