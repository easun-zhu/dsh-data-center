/**
 * The owner Remote (design §2 `remote/controller.ts`): a thin transport over the Domain. Every method
 * derives the caller from the authenticated peer, maps DomainError → RemoteError, and adds nothing else.
 * SRC mode (no generated typert artifact): the Gateway reads the @Remote markers and parameter names.
 */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { createAdapterRegistry } from '../adapters/index.ts'
import { resolveLimits } from '../config.ts'
import {
  DEFAULT_AI_POLICY, ConnectionRegistry, DatabaseService, ExecutionHistory, PolicyService, ResultStore, SessionBindings,
  callerFromAuthenticatedPeer,
  type Caller,
} from '../domain/index.ts'
import {
  DshCredentialResolver, DomainConnectionStore, DomainHistoryStore, DomainPolicyRepository, DomainPreferences, DomainSessionBindingStore, openDataCenterDomain,
  type CredentialServiceLike, type DataCenterDomain, type DiagnosticRecord,
} from '../storage/index.ts'
import {
  DomainError,
  type AiPolicy, type AiPolicySettings, type AiPreferences, type BrowseState, type ConnectionInput, type ConnectionView, type DatabaseObject, type EditorLayout, type FormatPreferences,
  type DbSessionInfo, type ExportStreamEvent, type ExportStreamRequest, type HistoryEntry, type HistoryOptions, type ObjectHit, type ObjectSearchRequest, type ResultAppend, type ResultFetchEvent,
  type ResultPage, type ResultsPreferences,
  type RoutineObject, type RoutineRef, type RoutineSource,
  type RunEvent, type RunRequest, type RunStatus, type ServerInfo, type SessionBinding, type TableDescription,
  type TableEditPreview, type TableEditRequest, type TableEditResult, type TableObject, type TableRef, type TableRowPage, type TxEvent, type TxView,
  type WorkbenchExplainRequest, type WorkbenchExplainResult,
} from '../../shared/index.ts'

const POLICY_KEY = 'default'

function toRemote(error: unknown): RemoteError {
  if (error instanceof DomainError) return remoteError(error.code, error.message, error.details)
  if (error instanceof RemoteError) return error
  return remoteError('database/internal', error instanceof Error ? error.message : String(error), {})
}

/** `RemoteError`'s code parameter is DSH's own closed map; plugin codes are accepted at runtime, so cast. */
function remoteError(code: string, message: string, details: Readonly<Record<string, unknown>>): RemoteError {
  return new RemoteError(code as never, message, details as never)
}

export class DatabaseController extends TypertRemoteService {
  static inject = ['storageDomain']

  // Plain fields, never `#private`: the Gateway invokes Remote methods with `this` bound to a Proxy that
  // rebinds `ctx` (so `this.ctx.invocation` reads the caller), and private fields fail their brand
  // check through a Proxy ("Cannot read from private field", M0 UI round 1). check-boundaries enforces it.
  private storageDomain: DataCenterDomain | undefined
  private domainService: DatabaseService | undefined
  private preferences: DomainPreferences | undefined
  private historyStore: DomainHistoryStore | undefined
  private readonly ready: Promise<void>
  /** Counter keeping diagnostics keys unique within one millisecond. */
  private traceSeq = 0

  constructor(ctx: Context) {
    super(ctx, 'database')
    // The disposer is registered synchronously; the handle arrives asynchronously.
    ctx.effect(() => () => { void this.storageDomain?.close() }, 'database: storage domain')
    ctx.effect(() => () => { void this.domainService?.shutdown() }, 'database: runs shutdown')
    this.ready = this.open()
    void this.ready.then(() => this.trace('controller-open', ''), () => undefined)
  }

  /** The Domain, for Host-side consumers (the preset's tools entry in M2). */
  get domain(): Promise<DatabaseService> {
    return this.ready.then(() => this.domainService!)
  }

  /** The newest diagnostics records first (M2 finding 22); empty before the storage domain opened. */
  diagnostics(): readonly DiagnosticRecord[] {
    return [...this.storageDomain?.table('diagnostics').entries() ?? []].map(([, record]) => record).sort((left, right) => right.at - left.at)
  }

