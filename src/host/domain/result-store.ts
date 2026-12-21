import { randomUUID } from 'node:crypto'
import { DomainError } from '../../shared/index.ts'

/** Drivers normalize BIGINT/DECIMAL to strings and binary to an explicit tagged string first. */
export type ResultCell = string | number | boolean | null
export type ResultRow = readonly ResultCell[]

export interface ResultColumn {
  readonly name: string
  readonly type: string
}

export interface ResultStoreOptions {
  readonly now?: () => number
  readonly newId?: () => string
  readonly ttlMs?: number
  readonly maxRowsPerResult?: number
  readonly maxBytesPerResult?: number
  readonly maxTotalBytes?: number
}

export interface AppendOutcome {
  readonly accepted: number
  readonly stop: boolean
  readonly truncated: boolean
  readonly reason?: 'rows' | 'result-bytes' | 'total-bytes'
}

export type TruncationReason = NonNullable<AppendOutcome['reason']>

export interface ResultPage {
  readonly rows: readonly ResultRow[]
  readonly nextCursor: string | null
  readonly bufferedRows: number
  readonly truncated: boolean
}

interface StoredResult {
  readonly id: string
  readonly columns: readonly ResultColumn[]
  readonly rows: ResultRow[]
  readonly maxRows: number
  readonly maxBytes: number
  readonly expiresAt: number
  bytes: number
  truncated: boolean
  truncationReason?: TruncationReason
}

function rowBytes(row: ResultRow): number {
  return Buffer.byteLength(JSON.stringify(row), 'utf8')
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new DomainError('database/invalid-request', `${field} must be a positive integer.`, { field })
  }
  return value
}

/**
 * Host-owned, bounded result storage. It never holds a driver cursor and its
 * read API has no callback that could fetch another row from the database.
 */
export class ResultStore {
  readonly #results = new Map<string, StoredResult>()
  readonly #now: () => number
  readonly #newId: () => string
  readonly #ttlMs: number
  readonly #maxRows: number
  readonly #maxBytes: number
  #maxTotalBytes: number
  #totalBytes = 0

  constructor(options: ResultStoreOptions = {}) {
    this.#now = options.now ?? Date.now
    this.#newId = options.newId ?? randomUUID
    this.#ttlMs = positiveInteger(options.ttlMs ?? 5 * 60_000, 'ttlMs')
    this.#maxRows = positiveInteger(options.maxRowsPerResult ?? 1_000, 'maxRowsPerResult')
    this.#maxBytes = positiveInteger(options.maxBytesPerResult ?? 8 * 1024 * 1024, 'maxBytesPerResult')
    this.#maxTotalBytes = positiveInteger(options.maxTotalBytes ?? 32 * 1024 * 1024, 'maxTotalBytes')
  }

