/**
 * The one execution loop (design §8): every statement slice, in order, on one leased connection, each
 * result accounted into the bounded store, every step emitted as an event. There is no other path to a
 * driver in this package — manual runs and (M2) agent runs both end up here, and the parameterized
 * statements of a table edit (M3) leave through `executeEdit` below.
 */
import {
  DomainError,
  type EditStatement, type ErrorInfo, type ResultColumn, type ResultRow, type RunEvent, type RunId, type RunStatus, type StatementReport,
} from '../../shared/index.ts'
import type { Connection, ExecuteOptions, ResultCursor } from '../ports/index.ts'
import { editParam } from './table-edit.ts'
import type { AnalyzedStatement } from './sql-risk.ts'
import type { ResultStore } from './result-store.ts'
import type { ResultSources } from './result-sources.ts'
import type { ConnectionCompletion, LeasedConnection, ReleaseOutcome } from './tx-leases.ts'

/** A leased connection that still exposes its driver facets to the loop. */
export interface LeasedDbConnection extends LeasedConnection {
  readonly connection: Connection
}

export interface RunnerInput {
  readonly runId: RunId
  readonly connectionId: string
  readonly leased: LeasedDbConnection
  readonly statements: readonly AnalyzedStatement[]
  /** Rows one `execute` fetches at most: the first batch of a result (M4 round 14: the user's 每次取回). */
  readonly maxRows: number
  /**
   * What one result may buffer before the store cuts it (M4 round 14); absent = `maxRows` rows and the
   * store's own byte budget — the agent road, where a result is read once and released.
   */
  readonly budget?: { readonly maxRows: number; readonly maxBytes: number }
  readonly stopOnError: boolean
  readonly timeoutMs: number
  /** The caller's cancellation (user or transport); the loop adds its own timeout on top. */
  readonly signal: AbortSignal
  /** Gives the connection back under the completion the loop observed; returns what happened to it. */
  readonly release: (completion: ConnectionCompletion) => Promise<ReleaseOutcome>
}

export interface RunnerDeps {
  readonly results: ResultStore
  readonly now?: () => number
  /** Where a cut result's cursor goes (M4 round 14, 续取); absent, a cursor closes at once — no continuation. */
  readonly sources?: ResultSources
}

/** What the streaming export asks of the loop (M4 round 14): one statement, read batch by batch. */
export interface StreamInput {
  readonly leased: LeasedDbConnection
  readonly sql: string
  /** Rows per batch: the only rows the stream holds at a time. */
  readonly batch: number
  readonly signal: AbortSignal
}

/** One batch of a stream: the columns (every time, the same frozen array) and the rows. */
export interface StreamBatch {
  readonly columns: readonly ResultColumn[]
  readonly rows: readonly ResultRow[]
}

export function toErrorInfo(error: unknown): ErrorInfo {
  if (error instanceof DomainError) return { code: error.code, message: error.message, details: error.details }
  return { code: 'database/internal', message: error instanceof Error ? error.message : String(error), details: {} }
}

/** What a statement does to the connection's transaction state, for the driver-side flag. */
export function transactionEffectOf(statement: AnalyzedStatement): ExecuteOptions['transactionEffect'] {
  if (statement.categories.includes('transaction-control')) {
    if (/^\s*(BEGIN|START)\b/i.test(statement.rawSql)) return 'begin'
    if (/^\s*(COMMIT|ROLLBACK)\b/i.test(statement.rawSql)) return 'end'
    return 'unknown'
  }
  const plainRead = !statement.locks && statement.categories.length > 0 && statement.categories.every((category) => category === 'read')
  return plainRead ? 'none' : 'unknown'
}

export class RunRunner {
  readonly #results: ResultStore
  readonly #now: () => number
  readonly #sources: ResultSources | undefined

  constructor(deps: RunnerDeps) {
    this.#results = deps.results
    this.#now = deps.now ?? Date.now
    this.#sources = deps.sources
  }

  /**
   * One statement the plugin itself composed with bound parameters (M3 table edits, design D17): the
   * only other thing that leaves for a driver besides the loop below, so the "no second road" rule
   * stays literally true. Returns the server's affected row count; a result set is a bug worth surfacing.
   */
  async executeEdit(leased: LeasedDbConnection, statement: EditStatement, signal: AbortSignal): Promise<number> {
    const outcome = await leased.connection.execute(statement.sql, {
      maxRows: 1, signal, params: statement.params.map(editParam),
    })
    if (outcome.kind !== 'status') {
      throw new DomainError('database/invalid-request', 'The edit statement returned a result set instead of a row count.', { operation: statement.operation })
    }
    return outcome.affectedRows
  }

