/** The single-connection PostgreSQL session: execute, offset continuation, cancel, transactions, probe. */
import type {
  CatalogFacet, ContinuationFacet, ContinueRequest, DriverSession, EditFacet, ExecuteRequest, PlannerFacet, ProbeResult,
  RowsChunk, SessionAdminFacet, StatementOutcome, TransactionFacet,
} from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ColumnMetadata, EffectiveCapabilities, FeatureState } from '@dsh-data-center/driver-sdk/wire'
import { closeClientQuietly, destroyClientStream } from './async-util.ts'
import { createSessionAdminFacet } from './admin.ts'
import { createCatalogFacet } from './catalog.ts'
import type { PostgresClientLike, PostgresQueryResult, QueryRunner } from './client.ts'
import { columnsFromFields, decodeCell, encodeCell, postgresQueryTypes } from './codec.ts'
import { firstKeyword, isWrappableRead, paginateRead, postgresDialect } from './dialect.ts'
import { postgresEditFacet } from './edit.ts'
import { cancelledError, classifyError, makeDriverError } from './errors.ts'
import { MIN_SERVER_VERSION, manifest } from './manifest.ts'
import { createPlannerFacet } from './planner.ts'

const CANCEL_TIMEOUT_MS = 3000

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

function stripLeadingTrivia(sql: string): string {
  let i = 0
  const n = sql.length
  while (i < n) {
    const ch = sql[i]!
    if (/\s/.test(ch)) { i += 1; continue }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2
      while (i < n && sql[i] !== '\n' && sql[i] !== '\r') i += 1
      continue
    }
    if (ch === '/' && sql[i + 1] === '*') {
      i += 2
      let depth = 1
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth += 1; i += 2 }
        else if (sql[i] === '*' && sql[i + 1] === '/') { depth -= 1; i += 2 }
        else i += 1
      }
      continue
    }
    break
  }
  return sql.slice(i)
}

/** Fallback transaction flag when the pg client has no getTransactionStatus(). */
function transactionFlagAfterSuccess(sql: string): boolean | undefined {
  const keyword = firstKeyword(sql)
  if (keyword === 'BEGIN' || keyword === 'START') return true
  if (keyword === 'COMMIT' || keyword === 'END') return /\bCHAIN\b/i.test(sql)
  if (keyword === 'ROLLBACK' || keyword === 'ABORT') {
    const stripped = stripLeadingTrivia(sql)
    if (/^(?:ROLLBACK|ABORT)\b(?:\s+(?:WORK|TRANSACTION))?\s+TO\b/i.test(stripped)) return undefined
    return /\bCHAIN\b/i.test(stripped)
  }
  return undefined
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
    const next = transactionFlagAfterSuccess(sql)
    if (next !== undefined) this.#inTransaction = next
  }

  #decodeRows(rows: readonly unknown[][], columns: readonly ColumnMetadata[]): CellValue[][] {
    return rows.map((row) => columns.map((column, index) => decodeCell(row[index], column)))
  }

  #awaitQuery<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (signal === undefined) return promise
    if (signal.aborted) { promise.catch(() => undefined); return Promise.reject(cancelledError()) }
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const onAbort = (): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        void this.cancel('user').catch(() => undefined)
        reject(cancelledError())
      }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then((value) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      }, (error: unknown) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        reject(error)
      })
    })
  }

  async #rawQuery(text: string, values: readonly unknown[] = [], signal?: AbortSignal): Promise<PostgresQueryResult> {
    this.#assertUsable()
    if (signal?.aborted) throw cancelledError()
    const promise = this.#client.query({ text, values: [...values], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes })
    try {
      const result = await this.#awaitQuery(promise, signal)
      this.#settleTransaction(text, true)
      return result
    } catch (error) {
      this.#settleTransaction(text, false)
      throw error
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

  async #doCancel(): Promise<void> {
    if (this.#closed) return
    let killer: PostgresClientLike | undefined
    try {
      killer = this.#createCancelClient()
      const client = killer
      client.on('error', () => undefined)
      const work = (async () => {
        await client.connect()
        const result = await client.query({
          text: 'SELECT pg_cancel_backend($1)', values: [this.#pid], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes,
        })
        return result.rows[0]?.[0] === true
      })()
      void work.catch(() => undefined)
      const outcome = await new Promise<{ readonly kind: 'ok' | 'failed' | 'timeout'; readonly confirmed?: boolean }>((resolve) => {
        let done = false
        const timer = setTimeout(() => {
          if (done) return
          done = true
          destroyClientStream(client)
          resolve({ kind: 'timeout' })
        }, Math.max(50, this.#cancelTimeoutMs))
        work.then((confirmed) => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve({ kind: 'ok', confirmed })
        }, () => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve({ kind: 'failed' })
        })
      })
      if (outcome.kind !== 'ok' || outcome.confirmed !== true) {
        this.#invalidReason = outcome.kind === 'timeout'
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
    const pending = this.#doCancel()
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

    const features: Record<string, FeatureState> = {}
    const declaredFeatures = manifest.products[0]?.features ?? {}
    for (const [id, declared] of Object.entries(declaredFeatures)) {
      if (!versionSupported) {
        features[id] = {
          state: 'unavailable', reason: 'version',
          message: `PostgreSQL ${shortVersion || 'unknown'} 低于最低支持版本 ${MIN_SERVER_VERSION}。`,
        }
      } else if (id === 'data.edit' && this.#access === 'read-only') {
        features[id] = { state: 'unavailable', reason: 'configuration', message: '只读连接不提供表数据编辑。' }
      } else {
        features[id] = {
          state: 'supported',
          ...(declared.limits === undefined ? {} : { limits: declared.limits }),
          ...(id === 'planner.analyze' ? { note: 'EXPLAIN ANALYZE 仅用于核心判定为只读的语句。' } : {}),
        }
      }
    }

    const facts: EffectiveCapabilities['facts'] = {
      readOnlyEnforcement: this.#access === 'read-only' ? 'server' : 'policy-only',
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
