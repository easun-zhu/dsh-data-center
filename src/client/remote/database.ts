/**
 * `ctx.remote.database`: a hand-written Remote contribution for the Host controller (S1: SRC mode —
 * the Gateway reads parameter names and JSON values; no generated typert artifact). The descriptors
 * mirror `host/remote/controller.ts` method for method. The Gateway binds arguments by position and
 * **refuses a short argument list** ("expected 3 argument(s), got 2"): a parameter the controller marks
 * optional is still a position here, so it is declared `… | undefined` rather than `?` — the compiler
 * then makes every call pass it (M4 round 14, user report 2026-12-21).
 */
import type {
  AiPolicy, AiPolicySettings, AiPreferences, BrowseState, ConnectionInput, ConnectionView, DatabaseObject, DbSessionInfo, EditorLayout, FormatPreferences, HistoryEntry, HistoryOptions, ObjectHit,
  ExportStreamEvent, ExportStreamRequest, ObjectSearchRequest, ResultAppend, ResultFetchEvent, ResultPage, ResultsPreferences,
  RoutineObject, RoutineRef, RoutineSource, RunEvent, RunRequest, RunStatus, ServerInfo, SessionBinding, TableDescription, TableEditPreview, TableEditRequest, TableEditResult,
  TableObject, TableRef, TableRowPage, TxEvent, TxView, WorkbenchExplainRequest, WorkbenchExplainResult,
} from '../../shared/index.ts'

export interface RemoteResult<T> {
  readonly ok: boolean
  readonly value?: T
  readonly error?: { code: string; message: string; details?: unknown }
}

export interface StreamHandle<T> extends AsyncIterable<T> {
  dispose?(): void
}