  async *run(input: RunnerInput): AsyncGenerator<RunEvent, RunStatus> {
    const { runId, connectionId } = input
    const startedAt = this.#now()
    const reports: StatementReport[] = input.statements.map((statement, index) => ({
      index, rawSql: statement.rawSql, categories: [...statement.categories], status: 'pending',
    }))
    const snapshot = (state: RunStatus['state'], error?: ErrorInfo, release?: RunStatus['release']): RunStatus => Object.freeze({
      runId, connectionId, state, startedAt, durationMs: this.#now() - startedAt,
      statements: Object.freeze(reports.map((report) => Object.freeze(report))),
      ...(error === undefined ? {} : { error }),
      ...(release === undefined ? {} : { release }),
    })

    yield { type: 'run/started', runId, connectionId, statementCount: reports.length }

    const controller = new AbortController()
    const forward = (): void => { controller.abort(input.signal.reason ?? 'user') }
    if (input.signal.aborted) forward()
    else input.signal.addEventListener('abort', forward, { once: true })
    const timer = setTimeout(() => controller.abort('timeout'), input.timeoutMs)
    timer.unref?.()

    let completion: ConnectionCompletion = 'clean'
    const cursorOf = new Map<number, ResultCursor>()
    let failure: ErrorInfo | undefined
    let interrupted = false
    try {
      for (const [index, statement] of input.statements.entries()) {
        if (controller.signal.aborted) { interrupted = true; break }
        reports[index] = { ...reports[index], status: 'running' }
        yield { type: 'statement/started', runId, index }
        const statementStarted = this.#now()
        try {
          const outcome = await input.leased.connection.execute(statement.rawSql, {
            maxRows: input.maxRows,
            signal: controller.signal,
            transactionEffect: transactionEffectOf(statement),
          })
          const durationMs = this.#now() - statementStarted
          if (outcome.kind === 'rows') {
            const resultId = this.#results.createResult(outcome.columns, input.budget ?? { maxRows: input.maxRows })
            yield { type: 'result/created', runId, resultId, statementIndex: index, columns: outcome.columns }
            const accounted = await this.#account(resultId, outcome.rows, outcome.truncatedByDriver)
            // The driver cut the source. With a cursor and a registry to keep it, the result continues from
            // there (M4 round 14, 续取): the connection stays with the run until the registry lets it go.
            // Otherwise — no cursor, no registry, or the store's budget already reached — the cut is final.
            const continues = outcome.cursor !== undefined && this.#sources !== undefined && !accounted.storeCut
            if (outcome.cursor !== undefined) {
              if (continues) {
                this.#sources!.attach({ runId, resultId, statementIndex: index, cursor: outcome.cursor })
                cursorOf.set(index, outcome.cursor)
              } else {
                await outcome.cursor.close()
              }
            }
            reports[index] = {
              ...reports[index], status: 'done', durationMs, resultId, rows: accounted.rows,
              ...(accounted.storeCut || (!continues && accounted.driverCut) ? { truncated: true } : {}),
              ...(continues ? { hasMore: true, continuation: outcome.cursor!.kind } : {}),
            }
          } else {
            reports[index] = { ...reports[index], status: 'done', durationMs, affectedRows: outcome.affectedRows }
          }
          yield {
            type: 'statement/completed', runId, index, durationMs,
            ...(reports[index].resultId === undefined ? {} : { resultId: reports[index].resultId }),
            ...(reports[index].affectedRows === undefined ? {} : { affectedRows: reports[index].affectedRows }),
            ...(reports[index].rows === undefined ? {} : { rows: reports[index].rows }),
            ...(reports[index].truncated === undefined ? {} : { truncated: reports[index].truncated }),
            ...(reports[index].hasMore === undefined ? {} : { hasMore: reports[index].hasMore }),
            ...(reports[index].continuation === undefined ? {} : { continuation: reports[index].continuation }),
          }
        } catch (error) {
          const durationMs = this.#now() - statementStarted
          if (controller.signal.aborted) {
            // The adapter reported the interruption; the driver state is unknown from here on.
            interrupted = true
            completion = 'unknown'
            const info = toErrorInfo(error)
            reports[index] = { ...reports[index], status: 'error', durationMs, error: info }
            yield { type: 'statement/failed', runId, index, error: info }
            break
          }
          const info = toErrorInfo(error)
          reports[index] = { ...reports[index], status: 'error', durationMs, error: info }
          completion = 'dirty'
          yield { type: 'statement/failed', runId, index, error: info }
          if (input.stopOnError) { failure = info; break }
        }
      }
    } finally {
      clearTimeout(timer)
      input.signal.removeEventListener('abort', forward)
    }

    for (const [index, report] of reports.entries()) {
      if (report.status === 'pending') reports[index] = { ...report, status: 'skipped' }
    }

    // Driver truth before release: a missed BEGIN or an aborted statement must not leak a transaction.
    try {
      await input.leased.connection.tx?.refresh()
    } catch {
      completion = 'unknown'
    }

    // A run whose results keep their sources open holds its connection: the release goes to the registry,
    // which calls it when the last source closes. Any other completion (a missed BEGIN, an aborted
    // statement) closes the sources first — the connection must be cleaned up, not held.
    let skipRelease = false
    if (this.#sources !== undefined && this.#sources.hasOpen(runId)) {
      if (completion === 'clean' && !interrupted && this.#sources.hold(runId, input.release)) {
        skipRelease = true
      } else {
        await this.#sources.releaseRun(runId).catch(() => undefined)
      }
    }

    let release: ReleaseOutcome = 'released'
    if (!skipRelease) {
      try {
        release = await input.release(completion)
      } catch {
        release = 'destroyed'
      }
    }
    const releaseValue = release === 'released' ? undefined : release

    if (interrupted) {
      if (controller.signal.reason === 'timeout') {
        const error: ErrorInfo = { code: 'database/timeout', message: `The run exceeded ${input.timeoutMs} ms and was stopped.`, details: { runId, timeoutMs: input.timeoutMs } }
        const status = snapshot('failed', error, releaseValue)
        yield { type: 'run/failed', runId, error, status }
        return status
      }
      const status = snapshot('cancelled', undefined, releaseValue)
      yield { type: 'run/cancelled', runId, status }
      return status
    }
    if (failure !== undefined) {
      const status = snapshot('failed', failure, releaseValue)
      yield { type: 'run/failed', runId, error: failure, status }
      return status
    }
    const status = snapshot('completed', undefined, releaseValue)
    yield { type: 'run/completed', runId, durationMs: status.durationMs!, release: releaseValue, status }
    return status
  }

