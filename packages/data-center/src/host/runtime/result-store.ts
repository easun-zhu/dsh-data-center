/**
 * Bounded result sets with canonical CellValue rows. Result TTL is fixed at creation; reading a
 * buffered page never extends it. The store never evicts other results when a budget is full.
 */
import { randomUUID } from 'node:crypto'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { rowBytes } from '@dsh-data-center/driver-sdk/cells'
import type {
  ResultId, ResultPage, ResultSetInfo, RunId, TargetScope, TruncatedReason,
} from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'

interface InternalResult {
  readonly id: ResultId
  readonly runId: RunId
  readonly statementIndex: number
  readonly columns: readonly ColumnMetadata[]
  readonly scope: TargetScope
  readonly generationId: string
  readonly affectedRows?: number
  readonly createdAt: number
  readonly expiresAt: number
  readonly maxRows: number
  readonly maxBytes: number
  readonly totalLimitBytes: number
  rows: CellValue[][]
  byteCount: number
  hasMore: boolean
  sourceClosed: boolean
  sourceState: ResultSetInfo['sourceState']
  truncated: TruncatedReason[]
  continuationMode?: 'cursor' | 'offset'
  activeFetch: boolean
}

export interface CreateResultInput {
  readonly runId: RunId
  readonly statementIndex: number
  readonly columns: readonly ColumnMetadata[]
  readonly scope: TargetScope
  readonly generationId: string
  readonly affectedRows?: number
  readonly maxRows: number
  readonly maxBytes: number
  readonly ttlMs: number
  readonly totalLimitBytes: number
  readonly now?: number
}

export interface AppendOutcome {
  readonly added: number
  readonly truncated: readonly TruncatedReason[]
}

const MB = 1024 * 1024

export class ResultStore {
  readonly #results = new Map<ResultId, InternalResult>()
  readonly #config: () => RuntimeConfig
  readonly #now: () => number
  readonly #onExpire: (ids: readonly ResultId[]) => void
  #totalBytes = 0

  constructor(config: () => RuntimeConfig, onExpire: (ids: readonly ResultId[]) => void = () => undefined, now: () => number = Date.now) {
    this.#config = config
    this.#onExpire = onExpire
    this.#now = now
  }

  create(input: CreateResultInput): ResultSetInfo {
    const createdAt = input.now ?? this.#now()
    const id = `res_${randomUUID()}` as ResultId
    const result: InternalResult = {
      id, runId: input.runId, statementIndex: input.statementIndex, columns: input.columns, scope: input.scope,
      generationId: input.generationId, ...(input.affectedRows === undefined ? {} : { affectedRows: input.affectedRows }),
      createdAt, expiresAt: createdAt + input.ttlMs, maxRows: input.maxRows, maxBytes: input.maxBytes,
      totalLimitBytes: input.totalLimitBytes, rows: [], byteCount: 0, hasMore: false, sourceClosed: true,
      sourceState: 'detached', truncated: [], activeFetch: false,
    }
    this.#results.set(id, result)
    return this.#info(result)
  }

  get(id: ResultId): ResultSetInfo | undefined {
    const result = this.#results.get(id)
    return result === undefined ? undefined : this.#info(result)
  }

  require(id: ResultId): InternalResult {
    const result = this.#results.get(id)
    if (result === undefined) throw new DomainError('database/result-not-found', `Result "${id}" was not found or has expired.`, { resultId: id })
    return result
  }

  /** A run keeps a handle to its result ids; internals are used only by runtime managers. */
  internal(id: ResultId): InternalResult { return this.require(id) }

