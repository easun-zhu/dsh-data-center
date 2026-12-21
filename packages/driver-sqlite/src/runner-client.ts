/** Host-side owner of one child-process SQLite runner and its IPC channel. */
import { fork, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import type {
  RunnerCloseReply, RunnerErrorPayload, RunnerOkReply, RunnerOpenReply, RunnerReply, RunnerRequest,
} from './protocol.ts'
import {
  SqliteDriverError, cancellationError, disconnectedError, sessionClosedError, timeoutError,
} from './errors.ts'

export class RunnerClientError extends Error {
  readonly code?: string
  readonly errcode?: number
  readonly errstr?: string
  constructor(payload: RunnerErrorPayload) {
    super(payload.message)
    this.name = 'SqliteRunnerError'
    this.code = payload.code
    this.errcode = payload.errcode
    this.errstr = payload.errstr
  }
}

interface Pending {
  readonly resolve: (reply: RunnerOkReply) => void
  readonly reject: (error: Error) => void
}

interface RunnerScript { readonly url: URL; readonly execArgv: string[] }

/** Prefer the bundled runner next to driver.js, then source-checkout TypeScript fallback. */
export function resolveRunnerScript(): RunnerScript {
  const here = new URL('./', import.meta.url)
  const candidates: RunnerScript[] = [
    { url: new URL('runner.js', here), execArgv: ['--no-warnings'] },
    { url: new URL('sqlite-runner.js', here), execArgv: ['--no-warnings'] },
    { url: new URL('runner.ts', here), execArgv: ['--no-warnings', '--experimental-strip-types'] },
    { url: new URL('../src/runner.ts', here), execArgv: ['--no-warnings', '--experimental-strip-types'] },
  ]
  for (const candidate of candidates) if (existsSync(candidate.url)) return candidate
  throw new SqliteDriverError('unknown', 'The SQLite runner script was not found next to the driver bundle.', {
    driverCode: 'DC_RUNNER_NOT_FOUND', retryable: false,
  })
}

export class RunnerClient {
  #child: ChildProcess | undefined
  readonly #pending = new Map<number, Pending>()
  #nextId = 1
  #stderr = ''
  #exited = false
  #dead = false
  #expectedExit = false
  #closedError: Error | undefined
  #exitPromise: Promise<void> | undefined
  #resolveExitFn: (() => void) | undefined
  #onUnexpectedExit: ((error: Error) => void) | undefined
  #closePromise: Promise<void> | undefined

  get dead(): boolean { return this.#dead }
  get failure(): Error | undefined { return this.#closedError }
  get stderrTail(): string { return this.#stderr.slice(-4000) }
  set onUnexpectedExit(handler: ((error: Error) => void) | undefined) { this.#onUnexpectedExit = handler }

  async open(path: string, readOnly: boolean): Promise<RunnerOpenReply> {
    if (this.#child !== undefined) throw new Error('The SQLite runner was already started.')
    const runner = resolveRunnerScript()
    this.#exitPromise = new Promise<void>((resolve) => { this.#resolveExitFn = resolve })
    let child: ChildProcess
    try {
      child = fork(runner.url, [], {
        execArgv: runner.execArgv,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        serialization: 'advanced',
      })
    } catch (error) {
      this.#resolveExit()
      throw disconnectedError(`The SQLite runner could not be started: ${error instanceof Error ? error.message : String(error)}`, 'DC_RUNNER_ERROR')
    }
    this.#child = child
    this.#stderr = ''
    child.stderr?.on('data', (chunk: Buffer | string) => { this.#stderr = `${this.#stderr}${String(chunk)}`.slice(-8000) })
    child.on('message', (message: RunnerReply) => { this.#onMessage(message) })
    child.on('error', (error: Error) => {
      this.#resolveExit()
      this.#die(disconnectedError(`The SQLite runner failed: ${error.message}`, 'DC_RUNNER_ERROR'), true)
    })
    child.on('exit', (code, signal) => {
      this.#resolveExit()
      if (!this.#expectedExit) {
        const suffix = this.#stderr.trim() === '' ? '' : `: ${this.#stderr.trim().slice(-500)}`
        this.#die(disconnectedError(`The SQLite runner exited unexpectedly (code ${code ?? 'null'}, signal ${signal ?? 'null'})${suffix}`), true)
      } else {
        const error = this.#closedError ?? sessionClosedError('The SQLite runner stopped.')
        this.#closedError = error
        this.#die(error, false)
      }
    })
    const reply = await this.request<RunnerOpenReply>({ kind: 'open', path, readOnly })
    if (reply.kind !== 'open') throw new Error('Unexpected SQLite runner open reply.')
    return reply
  }

  request<T extends RunnerOkReply = RunnerOkReply>(payload: RunnerRequest): Promise<T> {
    if (this.#dead || this.#closedError !== undefined) {
      return Promise.reject(this.#closedError ?? sessionClosedError())
    }
    const child = this.#child
    if (child === undefined || child.connected !== true) {
      return Promise.reject(disconnectedError('The SQLite runner IPC channel is not connected.', 'DC_RUNNER_CLOSED'))
    }
    const id = this.#nextId++
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: (reply) => { resolve(reply as T) }, reject })
      const failSend = (error: unknown): void => {
        const pending = this.#pending.get(id)
        if (pending === undefined) return
        this.#pending.delete(id)
        pending.reject(disconnectedError(`Could not send to the SQLite runner: ${error instanceof Error ? error.message : String(error)}`, 'DC_RUNNER_SEND'))
      }
      try {
        child.send({ id, ...payload }, (error) => { if (error != null) failSend(error) })
      } catch (error) { failSend(error) }
    })
  }

  #onMessage(reply: RunnerReply): void {
    if (reply === null || typeof reply !== 'object' || typeof reply.id !== 'number') return
    const pending = this.#pending.get(reply.id)
    if (pending === undefined) return
    this.#pending.delete(reply.id)
    if (reply.ok) pending.resolve(reply)
    else pending.reject(new RunnerClientError(reply.error))
  }

  #resolveExit(): void {
    if (this.#exited) return
    this.#exited = true
    this.#resolveExitFn?.()
    this.#resolveExitFn = undefined
  }

  #die(error: Error, unexpected: boolean): void {
    if (this.#dead) return
    this.#dead = true
    if (this.#closedError === undefined) this.#closedError = error
    const pending = [...this.#pending.values()]
    this.#pending.clear()
    for (const entry of pending) entry.reject(error)
    if (unexpected && !this.#expectedExit) {
      try { this.#onUnexpectedExit?.(error) } catch { /* handler must not break cleanup */ }
    }
  }

  #waitExit(milliseconds: number): Promise<boolean> {
    if (this.#exited) return Promise.resolve(true)
    const exitPromise = this.#exitPromise
    if (exitPromise === undefined) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve(false)
      }, Math.max(1, milliseconds))
      void exitPromise.then(() => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(true)
      })
    })
  }

  /** Force-stop the runner. Pending requests reject with `error` at once; the process is awaited. */
  async kill(error: Error): Promise<void> {
    this.#expectedExit = true
    if (!this.#dead) this.#die(error, false)
    const child = this.#child
    if (child !== undefined && !this.#exited) {
      try { if (child.exitCode === null && child.signalCode === null) child.kill() } catch { /* already gone */ }
      const exited = await this.#waitExit(2000)
      if (!exited) {
        try { child.kill('SIGKILL') } catch { /* already gone */ }
        await this.#waitExit(1000)
      }
    }
    if (!this.#exited) this.#resolveExit()
    if (this.#closedError === undefined) this.#closedError = error
  }

  /** Gracefully close an idle runner; idempotent. Falls back to a kill after `graceMs`. */
  close(graceMs = 2000): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closePromise = (async () => {
      const child = this.#child
      if (child === undefined) {
        this.#expectedExit = true
        const error = this.#closedError ?? sessionClosedError()
        this.#closedError = error
        this.#die(error, false)
        return
      }
      if (this.#dead) { await (this.#exitPromise ?? Promise.resolve()); return }
      if (this.#pending.size > 0) { await this.kill(sessionClosedError()); return }
      this.#expectedExit = true
      try { await this.request<RunnerCloseReply>({ kind: 'close' }) } catch { /* exit/fallback below */ }
      const exited = await this.#waitExit(graceMs)
      if (!exited) {
        try { child.kill() } catch { /* already gone */ }
        const done = await this.#waitExit(1000)
        if (!done) {
          try { child.kill('SIGKILL') } catch { /* already gone */ }
          await this.#waitExit(1000)
        }
        this.#resolveExit()
      }
      this.#closedError = sessionClosedError()
      this.#die(this.#closedError, false)
    })()
    return this.#closePromise
  }
}

function isTimeoutReason(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && (reason as { name?: unknown }).name === 'TimeoutError'
}

export interface OpenRunnerOptions {
  readonly path: string
  readonly readOnly: boolean
  readonly signal?: AbortSignal
  readonly connectMs?: number
}

/** Spawn a fresh runner, wait for its open reply, and make connect cancellation kill the child. */
export async function openRunnerClient(options: OpenRunnerOptions): Promise<{ client: RunnerClient; version: string }> {
  if (options.signal?.aborted) {
    throw isTimeoutReason(options.signal.reason) ? timeoutError('The SQLite connection timed out.') : cancellationError('connect')
  }
  const connectMs = typeof options.connectMs === 'number' && Number.isFinite(options.connectMs) && options.connectMs > 0
    ? Math.floor(options.connectMs) : 15000
  const client = new RunnerClient()
  let timedOut = false
  const timeout = (): SqliteDriverError => timeoutError(`The SQLite connection timed out after ${connectMs} ms.`)
  const onAbort = (): void => {
    const aborted = isTimeoutReason(options.signal?.reason) ? timeout() : cancellationError('connect')
    void client.kill(aborted).catch(() => undefined)
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => { timedOut = true; void client.kill(timeout()).catch(() => undefined) }, connectMs)
  try {
    const reply = await client.open(options.path, options.readOnly)
    if (timedOut) throw timeout()
    if (options.signal?.aborted) {
      throw isTimeoutReason(options.signal.reason) ? timeout() : cancellationError('connect')
    }
    return { client, version: reply.version }
  } catch (error) {
    const cleanup = timedOut ? timeout() : options.signal?.aborted ? (isTimeoutReason(options.signal.reason) ? timeout() : cancellationError('connect')) : disconnectedError('The SQLite connection could not be opened.', 'DC_CONNECT_FAILED')
    await client.kill(cleanup).catch(() => undefined)
    if (timedOut) throw timeout()
    if (options.signal?.aborted) throw isTimeoutReason(options.signal.reason) ? timeout() : cancellationError('connect')
    throw error
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}
