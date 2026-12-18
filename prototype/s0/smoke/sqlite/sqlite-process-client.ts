/**
 * Minimal SQLite client: one child process per connection, kill on cancel.
 * Candidate shape of the M0 SQLite adapter (see sqlite-runner.ts for why not a worker).
 */
import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { DomainError } from '../../../preflight/src/host/domain/errors.ts'

interface Pending {
  readonly resolve: (rows: Record<string, unknown>[]) => void
  readonly reject: (error: unknown) => void
  timedOut: boolean
  timer: NodeJS.Timeout | undefined
}

type RunnerMessage =
  | { id: number; ok: true; rows: Record<string, unknown>[] }
  | { id: number; ok: false; message: string; errcode?: number; code?: string }

export interface SqliteQueryOptions {
  readonly params?: readonly unknown[]
  readonly timeoutMs?: number
}

export class SqliteProcessClient {
  private child: ChildProcess | undefined
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private closed = false

  /** Increments every time the runner had to be replaced (cancel, crash). */
  private _generation = 0

  /** Wall time of the last fork → ready handshake, for the record. */
  private _startupMs: number | undefined

  readonly path: string

  constructor(path: string) {
    this.path = path
  }

  get generation(): number {
    return this._generation
  }

  get startupMs(): number | undefined {
    return this._startupMs
  }

  query(sql: string, options: SqliteQueryOptions = {}): Promise<Record<string, unknown>[]> {
    if (this.closed) return Promise.reject(new DomainError('database/connection-closed', 'Client is closed.'))
    const child = this.ensureChild()
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            const entry = this.pending.get(id)
            if (entry) entry.timedOut = true
            // Immediate from the caller's point of view: the pending promise is settled by the kill below,
            // and child.kill() on Windows is TerminateProcess — it does not wait for sqlite3_step to return.
            child.kill()
          }, options.timeoutMs)
      this.pending.set(id, { resolve, reject, timedOut: false, timer })
      child.send({ id, sql, params: options.params ?? [] })
    })
  }

  async close(): Promise<void> {
    this.closed = true
    const child = this.child
    this.child = undefined
    this.failAll(new DomainError('database/connection-closed', 'Client closed.'))
    // Wait for the process to be gone: on Windows the file stays locked until then.
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
  }

  private ensureChild(): ChildProcess {
    if (this.child) return this.child
    const forkedAt = Date.now()
    const child = fork(new URL('./sqlite-runner.ts', import.meta.url), [], {
      execArgv: ['--no-warnings', '--experimental-strip-types'],
      env: { ...process.env, DC_SQLITE_PATH: this.path },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      serialization: 'advanced',
    })
    this._generation += 1
    child.on('message', (message: RunnerMessage) => {
      this._startupMs = Date.now() - forkedAt
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      if (entry.timer) clearTimeout(entry.timer)
      if (message.ok) entry.resolve(message.rows)
      else entry.reject(new DomainError('database/sql-error', message.message, { errcode: message.errcode, code: message.code }))
    })
    child.on('error', (error) => this.detach(child, new DomainError('database/connection-lost', error.message)))
    child.on('exit', (code, signal) => this.detach(child, new DomainError('database/connection-lost', `SQLite runner exited (code ${code}, signal ${signal ?? '-'}).`)))
    this.child = child
    return child
  }

  private detach(child: ChildProcess, cause: DomainError): void {
    if (this.child === child) this.child = undefined
    this.failAll(cause)
  }

  private failAll(cause: DomainError): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(entry.timedOut
        ? new DomainError('database/cancelled', 'Statement cancelled: the SQLite runner was killed.')
        : cause)
    }
  }
}
