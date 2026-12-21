/**
 * One SQLite runner process per connection (design §7.2, S5): statements go over IPC; cancel kills the
 * process at once — the only way to stop node:sqlite inside a C++ step loop — and the next query forks a
 * replacement that reopens the same file. An in-memory database dies with its process: the connection
 * records that so a cancel can say so.
 */
import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { DomainError } from '../../../shared/index.ts'

export interface RunnerQueryOptions {
  readonly params?: readonly unknown[]
  /** Stop one row past this cap and say so in `truncated`; absent = every row. */
  readonly maxRows?: number
}

export interface RunnerColumns {
  readonly columns: readonly { readonly name: string; readonly type: string }[]
  readonly rows: readonly (readonly unknown[])[]
  /** The cap cut the row source: there were more rows than `maxRows`. */
  readonly truncated: boolean
  readonly affectedRows?: number
  readonly insertId?: string | null
}

type RunnerReply =
  | { readonly id: number; readonly ok: true; readonly version: string }
  | { readonly id: number; readonly ok: true; readonly columns: { readonly name: string; readonly type: string }[]; readonly rows: unknown[][]; readonly truncated: boolean; readonly affectedRows?: number; readonly insertId?: string | null }
  | { readonly id: number; readonly ok: true; readonly inTransaction: boolean }
  | { readonly id: number; readonly ok: true }
  | { readonly id: number; readonly ok: true; readonly cursorId: number; readonly columns: { readonly name: string; readonly type: string }[] }
  | { readonly id: number; readonly ok: true; readonly rows: unknown[][]; readonly hasMore: boolean }
  | { readonly id: number; readonly ok: false; readonly message: string; readonly errcode?: number; readonly code?: string }

export interface RunnerFailure {
  readonly message: string
  readonly errcode?: number
  readonly code?: string
}

interface Pending {
  readonly resolve: (reply: Extract<RunnerReply, { ok: true }>) => void
  readonly reject: (error: unknown) => void
  /** The runner the request went to; a dying runner fails only its own requests. */
  readonly child: ChildProcess
}

/**
 * The runner script shipped next to the Host bundle (scripts/build.mjs entry `sqlite-runner`). In a source
 * checkout (tests) that file does not exist and the TypeScript runner runs under strip-types instead.
 */
function runnerModule(): { readonly url: URL; readonly execArgv: string[] } {
  const bundled = new URL('./sqlite-runner.js', import.meta.url)
  if (existsSync(bundled)) return { url: bundled, execArgv: ['--no-warnings'] }
  return { url: new URL('./runner.ts', import.meta.url), execArgv: ['--no-warnings', '--experimental-strip-types'] }
}

export class SqliteRunnerError extends Error {
  readonly errcode: number | undefined
  readonly code: string | undefined
  constructor(failure: RunnerFailure) {
    super(failure.message)
    this.name = 'SqliteRunnerError'
    this.errcode = failure.errcode
    this.code = failure.code
  }
}

export class SqliteProcessClient {
  readonly path: string
  readonly memory: boolean
  #child: ChildProcess | undefined
  /** The child whose database is open; a replacement must be opened before its first query. */
  #openedFor: ChildProcess | undefined
  readonly #readOnly: boolean
  #nextId = 1
  readonly #pending = new Map<number, Pending>()
  #closed = false
  #stderr = ''
  /** Increments every time the runner had to be replaced (cancel, crash). */
  #generation = 0

  constructor(path: string, options: { readonly readOnly: boolean }) {
    this.path = path
    this.memory = path === ':memory:'
    this.#readOnly = options.readOnly
  }