  /**
   * Append one diagnostics record, keeping the last 60. Diagnostics never fail the caller: a failed
   * open or write is swallowed, because the record is only there to explain a trial afterwards.
   */
  async trace(kind: string, detail: string): Promise<void> {
    try {
      await this.ready
      const table = this.storageDomain!.table('diagnostics')
      const at = Date.now()
      const seq = (this.traceSeq = (this.traceSeq + 1) % 10000)
      await table.put(`${String(at).padStart(13, '0')}-${String(seq).padStart(4, '0')}`, { at, kind, detail: detail.slice(0, 500) })
      const keys = [...table.keys()].sort()
      for (const key of keys.slice(0, Math.max(0, keys.length - 60))) void table.delete(key)
    } catch { /* see doc */ }
  }

  private async open(): Promise<void> {
    const domain = await openDataCenterDomain(this.ctx.storageDomain)
    this.storageDomain = domain
    this.preferences = new DomainPreferences(domain)
    const policyTable = domain.table('policy')
    if (policyTable.get(POLICY_KEY) === undefined) await policyTable.put(POLICY_KEY, DEFAULT_AI_POLICY)
    const credentials = this.ctx.get('credentials') as CredentialServiceLike | undefined
    const policy = new PolicyService(policyTable.get(POLICY_KEY)!, new DomainPolicyRepository(domain))
    const bindingStore = new DomainSessionBindingStore(domain)
    const bindings = new SessionBindings()
    bindings.restore(await bindingStore.list())
    this.historyStore = new DomainHistoryStore(domain)
    const preferences = this.preferences
    // The store's own ceilings are the hard maximums of the result preferences; the per-result budget
    // comes from them at run time (M4 round 14). Results outlive the run's connection but not the tab
    // they are shown in for long: 30 minutes, the page reads keep them alive.
    const results = new ResultStore({ maxRowsPerResult: 1_000_000, maxBytesPerResult: 4_096 * 1024 * 1024, maxTotalBytes: 16 * 1024 * 1024 * 1024, ttlMs: 30 * 60_000 })
    this.domainService = new DatabaseService({
      connections: new ConnectionRegistry({
        store: new DomainConnectionStore(domain),
        credentials: new DshCredentialResolver(credentials),
        adapters: createAdapterRegistry(),
      }),
      policy,
      limits: resolveLimits(undefined),
      results,
      resultsOptions: () => preferences.resultsOptions(),
      bindings,
      bindingStore,
      // The history switch is read per run (a cheap in-memory record read), so a flip in the settings applies at once.
      history: new ExecutionHistory(this.historyStore, { enabled: async () => (await preferences.historyOptions())?.enabled ?? true }),
    })
  }

  private async service(): Promise<DatabaseService> {
    await this.ready
    return this.domainService!
  }

  /** D8: the caller comes from the authenticated peer, never from a payload field. */
  private caller(): Caller {
    const invocation = this.ctx.invocation as { peer?: { principal: { kind: string; id?: string } } } | undefined
    if (invocation?.peer === undefined) {
      throw remoteError('database/permission-denied', 'This Remote requires an authenticated peer.', {})
    }
    try {
      return callerFromAuthenticatedPeer({ principal: invocation.peer.principal })
    } catch (error) {
      throw toRemote(error)
    }
  }

  private async guarded<T>(work: (service: DatabaseService, caller: Caller) => Promise<T>): Promise<T> {
    try {
      return await work(await this.service(), this.caller())
    } catch (error) {
      throw toRemote(error)
    }
  }

  /* ---------- connections ---------- */

  @Remote
  listConnections(): Promise<readonly ConnectionView[]> {
    return this.guarded((service) => service.listConnections())
  }

  @Remote
  saveConnection(input: ConnectionInput, password?: string): Promise<ConnectionView> {
    return this.guarded((service, caller) => service.saveConnection(caller, input, password))
  }

  @Remote
  deleteConnection(id: string): Promise<void> {
    return this.guarded((service, caller) => service.deleteConnection(caller, id))
  }

  @Remote
  testConnection(input: ConnectionInput, password?: string): Promise<ServerInfo> {
    return this.guarded((service, caller) => service.testConnection(caller, input, password))
  }

  /* ---------- browsing (库 / 表 / 列 / 索引 / DDL / 会话) ---------- */

  @Remote
  connect(id: string): Promise<BrowseState> {
    return this.guarded((service, caller) => service.connect(caller, id))
  }

  @Remote
  disconnect(id: string): Promise<void> {
    return this.guarded((service, caller) => service.disconnect(caller, id))
  }

  @Remote
  connectionStates(): Promise<Readonly<Record<string, BrowseState>>> {
    return this.guarded((service, caller) => service.connectionStates(caller))
  }

