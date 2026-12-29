/**
 * Host-side JDBC DriverSession (design §5–§6): one session is one `Connection` inside its driver
 * group's JVM, driven through the bridge's frames. Unlike the SQLite runner (a process per
 * session) a JVM is shared, so cancel is the bridge's `cancel` frame (`Statement.cancel()` on the
 * reader thread) confirmed by a `ping` queued behind the dying statement; only an unconfirmed
 * cancel kills the JVM. Cursors, multi-result statements and transactions follow the SDK facets;
 * the product knowledge (catalog, planner, sessions, dialect depth) comes from the preset.
 */
import type {
  ContinuationFacet, ContinueRequest, Diagnostic, DialectRuntime, DriverSession, DriverSessionFacets, ExecuteRequest, IsolationLevel, ProbeResult,
  RowsChunk, StatementOutcome, TransactionBeginOptions, TransactionFacet, TransactionStatus, ValueCodec,
} from '@dsh-data-center/driver-sdk/runtime'
import { deriveFeatureStates, DriverFault, SidecarReplyError } from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ColumnMetadata, DriverManifest, FeatureState, ResultSet, SqlAuthoringProfile, TransactionDisposition } from '@dsh-data-center/driver-sdk/wire'
import type { JdbcDriverConfig } from '@dsh-data-center/driver-sdk/wire'
import type {
  CursorCloseReply, ExecuteReply, FetchReply, NextReply, OpenReply, PingReply, QueryReply, RawCell, RawColumn, RawWarning, TransactionStatusReply,
} from './protocol.ts'
import { jdbcValueCodec, columnMetadataOf, plainValueOf } from './values.ts'
import {
  cancellationError, classifyJdbcError, disconnectedError, noCursorError, protocolError, sessionClosedError, timeoutError, unsupportedTransactionOption,
} from './errors.ts'
import { authoringOf, bindJdbcSql, dialectFor, leadingKeywordOf, mysqlLexicalMode } from './dialect.ts'
import { createEditFacet, createMysqlEditFacet } from './edit.ts'
import { streamingFor, type JdbcPreset, type JdbcStreaming } from './presets.ts'
import type { JvmGroup } from './jvm.ts'
import { mayChangeSqlMode } from '@dsh-data-center/database-kit/mysql-knowledge'
import { explainOracleActualPlan, performanceViewName, probeOracleEstimatedPlan, profileOf, type OracleQuery } from '@dsh-data-center/database-kit/oracle'
import { encodedParamOf, positionalOracleBinds } from './adapters.ts'

export type JdbcExecuteRequest = ExecuteRequest
export interface JdbcContinuationFacet extends ContinuationFacet {
  fetch(request: ContinueRequest): Promise<RowsChunk>
  next(signal?: AbortSignal): Promise<ResultSet | undefined>
}

export interface JdbcSessionOptions {
  readonly group: JvmGroup
  readonly sessionId: string
  readonly config: JdbcDriverConfig
  readonly preset: JdbcPreset
  readonly manifest: DriverManifest
  readonly open: OpenReply
  readonly access: 'read-write' | 'read-only'
  /** The driver-level streaming strategy; defaults to the preset / known driver class. */
  readonly streaming?: JdbcStreaming
  readonly statementTimeoutMs: number
  readonly defaultSchema: string | undefined
  /** The live value read from `@@sql_mode`; required for a MySQL preset. */
  readonly mysqlSqlMode?: string
  readonly codec?: ValueCodec
  readonly facets?: Partial<DriverSessionFacets>
  /** Runs after the bridge closed the connection (the driver leaves its JVM group). */
  readonly release: () => Promise<void>
}

/** How long a cancel may take to be confirmed (the ping queued behind the cancelled statement) before the JVM is killed. */
export const CANCEL_GRACE_MS = 5_000

type SessionState = 'open' | 'broken' | 'closed'

const ISOLATIONS: Readonly<Record<number, IsolationLevel>> = { 1: 'read-uncommitted', 2: 'read-committed', 4: 'repeatable-read', 8: 'serializable' }

/** Statements whose rows can be consumed through a driver cursor; DML/DDL stay outside a bridge-owned transaction. */
const CURSOR_TRANSACTION_KEYWORDS = new Set(['SELECT', 'WITH', 'VALUES', 'TABLE', 'SHOW'])

function countOf(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER) : fallback
}

function positiveLimit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
}

function isTimeoutReason(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && (reason as { name?: unknown }).name === 'TimeoutError'
}

function vendorCodeOf(error: unknown): number | undefined {
  if (error instanceof SidecarReplyError) {
    const value = (error.reply as { vendorCode?: unknown }).vendorCode
    if (typeof value === 'number' && Number.isFinite(value) && value !== 0) return value
  }
  const driverCode = typeof error === 'object' && error !== null ? (error as { driverCode?: unknown }).driverCode : undefined
  if (typeof driverCode !== 'string') return undefined
  const match = /(?:^|:)(\d+)$/.exec(driverCode)
  return match === null ? undefined : Number(match[1])
}