  /** Every row passes the bounded store; buffered drivers hand an array, streaming drivers an iterator. */
  async #account(resultId: string, rows: Iterable<ResultRow> | AsyncIterable<ResultRow>, truncatedByDriver: boolean): Promise<{ rows: number; storeCut: boolean; driverCut: boolean }> {
    if (Array.isArray(rows)) {
      const outcome = this.#results.append(resultId, rows as readonly ResultRow[])
      return { rows: outcome.accepted, storeCut: outcome.truncated, driverCut: truncatedByDriver }
    }
    let accepted = 0
    let storeCut = false
    for await (const row of rows) {
      const outcome = this.#results.append(resultId, [row])
      accepted += outcome.accepted
      storeCut = storeCut || outcome.truncated
      if (outcome.stop) break
    }
    return { rows: accepted, storeCut, driverCut: truncatedByDriver }
  }

  /**
   * The streaming export's road (M4 round 14): the statement once under the batch size, then its cursor
   * batch by batch until the source ends, the signal aborts, or the caller stops reading (the cursor
   * closes either way). Rows are handed over as they come — nothing is stored or accounted; the caller
   * owns the connection's release. The one other reader of a driver besides `run`, so the "no second
   * road" rule stays literally true.
   */
  async *stream(input: StreamInput): AsyncGenerator<StreamBatch> {
    const outcome = await input.leased.connection.execute(input.sql, { maxRows: input.batch, signal: input.signal, transactionEffect: 'none' })
    if (outcome.kind !== 'rows') throw new DomainError('database/invalid-request', 'The statement returned no result set.', {})
    let cursor = outcome.cursor
    try {
      if (Symbol.asyncIterator in outcome.rows) {
        for await (const row of outcome.rows as AsyncIterable<ResultRow>) yield { columns: outcome.columns, rows: Object.freeze([row]) }
      } else {
        yield { columns: outcome.columns, rows: [...(outcome.rows as Iterable<ResultRow>)] }
      }
      while (cursor !== undefined) {
        if (input.signal.aborted) throw new DomainError('database/cancelled', 'The export was cancelled.', {})
        const batch = await cursor.fetch(input.batch, input.signal)
        yield { columns: outcome.columns, rows: batch.rows }
        if (!batch.hasMore) {
          await cursor.close()
          cursor = undefined
        }
      }
    } finally {
      await cursor?.close().catch(() => undefined)
    }
  }
}