  @Remote
  listDatabases(id: string): Promise<readonly DatabaseObject[]> {
    return this.guarded((service, caller) => service.listDatabases(caller, id))
  }

  @Remote
  listTables(id: string, database: string): Promise<readonly TableObject[]> {
    return this.guarded((service, caller) => service.listTables(caller, id, database))
  }

  @Remote
  describeTable(id: string, ref: TableRef): Promise<TableDescription> {
    return this.guarded((service, caller) => service.describeTable(caller, id, ref))
  }

  @Remote
  getDdl(id: string, ref: TableRef): Promise<string> {
    return this.guarded((service, caller) => service.getDdl(caller, id, ref))
  }

  @Remote
  listDbSessions(id: string): Promise<readonly DbSessionInfo[]> {
    return this.guarded((service, caller) => service.listDbSessions(caller, id))
  }

  /** Ends another server session of the connection (M3 会话管理). */
  @Remote
  killDbSession(id: string, sessionId: number): Promise<void> {
    return this.guarded((service, caller) => service.killDbSession(caller, id, sessionId))
  }

  /** Stored procedures and functions of one database (M3 存储过程). */
  @Remote
  listProcedures(id: string, database: string): Promise<readonly RoutineObject[]> {
    return this.guarded((service, caller) => service.listProcedures(caller, id, database))
  }

  /** The server's own source text of one routine (M3 存储过程). */
  @Remote
  getRoutineSource(id: string, ref: RoutineRef): Promise<RoutineSource> {
    return this.guarded((service, caller) => service.getRoutineSource(caller, id, ref))
  }

  /** Tables, views and routines whose name contains the text, over the connection's databases (M4 round 6, D28); at most 200 hits. */
  @Remote
  searchObjects(id: string, req: ObjectSearchRequest): Promise<readonly ObjectHit[]> {
    return this.guarded((service, caller) => service.searchObjects(caller, id, req))
  }

  /* ---------- managed transactions (design D12, M3): the client addresses a lease by its tab ---------- */

  @Remote
  beginTx(tabId: string, connectionId: string, database?: string | null): Promise<TxView> {
    return this.guarded((service, caller) => service.beginTx(caller, tabId, connectionId, database ?? null))
  }

  @Remote
  commitTx(tabId: string): Promise<void> {
    return this.guarded((service, caller) => service.commitTx(caller, tabId))
  }

  @Remote
  rollbackTx(tabId: string): Promise<void> {
    return this.guarded((service, caller) => service.rollbackTx(caller, tabId))
  }

  /** Every transaction the owner's SQL tabs hold (the mirror's catch-up after a reload). */
  @Remote
  transactions(): Promise<readonly TxView[]> {
    return this.guarded((service, caller) => service.transactions(caller))
  }

  /**
   * The `tx/*` event stream (design §12 `tx/changed`): stays open until the caller cancels it. Every
   * event carries the owner's whole transaction snapshot, so a client that reopens it needs no replay.
   */
  @Remote({ mode: 'stream' })
  async *watch(signal: AbortSignal): AsyncIterable<TxEvent> {
    const service = await this.service()
    this.caller()
    const queue: TxEvent[] = []
    let wake: (() => void) | undefined
    let closed = false
    const off = service.onTxEvent((event) => { queue.push(event); wake?.() })
    signal.addEventListener('abort', () => { closed = true; wake?.() }, { once: true })
    try {
      while (!closed) {
        const event = queue.shift()
        if (event !== undefined) {
          yield event
          continue
        }
        await new Promise<void>((resolve) => { wake = resolve })
        wake = undefined
      }
    } finally {
      off()
    }
  }

  /* ---------- manual run ---------- */
  /** The run's event stream; the first event is `run/started`, the last one of run/completed|cancelled|failed. */
  @Remote({ mode: 'stream' })
  async *run(req: RunRequest, signal: AbortSignal): AsyncIterable<RunEvent> {
    const service = await this.service()
    const caller = this.caller()
    try {
      for await (const event of service.runManual(caller, req, signal)) yield event
    } catch (error) {
      throw toRemote(error)
    }
  }

  @Remote
  cancel(runId: string): Promise<boolean> {
    return this.guarded((service, caller) => service.cancel(caller, runId))
  }

  @Remote
  runStatus(runId: string): Promise<RunStatus> {
    return this.guarded((service, caller) => service.runStatus(caller, runId))
  }