function checkedSavepointName(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) {
    throw unsupportedTransactionOption('A JDBC savepoint name must be 1–64 letters, digits or underscores and start with a letter or underscore.', 'DC_TX_ISOLATION')
  }
  return name
}

function warningsOf(warnings: readonly RawWarning[] | undefined): Diagnostic[] {
  return (warnings ?? []).map((warning) => ({ level: warning.level, ...(warning.sqlState ? { sqlState: warning.sqlState } : {}), ...(warning.code ? { code: warning.code } : {}), message: warning.message }))
}

/** Cancellation can reject a statement before its caller attaches `await`; still report it as handled. */
function handled<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => undefined)
  return promise
}

export class JdbcSession implements DriverSession {
  readonly continuation: JdbcContinuationFacet
  readonly transaction: TransactionFacet
  readonly facets: DriverSessionFacets
  readonly dialect: DialectRuntime
  readonly #group: JvmGroup
  readonly #sessionId: string
  readonly #preset: JdbcPreset
  readonly #manifest: DriverManifest
  readonly #open: OpenReply
  readonly #access: 'read-write' | 'read-only'
  readonly #streaming: JdbcStreaming
  readonly #codec: ValueCodec
  readonly #statementTimeoutMs: number
  readonly #release: () => Promise<void>
  readonly #unsubscribeExit: () => void
  #state: SessionState = 'open'
  #invalidError: Error | undefined
  #closePromise: Promise<void> | undefined
  #activeCursor: { readonly cursorId: number; readonly stmtId: number | undefined; readonly rawColumns: readonly RawColumn[]; readonly columns: readonly ColumnMetadata[]; readonly budget: number | undefined } | undefined
  #activeStatement: { readonly stmtId: number } | undefined
  #statementDeadline: number | undefined
  #mysqlSqlMode: string | undefined
  /** The request in flight, so `cancel` can abort exactly it. */
  #inflight: { readonly controller: AbortController; readonly timedOut: () => boolean } | undefined
  #lastDisposition: TransactionDisposition | undefined
  #wasOpen = false
  #implicitCommitPending = false