export interface DatabaseApi {
  listConnections(): Promise<RemoteResult<readonly ConnectionView[]>>
  saveConnection(input: ConnectionInput, password: string | undefined): Promise<RemoteResult<ConnectionView>>
  deleteConnection(id: string): Promise<RemoteResult<void>>
  testConnection(input: ConnectionInput, password: string | undefined): Promise<RemoteResult<ServerInfo>>
  connect(id: string): Promise<RemoteResult<BrowseState>>
  disconnect(id: string): Promise<RemoteResult<void>>
  connectionStates(): Promise<RemoteResult<Readonly<Record<string, BrowseState>>>>
  listDatabases(id: string): Promise<RemoteResult<readonly DatabaseObject[]>>
  listTables(id: string, database: string): Promise<RemoteResult<readonly TableObject[]>>
  describeTable(id: string, ref: TableRef): Promise<RemoteResult<TableDescription>>
  getDdl(id: string, ref: TableRef): Promise<RemoteResult<string>>
  listDbSessions(id: string): Promise<RemoteResult<readonly DbSessionInfo[]>>
  /** Ends another server session of the connection (M3 会话管理). */
  killDbSession(id: string, sessionId: number): Promise<RemoteResult<void>>
  /** Stored procedures and functions of one database (M3 存储过程). */
  listProcedures(id: string, database: string): Promise<RemoteResult<readonly RoutineObject[]>>
  /** The server's own source text of one routine (M3). */
  getRoutineSource(id: string, ref: RoutineRef): Promise<RemoteResult<RoutineSource>>
  /**
   * Tables, views and routines whose name contains `req.text` (trimmed, 2–200 chars), over the connection's
   * databases (M4 round 6, D28). Sorted by name, at most `limit` (default and cap 200) hits;
   * `hits.length === limit` means "there may be more". `database/unsupported` where the engine has no search.
   */
  searchObjects(id: string, req: ObjectSearchRequest): Promise<RemoteResult<readonly ObjectHit[]>>
  /** The owner's manual runs, newest first (D29); `connectionId` null = every connection, `before` = the key of the oldest row held (null = the top). */
  listHistory(connectionId: string | null, limit: number, before: string | null): Promise<RemoteResult<readonly HistoryEntry[]>>
  /** Deletes one history row by its key; an unknown key is a no-op. */
  deleteHistory(key: string): Promise<RemoteResult<void>>
  /** Removes every history row; turning the switch off keeps them. */
  clearHistory(): Promise<RemoteResult<void>>
  /** The history switch (D29); null before the first save, which means enabled. */
  historyOptions(): Promise<RemoteResult<HistoryOptions | null>>
  saveHistoryOptions(options: HistoryOptions): Promise<RemoteResult<void>>
  run(req: RunRequest, signal: AbortSignal | undefined): StreamHandle<RunEvent>
  cancel(runId: string): Promise<RemoteResult<boolean>>
  runStatus(runId: string): Promise<RemoteResult<RunStatus>>
  resultPage(runId: string, resultId: string, cursor: string | null | undefined, limit: number | undefined): Promise<RemoteResult<ResultPage>>
  /** 「下一页」 (M4 round 14): one batch of `count` rows (undefined = the user's 每次取回) appended to the result on the Host; the rows come back through resultPage. */
  resultFetchMore(runId: string, resultId: string, count: number | undefined): Promise<RemoteResult<ResultAppend>>
  /** 「查看全部」: one event per batch until the source ends, the budget is hit, or `signal` aborts. */
  fetchResults(runId: string, resultId: string, signal: AbortSignal): StreamHandle<ResultFetchEvent>
  /** The client closed a result tab: the source and the rows go; the run's connection goes back when nothing is left. */
  releaseResult(runId: string, resultId: string): Promise<RemoteResult<void>>
  /** Every result of a run is gone (replaced by a new run, 清除). */
  releaseResults(runId: string): Promise<RemoteResult<void>>
  /** The streaming export (M4 round 14): the statement again off a fresh cursor, base64 chunks, unbounded by the result budget; `signal` cancels. */
  exportStream(req: ExportStreamRequest, signal: AbortSignal): StreamHandle<ExportStreamEvent>
  /** The toolbar's EXPLAIN (M3): one statement through the planner facet; ANALYZE only for plain reads. */
  explain(req: WorkbenchExplainRequest): Promise<RemoteResult<WorkbenchExplainResult>>
  /* ---------- managed transactions (M3): a lease is addressed by its SQL tab ---------- */
  /** Starts the tab's transaction on a pinned connection of `connectionId`, opened in `database` (null = its default). */
  beginTx(tabId: string, connectionId: string, database: string | null): Promise<RemoteResult<TxView>>
  commitTx(tabId: string): Promise<RemoteResult<void>>
  rollbackTx(tabId: string): Promise<RemoteResult<void>>
  /** Every transaction the owner's tabs hold (the mirror's catch-up). */
  transactions(): Promise<RemoteResult<readonly TxView[]>>
  /** `tx/*` events from the Host until `signal` aborts; every event carries the whole snapshot. */
  watch(signal: AbortSignal): StreamHandle<TxEvent>
  /** The first rows of one table for the editing grid (M3), as column → value objects. */
  readTableRows(connectionId: string, ref: TableRef, limit?: number): Promise<RemoteResult<TableRowPage>>
  /** The parameterized statements an edit set would run (D17); nothing is executed. */
  previewTableEdit(req: TableEditRequest): Promise<RemoteResult<TableEditPreview>>
  /** Runs exactly the previewed edit set (`req.previewDigest`) in one transaction. */
  applyTableEdit(req: TableEditRequest): Promise<RemoteResult<TableEditResult>>
  aiPolicy(): Promise<RemoteResult<AiPolicy>>
  updateAiPolicy(patch: Partial<AiPolicySettings>): Promise<RemoteResult<AiPolicy>>
  /** Binds a workbench conversation's primary connection, once (D15), optionally narrowed to one database; called right after the session is created. */
  bindSession(sessionId: string, connectionId: string, database?: string | null): Promise<RemoteResult<SessionBinding>>
  /** Puts a connection into the conversation's target set (D21): the primary when none, else a read-only comparison connection. */
  addSessionConnection(sessionId: string, connectionId: string, database?: string | null): Promise<RemoteResult<SessionBinding>>
  /** Drops a comparison connection of a conversation (D21); the primary stays. */
  removeSessionConnection(sessionId: string, connectionId: string): Promise<RemoteResult<void>>
  /** Narrows or widens one bound connection to a database (M3 round 1); `connectionId` null = the primary. */
  setSessionDatabase(sessionId: string, database: string | null, connectionId?: string | null): Promise<RemoteResult<SessionBinding>>
  /** The Host's conversation → connection bindings (design §12 store `ai`). */
  sessionBindings(): Promise<RemoteResult<readonly SessionBinding[]>>
  /** Diagnostics from the browser half (finding 26): one record in the Host's `diagnostics` table. */
  clientTrace(kind: string, detail: string): Promise<RemoteResult<void>>
  /** The editor strip as it was left (design §12): tabs in order and the active one; null before the first save. */
  editorLayout(): Promise<RemoteResult<EditorLayout | null>>
  /** Persists the editor strip: SQL text, each tab's database and the active tab; runtime state never lands here. */
  saveEditorLayout(layout: EditorLayout): Promise<RemoteResult<void>>
  /** The formatter options (M4 round 4); null before the first save. */
  formatOptions(): Promise<RemoteResult<FormatPreferences | null>>
  saveFormatOptions(options: FormatPreferences): Promise<RemoteResult<void>>
  /** The AI pane options (M4 round 13): the Workspace 「新对话」 creates conversations in; null before the first save. */
  aiOptions(): Promise<RemoteResult<AiPreferences | null>>
  saveAiOptions(options: AiPreferences): Promise<RemoteResult<void>>
  /** The result-set options (M4 round 14): 每次取回 and the per-result budget; null before the first save. */
  resultsOptions(): Promise<RemoteResult<ResultsPreferences | null>>
  saveResultsOptions(options: ResultsPreferences): Promise<RemoteResult<void>>
}