  @Remote
  resultPage(runId: string, resultId: string, cursor?: string | null, limit?: number): Promise<ResultPage> {
    return this.guarded((service, caller) => service.resultPage(caller, runId, resultId, cursor, limit))
  }

  /** 「下一页」 (M4 round 14): one batch appended to the result; the client reads it with resultPage. */
  @Remote
  resultFetchMore(runId: string, resultId: string, count?: number): Promise<ResultAppend> {
    return this.guarded((service, caller) => service.resultFetchMore(caller, runId, resultId, count))
  }

  /** 「查看全部」: batch after batch, one event each, until the source ends, the budget is hit, or the signal aborts. */
  @Remote({ mode: 'stream' })
  async *fetchResults(runId: string, resultId: string, signal: AbortSignal): AsyncIterable<ResultFetchEvent> {
    const service = await this.service()
    const caller = this.caller()
    try {
      for await (const event of service.resultFetchAll(caller, runId, resultId, signal)) yield event
    } catch (error) {
      throw toRemote(error)
    }
  }

  /** The client closed a result tab: the source and the rows go; a run with no result left gives its connection back. */
  @Remote
  releaseResult(runId: string, resultId: string): Promise<void> {
    return this.guarded((service, caller) => service.releaseResult(caller, runId, resultId))
  }

  /** Every result of a run is gone (a new run replaced the tabs, 清除): sources, rows and the held connection go. */
  @Remote
  releaseResults(runId: string): Promise<void> {
    return this.guarded((service, caller) => service.releaseResults(caller, runId))
  }

  /** The streaming export (M4 round 14): the result's statement off a fresh cursor, as base64 chunks, until `signal` aborts. */
  @Remote({ mode: 'stream' })
  async *exportStream(req: ExportStreamRequest, signal: AbortSignal): AsyncIterable<ExportStreamEvent> {
    const service = await this.service()
    const caller = this.caller()
    try {
      for await (const event of service.exportStream(caller, req, signal)) yield event
    } catch (error) {
      throw toRemote(error)
    }
  }

  /** The toolbar's EXPLAIN (M3 计划树): one statement through the planner facet; ANALYZE only for plain reads. */
  @Remote
  explain(req: WorkbenchExplainRequest): Promise<WorkbenchExplainResult> {
    return this.guarded((service, caller) => service.explainManual(caller, req))
  }

  /* ---------- table data editing (design D17, M3) ---------- */

  /** The first rows of one table for the editing grid, as column → value objects. */
  @Remote
  readTableRows(connectionId: string, ref: TableRef, limit?: number): Promise<TableRowPage> {
    return this.guarded((service, caller) => service.readTableRows(caller, connectionId, ref, limit === undefined ? {} : { limit }))
  }

  /** The parameterized statements an edit set would run; nothing is executed. */
  @Remote
  previewTableEdit(req: TableEditRequest): Promise<TableEditPreview> {
    return this.guarded((service, caller) => service.previewTableEdit(caller, req))
  }

  /** Runs exactly the previewed edit set in one transaction (`req.previewDigest` must match). */
  @Remote
  applyTableEdit(req: TableEditRequest): Promise<TableEditResult> {
    return this.guarded((service, caller) => service.applyTableEdit(caller, req))
  }

  /* ---------- live AI policy (D10) ---------- */

  @Remote
  aiPolicy(): Promise<AiPolicy> {
    return this.guarded((service) => Promise.resolve(service.aiPolicy()))
  }

  @Remote
  updateAiPolicy(patch: Partial<AiPolicySettings>): Promise<AiPolicy> {
    return this.guarded((service, caller) => service.updateAiPolicy(caller, patch))
  }

  /* ---------- workbench preferences (design §12) ---------- */

  /** The editor strip as the user left it (design §12 store `editor`): tabs in order and the active one; null before the first save. */
  @Remote
  editorLayout(): Promise<EditorLayout | null> {
    return this.guarded(async () => this.preferences!.editorLayout())
  }

  /** Persists the editor strip: SQL text, each tab's database and the active tab; transactions and runs never land here. */
  @Remote
  saveEditorLayout(layout: EditorLayout): Promise<void> {
    return this.guarded(async () => { await this.preferences!.saveEditorLayout(layout) })
  }

  /** The formatter options (M4 round 4); null before the first save. */
  @Remote
  formatOptions(): Promise<FormatPreferences | null> {
    return this.guarded(async () => this.preferences!.formatOptions())
  }

