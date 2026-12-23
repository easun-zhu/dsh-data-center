/** The single-connection PostgreSQL session: execute, offset continuation, cancel, transactions, probe. */
import type {
  CatalogFacet, ContinuationFacet, ContinueRequest, DriverSession, DriverSessionFacets, EditFacet, ExecuteRequest, PlannerFacet, ProbeResult,
  RowsChunk, SessionAdminFacet, StatementOutcome, TransactionFacet,
} from '@dsh-data-center/driver-sdk/runtime'
import { deriveFeatureStates, isDriverError, raceAbort, sameStatement, transactionEffect } from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ColumnMetadata, EffectiveCapabilities, FeatureState } from '@dsh-data-center/driver-sdk/wire'
import { leadingStatement } from '@dsh-data-center/driver-sdk/runtime'
import { closeClientQuietly, destroyClientStream } from './async-util.ts'
import { firstKeyword, isWrappableRead, paginateRead, postgresDialect } from './dialect.ts'
import { postgresProduct, MIN_SERVER_VERSION } from './manifest.ts'
import { createSessionAdminFacet } from './admin.ts'
import { createCatalogFacet } from './catalog.ts'
import { CANCEL_TIMEOUT_MS, type PostgresClientLike, type PostgresQueryResult, type QueryRunner } from './client.ts'
import { columnsFromFields, decodeCell, encodeCell, postgresQueryTypes } from './codec.ts'
import { postgresEditFacet } from './edit.ts'
import { cancelledError, classifyError, makeDriverError } from './errors.ts'
import { createPlannerFacet } from './planner.ts'

export interface PostgresSessionOptions {
  readonly client: PostgresClientLike
  readonly pid: number
  readonly access: 'read-only' | 'read-write'
  readonly defaultNamespace?: readonly string[]
  readonly createCancelClient: () => PostgresClientLike
  readonly cancelTimeoutMs?: number
}

interface PaginationState {
  readonly sql: string
  readonly limit: number
  offset: number
  readonly columns: readonly ColumnMetadata[]
  readonly fieldNames: readonly string[]
  readonly fieldOids: readonly number[]
}

function nonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.min(Math.trunc(value), Number.MAX_SAFE_INTEGER - 1)
}

function textOf(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  return String(value)
}

/** Fallback transaction flag when the pg client has no getTransactionStatus(): PostgreSQL has no implicit-commit DDL. */
const TRANSACTION_RULES = {
  keyword: firstKeyword,
  statement: (sql: string): string => leadingStatement(sql, { lineComments: postgresProduct.authoring.lineComments, blockComments: postgresProduct.authoring.blockComments }, { skipParentheses: true }),
  implicitCommit: (): boolean => false,
}

const PROBE_SQL = 'SELECT current_setting(\'server_version\') AS server_version, '
  + 'current_setting(\'server_version_num\') AS server_version_num, version() AS version_text, '
  + 'current_setting(\'standard_conforming_strings\') AS standard_conforming_strings, '
  + 'current_setting(\'transaction_read_only\') AS transaction_read_only, '
  + 'current_setting(\'default_transaction_read_only\') AS default_transaction_read_only, '
  + 'current_database() AS current_database, current_schema() AS current_schema, pg_is_in_recovery() AS in_recovery'

export class PostgresSession implements DriverSession {
  readonly continuation: ContinuationFacet
  readonly transaction: TransactionFacet
  readonly catalog: CatalogFacet
  readonly planner: PlannerFacet
  readonly sessions: SessionAdminFacet
  readonly edit: EditFacet
  readonly facets: DriverSessionFacets
  readonly #client: PostgresClientLike
  readonly #pid: number
  readonly #access: 'read-only' | 'read-write'
  readonly #defaultNamespace: readonly string[]
  readonly #createCancelClient: () => PostgresClientLike
  readonly #cancelTimeoutMs: number
  #closed = false
  #closePromise: Promise<void> | undefined
  #invalidated = false
  #invalidReason: string | undefined
  #fatalError: unknown
  #inTransaction = false
  #lastPaginated: PaginationState | undefined
  #fetching = false
  #cancelInFlight: Promise<void> | undefined
  /** Statements in flight on the backend, oldest first; the head is what the backend is executing. */
  readonly #active: string[] = []