export interface RemoteLike {
  $mount(contribution: unknown): Promise<() => Promise<void>>
  database: DatabaseApi
}

const PACKAGE = 'dsh-data-center'

function jsonParam(name: string): object {
  return {
    name,
    wire: name,
    source: 'json',
    codec: { mode: 'strict', typeSymbol: `dsh-data-center/${name}`, create: () => ({ parse: (value: unknown) => value }) },
  }
}

function descriptor(method: string, parameters: readonly string[], stream = false): object {
  return {
    id: `dsh-data-center/database.${method}`,
    service: 'database',
    namespace: 'database',
    method,
    ...(stream ? { mode: 'stream' } : {}),
    invocation: { kind: 'direct' },
    parameters: parameters.map(jsonParam),
    ...(stream ? { cancellation: { parameter: 'signal' } } : {}),
    result: { mode: 'src-json' },
  }
}

export const databaseContribution = {
  package: PACKAGE,
  descriptors: [
    descriptor('listConnections', []),
    descriptor('saveConnection', ['input', 'password']),
    descriptor('deleteConnection', ['id']),
    descriptor('testConnection', ['input', 'password']),
    descriptor('connect', ['id']),
    descriptor('disconnect', ['id']),
    descriptor('connectionStates', []),
    descriptor('listDatabases', ['id']),
    descriptor('listTables', ['id', 'database']),
    descriptor('describeTable', ['id', 'ref']),
    descriptor('getDdl', ['id', 'ref']),
    descriptor('listDbSessions', ['id']),
    descriptor('killDbSession', ['id', 'sessionId']),
    descriptor('listProcedures', ['id', 'database']),
    descriptor('getRoutineSource', ['id', 'ref']),
    descriptor('searchObjects', ['id', 'req']),
    descriptor('listHistory', ['connectionId', 'limit', 'before']),
    descriptor('deleteHistory', ['key']),
    descriptor('clearHistory', []),
    descriptor('historyOptions', []),
    descriptor('saveHistoryOptions', ['options']),
    descriptor('run', ['req'], true),
    descriptor('cancel', ['runId']),
    descriptor('runStatus', ['runId']),
    descriptor('resultPage', ['runId', 'resultId', 'cursor', 'limit']),
    descriptor('resultFetchMore', ['runId', 'resultId', 'count']),
    descriptor('fetchResults', ['runId', 'resultId'], true),
    descriptor('releaseResult', ['runId', 'resultId']),
    descriptor('releaseResults', ['runId']),
    descriptor('exportStream', ['req'], true),
    descriptor('explain', ['req']),
    descriptor('beginTx', ['tabId', 'connectionId', 'database']),
    descriptor('commitTx', ['tabId']),
    descriptor('rollbackTx', ['tabId']),
    descriptor('transactions', []),
    descriptor('watch', [], true),
    descriptor('readTableRows', ['connectionId', 'ref', 'limit']),
    descriptor('previewTableEdit', ['req']),
    descriptor('applyTableEdit', ['req']),
    descriptor('aiPolicy', []),
    descriptor('updateAiPolicy', ['patch']),
    descriptor('bindSession', ['sessionId', 'connectionId', 'database']),
    descriptor('addSessionConnection', ['sessionId', 'connectionId', 'database']),
    descriptor('removeSessionConnection', ['sessionId', 'connectionId']),
    descriptor('setSessionDatabase', ['sessionId', 'database', 'connectionId']),
    descriptor('sessionBindings', []),
    descriptor('clientTrace', ['kind', 'detail']),
    descriptor('editorLayout', []),
    descriptor('saveEditorLayout', ['layout']),
    descriptor('formatOptions', []),
    descriptor('saveFormatOptions', ['options']),
    descriptor('aiOptions', []),
    descriptor('saveAiOptions', ['options']),
    descriptor('resultsOptions', []),
    descriptor('saveResultsOptions', ['options']),
  ],
}

/** Unwrap a RemoteResult, turning the error envelope into an ErrorInfo the stores can hold. */
export class RemoteFailure extends Error {
  readonly code: string
  readonly details: Readonly<Record<string, unknown>>
  constructor(code: string, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message)
    this.name = 'RemoteFailure'
    this.code = code
    this.details = details
  }
}

export async function unwrap<T>(call: Promise<RemoteResult<T>>): Promise<T> {
  const result = await call
  if (result.ok) return result.value as T
  throw new RemoteFailure(result.error?.code ?? 'remote/unknown', result.error?.message ?? 'Remote call failed.', result.error?.details as Readonly<Record<string, unknown>> ?? {})
}