  @Remote
  saveFormatOptions(options: FormatPreferences): Promise<void> {
    return this.guarded(async () => { await this.preferences!.saveFormatOptions(options) })
  }

  /** The AI pane options (M4 round 13): the Workspace 「新对话」 creates conversations in; null before the first save. */
  @Remote
  aiOptions(): Promise<AiPreferences | null> {
    return this.guarded(async () => this.preferences!.aiOptions())
  }

  @Remote
  saveAiOptions(options: AiPreferences): Promise<void> {
    return this.guarded(async () => { await this.preferences!.saveAiOptions(options) })
  }

  /* ---------- execution history (M4 round 6, D29): the owner's manual runs, newest first ---------- */

  /**
   * One page of history, newest first. `connectionId` null = every connection; `limit` defaults to 100
   * and is capped at 500; `before` is the key of the oldest row the client holds — the page continues
   * strictly below it, so a row deleted in between skips nothing twice. An empty page = no more.
   */
  @Remote
  listHistory(connectionId: string | null, limit: number, before: string | null): Promise<readonly HistoryEntry[]> {
    return this.guarded(async () => this.historyStore!.list({ connectionId, limit, before }))
  }

  /** Deletes one row by its key; an unknown key is a no-op (the row is gone either way). */
  @Remote
  deleteHistory(key: string): Promise<void> {
    return this.guarded(async () => { await this.historyStore!.delete(key) })
  }

  /** 「清空历史」: every row, every connection. Turning the switch off keeps them; only this removes them. */
  @Remote
  clearHistory(): Promise<void> {
    return this.guarded(async () => { await this.historyStore!.clear() })
  }

  /** The history switch (D29); null before the first save — which means enabled, the default. */
  @Remote
  historyOptions(): Promise<HistoryOptions | null> {
    return this.guarded(async () => this.preferences!.historyOptions())
  }

  @Remote
  saveHistoryOptions(options: HistoryOptions): Promise<void> {
    return this.guarded(async () => { await this.preferences!.saveHistoryOptions(options) })
  }

  /** The result-set options (M4 round 14); null before the first save — which means the defaults. */
  @Remote
  resultsOptions(): Promise<ResultsPreferences | null> {
    return this.guarded(async () => this.preferences!.resultsOptions())
  }

  @Remote
  saveResultsOptions(options: ResultsPreferences): Promise<void> {
    return this.guarded(async () => { await this.preferences!.saveResultsOptions(options) })
  }

  /* ---------- conversation ↔ connection bindings (design §5.2) ---------- */

  /** Binds a workbench conversation's primary connection (once; D15). The workbench calls it right after creating the conversation. */
  @Remote
  bindSession(sessionId: string, connectionId: string, database?: string | null): Promise<SessionBinding> {
    return this.guarded((service, caller) => service.bindSession(caller, sessionId, connectionId, database ?? null))
  }

  /**
   * Puts a connection into the conversation's target set (D21) — the `@<connection>` mention picked in
   * the composer: the primary when there is none, else a read-only comparison connection.
   */
  @Remote
  addSessionConnection(sessionId: string, connectionId: string, database?: string | null): Promise<SessionBinding> {
    return this.guarded((service, caller) => service.addSessionConnection(caller, sessionId, connectionId, database ?? null))
  }

  /** Drops a comparison connection of a conversation (D21); the primary stays. */
  @Remote
  removeSessionConnection(sessionId: string, connectionId: string): Promise<void> {
    return this.guarded((service, caller) => service.removeSessionConnection(caller, sessionId, connectionId))
  }

  /** Narrows or widens one bound connection of the conversation to a database (M3 round 1; `connectionId` null = the primary). */
  @Remote
  setSessionDatabase(sessionId: string, database: string | null, connectionId?: string | null): Promise<SessionBinding> {
    return this.guarded((service, caller) => service.setSessionDatabase(caller, sessionId, database, connectionId ?? undefined))
  }

  /** The client's mirror of the Host's bindings (store `ai`, design §12). */
  @Remote
  sessionBindings(): Promise<readonly SessionBinding[]> {
    return this.guarded((service) => Promise.resolve(service.sessionBindings()))
  }

  /**
   * A diagnostics record from the browser half (M2 finding 26): what the composer's command catalog
   * holds for a session, as the client fetched it. Any authenticated peer may write one.
   */
  @Remote
  async clientTrace(kind: string, detail: string): Promise<void> {
    this.caller()
    await this.trace(kind.slice(0, 64), detail.slice(0, 500))
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    database: DatabaseController
  }
}