  constructor(options: PostgresSessionOptions) {
    this.#client = options.client
    this.#pid = options.pid
    this.#access = options.access
    this.#defaultNamespace = options.defaultNamespace === undefined ? [] : [...options.defaultNamespace]
    this.#createCancelClient = options.createCancelClient
    this.#cancelTimeoutMs = options.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS
    this.continuation = {
      fetch: (request) => this.#fetchContinuation(request),
      close: async () => { this.#lastPaginated = undefined },
    }
    this.transaction = {
      begin: async (signal) => {
        await this.#rawQuery('BEGIN', [], signal)
        this.#inTransaction = true
      },
      commit: async (signal) => {
        try {
          await this.#rawQuery('COMMIT', [], signal)
          this.#inTransaction = false
        } catch (error) {
          this.#refreshTransaction()
          throw error
        }
      },
      rollback: async (signal) => {
        try {
          await this.#rawQuery('ROLLBACK', [], signal)
          this.#inTransaction = false
        } catch (error) {
          this.#refreshTransaction()
          throw error
        }
      },
      inTransaction: async () => this.#readInTransaction(),
    }
    const runner: QueryRunner = { query: (sql, values = [], signal) => this.#rawQuery(sql, values, signal) }
    this.catalog = createCatalogFacet(runner, postgresDialect, { defaultNamespace: this.#defaultNamespace })
    this.planner = createPlannerFacet(runner)
    this.sessions = createSessionAdminFacet(runner, this.#pid)
    this.edit = postgresEditFacet
    this.facets = {
      continuation: this.continuation, transaction: this.transaction, catalog: this.catalog,
      planner: this.planner, sessions: this.sessions, edit: this.edit,
    }
    this.#client.on('error', (error: unknown) => { this.#fatalError = error })
  }

  #assertUsable(): void {
    if (this.#closed) throw makeDriverError('protocol', 'The PostgreSQL session is closed.', { driverCode: 'DC_SESSION_CLOSED', retryable: false })
    if (this.#invalidated) {
      throw makeDriverError('protocol', this.#invalidReason ?? 'The PostgreSQL session is no longer usable.', { driverCode: 'DC_SESSION_INVALIDATED', retryable: false })
    }
    if (this.#fatalError !== undefined) throw classifyError(this.#fatalError)
  }

  #readInTransaction(): boolean {
    const status = this.#client.getTransactionStatus?.()
    if (status === 'I') return false
    if (status === 'T' || status === 'E') return true
    return this.#inTransaction
  }

  #refreshTransaction(): void {
    const status = this.#client.getTransactionStatus?.()
    if (status === 'I' || status === 'T' || status === 'E') this.#inTransaction = status !== 'I'
  }

  #settleTransaction(sql: string, succeeded: boolean): void {
    const status = this.#client.getTransactionStatus?.()
    if (status === 'I' || status === 'T' || status === 'E') { this.#inTransaction = status !== 'I'; return }
    if (!succeeded) return
    const effect = transactionEffect(sql, TRANSACTION_RULES)
    if (effect === 'begin') this.#inTransaction = true
    else if (effect === 'end') this.#inTransaction = false
  }

  #decodeRows(rows: readonly unknown[][], columns: readonly ColumnMetadata[]): CellValue[][] {
    return rows.map((row) => columns.map((column, index) => decodeCell(row[index], column)))
  }

  async #rawQuery(text: string, values: readonly unknown[] = [], signal?: AbortSignal): Promise<PostgresQueryResult> {
    this.#assertUsable()
    if (signal?.aborted) throw cancelledError()
    this.#active.push(text)
    const release = (): void => { const index = this.#active.indexOf(text); if (index >= 0) this.#active.splice(index, 1) }
    const promise = this.#client.query({ text, values: [...values], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes })
    let result: PostgresQueryResult
    try {
      result = await raceAbort(promise, signal, {
        onAbort: () => { void this.cancel('user').catch(() => undefined) },
        abortedError: () => cancelledError(),
      })
      this.#settleTransaction(text, true)
      return result
    } catch (error) {
      this.#settleTransaction(text, false)
      throw error
    } finally {
      release()
    }
  }

  async execute(request: ExecuteRequest): Promise<StatementOutcome> {
    this.#assertUsable()
    this.#lastPaginated = undefined
    if (request.signal.aborted) throw cancelledError()
    const maxRows = nonNegativeInt(request.maxRows)
    const offset = nonNegativeInt(request.offset)
    const params = request.params ?? []
    if (params.length === 0 && isWrappableRead(request.sql)) {
      const result = await this.#rawQuery(paginateRead(request.sql, maxRows, offset), [], request.signal)
      const columns = columnsFromFields(result.fields)
      const all = this.#decodeRows(result.rows, columns)
      const hasMore = all.length > maxRows
      const rows = hasMore ? all.slice(0, maxRows) : all
      const continuation = hasMore && request.continuable
      if (continuation) {
        this.#lastPaginated = {
          sql: request.sql, limit: maxRows, offset: offset + rows.length, columns,
          fieldNames: result.fields.map((field) => field.name), fieldOids: result.fields.map((field) => field.dataTypeID),
        }
      }
      return { columns, rows, hasMore, continuation }
    }
    const values = params.map((cell) => encodeCell(cell))
    const result = await this.#rawQuery(request.sql, values, request.signal)
    const columns = columnsFromFields(result.fields)
    const rows = this.#decodeRows(result.rows, columns)
    if (columns.length === 0) {
      return { columns: [], rows: [], affectedRows: result.rowCount ?? 0, hasMore: false, continuation: false }
    }
    const command = String(result.command ?? '').toUpperCase()
    const dml = command === 'INSERT' || command === 'UPDATE' || command === 'DELETE' || command === 'MERGE'
    return {
      columns, rows, hasMore: false, continuation: false,
      ...(dml && result.rowCount !== null ? { affectedRows: result.rowCount } : {}),
    }
  }

  async #fetchContinuation(request: ContinueRequest): Promise<RowsChunk> {
    const state = this.#lastPaginated
    if (state === undefined) return { rows: [], hasMore: false }
    this.#assertUsable()
    if (request.signal.aborted) throw cancelledError()
    if (this.#fetching) {
      throw makeDriverError('protocol', 'A continuation fetch is already in progress.', { driverCode: 'DC_CONTINUATION_BUSY', retryable: false })
    }
    this.#fetching = true
    try {
      const requested = nonNegativeInt(request.maxRows)
      const limit = requested > 0 ? requested : state.limit
      if (limit <= 0) return { rows: [], hasMore: true }
      const result = await this.#rawQuery(paginateRead(state.sql, limit, state.offset), [], request.signal)
      const aligned = result.fields.length === state.columns.length
        && result.fields.every((field, index) => field.name === state.fieldNames[index] && field.dataTypeID === state.fieldOids[index])
      if (!aligned) {
        if (this.#lastPaginated === state) this.#lastPaginated = undefined
        throw makeDriverError('protocol', 'The continuation query returned different columns; the result cannot be continued.', { driverCode: 'DC_CONTINUATION_COLUMNS', retryable: false })
      }
      const all = this.#decodeRows(result.rows, state.columns)
      const hasMore = all.length > limit
      const rows = hasMore ? all.slice(0, limit) : all
      if (this.#lastPaginated === state) {
        if (hasMore) state.offset += rows.length
        else this.#lastPaginated = undefined
      }
      return { rows, hasMore }
    } finally {
      this.#fetching = false
    }
  }

  /**
   * Cancelling dials a *second* client, which takes time; the statement this cancel is about may have
   * completed meanwhile and the backend may be executing the next one. `pg_cancel_backend(pid)` knows
   * nothing about statements, so the killer first reads `pg_stat_activity.query` for our own pid and
   * compares it with the statement snapshot this cancel was taken for. Only a match is cancelled; a
   * different or idle backend means the target already finished and nothing is cancelled.
   */
  async #doCancel(target: string): Promise<void> {
    if (this.#closed) return
    let killer: PostgresClientLike | undefined
    try {
      killer = this.#createCancelClient()
      const client = killer
      client.on('error', () => undefined)
      const work = (async (): Promise<'cancelled' | 'finished'> => {
        await client.connect()
        const running = await client.query({
          text: 'SELECT query FROM pg_stat_activity WHERE pid = $1 AND state = \'active\'', values: [this.#pid], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes,
        })
        const query = running.rows[0]?.[0]
        if (typeof query !== 'string' || !sameStatement(query, target)) return 'finished'
        const result = await client.query({
          text: 'SELECT pg_cancel_backend($1)', values: [this.#pid], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes,
        })
        if (result.rows[0]?.[0] !== true) throw new Error('pg_cancel_backend returned false')
        return 'cancelled'
      })()
      void work.catch(() => undefined)
      let outcome: 'cancelled' | 'finished' | 'failed' | 'timeout'
      try {
        outcome = await raceAbort(work, undefined, {
          timeoutMs: Math.max(50, this.#cancelTimeoutMs),
          onTimeout: () => destroyClientStream(client),
          timeoutError: () => makeDriverError('timeout', 'The cancel deadline passed.', { driverCode: 'DC_CANCEL_DEADLINE', retryable: true }),
        })
      } catch (error) {
        outcome = isDriverError(error) && error.driverCode === 'DC_CANCEL_DEADLINE' ? 'timeout' : 'failed'
      }
      if (outcome === 'finished') return
      if (outcome !== 'cancelled') {
        this.#invalidReason = outcome === 'timeout'
          ? 'The statement cancellation could not be confirmed before the cancel deadline.'
          : 'The statement cancellation could not be sent.'
        this.#invalidated = true
      }
    } catch {
      this.#invalidReason = 'The statement cancellation could not be sent.'
      this.#invalidated = true
    } finally {
      if (killer !== undefined) await closeClientQuietly(killer, 250)
    }
  }

  cancel(_reason: 'user' | 'timeout' | 'target-invalidated' | 'shutdown' | 'client-disconnected'): Promise<void> {
    if (this.#closed) return Promise.resolve()
    if (this.#cancelInFlight !== undefined) return this.#cancelInFlight
    // Nothing in flight: nothing to cancel, and no killer connection is dialled for an idle backend.
    if (this.#active.length === 0) return Promise.resolve()
    const pending = this.#doCancel(this.#active[0])
    this.#cancelInFlight = pending
    return pending.finally(() => { if (this.#cancelInFlight === pending) this.#cancelInFlight = undefined })
  }

  close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closed = true
    this.#lastPaginated = undefined
    this.#closePromise = closeClientQuietly(this.#client)
    return this.#closePromise
  }

  async probe(signal: AbortSignal): Promise<ProbeResult> {
    this.#assertUsable()
    if (signal.aborted) throw cancelledError()
    const result = await this.#rawQuery(PROBE_SQL, [], signal)
    const row = result.rows[0] ?? []
    const rawVersion = textOf(row[0]) ?? ''
    const shortVersion = rawVersion.trim().split(/\s+/)[0] ?? ''
    const numberValue = Number(textOf(row[1]) ?? '')
    const versionNumber = Number.isFinite(numberValue) && numberValue > 0 ? numberValue : undefined
    const fallbackMajor = Number(/^(\d+)/.exec(shortVersion)?.[1] ?? Number.NaN)
    const versionSupported = versionNumber !== undefined
      ? versionNumber >= 120000
      : Number.isFinite(fallbackMajor) && fallbackMajor >= 12
    const major = versionNumber !== undefined ? Math.floor(versionNumber / 10000) : (Number.isFinite(fallbackMajor) ? fallbackMajor : 0)
    const versionText = textOf(row[2]) ?? ''
    const standardConforming = (textOf(row[3]) ?? '').toLowerCase()
    const transactionReadOnly = (textOf(row[4]) ?? '').toLowerCase()
    const defaultTransactionReadOnly = (textOf(row[5]) ?? '').toLowerCase()
    const database = textOf(row[6])
    const schema = textOf(row[7])
    const inRecovery = row[8] === true || row[8] === 't' || row[8] === 'true'

    // The probe reads the session's real read-only state; the connection's access mode only asked for it.
    const readOnlyEnforcement: ProbeResult['facts']['readOnlyEnforcement'] = transactionReadOnly === 'on' ? 'server' : 'policy-only'
    const features = deriveFeatureStates(postgresProduct, {}, {
      baseline: (id): FeatureState | undefined => {
        if (!versionSupported) {
          return { state: 'unavailable', reason: 'version', message: `PostgreSQL ${shortVersion || 'unknown'} 低于最低支持版本 ${MIN_SERVER_VERSION}。` }
        }
        if (id === 'data.edit' && this.#access === 'read-only') {
          return { state: 'unavailable', reason: 'configuration', message: '只读连接不提供表数据编辑。' }
        }
        return undefined
      },
      note: (id) => (id === 'planner.analyze' ? 'EXPLAIN ANALYZE 仅用于核心判定为只读的语句。' : undefined),
    })

    const facts: EffectiveCapabilities['facts'] = {
      readOnlyEnforcement,
      stringEscapes: standardConforming === 'on' ? 'standard' : standardConforming === 'off' ? 'backslash' : 'unknown',
      serverVersion: shortVersion || 'unknown',
      ...(versionNumber === undefined ? {} : { serverVersionNum: versionNumber }),
      serverMajorVersion: major,
      minimumServerVersion: MIN_SERVER_VERSION,
      versionSupported,
      version: versionText,
      standardConformingStrings: standardConforming,
      transactionReadOnly,
      defaultTransactionReadOnly,
      ...(database === undefined ? {} : { currentDatabase: database }),
      currentSchema: schema ?? null,
      inRecovery,
    }
    return { serverVersion: shortVersion || 'unknown', features, facts }
  }
}
