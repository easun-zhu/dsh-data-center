/**
 * The Agent entry of the Domain (design §6 `prepareAgent / executeAgent`, §9, §10). Two phases that never
 * meet inside one method:
 *
 *   prepare(caller, tool, args) — no SQL reaches a driver: resolves the target from SessionBindings,
 *     reads the connection's effective capabilities (held browse connection or a transient one), runs the
 *     tool-surface validation + classifier, and freezes a PreparedRun with its digest (prepared-run.ts).
 *     `deny` names the switch; `ask` carries the one-line displayReason for DSH's approval card.
 *   execute / explain / inspect(caller, run, options) — opens a dedicated connection, re-derives the
 *     manifest from the SAME arguments under the facts NOW, refuses with approval-stale when anything
 *     differs, and only then runs the frozen slices through the one runner.
 *
 * The approval itself is DSH's (`tools/pre-execute` → `ask` → `allowed-once`); this class never asks and
 * never records a grant — the pipeline only reaches the tool body after the grant (design D9).
 */
import { randomUUID } from 'node:crypto'
import {
  DomainError,
  type AgentConnectionView, type AgentResultRows, type AgentRunResult, type AgentStatementReport,
  type BindingRole, type EffectiveCapabilities, type ExplainResult, type ExecutionLimits, type InspectResult, type PlanSummary, type ResultCell, type ResultColumn,
  type ResultRow, type RunStatus, type SessionBinding,
} from '../../shared/index.ts'
import { requireAgent, type AgentCaller, type SessionBindings } from './authorization.ts'
import type { BrowseConnections } from './browse.ts'
import type { ConnectionRecord, ConnectionRegistry } from './connections.ts'
import { summarizePlan } from './plan-summary.ts'
import { assertPreparedRunUnchanged, describePolicyReasons, prepareRun, type PreparedConnection, type PreparedRun, type PreparedStatementInput, type PrepareResult } from './prepared-run.ts'
import type { PolicyDecision, PolicyReason, PolicyService } from './policy.ts'
import type { ResultStore } from './result-store.ts'
import type { ResultSources } from './result-sources.ts'
import type { PerRunConnectionProvider } from './run-connection.ts'
import type { AnalyzedStatement } from './sql-risk.ts'
import { analyzeToolSql, executeStopOnError, inspectRequest, readMaxRows, toolTarget, validateToolShape, type AgentToolName, type InspectRequest, type SqlAgentToolName } from './tool-surface.ts'
import { releaseAfterRun, type ConnectionCompletion } from './tx-leases.ts'
import type { RunRunner } from './runner.ts'

export interface AgentGatewayDeps {
  readonly connections: ConnectionRegistry
  readonly policy: PolicyService
  readonly bindings: SessionBindings
  readonly browse: BrowseConnections
  readonly provider: PerRunConnectionProvider
  readonly runner: RunRunner
  readonly results: ResultStore
  /** Where a cut result's cursor went (M4 round 14); the agent reads a result once, so it releases the source right after. */
  readonly sources?: ResultSources
  readonly limits: ExecutionLimits
  readonly newId?: () => string
}

/** Everything a tool body needs between the pre-execute step and its own execution, frozen at prepare. */
export interface PreparedToolRun {
  readonly tool: AgentToolName
  readonly args: Readonly<Record<string, unknown>>
  readonly connectionId: string
  /** The `target` the call named — a bound connection's saved name; absent means the primary (D21). */
  readonly target: string | undefined
  /** Which role the resolved binding serves: comparison connections are read-only by construction. */
  readonly role: BindingRole
  /** The frozen manifest for the SQL tools (db_inspect has none). */
  readonly prepared?: PreparedRun
  /** db_inspect: the validated request. */
  readonly inspect?: InspectRequest
  readonly maxRows: number
  readonly stopOnError: boolean
}

export type PrepareToolResult =
  | { readonly ok: false; readonly decision: PolicyDecision; readonly reason: { readonly en: string; readonly zh: string } }
  | { readonly ok: true; readonly run: PreparedToolRun }

function unsupported(capability: string): DomainError {
  return new DomainError('database/unsupported', `This connection does not support ${capability}.`, { capability })
}