  createResult(columns: readonly ResultColumn[], limits: { maxRows?: number; maxBytes?: number } = {}): string {
    this.sweepExpired()
    const maxRows = positiveInteger(limits.maxRows ?? this.#maxRows, 'maxRows')
    const maxBytes = positiveInteger(limits.maxBytes ?? this.#maxBytes, 'maxBytes')
    const id = this.#newId()
    this.#results.set(id, {
      id,
      columns: Object.freeze(columns.map((column) => Object.freeze({ ...column }))),
      rows: [],
      maxRows: Math.min(maxRows, this.#maxRows),
      maxBytes: Math.min(maxBytes, this.#maxBytes),
      expiresAt: this.#now() + this.#ttlMs,
      bytes: 0,
      truncated: false,
    })
    return id
  }

  /** The whole-store byte budget (M4 round 14: the service keeps it at four single-result budgets). */
  configureTotalBytes(maxTotalBytes: number): void {
    this.#maxTotalBytes = positiveInteger(maxTotalBytes, 'maxTotalBytes')
  }

  /**
   * The driver loops until `stop`. Once a limit is reached this method keeps
   * accepting zero rows and never grows memory; callers must not refetch into
   * the same result.
   */
  append(resultId: string, inputRows: readonly ResultRow[]): AppendOutcome {
    const result = this.#active(resultId)
    if (result.truncated || result.rows.length >= result.maxRows) {
      if (!result.truncated && inputRows.length > 0) {
        result.truncated = true
        result.truncationReason = 'rows'
      }
      return Object.freeze({
        accepted: 0,
        stop: true,
        truncated: result.truncated,
        ...(result.truncationReason ? { reason: result.truncationReason } : {}),
      })
    }

    let accepted = 0
    for (const inputRow of inputRows) {
      const row = Object.freeze([...inputRow])
      const bytes = rowBytes(row)
      const makeTruncated = (reason: TruncationReason): AppendOutcome => {
        result.truncated = true
        result.truncationReason = reason
        return Object.freeze({ accepted, stop: true, truncated: true, reason })
      }

      if (result.rows.length + 1 > result.maxRows) return makeTruncated('rows')
      if (result.bytes + bytes > result.maxBytes) return makeTruncated('result-bytes')
      if (this.#totalBytes + bytes > this.#maxTotalBytes) return makeTruncated('total-bytes')

      result.rows.push(row)
      result.bytes += bytes
      this.#totalBytes += bytes
      accepted += 1
    }

    const stop = result.rows.length >= result.maxRows
    return Object.freeze({ accepted, stop, truncated: false })
  }

  /**
   * Reads only already-buffered rows. Paging is an index into the bounded
   * store, never a request to the database.
   */
  page(resultId: string, cursor?: string | null, limit = 100): ResultPage {
    const result = this.#active(resultId)
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > this.#maxRows) {
      throw new DomainError('database/invalid-request', 'limit is outside the supported page range.', { field: 'limit' })
    }
    let offset = 0
    if (cursor) {
      if (!/^(0|[1-9][0-9]*)$/.test(cursor)) {
        throw new DomainError('database/invalid-request', 'Invalid result cursor.', { field: 'cursor' })
      }
      offset = Number(cursor)
      if (!Number.isSafeInteger(offset) || offset > result.rows.length) {
        throw new DomainError('database/invalid-request', 'Result cursor is out of range.', { field: 'cursor' })
      }
    }
    const rows = result.rows.slice(offset, offset + limit)
    const next = offset + rows.length
    return Object.freeze({
      rows: Object.freeze(rows),
      nextCursor: next < result.rows.length ? String(next) : null,
      bufferedRows: result.rows.length,
      truncated: result.truncated,
    })
  }

  description(resultId: string): {
    readonly columns: readonly ResultColumn[]
    readonly bufferedRows: number
    readonly bufferedBytes: number
    readonly truncated: boolean
    readonly truncationReason?: TruncationReason
  } {
    const result = this.#active(resultId)
    return Object.freeze({
      columns: result.columns,
      bufferedRows: result.rows.length,
      bufferedBytes: result.bytes,
      truncated: result.truncated,
      ...(result.truncationReason ? { truncationReason: result.truncationReason } : {}),
    })
  }

  release(resultId: string): void {
    const result = this.#results.get(resultId)
    if (!result) return
    this.#totalBytes -= result.bytes
    this.#results.delete(resultId)
  }

  sweepExpired(): void {
    const now = this.#now()
    for (const [id, result] of this.#results) {
      if (now >= result.expiresAt) this.release(id)
    }
  }

  stats(): { readonly results: number; readonly totalBytes: number; readonly maxTotalBytes: number } {
    return Object.freeze({
      results: this.#results.size,
      totalBytes: this.#totalBytes,
      maxTotalBytes: this.#maxTotalBytes,
    })
  }

  #active(resultId: string): StoredResult {
    const result = this.#results.get(resultId)
    if (!result || this.#now() >= result.expiresAt) {
      if (result) this.release(resultId)
      throw new DomainError('database/result-expired', 'The result is no longer available. Run the query again.', {
        resultId,
      })
    }
    return result
  }
}
