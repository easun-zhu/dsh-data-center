/**
 * Run bookkeeping: which runs are active, how to cancel them, and their final status for late readers.
 * Run ids are Host-minted; nothing a client sends can address another principal's run because every
 * accessor goes through the owner check in the service first.
 */
import { DomainError, type ConnectionId, type RunId, type RunStatus, type StatementReport } from '../../shared/index.ts'

export interface ActiveRun {
  readonly runId: RunId
  readonly connectionId: ConnectionId
  readonly controller: AbortController
  readonly startedAt: number
  /** The database the run's connection was opened in (M4 round 14: a streaming export re-runs the statement there). */
  readonly database: string | undefined
}

export class RunRegistry {
  readonly #active = new Map<RunId, ActiveRun>()
  readonly #finished = new Map<RunId, RunStatus>()
  readonly #databases = new Map<RunId, string | undefined>()
  readonly #now: () => number

  constructor(options: { now?: () => number } = {}) {
    this.#now = options.now ?? Date.now
  }

  /** `controller` is the one the runner observes: cancel() aborts it, so an active run stops at once. */
  start(runId: RunId, connectionId: ConnectionId, statements: readonly StatementReport[], controller: AbortController, database?: string): ActiveRun {
    if (this.#active.has(runId)) throw new DomainError('database/invalid-request', 'Duplicate run id.', { runId })
    const active: ActiveRun = Object.freeze({ runId, connectionId, controller, startedAt: this.#now(), database })
    this.#active.set(runId, active)
    this.#databases.set(runId, database)
    this.#finished.set(runId, { runId, connectionId, state: 'running', startedAt: active.startedAt, statements })
    return active
  }

  /** The database a run executed in; undefined = the connection's configured default. Unknown runs answer undefined too. */
  databaseOf(runId: RunId): string | undefined {
    return this.#databases.get(runId)
  }

  /** Aborts the run; false when no such active run (already finished or unknown). */
  cancel(runId: RunId): boolean {
    const active = this.#active.get(runId)
    if (active === undefined) return false
    if (!active.controller.signal.aborted) active.controller.abort('user')
    return true
  }

  finish(runId: RunId, status: RunStatus): void {
    this.#active.delete(runId)
    this.#finished.set(runId, status)
  }

  status(runId: RunId): RunStatus | undefined {
    const active = this.#active.get(runId)
    if (active !== undefined) return this.#finished.get(runId)
    return this.#finished.get(runId)
  }

  activeCount(): number {
    return this.#active.size
  }

  /** Aborts every active run (plugin shutdown); returns how many were running. */
  cancelAll(): number {
    let count = 0
    for (const active of this.#active.values()) {
      if (!active.controller.signal.aborted) active.controller.abort('shutdown')
      count += 1
    }
    return count
  }

  /** Drops finished statuses older than `ttlMs`; active runs are never touched. */
  sweep(ttlMs: number): number {
    const cutoff = this.#now() - ttlMs
    let dropped = 0
    for (const [runId, status] of this.#finished) {
      if (this.#active.has(runId)) continue
      if (status.startedAt < cutoff) {
        this.#finished.delete(runId)
        this.#databases.delete(runId)
        dropped += 1
      }
    }
    return dropped
  }
}
