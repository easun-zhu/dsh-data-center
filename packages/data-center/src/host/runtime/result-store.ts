/**
 * Bounded result sets with canonical CellValue rows. Result TTL is fixed at creation; reading a
 * buffered page never extends it. The store never evicts other results when a budget is full.
 */
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { rowBytes } from '@dsh-data-center/driver-sdk/cells'
import type {
  OwnerRef, ResultId, ResultPage, ResultSetInfo, RunId, TargetScope, TruncatedReason,
} from '../../shared/types.ts'
import { DomainError } from '../errors.ts'
import type { RuntimeConfig } from '../config.ts'
import type { RuntimeEnvironment } from './environment.ts'

interface InternalResult {
  readonly id: ResultId
  readonly runId: RunId
  readonly owner: OwnerRef
  readonly statementIndex: number
  readonly resultIndex: number
  readonly columns: readonly ColumnMetadata[]
  readonly scope: TargetScope
  readonly generationId: string
  readonly affectedRows?: number
  readonly commandTag?: string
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
  readonly owner: OwnerRef
  readonly statementIndex: number
  /** Position among the statement's results; defaults to 0. */
  readonly resultIndex?: number
  readonly columns: readonly ColumnMetadata[]
  readonly scope: TargetScope
  readonly generationId: string
  readonly affectedRows?: number
  readonly commandTag?: string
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
const MIN_CELL_BYTES = 64 * 1024
const MAX_CELL_BYTES = 16 * MB

/**
 * The per-LOB byte limit a run hands to the driver: one value may take at most an eighth of the
 * result budget, never below 64 KiB (a row of ordinary text must not be cut) and never above 16 MiB
 * (one column never fills the whole result). `0` means no budget was set and no limit applies.
 */
export function deriveMaxCellBytes(maxBytes: number): number | undefined {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0 || maxBytes >= Number.MAX_SAFE_INTEGER) return undefined
  return Math.min(MAX_CELL_BYTES, Math.max(MIN_CELL_BYTES, Math.floor(maxBytes / 8)))
}

export class ResultStore {
  readonly #results = new Map<ResultId, InternalResult>()
  readonly #config: () => RuntimeConfig
  readonly #environment: RuntimeEnvironment
  #totalBytes = 0

  constructor(config: () => RuntimeConfig, environment: RuntimeEnvironment) {
    this.#config = config
    this.#environment = environment
  }

  create(input: CreateResultInput): ResultSetInfo {
    const createdAt = input.now ?? this.#environment.clock.now()
    const id = this.#environment.ids.next('res') as ResultId
    const result: InternalResult = {
      id, runId: input.runId, owner: input.owner, statementIndex: input.statementIndex, resultIndex: input.resultIndex ?? 0, columns: input.columns, scope: input.scope,
      generationId: input.generationId, ...(input.affectedRows === undefined ? {} : { affectedRows: input.affectedRows }),
      ...(input.commandTag === undefined ? {} : { commandTag: input.commandTag }),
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
      resultId: result.id, runId: result.runId, statementIndex: result.statementIndex, resultIndex: result.resultIndex, columns: result.columns,
      scope: result.scope, generationId: result.generationId, ...(result.affectedRows === undefined ? {} : { affectedRows: result.affectedRows }),
      ...(result.commandTag === undefined ? {} : { commandTag: result.commandTag }),
      rowCount: result.rows.length, byteCount: result.byteCount, hasMore: result.hasMore, sourceClosed: result.sourceClosed,
      sourceState: result.sourceState, truncated: [...result.truncated], createdAt: result.createdAt, expiresAt: result.expiresAt,
      ...(result.continuationMode === undefined ? {} : { continuationMode: result.continuationMode }), activeFetch: result.activeFetch,
    }
  }

  info(id: ResultId): ResultSetInfo { return this.#info(this.require(id)) }
  ownerOf(id: ResultId): OwnerRef { return this.require(id).owner }

  /**
   * Appends as many leading rows as the per-result row/byte and global total budgets allow.
   * A row that does not fit is not stored; the caller sees a truncation reason and closes its source.
   */
  append(id: ResultId, rows: readonly (readonly CellValue[])[]): AppendOutcome {
    const result = this.require(id)
    const reasons = new Set<TruncatedReason>()
    let added = 0
    const totalCap = this.#totalCap(result)
    for (const row of rows) {
      if (result.rows.length >= result.maxRows) { reasons.add('row-limit'); break }
      const size = rowBytes(row)
      if (result.byteCount + size > result.maxBytes) { reasons.add('byte-limit'); break }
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
    const totalCap = this.#totalCap(result)
    return result.rows.length < result.maxRows && result.byteCount < result.maxBytes && this.#totalBytes < totalCap
  }

  limitReason(id: ResultId): TruncatedReason | undefined {
    const result = this.require(id)
    if (result.rows.length >= result.maxRows) return 'row-limit'
    if (result.byteCount >= result.maxBytes) return 'byte-limit'
    const totalCap = this.#totalCap(result)
    if (this.#totalBytes >= totalCap) return 'total-bytes'
    return undefined
  }

  /** Store-wide byte budget in effect for one result: the deployment cap, never below its own single-result allowance. */
  #totalCap(result: InternalResult): number {
    return Math.min(this.#config().results.maxTotalMb * MB, Math.max(32 * MB, result.totalLimitBytes))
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
  sweep(now = this.#environment.clock.now()): ResultId[] {
    const expired: ResultId[] = []
    for (const result of this.#results.values()) {
      if (result.expiresAt <= now) {
        expired.push(result.id)
      }
    }
    // The caller releases the sources of these ids; the rows are gone either way.
    for (const id of expired) this.delete(id)
    return expired
  }

  get totalBytes(): number { return this.#totalBytes }
  get size(): number { return this.#results.size }
  get activeSources(): number { return [...this.#results.values()].filter((result) => !result.sourceClosed && result.hasMore).length }
}