  #info(result: InternalResult): ResultSetInfo {
    return {
      resultId: result.id, runId: result.runId, statementIndex: result.statementIndex, columns: result.columns,
      scope: result.scope, generationId: result.generationId, ...(result.affectedRows === undefined ? {} : { affectedRows: result.affectedRows }),
      rowCount: result.rows.length, byteCount: result.byteCount, hasMore: result.hasMore, sourceClosed: result.sourceClosed,
      sourceState: result.sourceState, truncated: [...result.truncated], createdAt: result.createdAt, expiresAt: result.expiresAt,
      ...(result.continuationMode === undefined ? {} : { continuationMode: result.continuationMode }), activeFetch: result.activeFetch,
    }
  }

  info(id: ResultId): ResultSetInfo { return this.#info(this.require(id)) }

  /**
   * Appends as many leading rows as the per-result row/byte and global total budgets allow.
   * A row that does not fit is not stored; the caller sees a truncation reason and closes its source.
   */
  append(id: ResultId, rows: readonly (readonly CellValue[])[]): AppendOutcome {
    const result = this.require(id)
    const reasons = new Set<TruncatedReason>()
    let added = 0
    for (const row of rows) {
      if (result.rows.length >= result.maxRows) { reasons.add('row-limit'); break }
      const size = rowBytes(row)
      if (result.byteCount + size > result.maxBytes) { reasons.add('byte-limit'); break }
      const totalCap = Math.min(this.#config().results.maxTotalMb * MB, Math.max(32 * MB, result.totalLimitBytes))
      if (this.#totalBytes + size > totalCap) { reasons.add('total-bytes'); break }
      result.rows.push([...row])
      result.byteCount += size
      this.#totalBytes += size
      added += 1
    }
    for (const reason of reasons) if (!result.truncated.includes(reason)) result.truncated.push(reason)
    return { added, truncated: [...reasons] }
  }

  setSource(id: ResultId, patch: Partial<Pick<InternalResult, 'hasMore' | 'sourceClosed' | 'sourceState' | 'continuationMode' | 'activeFetch'>>): void {
    const result = this.require(id)
    Object.assign(result, patch)
  }

  addTruncated(id: ResultId, ...reasons: TruncatedReason[]): void {
    const result = this.require(id)
    for (const reason of reasons) if (!result.truncated.includes(reason)) result.truncated.push(reason)
  }

  hasRowRoom(id: ResultId): boolean {
    const result = this.require(id)
    const totalCap = Math.min(this.#config().results.maxTotalMb * MB, Math.max(32 * MB, result.totalLimitBytes))
    return result.rows.length < result.maxRows && result.byteCount < result.maxBytes && this.#totalBytes < totalCap
  }

  limitReason(id: ResultId): TruncatedReason | undefined {
    const result = this.require(id)
    if (result.rows.length >= result.maxRows) return 'row-limit'
    if (result.byteCount >= result.maxBytes) return 'byte-limit'
    const totalCap = Math.min(this.#config().results.maxTotalMb * MB, Math.max(32 * MB, result.totalLimitBytes))
    if (this.#totalBytes >= totalCap) return 'total-bytes'
    return undefined
  }

  page(id: ResultId, offset: number, limit: number): ResultPage {
    const result = this.require(id)
    const start = Math.max(0, Math.trunc(offset))
    const count = Math.max(1, Math.min(Math.trunc(limit), 5000))
    return { result: this.#info(result), rows: result.rows.slice(start, start + count).map((row) => [...row]), offset: start }
  }

  rowsFrom(id: ResultId, offset: number): readonly (readonly CellValue[])[] { return this.rowsSlice(id, offset, Number.MAX_SAFE_INTEGER) }
  rowsSlice(id: ResultId, offset: number, limit: number): readonly (readonly CellValue[])[] {
    return this.require(id).rows.slice(offset, offset + limit).map((row) => [...row])
  }

  listRun(runId: RunId): ResultId[] {
    return [...this.#results.values()].filter((result) => result.runId === runId).map((result) => result.id)
  }
  /** Result ids whose source has been open at least once (used by the source manager). */
  list(): readonly ResultSetInfo[] { return [...this.#results.values()].map((result) => this.#info(result)) }

  delete(id: ResultId): boolean {
    const result = this.#results.get(id)
    if (result === undefined) return false
    this.#totalBytes -= result.byteCount
    this.#results.delete(id)
    return true
  }

  /** Expire results whose fixed TTL has elapsed. Returns the ids removed. */
  sweep(now = this.#now()): ResultId[] {
    const expired: ResultId[] = []
    for (const result of this.#results.values()) {
      if (result.expiresAt <= now) {
        result.sourceClosed = true
        result.hasMore = false
        result.sourceState = 'expired'
        expired.push(result.id)
      }
    }
    if (expired.length > 0) { this.#onExpire(expired); for (const id of expired) this.delete(id) }
    return expired
  }

  get totalBytes(): number { return this.#totalBytes }
  get size(): number { return this.#results.size }
  get activeSources(): number { return [...this.#results.values()].filter((result) => !result.sourceClosed && result.hasMore).length }
}