  constructor(options: JdbcSessionOptions) {
    this.#group = options.group
    this.#sessionId = options.sessionId
    this.#preset = options.preset
    this.#manifest = options.manifest
    this.#open = options.open
    this.#access = options.access
    this.#streaming = options.streaming ?? streamingFor(options.preset, options.config.driverClass)
    this.#codec = options.codec ?? jdbcValueCodec
    this.#statementTimeoutMs = countOf(options.statementTimeoutMs, 0)
    this.#release = options.release
    this.#mysqlSqlMode = options.mysqlSqlMode
    if (options.preset.reuse === 'mysql' && this.#mysqlSqlMode === undefined) {
      throw protocolError('The MySQL JDBC session was created without its live sql_mode.')
    }
    if (options.preset.reuse === 'mysql') {
      const current = (): DialectRuntime => dialectFor(options.preset, this.#mysqlSqlMode)
      this.dialect = {
        quoteIdentifier: (name) => current().quoteIdentifier(name),
        qualify: (ref) => current().qualify(ref),
        placeholder: (position) => current().placeholder(position),
        paginateRead: (sql, limit, offset) => current().paginateRead!(sql, limit, offset),
        literal: (value, column) => current().literal(value, column),
      }
    } else {
      this.dialect = dialectFor(options.preset)
    }
    this.continuation = this.#createContinuation()
    this.transaction = this.#createTransaction()
    const extra = options.facets ?? {}
    const edit = options.preset.reuse === 'mysql'
      ? createMysqlEditFacet(() => this.#mysqlSqlMode ?? '', options.preset.features.editBatch === true)
      : createEditFacet(options.preset, this.dialect)
    this.facets = {
      ...extra,
      continuation: this.continuation, transaction: this.transaction,
      ...(extra.edit !== undefined ? {} : { edit }),
    }
    this.#unsubscribeExit = this.#group.onExit((error) => { this.#handleUnexpectedExit(error) })
  }

  get closed(): boolean { return this.#state !== 'open' }
  get sessionClosed(): boolean { return this.closed }
  get serverVersion(): string { return this.#open.productVersion }
  get authoring(): SqlAuthoringProfile {
    if (this.#preset.reuse === 'mysql' && this.#mysqlSqlMode === undefined) {
      throw protocolError('The MySQL JDBC session has no verified sql_mode.')
    }
    return authoringOf(this.#preset, this.#mysqlSqlMode)
  }
  get facts(): ProbeResult['facts'] {
    return {
      // Oracle JDBC's Connection.setReadOnly is only a hint (writes are still accepted); native
      // Oracle reports policy-only for the same reason. Connector/J enforces it at the server.
      readOnlyEnforcement: this.#access === 'read-only' && this.#preset.id !== 'oracle' ? 'server' : 'policy-only',
      stringEscapes: this.#preset.reuse === 'mysql' ? mysqlLexicalMode(this.#mysqlSqlMode!).stringEscape : 'standard',
      transport: 'sidecar',
      jvm: this.#group.hello.pid,
      driverClass: this.#group.hello.driverClass,
      driverVersion: this.#group.hello.driverVersion,
      productName: this.#open.productName,
    }
  }

  #handleUnexpectedExit(error: Error): void {
    this.#detachExitListener()
    if (this.#state !== 'open') return
    this.#state = 'broken'
    this.#invalidError = error
    this.#clearActiveCursor()
  }

  #detachExitListener(): void {
    this.#unsubscribeExit()
  }

  #throwIfUnusable(): void {
    if (this.#state === 'open') return
    throw this.#invalidError ?? sessionClosedError()
  }

  #clearActiveCursor(): void {
    this.#activeCursor = undefined
    this.#activeStatement = undefined
    this.#statementDeadline = undefined
  }

  /**
   * Sends one frame with the caller's signal, an optional deadline and the session's cancel
   * protocol: an abort asks the bridge to cancel the statement (`cancel` frame) and rejects the
   * caller at once; the statement is confirmed gone by `cancel()` / the next request.
   */
  async #request<T>(payload: Record<string, unknown>, signal?: AbortSignal, deadline?: number): Promise<T> {
    this.#throwIfUnusable()
    if (signal?.aborted) throw isTimeoutReason(signal.reason) ? timeoutError('The JDBC statement timed out before it started.') : cancellationError('user')
    const controller = new AbortController()
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const inflight = { controller, timedOut: () => timedOut }
    const onExternalAbort = (): void => { controller.abort(signal?.reason) }
    signal?.addEventListener('abort', onExternalAbort, { once: true })
    const fireTimeout = (): void => {
      timedOut = true
      controller.abort(new DOMException('The JDBC statement timed out.', 'TimeoutError'))
    }
    if (deadline !== undefined) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) fireTimeout()
      else timer = setTimeout(fireTimeout, Math.min(remaining, 2_147_483_647))
    }
    this.#inflight = inflight
    try {
      const reply = await this.#group.client.request({ ...payload, sessionId: this.#sessionId }, {
        signal: controller.signal,
        onAbort: (requestId) => {
          // Statement.cancel() runs on a dedicated bridge thread while the session thread is still
          // inside the statement. The id ties cancellation to exactly this operation.
          void this.#group.client.request({ kind: 'cancel', sessionId: this.#sessionId, opId: requestId }, { timeoutMs: 2_000 }).catch(() => undefined)
        },
      })
      return reply as T
    } catch (error) {
      if (error instanceof SidecarReplyError && (error.reply as { connectionClosed?: unknown }).connectionClosed === true && this.#state === 'open') {
        // The statement error itself keeps its classification (cancelled / constraint / …), but the
        // driver has told us the connection did not survive it: never send another statement on it.
        this.#state = 'broken'
        this.#invalidError = disconnectedError('The JDBC connection was closed by its driver after the statement failed; reconnect to continue.', 'DC_JDBC_CONNECTION_CLOSED')
        this.#clearActiveCursor()
      }
      if (controller.signal.aborted) throw timedOut ? timeoutError('The JDBC statement timed out.') : cancellationError(isTimeoutReason(signal?.reason) ? 'timeout' : 'user')
      throw error
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onExternalAbort)
      if (this.#inflight === inflight) this.#inflight = undefined
    }
  }

  /**
   * Waits for the bridge to be idle for this session: the ping queues behind whatever still runs.
   * `dead` means the ping was answered and the connection is no longer valid (Oracle's driver
   * closes it on Statement.cancel), `timeout` means the bridge never answered in time.
   */
  async #awaitIdle(timeoutMs: number): Promise<'idle' | 'dead' | 'timeout'> {
    try {
      const reply = await this.#group.client.request({ kind: 'ping', sessionId: this.#sessionId, timeoutMs: Math.max(1, timeoutMs) }, { timeoutMs: timeoutMs + 1_000 }) as unknown as PingReply
      return reply.valid === true ? 'idle' : 'dead'
    } catch (error) {
      return error instanceof SidecarReplyError ? 'dead' : 'timeout'
    }
  }

  #decodeRows(rawRows: readonly (readonly unknown[])[], rawColumns: readonly RawColumn[], columns: readonly ColumnMetadata[]): CellValue[][] {
    return rawRows.map((row) => columns.map((column, index) => this.#codec.decode(row[index], { nativeType: rawColumns[index]?.nativeType ?? column.nativeType, logicalType: column.logicalType })))
  }

  execute(request: JdbcExecuteRequest): Promise<StatementOutcome> {
    return handled(this.#execute(request))
  }

  async #execute(request: JdbcExecuteRequest): Promise<StatementOutcome> {
    this.#throwIfUnusable()
    if (typeof request.sql !== 'string') throw protocolError('ExecuteRequest.sql must be a string.')
    if (this.#activeCursor !== undefined || this.#activeStatement !== undefined) await this.continuation.close()
    this.#throwIfUnusable()

    const params = (request.params ?? []).map((cell) => this.#codec.encode(cell))
    const maxRows = countOf(request.maxRows, 0)
    const fetchSize = countOf(request.fetchSize, maxRows)
    const maxBytes = positiveLimit(request.maxBytes)
    const timeoutMs = positiveLimit(request.timeoutMs) ?? (this.#statementTimeoutMs > 0 ? this.#statementTimeoutMs : undefined)
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs
    this.#statementDeadline = deadline
    const paramModes = request.paramModes
    const bound = bindJdbcSql(request.sql, params, this.#preset)
    const boundModes = paramModes === undefined
      ? undefined
      : this.#preset.placeholders === '$n' && paramModes.length === params.length
        ? bound.order.map((source) => paramModes[source] ?? 'in')
        : paramModes
    const call = /^\s*CALL\b/i.test(request.sql) || (paramModes !== undefined && paramModes.some((mode) => mode !== 'in'))
    // pgjdbc only fetches by fetchSize when autoCommit is off. The bridge opens this short-lived
    // transaction around a continuable read cursor and restores autocommit when the cursor ends.
    const cursorTransaction = this.#streaming === 'postgres-tx-cursor'
      && request.continuable === true && !call && CURSOR_TRANSACTION_KEYWORDS.has(leadingKeywordOf(request.sql))
    let reply: ExecuteReply
    try {
      reply = await this.#request<ExecuteReply>({
        kind: 'execute', sql: bound.sql, params: bound.params, ...(boundModes === undefined ? {} : { paramModes: boundModes }), call,
        ...(timeoutMs === undefined ? {} : { timeoutMs }), maxRows, fetchSize, continuable: request.continuable === true,
        ...(cursorTransaction ? { cursorTransaction: true } : {}),
        ...(positiveLimit(request.maxCellBytes) === undefined ? {} : { maxCellBytes: positiveLimit(request.maxCellBytes) }),
        ...(maxBytes === undefined ? {} : { maxBytes }),
      }, request.signal, deadline)
    } catch (error) {
      this.#statementDeadline = undefined
      throw error
    }
    if (this.#preset.reuse === 'mysql' && mayChangeSqlMode(request.sql)) {
      await this.#refreshMysqlSqlMode(request.signal, deadline)
    }
    this.#trackTransactionStatement(request.sql)
    const commandTag = leadingKeywordOf(request.sql) || (reply.result?.kind === 'rows' ? 'SELECT' : 'SQL')
    const warnings = warningsOf(reply.warnings)
    const results: ResultSet[] = []
    if (reply.result?.kind === 'rows') {
      const columns = reply.result.columns.map((column, index) => columnMetadataOf(column, index))
      results.push({ kind: 'rows', columns, rows: this.#decodeRows(reply.result.rows, reply.result.columns, columns), hasMore: reply.hasMore === true, commandTag, warnings })
      if (reply.cursorId !== undefined) {
        this.#activeCursor = { cursorId: reply.cursorId, stmtId: reply.stmtId, rawColumns: reply.result.columns, columns, budget: maxBytes }
      } else if (reply.stmtId !== undefined) {
        this.#activeStatement = { stmtId: reply.stmtId }
      } else {
        this.#clearActiveCursor()
      }
    } else {
      const affectedRows = reply.result?.kind === 'status' ? countOf(reply.result.affectedRows, 0) : 0
      results.push({ kind: 'status', commandTag, affectedRows, warnings })
      if (reply.stmtId !== undefined) this.#activeStatement = { stmtId: reply.stmtId }
      else this.#clearActiveCursor()
    }
    const outParams = this.#outParamsOf(reply.outParams)
    return { results, ...(outParams === undefined ? {} : { outParams }) }
  }

  #outParamsOf(raw: Readonly<Record<string, RawCell>> | undefined): Record<string, CellValue> | undefined {
    if (raw === undefined) return undefined
    const out: Record<string, CellValue> = {}
    for (const [key, value] of Object.entries(raw)) {
      out[`p${key}`] = this.#codec.decode(value, { nativeType: '', logicalType: 'unknown' })
    }
    return Object.keys(out).length === 0 ? undefined : out
  }

  /** Implicit commits (MySQL / Oracle DDL) end a managed transaction without the facet hearing of it. */
  #trackTransactionStatement(sql: string): void {
    const keyword = leadingKeywordOf(sql)
    if (this.#preset.transaction.implicitCommit && authoringOf(this.#preset).implicitCommitKeywords.includes(keyword)) this.#implicitCommitPending = true
    if (keyword === 'BEGIN' || keyword === 'START' || keyword === 'COMMIT' || keyword === 'ROLLBACK') this.#lastDisposition = undefined
  }

  /**
   * Re-read MySQL's live lexical mode after a statement that can change it. Retaining the old
   * profile would let the Host split or classify later SQL with rules the server no longer uses,
   * so an unreadable value destroys this session instead of degrading to a guess.
   */
  async #refreshMysqlSqlMode(signal?: AbortSignal, deadline?: number): Promise<void> {
    try {
      const reply = await this.#request<QueryReply>({
        kind: 'query', sql: 'SELECT @@sql_mode AS sql_mode', params: [], maxRows: 1,
      }, signal, deadline)
      const value = reply.rows[0]?.[0]
      if (typeof value !== 'string') throw new Error('@@sql_mode did not return text')
      this.#mysqlSqlMode = value
    } catch {
      const failure = new DriverFault('protocol', 'The MySQL JDBC session sql_mode could not be refreshed; reconnect before continuing.', {
        driverCode: 'DC_MYSQL_SQL_MODE_UNKNOWN', retryable: false,
      })
      this.#state = 'broken'
      this.#invalidError = failure
      this.#clearActiveCursor()
      throw failure
    }
  }

  #createContinuation(): JdbcContinuationFacet {
    const fetchChunk = async (request: ContinueRequest): Promise<RowsChunk> => {
      this.#throwIfUnusable()
      const cursor = this.#activeCursor
      if (cursor === undefined) throw noCursorError()
      const maxRows = countOf(request.maxRows, 0)
      const maxBytes = positiveLimit(request.maxBytes) ?? cursor.budget
      let deadline = this.#statementDeadline
      const extra = positiveLimit(request.timeoutMs)
      if (extra !== undefined) {
        const tightened = Date.now() + extra
        deadline = deadline === undefined ? tightened : Math.min(deadline, tightened)
        this.#statementDeadline = deadline
      }
      const reply = await this.#request<FetchReply>({
        kind: 'fetch', cursorId: cursor.cursorId, maxRows,
        ...(positiveLimit(request.maxCellBytes) === undefined ? {} : { maxCellBytes: positiveLimit(request.maxCellBytes) }),
        ...(maxBytes === undefined ? {} : { maxBytes }),
      }, request.signal, deadline)
      const hasMore = reply.hasMore === true
      if (!hasMore) {
        if (cursor.stmtId === undefined) this.#clearActiveCursor()
        else { this.#activeCursor = undefined; this.#activeStatement = { stmtId: cursor.stmtId } }
      }
      return { rows: this.#decodeRows(reply.rows, cursor.rawColumns, cursor.columns), hasMore, warnings: warningsOf(reply.warnings) }
    }
    const nextResult = async (signal?: AbortSignal): Promise<ResultSet | undefined> => {
      this.#throwIfUnusable()
      if (this.#activeCursor !== undefined) await this.#request<CursorCloseReply>({ kind: 'cursorClose', cursorId: this.#activeCursor.cursorId, cancelFirst: this.#streaming === 'mysql-cursor' }, signal)
      this.#activeCursor = undefined
      const statement = this.#activeStatement
      if (statement === undefined) { this.#clearActiveCursor(); return undefined }
      const reply = await this.#request<NextReply>({ kind: 'next', stmtId: statement.stmtId }, signal, this.#statementDeadline)
      if (reply.result === null) { this.#clearActiveCursor(); return undefined }
      this.#activeStatement = reply.stmtId === undefined ? undefined : { stmtId: reply.stmtId }
      const warnings = warningsOf(reply.warnings)
      if (reply.result.kind === 'rows') {
        const columns = reply.result.columns.map((column, index) => columnMetadataOf(column, index))
        if (reply.cursorId !== undefined) this.#activeCursor = { cursorId: reply.cursorId, stmtId: reply.stmtId, rawColumns: reply.result.columns, columns, budget: undefined }
        return { kind: 'rows', columns, rows: this.#decodeRows(reply.result.rows, reply.result.columns, columns), hasMore: reply.hasMore === true, commandTag: 'NEXT', warnings }
      }
      return { kind: 'status', commandTag: 'NEXT', affectedRows: countOf(reply.result.affectedRows, 0), warnings }
    }
    return {
      fetch: (request: ContinueRequest): Promise<RowsChunk> => handled(fetchChunk(request)),
      next: (signal?: AbortSignal) => handled(nextResult(signal)),
      close: async (): Promise<void> => {
        const cursor = this.#activeCursor
        const statement = this.#activeStatement
        this.#clearActiveCursor()
        if (this.#state !== 'open') return
        try {
          if (cursor !== undefined) await this.#request<CursorCloseReply>({ kind: 'cursorClose', cursorId: cursor.cursorId, cancelFirst: this.#streaming === 'mysql-cursor' })
          if (statement !== undefined) await this.#request({ kind: 'statementClose', stmtId: statement.stmtId })
        } catch { /* closing is idempotent and never revives a dead session */ }
      },
    }
  }

  #createTransaction(): TransactionFacet {
    const run = async (action: 'begin' | 'commit' | 'rollback' | 'savepoint' | 'rollbackTo' | 'release', signal: AbortSignal, options?: { readonly isolation?: IsolationLevel; readonly readOnly?: boolean; readonly name?: string }): Promise<TransactionStatusReply> =>
      this.#request<TransactionStatusReply>({ kind: 'transaction', action, ...(options?.isolation === undefined ? {} : { isolation: options.isolation }), ...(options?.readOnly === undefined ? {} : { readOnly: options.readOnly }), ...(options?.name === undefined ? {} : { name: options.name }) }, signal)
    return {
      begin: async (signal: AbortSignal, options?: TransactionBeginOptions): Promise<void> => {
        if (options?.isolation !== undefined && !this.#preset.transaction.isolations.includes(options.isolation)) {
          throw unsupportedTransactionOption(`${this.#preset.label} JDBC connections do not offer isolation level ${options.isolation}.`, 'DC_TX_ISOLATION')
        }
        if (options?.readOnly === true && !this.#preset.transaction.readOnlyBegin) {
          throw unsupportedTransactionOption(`${this.#preset.label} has no read-only transactions through JDBC.`, 'DC_TX_READ_ONLY')
        }
        if (this.#activeCursor !== undefined || this.#activeStatement !== undefined) await this.continuation.close()
        const reply = await run('begin', signal, { ...(options?.isolation === undefined ? {} : { isolation: options.isolation }), ...(options?.readOnly === undefined ? {} : { readOnly: options.readOnly }) })
        if (reply.autoCommit) throw protocolError('The bridge did not open a transaction.')
        this.#lastDisposition = undefined
        this.#wasOpen = true
        this.#implicitCommitPending = false
      },
      commit: async (signal: AbortSignal): Promise<{ readonly commandTag: 'COMMIT' | 'ROLLBACK' }> => {
        const reply = await run('commit', signal)
        if (!reply.autoCommit) throw protocolError('The bridge still reports an open transaction after COMMIT.')
        this.#lastDisposition = reply.outcome === 'rollback' ? 'rolled-back' : 'committed'
        this.#wasOpen = false
        this.#implicitCommitPending = false
        return { commandTag: reply.outcome === 'rollback' ? 'ROLLBACK' : 'COMMIT' }
      },
      rollback: async (signal: AbortSignal): Promise<void> => {
        const reply = await run('rollback', signal)
        if (!reply.autoCommit) throw protocolError('The bridge still reports an open transaction after ROLLBACK.')
        this.#lastDisposition = 'rolled-back'
        this.#wasOpen = false
        this.#implicitCommitPending = false
      },
      status: async (): Promise<TransactionStatus> => {
        this.#throwIfUnusable()
        const reply = await this.#request<TransactionStatusReply>({ kind: 'status' })
        if (!reply.autoCommit) {
          this.#wasOpen = true
          return { state: 'open', aborted: reply.aborted === true, isolation: ISOLATIONS[reply.isolation], readOnly: reply.readOnly === true }
        }
        const disposition = this.#lastDisposition
        this.#lastDisposition = undefined
        if (disposition !== undefined) { this.#wasOpen = false; return { state: 'ended', disposition } }
        if (this.#implicitCommitPending) { this.#implicitCommitPending = false; this.#wasOpen = false; return { state: 'ended', disposition: 'implicit-commit' } }
        if (this.#wasOpen) { this.#wasOpen = false; return { state: 'ended', disposition: 'unknown', reason: 'The transaction was ended by a statement run outside the transaction facet.' } }
        return { state: 'none' }
      },
      ...(this.#preset.transaction.savepoints ? {
        savepoint: async (name: string, signal: AbortSignal): Promise<void> => { await run('savepoint', signal, { name: checkedSavepointName(name) }) },
        rollbackTo: async (name: string, signal: AbortSignal): Promise<void> => { await run('rollbackTo', signal, { name: checkedSavepointName(name) }) },
      } : {}),
    }
  }

  async probe(signal: AbortSignal = new AbortController().signal): Promise<ProbeResult> {
    this.#throwIfUnusable()
    const product = this.#manifest.products[0]
    const features = product === undefined ? {} : deriveFeatureStates(product)
    // MySQL and both OceanBase modes share the MySQL protocol, but capability belongs to the
    // server: older MySQL / OceanBase releases reject EXPLAIN ANALYZE, and
    // information_schema.ROUTINES may be missing. Probe the same paths as native MySQL instead of
    // advertising them unconditionally just because the preset reuses MySQL knowledge.
    if (this.#preset.reuse === 'mysql') await this.#probeMysql(features, signal)
    if (this.#preset.reuse === 'oracle') await this.#probeOracle(features, signal)
    return { serverVersion: this.#open.productVersion || this.#open.driverVersion, facts: this.facts, features }
  }

  /** Probes the MySQL-family features that vary by server (plans and routines). */
  async #probeMysql(features: Record<string, FeatureState>, signal: AbortSignal): Promise<void> {
    const query = async (sql: string): Promise<void> => {
      await this.#request<QueryReply>({ kind: 'query', sql, params: [] }, signal)
    }
    if (features['planner.estimated']?.state === 'supported') {
      try {
        await query('EXPLAIN FORMAT=JSON SELECT 1')
      } catch (firstError) {
        if (this.#state !== 'open' || signal.aborted) throw firstError
        const firstKind = classifyJdbcError(firstError, this.#preset.id).kind
        if (firstKind === 'disconnect' || firstKind === 'cancelled' || firstKind === 'protocol') throw firstError
        try {
          await query('EXPLAIN SELECT 1')
        } catch (error) {
          if (this.#state !== 'open' || signal.aborted) throw error
          features['planner.estimated'] = this.#mysqlProbeFailure(error, 'EXPLAIN is not usable on this server')
        }
      }
    }
    if (features['planner.analyze']?.state === 'supported') {
      try {
        await query('EXPLAIN ANALYZE SELECT 1')
      } catch (error) {
        if (this.#state !== 'open' || signal.aborted) throw error
        features['planner.analyze'] = this.#mysqlProbeFailure(error, 'EXPLAIN ANALYZE is not supported by this server')
      }
    }
    if (features['catalog.routines']?.state === 'supported') {
      try {
        await query('SELECT ROUTINE_NAME FROM information_schema.ROUTINES LIMIT 1')
      } catch (error) {
        if (this.#state !== 'open' || signal.aborted) throw error
        features['catalog.routines'] = this.#mysqlProbeFailure(error, 'information_schema.ROUTINES is not usable on this server')
      }
    }
  }

  #mysqlProbeFailure(error: unknown, fallback: string): FeatureState {
    const classified = classifyJdbcError(error, this.#preset.id)
    if (classified.kind === 'disconnect' || classified.kind === 'cancelled' || classified.kind === 'protocol') throw error
    const privilege = classified.kind === 'permission' || classified.kind === 'auth'
    const unsupported = classified.kind === 'syntax' || classified.kind === 'unsupported' || classified.kind === 'not-found'
    const reason = privilege ? 'privilege' : unsupported ? 'unsupported' : 'probe-failed'
    return { state: 'unavailable', reason, message: `${fallback}: ${classified.message}` }
  }

  /** Probes the Oracle dictionary / plan path instead of advertising privileges the tenant lacks. */
  async #probeOracle(features: Record<string, FeatureState>, signal: AbortSignal): Promise<void> {
    const query = this.#oracleProbeQuery()
    const profile = profileOf(this.#preset.id)
    if (features['planner.estimated']?.state === 'supported') {
      try {
        await probeOracleEstimatedPlan(profile, query, signal)
      } catch (error) {
        const direct = profile?.estimatedPlan === 'explain'
        features['planner.estimated'] = this.#oracleProbeFailure(
          error, signal,
          direct ? 'EXPLAIN is not usable for estimated plans' : 'PLAN_TABLE is not usable for EXPLAIN PLAN',
          'Estimated plans are not usable on this server',
        )
      }
    }
    if (features['planner.analyze']?.state === 'supported') {
      try {
        await explainOracleActualPlan(query, 'SELECT 1 AS ok FROM dual', signal, profile)
      } catch (error) {
        features['planner.analyze'] = this.#oracleProbeFailure(
          error, signal,
          profile?.actualPlan === 'oceanbase-last-plan'
            ? 'Actual plans need DBMS_XPLAN.DISPLAY_CURSOR'
            : 'Actual plans need readable V$ views for DBMS_XPLAN.DISPLAY_CURSOR',
          'Actual plans are not usable on this server',
        )
      }
    }
    if (features['session.list']?.state === 'supported' || features['session.kill']?.state === 'supported') {
      try {
        await query(`SELECT 1 AS ok FROM ${performanceViewName(profile, 'v$session')} WHERE ROWNUM = 1`, [], signal, 1)
      } catch (error) {
        const unavailable = this.#oracleProbeFailure(error, signal, 'V$SESSION is not readable', 'V$SESSION is not usable on this server')
        features['session.list'] = unavailable
        features['session.kill'] = unavailable
      }
    }
  }

  #oracleProbeFailure(error: unknown, signal: AbortSignal, privilegePrefix: string, failedPrefix: string): FeatureState {
    if (signal.aborted) throw error
    const classified = classifyJdbcError(error, this.#preset.id)
    if (classified.kind === 'disconnect' || classified.kind === 'cancelled' || classified.kind === 'protocol') throw error
    const vendor = vendorCodeOf(error)
    const privilege = classified.kind === 'permission' || vendor === 942 || vendor === 1031 || vendor === 1039
    return {
      state: 'unavailable',
      reason: privilege ? 'privilege' : 'probe-failed',
      message: `${privilege ? privilegePrefix : failedPrefix}: ${classified.message}`,
    }
  }

  /** The native Oracle planner's query contract over the bridge's typed one-shot query frames. */
  #oracleProbeQuery(): OracleQuery {
    const positional = this.#preset.id === 'oceanbase-oracle'
    return async (sql, binds = [], signal, maxRows) => {
      const converted = positional ? positionalOracleBinds(sql, binds) : { sql, binds }
      const reply = await this.#request<QueryReply>({
        kind: 'query',
        sql: converted.sql,
        params: converted.binds.map(encodedParamOf),
        ...(maxRows !== undefined && maxRows > 0 ? { maxRows: Math.max(1, Math.floor(maxRows)) } : {}),
      }, signal)
      return reply.rows.map((row) => Object.fromEntries(
        reply.columns.map((column, index) => [column, plainValueOf(row[index] ?? null)]),
      ))
    }
  }

  async ping(): Promise<void> {
    this.#throwIfUnusable()
    const reply = await this.#group.client.request({ kind: 'ping', sessionId: this.#sessionId, timeoutMs: 5 }, { timeoutMs: 8_000 }) as unknown as PingReply
    if (reply.valid !== true) throw disconnectedError('The JDBC connection is no longer valid.', 'DC_JDBC_INVALID')
  }

  /**
   * Cancels the statement in flight: its request is aborted (the bridge cancels the statement on
   * its reader thread), then a ping queued behind the statement confirms it ended; when it does not
   * answer within the grace period the JVM is killed and every session on the group disconnects.
   */
  async cancel(reason: 'user' | 'timeout' | 'target-invalidated' | 'shutdown' | 'client-disconnected'): Promise<void> {
    if (this.#state !== 'open') return
    const inflight = this.#inflight
    if (inflight === undefined) return
    inflight.controller.abort(reason === 'timeout' ? new DOMException('The JDBC statement timed out.', 'TimeoutError') : new DOMException(`The JDBC statement was cancelled (${reason}).`, 'AbortError'))
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    const settled = await this.#awaitIdle(CANCEL_GRACE_MS)
    this.#clearActiveCursor()
    if (settled === 'idle') return
    if (settled === 'dead') {
      // Oracle's JDBC driver closes the connection on Statement.cancel(): the statement did stop,
      // and the honest result for the session is a disconnect (never a fake cancel-confirmed).
      this.#state = 'broken'
      this.#invalidError = disconnectedError('The JDBC connection was closed by its driver while cancelling the statement; reconnect to continue.', 'DC_JDBC_CANCEL_CLOSED_CONNECTION')
      return
    }
    const failure = disconnectedError(`The JDBC statement did not stop after cancel (${reason}); its JVM was killed.`, 'DC_JDBC_CANCEL_UNCONFIRMED')
    this.#state = 'broken'
    this.#invalidError = failure
    await this.#group.kill(failure).catch(() => undefined)
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closePromise = (async () => {
      const prior = this.#state
      const cursor = this.#activeCursor
      const statement = this.#activeStatement
      this.#clearActiveCursor()
      this.#state = 'closed'
      this.#invalidError ??= sessionClosedError()
      try {
        if (prior !== 'closed') {
          try {
            if (cursor !== undefined) await this.#group.client.request({ kind: 'cursorClose', sessionId: this.#sessionId, cursorId: cursor.cursorId, cancelFirst: this.#streaming === 'mysql-cursor' }, { timeoutMs: 2_000 })
            if (statement !== undefined) await this.#group.client.request({ kind: 'statementClose', sessionId: this.#sessionId, stmtId: statement.stmtId }, { timeoutMs: 2_000 })
          } catch { /* closing is idempotent */ }
          await this.#group.client.request({ kind: 'close', sessionId: this.#sessionId }, { timeoutMs: 5_000 }).catch(() => undefined)
        }
      } finally {
        this.#detachExitListener()
        await this.#release().catch(() => undefined)
      }
    })()
    return this.#closePromise
  }
}

/** The runtime's `classifyError`: bridge replies by class / SQLSTATE / vendor code, transport failures as disconnects. */
export { classifyJdbcError }