/** The model-facing text of a denied batch: what was refused, which switches to turn on, which statements. */
export function describeDenial(connectionName: string, statements: readonly AnalyzedStatement[], reasons: readonly PolicyReason[]): { readonly en: string; readonly zh: string } {
  const described = describePolicyReasons(reasons)
  const off = [...new Set(reasons.filter((reason) => reason.code === 'switch-off').map((reason) => reason.switch ?? reason.category ?? 'unknown'))]
  const denied = statements
    .map((statement, index) => ({ statement, index }))
    .filter(({ statement }) => reasons.some((reason) => reason.code === 'switch-off' && (reason.category === undefined || statement.categories.includes(reason.category))))
    .map(({ index }) => index + 1)
  return {
    en: `Not allowed on "${connectionName}": ${described.en}.${off.length === 0 ? '' : ` To allow it, turn on ${off.join(', ')} in Settings → Database (these switches constrain AI runs only; the user can run it by hand).`}${denied.length === 0 ? '' : ` (statement ${denied.join(', ')})`}`,
    zh: `在「${connectionName}」上不允许：${described.zh}。${off.length === 0 ? '' : `如需允许，请在 设置 → 数据库 打开 ${off.join(', ')}（这些开关只约束 AI，用户可在工作台手动执行）；`}${denied.length === 0 ? '' : `（第 ${denied.join('、')} 条）`}`,
  }
}

/**
 * The connection as the Agent may see it; `database` is the database this conversation or run executes in
 * (the record's default when absent); a comparison connection always reports itself read-only (D21).
 */
export function connectionView(record: ConnectionRecord, database?: string | null, role: BindingRole = 'primary'): AgentConnectionView {
  return Object.freeze({
    id: record.id, name: record.name, engine: record.engine, flavor: record.flavor,
    host: record.host, port: record.port, user: record.user, database: database || record.database,
    readOnly: record.readOnly || role === 'comparison', role,
    ...(record.environment === undefined || record.environment === '' ? {} : { environment: record.environment }),
    ...(record.color === undefined || record.color === 'neutral' ? {} : { color: record.color }),
  })
}

/** Cells handed to the model are capped per value (design §9 `maxCellBytes`); the store keeps the originals. */
export function clipCell(cell: ResultCell, maxBytes: number): ResultCell {
  if (typeof cell !== 'string' || Buffer.byteLength(cell, 'utf8') <= maxBytes) return cell
  let cut = Math.min(maxBytes, cell.length)
  while (cut > 0 && Buffer.byteLength(cell.slice(0, cut), 'utf8') > maxBytes - 3) cut = Math.floor(cut * 0.9)
  return `${cell.slice(0, cut)}…`
}

function toAnalyzed(statement: PreparedStatementInput & { readonly index: number }): AnalyzedStatement {
  return Object.freeze({
    rawSql: statement.rawSql, start: 0, end: statement.rawSql.length, categories: statement.categories,
    noWhere: statement.noWhere, locks: statement.locks === true, explainAnalyzes: false,
  })
}

function manifestInput(statements: readonly AnalyzedStatement[]): { readonly statements: readonly PreparedStatementInput[] } {
  return {
    statements: statements.map((statement) => ({ rawSql: statement.rawSql, categories: statement.categories, noWhere: statement.noWhere, locks: statement.locks })),
  }
}

/** Drains the runner's events and returns its final RunStatus (the generator's return value). */
async function drainStatus(events: AsyncGenerator<unknown, RunStatus>): Promise<RunStatus> {
  let step = await events.next()
  while (!step.done) step = await events.next()
  return step.value
}

export class AgentGateway {
  readonly #connections: ConnectionRegistry
  readonly #policy: PolicyService
  readonly #bindings: SessionBindings
  readonly #browse: BrowseConnections
  readonly #provider: PerRunConnectionProvider
  readonly #runner: RunRunner
  readonly #results: ResultStore
  readonly #sources: ResultSources | undefined
  readonly #limits: ExecutionLimits
  readonly #newId: () => string

  constructor(deps: AgentGatewayDeps) {
    this.#connections = deps.connections
    this.#policy = deps.policy
    this.#bindings = deps.bindings
    this.#browse = deps.browse
    this.#provider = deps.provider
    this.#runner = deps.runner
    this.#results = deps.results
    this.#sources = deps.sources
    this.#limits = deps.limits
    this.#newId = deps.newId ?? randomUUID
  }

  /* ---------- phase 1: prepare (no SQL reaches a driver) ---------- */

