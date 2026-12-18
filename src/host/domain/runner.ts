/**
 * The one execution loop (design §8): every statement slice, in order, on one leased connection, each
 * result accounted into the bounded store, every step emitted as an event. There is no other path to a
 * driver in this package — manual runs and (M2) agent runs both end up here, and the parameterized
 * statements of a table edit (M3) leave through `executeEdit` below.
 */
import {
  DomainError,
  type EditStatement, type ErrorInfo, type ResultRow, type RunEvent, type RunId, type RunStatus, type StatementReport,
} from '../../shared/index.ts'
import type { Connection, ExecuteOptions } from '../ports/index.ts'
import { editParam } from './table-edit.ts'
import type { AnalyzedStatement } from './sql-risk.ts'
import type { ResultStore } from './result-store.ts'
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
  readonly maxRows: number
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

  constructor(deps: RunnerDeps) {
    this.#results = deps.results
    this.#now = deps.now ?? Date.now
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
            const resultId = this.#results.createResult(outcome.columns, { maxRows: input.maxRows })
            yield { type: 'result/created', runId, resultId, statementIndex: index, columns: outcome.columns }
            const accounted = await this.#account(resultId, outcome.rows, outcome.truncatedByDriver)
            reports[index] = { ...reports[index], status: 'done', durationMs, resultId, rows: accounted.rows, truncated: accounted.truncated }
          } else {
            reports[index] = { ...reports[index], status: 'done', durationMs, affectedRows: outcome.affectedRows }
          }
          yield {
            type: 'statement/completed', runId, index, durationMs,
            ...(reports[index].resultId === undefined ? {} : { resultId: reports[index].resultId }),
            ...(reports[index].affectedRows === undefined ? {} : { affectedRows: reports[index].affectedRows }),
            ...(reports[index].rows === undefined ? {} : { rows: reports[index].rows }),
            ...(reports[index].truncated === undefined ? {} : { truncated: reports[index].truncated }),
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
    let release: ReleaseOutcome = 'released'
    try {
      release = await input.release(completion)
    } catch {
      release = 'destroyed'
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
  async #account(resultId: string, rows: Iterable<ResultRow> | AsyncIterable<ResultRow>, truncatedByDriver: boolean): Promise<{ rows: number; truncated: boolean }> {
    if (Array.isArray(rows)) {
      const outcome = this.#results.append(resultId, rows as readonly ResultRow[])
      return { rows: outcome.accepted, truncated: outcome.truncated || truncatedByDriver }
    }
    let accepted = 0
    let truncated = truncatedByDriver
    for await (const row of rows) {
      const outcome = this.#results.append(resultId, [row])
      accepted += outcome.accepted
      truncated = truncated || outcome.truncated
      if (outcome.stop) break
    }
    return { rows: accepted, truncated }
  }
}
