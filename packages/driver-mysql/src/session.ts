/** One MySQL-family DriverSession: bounded execution, offset continuation, cancel, facets. */
import mysql from 'mysql2/promise'
import type { Connection as MysqlConnection, ConnectionOptions } from 'mysql2/promise'
import type {
  ColumnMetadata, ContinueRequest, FeatureState, ForeignKeyInfo, IndexInfo, JsonValue,
  NamespaceInfo, ObjectDescription, ObjectInfo, ObjectKind, ObjectRef, PlanOutcome, PlanSummary, ProbeResult, RowsChunk,
  RoutineInfo, RoutineSource, RowIdentity, ServerSession, StatementOutcome,
} from '@dsh-data-center/driver-sdk/wire'
import type {
  CatalogFacet, ConnectRequest, ContinuationFacet, EditFacet, ExecuteRequest, PlannerFacet, SessionAdminFacet,
  TransactionFacet,
} from '@dsh-data-center/driver-sdk/runtime'
import { columnsFromFields, decodeRows, isGeneratedExtra, logicalTypeForDataType, valueCodec, type FieldLike } from './codec.ts'
import { buildEdit, quoteIdentifier } from './dialect.ts'
import {
  DriverFault, cancelledFault, classifyMysqlError, errorCode, errorMessage, isConnectionFatal, isDriverFault,
  isIntrospectionUnavailable, isUnsupportedPreparedError, isWrapRefusal,
} from './errors.ts'
import type { MysqlConnectConfig } from './config.ts'
import type { MysqlProductProfile } from './profiles.ts'
import { isPaginateCandidate, isTruthyFlag, leadingKeyword, nextManualTransaction, paginateRead } from './sql.ts'

type ObjectRow = Record<string, unknown>
type RawResult = readonly [unknown, readonly FieldLike[] | undefined]

interface CursorState {
  readonly sql: string
  readonly columns: readonly ColumnMetadata[]
  /** Number of rows already handed to the caller; the next page starts here. */
  offset: number
}

interface HeaderLike { readonly affectedRows?: unknown; readonly insertId?: unknown }

function plainRecord(value: unknown): ObjectRow | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as ObjectRow : undefined
}

function textField(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value)
  return text === '' ? undefined : text
}