  async prepare(caller: AgentCaller, tool: AgentToolName, rawArgs: unknown): Promise<PrepareToolResult> {
    requireAgent(caller)
    const args = rawArgs as Record<string, unknown>
    const binding = await this.#resolveBinding(caller, tool, args)
    const connectionId = binding.connectionId
    const record = await this.#connections.get(connectionId)
    const target = toolTarget(args)
    const role = binding.role
    if (tool === 'db_execute' && role === 'comparison') {
      throw new DomainError('database/policy-denied', `Comparison connection "${record.name}" is read-only: writes and locking reads target the primary connection only.`, {
        connectionId, role, target: record.name,
      })
    }
    if (tool === 'db_inspect') {
      const inspect = inspectRequest(rawArgs)
      return Object.freeze({ ok: true, run: Object.freeze({ tool, args: Object.freeze({ ...args }), connectionId, target, role, inspect, maxRows: 0, stopOnError: true }) })
    }
    // Shape first (Host-owned fields, unknown arguments, closed enums): a bad call never opens a connection.
    validateToolShape(tool as SqlAgentToolName, rawArgs)
    const caps = await this.#browse.capabilities(connectionId)
    const analyzed = analyzeToolSql(tool as SqlAgentToolName, rawArgs, caps.product.engine, { stringEscapes: caps.stringEscapes })
    const decision = prepareRun(caller, manifestInput(analyzed.statements), {
      policy: this.#policy.snapshot(),
      connection: preparedConnectionOf(record, caps),
    })
    if (!decision.ok) {
      const denied = decision.decision as Extract<PolicyDecision, { outcome: 'deny' }>
      return Object.freeze({ ok: false, decision: decision.decision, reason: describeDenial(record.name, analyzed.statements, denied.reasons) })
    }
    const maxRows = tool === 'db_read' ? Math.min(readMaxRows(args), this.#limits.maxRows) : Math.min(200, this.#limits.maxRows)
    return Object.freeze({
      ok: true,
      run: Object.freeze({
        tool, args: Object.freeze({ ...args }), connectionId, target, role, prepared: decision.prepared,
        maxRows, stopOnError: tool === 'db_execute' ? executeStopOnError(args) : true,
      }),
    })
  }

  /**
   * The binding a call targets (D21): the primary unless `target` names another bound connection by its
   * saved name. A name the user never bound is refused before anything is opened — `target` is a choice
   * among the conversation's connections, never a way to pick a server.
   */
  async #resolveBinding(caller: AgentCaller, tool: AgentToolName, args: Readonly<Record<string, unknown>>): Promise<SessionBinding> {
    const target = toolTarget(args)
    const records = await this.#connections.list()
    const names = new Map(records.map((record) => [record.id, record.name]))
    const binding = this.#bindings.resolveTarget(caller.sessionId, target, (id) => names.get(id))
    if (binding !== undefined) return binding
    if (target === undefined) {
      throw new DomainError('database/connection-not-bound', 'This conversation has no bound database connection. Mention a connection with @ in the composer and retry.', {
        field: 'connectionId',
      })
    }
    const bound = this.#bindings.bindingsOf(caller.sessionId).map((entry) => names.get(entry.connectionId) ?? entry.connectionId)
    throw new DomainError('database/invalid-request', `No connection named "${target}" is bound to this conversation.${bound.length === 0 ? '' : ` Bound: ${bound.map((name) => `"${name}"`).join(', ')}.`} Mention a connection with @ in the composer to add it.`, {
      field: 'target', target, targets: bound,
    })
  }

  /* ---------- phase 2: execute (after the pipeline's grant; re-derive and compare first) ---------- */

  /**
   * db_read / db_execute. `run` is what prepare froze for THIS call; the manifest is re-derived from the
   * same arguments under the facts now, and any difference is approval-stale: nothing reaches the driver.
   */
  async execute(caller: AgentCaller, run: PreparedToolRun, options: { readonly signal: AbortSignal }): Promise<AgentRunResult> {
    const prepared = this.#manifest(caller, run)
    const record = await this.#connections.get(run.connectionId)
    const database = this.#bindings.databaseOf(caller.sessionId, run.connectionId) ?? undefined
    const leased = await this.#provider.acquire(record.id, database, run.role === 'comparison')
    let handedToRunner = false
    try {
      this.#assertUnchanged(caller, run, record, await leased.connection.effectiveCapabilities())
      const runId = this.#newId()
      handedToRunner = true
      const status = await drainStatus(this.#runner.run({
        runId, connectionId: record.id, leased, statements: prepared.statements.map(toAnalyzed), maxRows: run.maxRows,
        stopOnError: run.stopOnError, timeoutMs: this.#limits.queryTimeoutMs, signal: options.signal,
        release: (completion: ConnectionCompletion) => releaseAfterRun(this.#provider, leased, completion),
      }))
      return this.#collect(runId, record, run, status, database, run.role)
    } catch (error) {
      // Not handed to the runner: the lease is ours to return. Handed over but failed outside the loop's
      // own release: closing again is idempotent and never pools an uncertain connection.
      if (!handedToRunner) await releaseAfterRun(this.#provider, leased, 'unknown').catch(() => undefined)
      else this.#provider.destroy(leased)
      throw error
    }
  }