  get generation(): number { return this.#generation }
  get closed(): boolean { return this.#closed }
  /** The last bytes of the runner's stderr, for a crash diagnosis. */
  get stderrTail(): string { return this.#stderr.slice(-2000) }

  /** Opens the database in a fresh runner; a missing file is refused (see runner.ts). Returns sqlite_version(). */
  open(options: { readonly readOnly: boolean; readonly signal?: AbortSignal }): Promise<string> {
    return this.#request({ kind: 'open', path: this.path, readOnly: options.readOnly }, options.signal).then((reply) => {
      if (!('version' in reply)) throw new Error('sqlite runner: unexpected open reply')
      return reply.version
    })
  }

  query(sql: string, options: RunnerQueryOptions & { readonly signal?: AbortSignal } = {}): Promise<RunnerColumns> {
    return this.#request({ kind: 'query', sql, params: [...(options.params ?? [])], ...(options.maxRows === undefined ? {} : { maxRows: options.maxRows }) }, options.signal) as Promise<RunnerColumns>
  }

  transaction(options: { readonly signal?: AbortSignal } = {}): Promise<boolean> {
    return this.#request({ kind: 'transaction' }, options.signal).then((reply) => ('inTransaction' in reply ? reply.inTransaction : false))
  }

  /** Opens a statement for 续取 (M4 round 14): it stays mid-iteration in the runner until closed or exhausted. */
  openCursor(sql: string, options: RunnerQueryOptions & { readonly signal?: AbortSignal } = {}): Promise<{ readonly cursorId: number; readonly columns: RunnerColumns['columns'] }> {
    return this.#request({ kind: 'cursorOpen', sql, params: [...(options.params ?? [])] }, options.signal).then((reply) => {
      if (!('cursorId' in reply)) throw new Error('sqlite runner: unexpected cursorOpen reply')
      return { cursorId: reply.cursorId, columns: reply.columns }
    })
  }

  /** Up to `count` more rows of a cursor; `hasMore` = the statement still has rows. A closed cursor fails with `DC_CURSOR_CLOSED`. */
  fetchCursor(cursorId: number, count: number, options: { readonly signal?: AbortSignal } = {}): Promise<{ readonly rows: readonly (readonly unknown[])[]; readonly hasMore: boolean }> {
    return this.#request({ kind: 'cursorFetch', cursorId, count }, options.signal).then((reply) => {
      if (!('hasMore' in reply)) throw new Error('sqlite runner: unexpected cursorFetch reply')
      return { rows: reply.rows, hasMore: reply.hasMore }
    })
  }

  /** Closes a cursor (resets its statement); an unknown cursor is a no-op. */
  closeCursor(cursorId: number): Promise<void> {
    return this.#request({ kind: 'cursorClose', cursorId }, undefined).then(() => undefined)
  }

  /** Kills the runner; the pending statement, if any, is rejected as cancelled. The next query forks a new one. */
  kill(): void {
    const child = this.#child
    this.#child = undefined
    this.#openedFor = undefined
    if (child !== undefined) void child.kill()
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    const child = this.#child
    this.#child = undefined
    this.#openedFor = undefined
    this.#failAll(new DomainError('database/connection-lost', 'The SQLite connection is closed.'))
    if (child === undefined) return
    // Ask the runner to close the database first: on Windows the file stays locked until the process is gone.
    const exited = once(child, 'exit')
    child.send({ id: this.#nextId++, kind: 'close' })
    const timer = setTimeout(() => { void child.kill() }, 2000)
    await exited
    clearTimeout(timer)
  }

  async #request(payload: Record<string, unknown>, signal: AbortSignal | undefined): Promise<Extract<RunnerReply, { ok: true }>> {
    if (this.#closed) throw new DomainError('database/connection-lost', 'The SQLite connection is closed.')
    if (signal?.aborted) throw new DomainError('database/cancelled', 'The statement was cancelled.', {})
    const child = this.#ensureChild()
    // A replacement runner (after a cancel or a crash) reopens the file before its first statement.
    if (this.#openedFor !== child && payload.kind !== 'open') {
      const opened = await this.#send(child, { kind: 'open', path: this.path, readOnly: this.#readOnly })
      if (!('version' in opened)) throw new Error('sqlite runner: unexpected open reply')
      this.#openedFor = child
    }
    const reply = await this.#send(child, payload)
    if (payload.kind === 'open') this.#openedFor = child
    return reply
  }

  #send(child: ChildProcess, payload: Record<string, unknown>): Promise<Extract<RunnerReply, { ok: true }>> {
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, child })
      child.send({ id, ...payload }, (error) => {
        if (error) {
          this.#pending.delete(id)
          reject(new DomainError('database/connection-lost', `The SQLite runner could not be reached: ${error.message}`))
        }
      })
    })
  }

  #ensureChild(): ChildProcess {
    if (this.#child !== undefined) return this.#child
    // The runner is plain ESM; under DSH's Electron, process.execPath is Electron, which runs as Node
    // with ELECTRON_RUN_AS_NODE=1 (plain Node ignores the variable).
    const runner = runnerModule()
    const child = fork(runner.url, [], {
      execArgv: runner.execArgv,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      // Structured clone keeps Buffer / Uint8Array (binary parameters) intact across the channel; JSON would turn them into objects.
      serialization: 'advanced',
    })
    this.#generation += 1
    this.#stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => { this.#stderr += chunk.toString('utf8') })
    child.on('message', (message: RunnerReply) => {
      const pending = this.#pending.get(message.id)
      if (pending === undefined) return
      this.#pending.delete(message.id)
      if (message.ok) pending.resolve(message)
      else pending.reject(new SqliteRunnerError(message))
    })
    child.on('error', (error) => this.#detach(child, new DomainError('database/connection-lost', `The SQLite runner could not be started: ${error.message}`)))
    child.on('exit', (code, signal) => this.#detach(child, new DomainError('database/connection-lost', `The SQLite runner exited (code ${code}, signal ${signal ?? '-'}).`)))
    this.#child = child
    return child
  }

  #detach(child: ChildProcess, cause: DomainError): void {
    if (this.#child === child) {
      this.#child = undefined
      this.#openedFor = undefined
    }
    // Only this runner's requests fail: a replacement forked for a later query may already be busy.
    for (const [id, pending] of this.#pending) {
      if (pending.child !== child) continue
      this.#pending.delete(id)
      pending.reject(cause)
    }
  }

  #failAll(cause: DomainError): void {
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id)
      pending.reject(cause)
    }
  }
}