function numberOf(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

function intLimit(value: number, minimum: number): number {
  if (!Number.isFinite(value)) return minimum
  return Math.min(Math.max(minimum, Math.trunc(value)), Number.MAX_SAFE_INTEGER - 1)
}

function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

export function versionParts(version: string): readonly [number, number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  return match === null ? [0, 0, 0] : [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function compareVersion(version: string, minimum: readonly [number, number, number]): number {
  const parts = versionParts(version)
  for (let i = 0; i < 3; i += 1) if (parts[i] !== minimum[i]) return (parts[i] ?? 0) - (minimum[i] ?? 0)
  return 0
}

export function stringEscapesFromSqlMode(sqlMode: string): 'backslash' | 'standard' {
  const modes = sqlMode.split(',').map((mode) => mode.trim().toUpperCase())
  return modes.includes('NO_BACKSLASH_ESCAPES') ? 'standard' : 'backslash'
}

export function foldIndexes(rows: readonly ObjectRow[]): IndexInfo[] {
  interface Acc { name: string; kind: IndexInfo['kind']; method: string; columns: string[]; partial: boolean }
  const byName = new Map<string, Acc>()
  for (const row of rows) {
    const name = String(row.name ?? '')
    const method = textField(row.indexType) ?? ''
    let acc = byName.get(name)
    if (acc === undefined) {
      let kind: IndexInfo['kind']
      if (name === 'PRIMARY') kind = 'primary'
      else if (method.toUpperCase().includes('FULLTEXT')) kind = 'fulltext'
      else if (method.toUpperCase().includes('SPATIAL') || method.toUpperCase().includes('RTREE')) kind = 'spatial'
      else if (Number(row.nonUnique) === 0) kind = 'unique'
      else kind = 'nonUnique'
      acc = { name, kind, method, columns: [], partial: false }
      byName.set(name, acc)
    }
    if (row.subPart !== null && row.subPart !== undefined) acc.partial = true
    const part = textField(row.expression) ?? textField(row.columnName)
    if (part !== undefined) acc.columns.push(part)
  }
  const indexes: IndexInfo[] = [...byName.values()].map((acc) => ({
    name: acc.name, kind: acc.kind, columns: [...acc.columns],
    ...(acc.partial ? { partial: true } : {}), ...(acc.method === '' ? {} : { method: acc.method }),
  }))
  indexes.sort((a, b) => {
    const rank = (index: IndexInfo): number => (index.kind === 'primary' ? 0 : 1)
    return rank(a) - rank(b) || a.name.localeCompare(b.name)
  })
  return indexes
}

export function foldForeignKeys(rows: readonly ObjectRow[]): ForeignKeyInfo[] {
  const byName = new Map<string, { name: string; columns: string[]; references: { namespace: string[]; table: string; columns: string[] } }>()
  for (const row of rows) {
    const name = String(row.name ?? '')
    let key = byName.get(name)
    if (key === undefined) {
      const schema = textField(row.refSchema)
      key = {
        name, columns: [],
        references: { namespace: schema === undefined ? [] : [schema], table: String(row.refTable ?? ''), columns: [] },
      }
      byName.set(name, key)
    }
    const column = textField(row.columnName)
    const refColumn = textField(row.refColumn)
    if (column !== undefined) key.columns.push(column)
    if (refColumn !== undefined) key.references.columns.push(refColumn)
  }
  return [...byName.values()]
}

export function rowIdentityOf(indexes: readonly IndexInfo[], columns: readonly ColumnMetadata[]): RowIdentity {
  const primary = indexes.find((index) => index.kind === 'primary' && index.columns.length > 0)
  if (primary !== undefined) return { columns: [...primary.columns], kind: 'primary-key' }
  const nullable = new Map(columns.map((column) => [column.name, column.nullable]))
  for (const index of indexes) {
    if (index.kind !== 'unique' || index.partial === true || index.columns.length === 0) continue
    if (index.columns.every((name) => nullable.get(name) === false)) return { columns: [...index.columns], kind: 'unique-key' }
  }
  return { columns: [], kind: 'none' }
}

export function planSummaryFromJson(raw: JsonValue): PlanSummary | undefined {
  const root = plainRecord(raw)
  const queryBlock = root === undefined ? undefined : plainRecord(root.query_block)
  const costInfo = queryBlock === undefined ? undefined : plainRecord(queryBlock.cost_info)
  if (costInfo === undefined) return undefined
  const cost = numberOf(costInfo.query_cost)
  if (cost === undefined) return undefined
  return { totalCost: cost, text: `Estimated query cost: ${cost}` }
}

export function planOutcomeFromText(text: string): PlanOutcome {
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    try {
      const raw = JSON.parse(trimmed) as JsonValue
      const summary = planSummaryFromJson(raw)
      return { format: 'json', text, raw, ...(summary === undefined ? {} : { summary }) }
    } catch { /* plain text that happens to start with a brace */ }
  }
  return { format: 'text', text }
}

function pickCreateSql(row: ObjectRow | undefined): string | undefined {
  if (row === undefined) return undefined
  for (const [key, value] of Object.entries(row)) {
    if (/^create\s/i.test(key.trim()) && typeof value === 'string' && value !== '') return value
  }
  return undefined
}

/** SHOW CREATE PROCEDURE/FUNCTION names its source column after the routine kind; take the value, not the label. */
function pickRoutineSource(row: ObjectRow | undefined): string | undefined {
  const direct = pickCreateSql(row)
  if (direct !== undefined) return direct
  if (row === undefined) return undefined
  for (const value of Object.values(row)) {
    if (typeof value === 'string' && /^\s*CREATE\b/i.test(value)) return value
  }
  return undefined
}

function objectKindOf(type: string): ObjectKind {
  const upper = type.toUpperCase()
  if (upper.includes('VIEW')) return 'view'
  if (upper === 'BASE TABLE' || upper === 'TABLE') return 'table'
  return 'other'
}

function searchKindOf(value: string): ObjectKind {
  switch (value.toLowerCase()) {
    case 'view': return 'view'
    case 'procedure': return 'procedure'
    case 'function': return 'function'
    default: return 'table'
  }
}

function likePattern(text: string): string {
  return `%${text.replace(/[!%_]/g, (character) => `!${character}`)}%`
}

function isInTransactionUnavailable(error: unknown): boolean {
  const code = errorCode(error) ?? ''
  if (['ER_UNKNOWN_SYSTEM_VARIABLE', 'ER_BAD_FIELD_ERROR', 'ER_PARSE_ERROR', 'ER_SYNTAX_ERROR', 'ER_NOT_SUPPORTED_YET'].includes(code)) return true
  const message = errorMessage(error).toLowerCase()
  return message.includes('in_transaction') && (code === 'ER_UNKNOWN_ERROR' || message.includes('unknown') || message.includes('not supported'))
}

function isExplainFormatUnsupported(error: unknown): boolean {
  const code = errorCode(error) ?? ''
  if (code === 'ER_NOT_SUPPORTED_YET' || code === 'ER_PARSE_ERROR' || code === 'ER_SYNTAX_ERROR' || code === 'ER_WRONG_USAGE' || code === 'ER_UNKNOWN_ERROR') return true
  if (isDriverFault(error)) return error.kind === 'unsupported'
  return false
}

type ProbeUnavailableReason = 'unsupported' | 'version' | 'privilege' | 'configuration' | 'probe-failed'

function unavailable(reason: ProbeUnavailableReason, message?: string): FeatureState {
  return { state: 'unavailable', reason, ...(message === undefined ? {} : { message }) }
}

function probeUnavailable(error: unknown, missingIsUnsupported = false): FeatureState {
  const classified = classifyMysqlError(error)
  if (classified.kind === 'permission' || classified.kind === 'auth') return unavailable('privilege', classified.message)
  if (classified.kind === 'unsupported' || classified.kind === 'syntax') return unavailable('unsupported', classified.message)
  if (missingIsUnsupported && isIntrospectionUnavailable(error)) return unavailable('unsupported', classified.message)
  return unavailable('probe-failed', classified.message)
}

export class MysqlSession {
  readonly #conn: MysqlConnection
  readonly #config: MysqlConnectConfig
  readonly #profile: MysqlProductProfile
  readonly #connectionOptions: ConnectionOptions
  readonly #threadId: number
  readonly #defaultDatabase: string | undefined

  #closed = false
  #closePromise: Promise<void> | undefined
  #broken = false
  #activeQueries = 0
  #cancelPromise: Promise<void> | undefined
  #cancelConfirmedAtCount: number | undefined
  #cursor: CursorState | undefined
  #manualInTransaction = false
  #inTransactionProbe: 'unknown' | 'server' | 'unavailable' = 'unknown'
  #readOnlyVerified = false
  #routinesAvailable: boolean | undefined

  readonly continuation: ContinuationFacet
  readonly transaction: TransactionFacet
  readonly catalog: CatalogFacet
  readonly planner: PlannerFacet
  readonly sessions: SessionAdminFacet
  readonly edit: EditFacet

  constructor(conn: MysqlConnection, config: MysqlConnectConfig, profile: MysqlProductProfile, connectionOptions: ConnectionOptions) {
    this.#conn = conn
    this.#config = config
    this.#profile = profile
    this.#connectionOptions = connectionOptions
    this.#threadId = Number(conn.threadId)
    this.#defaultDatabase = config.database
    try { conn.on('error', () => { this.#broken = true }) } catch { /* an already closed socket is handled per call */ }

    this.continuation = {
      fetch: async (request: ContinueRequest): Promise<RowsChunk> => this.#fetch(request),
      close: async (): Promise<void> => { this.#cursor = undefined },
    }
    this.transaction = {
      begin: async (signal: AbortSignal): Promise<void> => {
        await this.#command('BEGIN', undefined, signal)
        this.#manualInTransaction = true
      },
      commit: async (signal: AbortSignal): Promise<void> => {
        await this.#command('COMMIT', undefined, signal)
        this.#manualInTransaction = false
      },
      rollback: async (signal: AbortSignal): Promise<void> => {
        await this.#command('ROLLBACK', undefined, signal)
        this.#manualInTransaction = false
      },
      inTransaction: async (): Promise<boolean> => this.#readInTransaction(),
    }
    this.catalog = {
      namespaces: async (signal) => this.#namespaces(signal),
      objects: async (namespace, signal) => this.#objects(namespace, signal),
      describe: async (ref, signal) => this.#describe(ref, signal),
      ddl: async (ref, signal) => this.#ddl(ref, signal),
      routines: async (namespace, signal) => this.#routines(namespace, signal),
      routineSource: async (ref, signal) => this.#routineSource(ref, signal),
      search: async (text, namespace, limit, signal) => this.#search(text, namespace, limit, signal),
    }
    this.planner = {
      explain: async (sql, options) => this.#explain(sql, options.analyze, options.signal),
    }
    this.sessions = {
      list: async (signal) => this.#listSessions(signal),
      kill: async (id, signal) => this.#killSession(id, signal),
    }
    this.edit = {
      build: async (request) => buildEdit(request),
    }
  }

  async initialize(signal: AbortSignal): Promise<void> {
    if (this.#config.readOnly) await this.#establishReadOnly(signal)
  }

  #assertOpen(): void {
    if (this.#closed) throw new DriverFault('disconnect', 'The MySQL session is closed.', 'DC_SESSION_CLOSED')
    if (this.#broken) throw new DriverFault('disconnect', 'The MySQL connection is no longer usable.', 'DC_CONNECTION_BROKEN')
  }

  #releaseActive(): void {
    this.#activeQueries = Math.max(0, this.#activeQueries - 1)
    if (this.#activeQueries === 0) this.#cancelConfirmedAtCount = undefined
  }

  #track<T>(start: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.#activeQueries += 1
    let raw: Promise<T>
    try { raw = start() } catch (error) {
      this.#releaseActive()
      return Promise.reject(error)
    }
    const tracked = raw.then(
      (value) => { this.#releaseActive(); return value },
      (error: unknown) => {
        this.#releaseActive()
        if (!isDriverFault(error)) {
          const kind = classifyMysqlError(error).kind
          if (kind === 'disconnect' || kind === 'protocol') this.#broken = true
        }
        throw error
      },
    )
    tracked.catch(() => undefined)
    return this.#raceWithAbort(tracked, signal)
  }

  #raceWithAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (signal === undefined) return work
    if (signal.aborted) {
      void this.cancel('target-invalidated').catch(() => undefined)
      return Promise.reject(cancelledFault())
    }
    const abortSignal = signal
    return new Promise<T>((resolve, reject) => {
      let settled = false
      function cleanup(): void { abortSignal.removeEventListener('abort', onAbort) }
      function onAbort(): void {
        if (settled) return
        settled = true
        cleanup()
        void session.cancel('target-invalidated').catch(() => undefined)
        reject(cancelledFault())
      }
      const session = this
      abortSignal.addEventListener('abort', onAbort, { once: true })
      work.then(
        (value) => { if (settled) return; settled = true; cleanup(); resolve(value) },
        (error: unknown) => { if (settled) return; settled = true; cleanup(); reject(error) },
      )
    })
  }

  async #invoke(sql: string, values: readonly unknown[] | undefined, rowsAsArray: boolean, signal?: AbortSignal): Promise<RawResult> {
    this.#assertOpen()
    if (signal?.aborted === true) throw cancelledFault()
    const params = values !== undefined && values.length > 0 ? values : undefined
    try {
      return await this.#track(async () => {
        const options: Record<string, unknown> = { sql, rowsAsArray }
        if (params !== undefined) options.values = params
        return await (this.#conn.execute(options as never) as unknown as Promise<RawResult>)
      }, signal)
    } catch (error) {
      if (isDriverFault(error) || aborted(signal)) throw error
      if (params === undefined && isUnsupportedPreparedError(error)) {
        return await this.#track(async () => await (this.#conn.query({ sql, rowsAsArray } as never) as unknown as Promise<RawResult>), signal)
      }
      throw error
    }
  }

  async #rows(sql: string, values?: readonly unknown[], signal?: AbortSignal): Promise<ObjectRow[]> {
    const [result] = await this.#invoke(sql, values, false, signal)
    if (!Array.isArray(result)) return []
    return result as ObjectRow[]
  }

  async #command(sql: string, values?: readonly unknown[], signal?: AbortSignal): Promise<void> {
    await this.#invoke(sql, values, false, signal)
  }

  #applyManualTransaction(sql: string): void {
    this.#manualInTransaction = nextManualTransaction(sql, this.#manualInTransaction)
  }

  #headerOutcome(result: unknown): StatementOutcome {
    const header = (plainRecord(result) ?? {}) as HeaderLike
    return {
      columns: [], rows: [],
      affectedRows: numberOf(header.affectedRows) ?? 0,
      insertId: String(header.insertId ?? '0'),
      hasMore: false, continuation: false,
    }
  }

  async #readInTransaction(): Promise<boolean> {
    this.#assertOpen()
    if (this.#inTransactionProbe !== 'unavailable') {
      try {
        const rows = await this.#rows('SELECT @@session.in_transaction AS in_transaction')
        this.#inTransactionProbe = 'server'
        return isTruthyFlag(rows[0]?.in_transaction)
      } catch (error) {
        if (isDriverFault(error) || isConnectionFatal(error)) throw error
        if (!isInTransactionUnavailable(error)) throw error
        this.#inTransactionProbe = 'unavailable'
      }
    }
    return this.#manualInTransaction
  }

  async execute(request: ExecuteRequest): Promise<StatementOutcome> {
    this.#assertOpen()
    if (request.signal.aborted) throw cancelledFault()
    this.#cursor = undefined
    const maxRows = intLimit(request.maxRows, 0)
    const offset = intLimit(request.offset, 0)
    const params = request.params !== undefined && request.params.length > 0 ? request.params : undefined
    const values = params?.map((value) => valueCodec.encode(value))
    const pageable = params === undefined && isPaginateCandidate(request.sql)

    if (pageable) {
      const max = Math.min(maxRows, Number.MAX_SAFE_INTEGER - 1)
      const pageSql = paginateRead(request.sql, max, offset)
      let result: RawResult | undefined
      try {
        result = await this.#invoke(pageSql, undefined, true, request.signal)
      } catch (error) {
        if (request.signal.aborted || isDriverFault(error) || !isWrapRefusal(error)) throw error
        // SHOW-like or other syntax the wrapper cannot express: run the original statement uncapped.
      }
      if (result !== undefined) {
        const [raw, fields] = result
        if (!Array.isArray(raw)) {
          this.#applyManualTransaction(request.sql)
          return this.#headerOutcome(raw)
        }
        const columns = columnsFromFields(fields)
        const rawRows = raw as unknown[]
        const hasMore = rawRows.length > maxRows
        const pageRows = hasMore ? rawRows.slice(0, maxRows) : rawRows
        const rows = decodeRows(pageRows, columns)
        let continuation = false
        if (hasMore && request.continuable) {
          this.#cursor = { sql: request.sql, columns, offset: offset + rows.length }
          continuation = true
        }
        this.#applyManualTransaction(request.sql)
        return { columns, rows, hasMore, continuation }
      }
    }

    const [raw, fields] = await this.#invoke(request.sql, values, true, request.signal)
    this.#applyManualTransaction(request.sql)
    if (!Array.isArray(raw)) return this.#headerOutcome(raw)
    const columns = columnsFromFields(fields)
    return { columns, rows: decodeRows(raw as unknown[], columns), hasMore: false, continuation: false }
  }

  async #fetch(request: ContinueRequest): Promise<RowsChunk> {
    this.#assertOpen()
    const cursor = this.#cursor
    if (cursor === undefined) throw new DriverFault('unsupported', 'No paginated read is active on this session; continuation is unavailable.', 'DC_NO_CURSOR')
    if (request.signal.aborted) { this.#cursor = undefined; throw cancelledFault() }
    const maxRows = intLimit(request.maxRows, 1)
    try {
      const [raw, fields] = await this.#invoke(paginateRead(cursor.sql, maxRows, cursor.offset), undefined, true, request.signal)
      if (!Array.isArray(raw)) throw new DriverFault('protocol', 'The continued read no longer returns rows.', 'DC_CURSOR_INVALID')
      const columns = columnsFromFields(fields)
      if (columns.length !== cursor.columns.length || columns.some((column, index) => {
        const original = cursor.columns[index]!
        return column.name !== original.name || column.nativeType !== original.nativeType || column.logicalType !== original.logicalType
      })) {
        this.#cursor = undefined
        throw new DriverFault('protocol', 'The columns of the continued read changed; run the query again.', 'DC_CURSOR_COLUMNS_CHANGED')
      }
      const rawRows = raw as unknown[]
      const hasMore = rawRows.length > maxRows
      const pageRows = hasMore ? rawRows.slice(0, maxRows) : rawRows
      const rows = decodeRows(pageRows, cursor.columns)
      cursor.offset += rows.length
      if (!hasMore) this.#cursor = undefined
      return { rows, hasMore }
    } catch (error) {
      this.#cursor = undefined
      if (request.signal.aborted) throw cancelledFault()
      throw error
    }
  }

  async cancel(reason: 'user' | 'timeout' | 'target-invalidated' | 'shutdown' | 'client-disconnected'): Promise<void> {
    void reason
    if (this.#closed || this.#broken) return
    if (this.#activeQueries === 0) return
    if (this.#cancelConfirmedAtCount === this.#activeQueries) return
    if (this.#cancelPromise !== undefined) { await this.#cancelPromise; return }
    const activeAtStart = this.#activeQueries
    const attempt = this.#killQuery(activeAtStart)
    this.#cancelPromise = attempt
    try { await attempt } finally { if (this.#cancelPromise === attempt) this.#cancelPromise = undefined }
  }

  async #killQuery(activeAtStart: number): Promise<void> {
    const threadId = this.#threadId
    if (!Number.isSafeInteger(threadId) || threadId <= 0) {
      this.#invalidateAfterCancelFailure()
      return
    }
    let killer: MysqlConnection | undefined
    try {
      killer = await this.#connectSecondary(undefined)
      await killer.query(`KILL QUERY ${threadId}`)
      if (this.#activeQueries >= activeAtStart) this.#cancelConfirmedAtCount = this.#activeQueries
    } catch {
      this.#invalidateAfterCancelFailure()
    } finally {
      if (killer !== undefined) {
        try { await killer.end() } catch { try { killer.destroy() } catch { /* already gone */ } }
      }
    }
  }

  #invalidateAfterCancelFailure(): void {
    if (this.#closed) return
    this.#broken = true
    try { this.#conn.destroy() } catch { /* the socket may already be gone */ }
  }

  async #connectSecondary(signal: AbortSignal | undefined): Promise<MysqlConnection> {
    const pending = mysql.createConnection({ ...this.#connectionOptions }) as Promise<MysqlConnection>
    pending.then((conn) => { try { conn.on('error', () => undefined) } catch { /* best effort */ } }, () => undefined)
    if (signal === undefined) return await pending
    if (signal.aborted) { pending.then((conn) => conn.destroy(), () => undefined); throw cancelledFault() }
    const abortSignal = signal
    return await new Promise<MysqlConnection>((resolve, reject) => {
      let settled = false
      function cleanup(): void { abortSignal.removeEventListener('abort', onAbort) }
      function onAbort(): void {
        if (settled) return
        settled = true
        cleanup()
        pending.then((conn) => conn.destroy(), () => undefined)
        reject(cancelledFault())
      }
      abortSignal.addEventListener('abort', onAbort, { once: true })
      pending.then(
        (conn) => {
          if (settled) { try { conn.destroy() } catch { /* closed */ } return }
          settled = true
          cleanup()
          resolve(conn)
        },
        (error: unknown) => { if (settled) return; settled = true; cleanup(); reject(error) },
      )
    })
  }

  async #withSecondary<T>(signal: AbortSignal | undefined, action: (conn: MysqlConnection) => Promise<T>): Promise<T> {
    if (signal?.aborted === true) throw cancelledFault()
    const conn = await this.#connectSecondary(signal)
    try {
      if (signal === undefined) return await action(conn)
      const abortSignal = signal
      return await new Promise<T>((resolve, reject) => {
        let settled = false
        function cleanup(): void { abortSignal.removeEventListener('abort', onAbort) }
        function onAbort(): void {
          if (settled) return
          settled = true
          cleanup()
          try { conn.destroy() } catch { /* closed */ }
          reject(cancelledFault())
        }
        abortSignal.addEventListener('abort', onAbort, { once: true })
        action(conn).then(
          (value) => { if (settled) return; settled = true; cleanup(); resolve(value) },
          (error: unknown) => { if (settled) return; settled = true; cleanup(); reject(error) },
        )
      })
    } finally {
      try { await conn.end() } catch { try { conn.destroy() } catch { /* closed */ } }
    }
  }

  async #establishReadOnly(signal?: AbortSignal): Promise<boolean> {
    if (!this.#config.readOnly) return false
    try {
      await this.#command('SET SESSION TRANSACTION READ ONLY', undefined, signal)
      const rows = await this.#rows('SELECT @@session.transaction_read_only AS ro', undefined, signal)
      const ok = rows.length > 0 && Number(rows[0]!.ro) === 1
      this.#readOnlyVerified = ok
      return ok
    } catch {
      this.#readOnlyVerified = false
      return false
    }
  }

  async probe(signal: AbortSignal): Promise<ProbeResult> {
    this.#assertOpen()
    const versionRows = await this.#rows('SELECT VERSION() AS version', undefined, signal)
    const serverVersion = String(versionRows[0]?.version ?? '')

    let stringEscapes: ProbeResult['facts']['stringEscapes'] = 'unknown'
    try {
      const rows = await this.#rows('SELECT @@sql_mode AS sql_mode', undefined, signal)
      stringEscapes = stringEscapesFromSqlMode(String(rows[0]?.sql_mode ?? ''))
    } catch (error) {
      if (isConnectionFatal(error)) throw error
    }

    if (this.#config.readOnly && !signal.aborted) await this.#establishReadOnly(signal)
    if (this.#broken) throw new DriverFault('disconnect', 'The MySQL connection is no longer usable.', 'DC_CONNECTION_BROKEN')
    const readOnlyEnforcement: ProbeResult['facts']['readOnlyEnforcement'] =
      this.#config.readOnly && this.#readOnlyVerified ? 'server' : 'policy-only'

    let estimated: FeatureState = { state: 'supported' }
    if (signal.aborted) {
      estimated = unavailable('probe-failed', 'The probe was cancelled before the estimated plan could be checked.')
    } else {
      try {
        await this.#planText('EXPLAIN FORMAT=JSON SELECT 1', signal)
      } catch (error) {
        if (isConnectionFatal(error)) throw error
        if (signal.aborted) estimated = unavailable('probe-failed', 'The probe was cancelled while checking EXPLAIN.')
        else {
          try {
            await this.#planText('EXPLAIN SELECT 1', signal)
          } catch (plainError) {
            if (isConnectionFatal(plainError)) throw plainError
            estimated = signal.aborted
              ? unavailable('probe-failed', 'The probe was cancelled while checking EXPLAIN.')
              : probeUnavailable(plainError)
          }
        }
      }
    }

    let analyze: FeatureState
    if (signal.aborted) {
      analyze = unavailable('probe-failed', 'The probe was cancelled before EXPLAIN ANALYZE could be checked.')
    } else if (this.#profile.analyzeGate.kind === 'version' && compareVersion(serverVersion, this.#profile.analyzeGate.minimum) < 0) {
      analyze = unavailable('version', `EXPLAIN ANALYZE requires MySQL ${this.#profile.analyzeGate.minimum.join('.')} or later.`)
    } else {
      try {
        await this.#planText('EXPLAIN ANALYZE SELECT 1', signal)
        analyze = { state: 'supported' }
      } catch (error) {
        if (isConnectionFatal(error)) throw error
        analyze = signal.aborted
          ? unavailable('probe-failed', 'The probe was cancelled while checking EXPLAIN ANALYZE.')
          : probeUnavailable(error)
      }
    }

    let routines: FeatureState = { state: 'supported' }
    if (signal.aborted) {
      routines = unavailable('probe-failed', 'The probe was cancelled before routines could be checked.')
      this.#routinesAvailable = false
    } else {
      try {
        await this.#rows('SELECT ROUTINE_NAME FROM information_schema.ROUTINES LIMIT 1', undefined, signal)
        this.#routinesAvailable = true
      } catch (error) {
        if (isConnectionFatal(error)) throw error
        this.#routinesAvailable = false
        routines = signal.aborted
          ? unavailable('probe-failed', 'The probe was cancelled while checking routines.')
          : probeUnavailable(error, true)
      }
    }

    const features: Record<string, FeatureState> = {
      'query.execute': { state: 'supported' },
      'query.cancel': { state: 'supported', limits: { mode: 'protocol' } },
      'result.continue': { state: 'supported', limits: { mode: 'offset' } },
      'transaction.managed': { state: 'supported' },
      'catalog.browse': { state: 'supported' },
      'catalog.ddl': { state: 'supported' },
      'catalog.routines': routines,
      'catalog.search': { state: 'supported' },
      'planner.estimated': estimated,
      'planner.analyze': analyze,
      'session.list': { state: 'supported' },
      'session.kill': { state: 'supported' },
      'data.edit': { state: 'supported' },
    }
    return { serverVersion, features, facts: { readOnlyEnforcement, stringEscapes } }
  }

  #databaseFor(namespace: readonly string[]): string {
    if (namespace.length > 1) throw new DriverFault('protocol', 'MySQL object names have one namespace level: the database.', 'DC_INVALID_NAMESPACE')
    const candidate = namespace[0]
    const database = typeof candidate === 'string' && candidate !== '' ? candidate : this.#defaultDatabase
    if (database === undefined || database === '') throw new DriverFault('protocol', 'A database namespace is required.', 'DC_INVALID_NAMESPACE')
    return database
  }

  async #namespaces(signal: AbortSignal): Promise<NamespaceInfo[]> {
    const rows = await this.#rows('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME', undefined, signal)
    return rows.map((row) => {
      const name = String(row.name)
      return this.#defaultDatabase === name ? { name, isDefault: true } : { name }
    })
  }

  async #objects(namespace: readonly string[], signal: AbortSignal): Promise<ObjectInfo[]> {
    const database = this.#databaseFor(namespace)
    const rows = await this.#rows(
      'SELECT TABLE_NAME AS name, TABLE_TYPE AS type FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
      [database], signal,
    )
    return rows.map((row) => ({ name: String(row.name), kind: objectKindOf(String(row.type ?? '')), schema: database }))
  }

  async #describe(ref: ObjectRef, signal: AbortSignal): Promise<ObjectDescription> {
    this.#assertOpen()
    const database = this.#databaseFor(ref.namespace)
    const name = ref.name
    const headRows = await this.#rows(
      'SELECT TABLE_TYPE AS type, TABLE_COMMENT AS comment FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [database, name], signal,
    )
    const head = headRows[0]
    if (head === undefined) {
      throw new DriverFault('unknown', `Table "${name}" was not found in database "${database}", or the account cannot see it.`, 'DC_OBJECT_NOT_FOUND')
    }
    const kind = objectKindOf(String(head.type ?? ''))
    const columnRows = await this.#rows(
      'SELECT COLUMN_NAME AS name, IS_NULLABLE AS nullable, COLUMN_TYPE AS columnType, DATA_TYPE AS dataType, EXTRA AS extra '
      + 'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
      [database, name], signal,
    )
    const columns: ColumnMetadata[] = columnRows.map((row, ordinal) => {
      const dataType = String(row.dataType ?? '').toLowerCase()
      const columnType = String(row.columnType ?? dataType)
      const extra = String(row.extra ?? '')
      const generated = isGeneratedExtra(extra)
      const logicalType = logicalTypeForDataType(dataType, columnType)
      return {
        name: String(row.name),
        ordinal,
        nativeType: columnType,
        logicalType,
        nullable: String(row.nullable ?? '').toUpperCase() === 'YES',
        editable: !generated && logicalType !== 'unknown',
        generated,
        identity: /auto_increment/i.test(extra),
      }
    })

    const indexBase = 'SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS columnName, '
      + 'INDEX_TYPE AS indexType, SUB_PART AS subPart'
    const indexTail = ' FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX'
    let indexRows: ObjectRow[]
    try {
      indexRows = await this.#rows(`${indexBase}, EXPRESSION AS expression${indexTail}`, [database, name], signal)
    } catch (error) {
      if (errorCode(error) !== 'ER_BAD_FIELD_ERROR' && errorCode(error) !== 'ER_BAD_TABLE_ERROR' && errorCode(error) !== 'ER_NO_SUCH_TABLE') throw error
      indexRows = await this.#rows(`${indexBase}${indexTail}`, [database, name], signal)
    }
    const indexes = foldIndexes(indexRows)

    const foreignRows = await this.#rows(
      'SELECT CONSTRAINT_NAME AS name, COLUMN_NAME AS columnName, ORDINAL_POSITION AS ordinal, REFERENCED_TABLE_SCHEMA AS refSchema, '
      + 'REFERENCED_TABLE_NAME AS refTable, REFERENCED_COLUMN_NAME AS refColumn FROM information_schema.KEY_COLUMN_USAGE '
      + 'WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION',
      [database, name], signal,
    )
    const foreignKeys = foldForeignKeys(foreignRows)
    const rowIdentity = rowIdentityOf(indexes, columns)
    const comment = kind === 'table' ? textField(head.comment) : undefined
    return {
      ref: { namespace: [database], name, kind },
      kind, columns, indexes, foreignKeys, rowIdentity,
      ...(comment === undefined ? {} : { comment }),
    }
  }

  async #ddl(ref: ObjectRef, signal: AbortSignal): Promise<string> {
    const database = this.#databaseFor(ref.namespace)
    const typeRows = await this.#rows(
      'SELECT TABLE_TYPE AS type FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [database, ref.name], signal,
    )
    if (typeRows[0] === undefined) {
      throw new DriverFault('unknown', `Table "${ref.name}" was not found in database "${database}", or the account cannot see it.`, 'DC_OBJECT_NOT_FOUND')
    }
    const view = ref.kind === 'view' || String(typeRows[0]!.type ?? '').toUpperCase().includes('VIEW')
    const rows = await this.#rows(
      `SHOW CREATE ${view ? 'VIEW' : 'TABLE'} ${quoteIdentifier(database)}.${quoteIdentifier(ref.name)}`, undefined, signal,
    )
    const ddl = pickCreateSql(rows[0])
    if (ddl === undefined) throw new DriverFault('unsupported', `The server returned no DDL for "${ref.name}".`, 'DC_DDL_UNAVAILABLE')
    return ddl
  }

  async #routines(namespace: readonly string[], signal: AbortSignal): Promise<RoutineInfo[]> {
    const database = this.#databaseFor(namespace)
    const rows = await this.#rows(
      'SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_TYPE, ROUTINE_NAME',
      [database], signal,
    )
    return rows.map((row) => ({
      namespace: [database],
      name: String(row.name),
      kind: String(row.type ?? '').toUpperCase() === 'PROCEDURE' ? 'procedure' as const : 'function' as const,
    }))
  }

  async #routineSource(ref: ObjectRef, signal: AbortSignal): Promise<RoutineSource> {
    const database = this.#databaseFor(ref.namespace)
    let kind: 'procedure' | 'function' | undefined = ref.kind === 'procedure' || ref.kind === 'function' ? ref.kind : undefined
    if (kind === undefined) {
      const rows = await this.#rows(
        'SELECT ROUTINE_TYPE AS type FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_NAME = ?',
        [database, ref.name], signal,
      )
      const type = String(rows[0]?.type ?? '').toUpperCase()
      if (type === 'PROCEDURE') kind = 'procedure'
      else if (type === 'FUNCTION') kind = 'function'
      else throw new DriverFault('unknown', `Routine "${ref.name}" was not found in database "${database}".`, 'DC_ROUTINE_NOT_FOUND')
    }
    const rows = await this.#rows(
      `SHOW CREATE ${kind.toUpperCase()} ${quoteIdentifier(database)}.${quoteIdentifier(ref.name)}`, undefined, signal,
    )
    const source = pickRoutineSource(rows[0])
    if (source === undefined) {
      throw new DriverFault('permission', `The server returned no source for ${kind} "${ref.name}". The account needs SHOW_ROUTINE (or SELECT on mysql.proc).`, 'DC_ROUTINE_SOURCE_UNAVAILABLE')
    }
    return { ref: { namespace: [database], name: ref.name, kind }, source }
  }

  async #search(text: string, namespace: readonly string[] | undefined, limit: number, signal: AbortSignal): Promise<ObjectInfo[]> {
    this.#assertOpen()
    const max = intLimit(limit, 0)
    if (max === 0) return []
    const pattern = likePattern(text)
    const database = namespace !== undefined && namespace.length > 0 ? this.#databaseFor(namespace) : undefined
    const predicate = (column: string): { sql: string; values: unknown[] } => database === undefined
      ? { sql: `${column} NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')`, values: [] }
      : { sql: `${column} = ?`, values: [database] }
    const tableFilter = predicate('TABLE_SCHEMA')
    const routineFilter = predicate('ROUTINE_SCHEMA')
    const tableSql = `SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME AS name, IF(TABLE_TYPE = 'VIEW', 'view', 'table') AS kind `
      + `FROM information_schema.TABLES WHERE ${tableFilter.sql} AND TABLE_NAME LIKE ? ESCAPE '!'`
    const tableValues = [...tableFilter.values, pattern]
    const routineSql = `SELECT ROUTINE_SCHEMA AS schemaName, ROUTINE_NAME AS name, IF(ROUTINE_TYPE = 'PROCEDURE', 'procedure', 'function') AS kind `
      + `FROM information_schema.ROUTINES WHERE ${routineFilter.sql} AND ROUTINE_NAME LIKE ? ESCAPE '!'`
    const routineValues = [...routineFilter.values, pattern]
    const run = async (withRoutines: boolean): Promise<ObjectRow[]> => {
      const sql = withRoutines
        ? `${tableSql} UNION ALL ${routineSql} ORDER BY name, schemaName LIMIT ?`
        : `${tableSql} ORDER BY name, schemaName LIMIT ?`
      const values = withRoutines ? [...tableValues, ...routineValues, max] : [...tableValues, max]
      return await this.#rows(sql, values, signal)
    }
    const includeRoutines = this.#routinesAvailable !== false
    let rows: ObjectRow[]
    try {
      rows = await run(includeRoutines)
    } catch (error) {
      if (!includeRoutines || signal.aborted || isConnectionFatal(error) || !isIntrospectionUnavailable(error)) throw error
      this.#routinesAvailable = false
      rows = await run(false)
    }
    return rows.map((row) => ({
      name: String(row.name),
      kind: searchKindOf(String(row.kind ?? '')),
      schema: String(row.schemaName ?? ''),
    }))
  }

  async #planText(sql: string, signal: AbortSignal): Promise<string> {
    const [result] = await this.#invoke(sql, undefined, false, signal)
    if (!Array.isArray(result)) return ''
    const lines: string[] = []
    for (const row of result as ObjectRow[]) {
      const first = Object.values(row).find((value) => value !== null && value !== undefined)
      if (first === undefined) continue
      lines.push(typeof first === 'string' ? first : Buffer.isBuffer(first) ? first.toString('utf8') : String(first))
    }
    return lines.join('\n')
  }

  async #explain(sql: string, analyze: boolean, signal: AbortSignal): Promise<PlanOutcome> {
    this.#assertOpen()
    if (analyze) {
      const text = await this.#planText(`EXPLAIN ANALYZE ${sql}`, signal)
      return { format: 'text', text }
    }
    try {
      return planOutcomeFromText(await this.#planText(`EXPLAIN FORMAT=JSON ${sql}`, signal))
    } catch (error) {
      if (signal.aborted || isConnectionFatal(error) || !isExplainFormatUnsupported(error)) throw error
      return { format: 'text', text: await this.#planText(`EXPLAIN ${sql}`, signal) }
    }
  }

  async #listSessions(signal: AbortSignal): Promise<ServerSession[]> {
    const rows = await this.#rows(
      'SELECT ID AS id, USER AS user, HOST AS host, DB AS db, COMMAND AS command, TIME AS time, STATE AS state, INFO AS info '
      + 'FROM information_schema.PROCESSLIST ORDER BY TIME DESC', undefined, signal,
    )
    return rows.map((row) => {
      const numericId = numberOf(row.id)
      const id: string | number = numericId !== undefined && Number.isSafeInteger(numericId) ? numericId : String(row.id ?? '')
      return {
        id,
        user: String(row.user ?? ''),
        host: String(row.host ?? ''),
        namespace: row.db === null || row.db === undefined ? null : String(row.db),
        command: String(row.command ?? ''),
        state: row.state === null || row.state === undefined ? null : String(row.state),
        elapsedSeconds: numberOf(row.time) ?? 0,
        statement: row.info === null || row.info === undefined ? null : String(row.info),
        ...(id === this.#threadId ? { self: true } : {}),
      }
    })
  }

  async #killSession(id: string | number, signal: AbortSignal): Promise<void> {
    this.#assertOpen()
    const numericId = typeof id === 'number' ? id : (/^\d+$/.test(id.trim()) ? Number(id.trim()) : NaN)
    if (!Number.isSafeInteger(numericId) || numericId <= 0) {
      throw new DriverFault('protocol', 'A session id must be a positive integer.', 'DC_INVALID_SESSION_ID')
    }
    if (numericId === this.#threadId) {
      throw new DriverFault('permission', 'The workbench cannot kill its own session through session administration.', 'DC_SELF_KILL')
    }
    await this.#withSecondary(signal, async (conn) => { await conn.query(`KILL ${numericId}`) })
  }

  async close(): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closed = true
    this.#cursor = undefined
    this.#closePromise = (async () => {
      try {
        if (this.#broken || this.#activeQueries > 0) this.#conn.destroy()
        else await this.#conn.end()
      } catch {
        try { this.#conn.destroy() } catch { /* already closed */ }
      }
    })()
    return this.#closePromise
  }
}