  async #collect(runId: string, record: ConnectionRecord, run: PreparedToolRun, status: RunStatus, database: string | undefined, role: BindingRole): Promise<AgentRunResult> {
    const results: AgentResultRows[] = []
    const statements: AgentStatementReport[] = []
    for (const report of status.statements) {
      if (report.resultId !== undefined) {
        const page = this.#results.page(report.resultId, undefined, run.maxRows)
        const columns: readonly ResultColumn[] = this.#results.description(report.resultId).columns
        results.push(Object.freeze({
          columns: Object.freeze(columns.map((column) => Object.freeze({ ...column }))),
          rows: Object.freeze(page.rows.map((row) => Object.freeze([...row].map((cell) => clipCell(cell, this.#limits.maxCellBytes))) as ResultRow)),
          rowCount: page.bufferedRows,
          // The store's cut or the driver's (the server-side cap, 续取 not being the agent's road).
          truncated: page.truncated || report.truncated === true,
        }))
        if (this.#sources !== undefined) await this.#sources.release(report.resultId)
        else this.#results.release(report.resultId)
      }
      statements.push(Object.freeze({
        index: report.index, sql: report.rawSql, categories: Object.freeze([...report.categories]), status: report.status,
        ...(report.affectedRows === undefined ? {} : { affectedRows: report.affectedRows }),
        ...(report.rows === undefined ? {} : { rows: report.rows }),
        ...(report.durationMs === undefined ? {} : { durationMs: report.durationMs }),
        ...(report.resultId === undefined ? {} : { resultId: report.resultId }),
        ...(report.truncated === undefined ? {} : { truncated: report.truncated }),
        ...(report.error === undefined ? {} : { error: report.error }),
      }))
    }
    return Object.freeze({
      runId, connection: connectionView(record, database, role), decision: run.prepared!.decision.outcome === 'ask' ? 'ask' : 'allow',
      state: status.state, statements: Object.freeze(statements), results: Object.freeze(results),
      ...(status.durationMs === undefined ? {} : { durationMs: status.durationMs }),
      ...(status.release === undefined ? {} : { release: status.release }),
    })
  }

  /** db_explain: the adapter's planner facet wraps the statement; `analyze` executes it (plain reads only, enforced at prepare). */
  async explain(caller: AgentCaller, run: PreparedToolRun, options: { readonly signal: AbortSignal }): Promise<ExplainResult> {
    this.#manifest(caller, run)
    const record = await this.#connections.get(run.connectionId)
    const analyze = run.args.analyze === true
    const sql = String(run.args.sql)
    const database = this.#bindings.databaseOf(caller.sessionId, run.connectionId) ?? undefined
    const leased = await this.#provider.acquire(record.id, database, run.role === 'comparison')
    let completion: ConnectionCompletion = 'clean'
    try {
      const caps = await leased.connection.effectiveCapabilities()
      this.#assertUnchanged(caller, run, record, caps)
      const planner = leased.connection.planner
      if (planner === undefined) throw unsupported('EXPLAIN')
      if (analyze && !caps.explainAnalyze) {
        throw new DomainError('database/version-unsupported', 'This server cannot EXPLAIN ANALYZE; ask for the estimated plan.', {
          capability: 'explainAnalyze', product: caps.product.displayName, version: caps.version,
        })
      }
      try {
        const outcome = await planner.explain(sql, { analyze, signal: options.signal })
        const summary: PlanSummary | undefined = outcome.format === 'json' ? summarizePlan(caps.product.engine, outcome.plan) : undefined
        return Object.freeze({
          connection: connectionView(record, database, run.role), sql, analyze, format: outcome.format, plan: outcome.plan,
          ...(summary === undefined ? {} : { summary }), durationMs: outcome.durationMs,
        })
      } catch (error) {
        completion = options.signal.aborted ? 'unknown' : 'dirty'
        throw error
      }
    } finally {
      await releaseAfterRun(this.#provider, leased, completion).catch(() => undefined)
    }
  }

  /** db_inspect: adapter-internal metadata reads over BrowseConnections (held or transient); never user SQL. */
  async inspect(caller: AgentCaller, run: PreparedToolRun): Promise<InspectResult> {
    requireAgent(caller)
    const request = run.inspect
    if (request === undefined) throw new DomainError('database/invalid-request', 'This tool run is not an inspect request.', { field: 'tool' })
    this.#assertBound(caller, run)
    const connectionId = run.connectionId
    const record = await this.#connections.get(connectionId)
    const connection = connectionView(record, this.#bindings.databaseOf(caller.sessionId, connectionId), run.role)
    switch (request.action) {
      case 'serverInfo':
        return Object.freeze({
          action: 'serverInfo', connection, server: await this.#browse.serverInfo(connectionId), policy: Object.freeze({ ...this.#policy.snapshot() }),
        })
      case 'objects':
        return Object.freeze({
          action: 'objects', connection,
          ...(request.scope?.database === undefined
            ? { databases: await this.#browse.listDatabases(connectionId) }
            : { tables: await this.#browse.listTables(connectionId, request.scope.database) }),
        })
      case 'describe':
        return Object.freeze({ action: 'describe', connection, description: await this.#browse.describeTable(connectionId, request.ref!) })
      case 'ddl':
        return Object.freeze({ action: 'ddl', connection, ddl: await this.#browse.getDdl(connectionId, request.ref!) })
      case 'routines':
        return Object.freeze({ action: 'routines', connection, database: request.scope!.database, routines: await this.#browse.listProcedures(connectionId, request.scope!.database!) })
      case 'sessions':
        return Object.freeze({ action: 'sessions', connection, sessions: await this.#browse.listSessions(connectionId) })
    }
  }

  /** The run must still point at a connection the conversation holds, in the same role it was prepared for. */
  #manifest(caller: AgentCaller, run: PreparedToolRun): PreparedRun {
    this.#assertBound(caller, run)
    const prepared = run.prepared
    if (prepared === undefined) throw new DomainError('database/invalid-request', 'This tool run has no SQL manifest.', { field: 'tool' })
    if (run.connectionId !== prepared.connectionId) {
      throw new DomainError('database/approval-stale', 'The conversation binding changed after this run was prepared.', { preparedDigest: prepared.digest })
    }
    return prepared
  }

  #assertBound(caller: AgentCaller, run: PreparedToolRun): void {
    requireAgent(caller)
    const bound = this.#bindings.bindingsOf(caller.sessionId).find((binding) => binding.connectionId === run.connectionId)
    if (bound === undefined || bound.role !== run.role || (run.target === undefined && bound.role !== 'primary')) {
      throw new DomainError('database/approval-stale', 'The conversation binding changed after this run was prepared.', {})
    }
  }

  /** Execute-time re-check (design D9): same facts, same digest, same verdict — else approval-stale. */
  #assertUnchanged(caller: AgentCaller, run: PreparedToolRun, record: ConnectionRecord, caps: EffectiveCapabilities): void {
    const prepared = run.prepared!
    assertPreparedRunUnchanged(prepared, {
      connectionId: record.id, connectionRevision: record.revision, policyRevision: this.#policy.snapshot().revision,
    })
    const analyzed = analyzeToolSql(run.tool as SqlAgentToolName, run.args, caps.product.engine, { stringEscapes: caps.stringEscapes })
    const again: PrepareResult = prepareRun(caller, manifestInput(analyzed.statements), {
      policy: this.#policy.snapshot(),
      connection: preparedConnectionOf(record, caps),
    })
    if (!again.ok || again.prepared.digest !== prepared.digest) {
      throw new DomainError('database/approval-stale', 'The connection, its capabilities or the policy changed after this run was prepared; prepare again.', {
        preparedDigest: prepared.digest,
        ...(!again.ok ? { decision: again.decision.outcome } : {}),
      })
    }
  }
}

/**
 * The connection facts a prepared run freezes for the approval card: the name the user gave the
 * record and, when labelled, its environment (D27) — `prod · orders · 1 write` is read before the
 * card's buttons are. Capabilities come from the browse read, the rest from the record.
 */
function preparedConnectionOf(record: ConnectionRecord, caps: EffectiveCapabilities): PreparedConnection {
  return {
    id: record.id, revision: record.revision, readOnly: caps.readOnly, supported: caps.supported, displayName: record.name,
    ...(record.environment === undefined || record.environment === '' ? {} : { environment: record.environment }),
  }
}
