/**
 * JSON-lines sidecar client — the one way a DriverPack talks to a helper process that owns the
 * database library (SQLite's `node:sqlite` runner, a JDBC bridge JVM). The protocol is deliberately
 * small so any language can serve it:
 *
 *   request   one line of JSON on stdin:   `{ "id": 1, ...payload }`
 *   reply     one line of JSON on stdout:  `{ "id": 1, "ok": true, ...body }`
 *                                       or `{ "id": 1, "ok": false, "error": { "message": "…", ... } }`
 *
 * `id` matches replies to requests; a reply without a pending request is dropped. The client bounds
 * everything it buffers: a frame over `maxFrameBytes` is a protocol failure that disconnects the
 * sidecar, a request over its `timeoutMs` rejects with `timeout` (the process is left alone — the
 * driver decides whether to kill it), and an unexpected exit rejects every pending request with
 * `disconnect`. An idle sidecar exits by itself after `idleMs` (0 keeps it forever).
 *
 * Nothing here knows SQL or CellValues: payloads are plain JSON objects; bytes travel as base64.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { settleWithin } from './async.ts'
import { DriverFault, timeoutFault } from './errors.ts'
import type { JsonObject, JsonValue } from './wire.ts'

/** The failure payload of an `ok: false` reply, as the sidecar wrote it. */
export class SidecarReplyError extends Error {
  readonly reply: JsonObject
  constructor(error: JsonObject) {
    super(typeof error.message === 'string' ? error.message : 'The sidecar reported a failure without a message.')
    this.name = 'SidecarReplyError'
    this.reply = error
  }
}

export interface SidecarSpawn {
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
}

export interface SidecarOptions {
  readonly spawn: SidecarSpawn
  /** Largest accepted reply line in bytes; a longer line is a protocol failure. Default 64 MiB. */
  readonly maxFrameBytes?: number
  /** Exit after this many idle milliseconds (no pending request); 0 keeps the process. Default 60 000. */
  readonly idleMs?: number
  /** Characters of stderr kept for failure messages. Default 4 000. */
  readonly stderrTailChars?: number
  /** Name used in failure messages (`SQLite runner`, `JDBC bridge`). Default `sidecar`. */
  readonly label?: string
  /** Graceful shutdown request sent before the process is killed (`{ kind: 'shutdown' }`); omit when the sidecar has none. */
  readonly shutdownRequest?: JsonObject
}

export interface SidecarRequestOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  /**
   * Called with the frame id when this request is abandoned by its signal or timeout. A caller can
   * send a cooperative cancel frame containing that id without blocking the sidecar's reader thread.
   */
  readonly onAbort?: (requestId: number) => void
}

interface Pending {
  readonly resolve: (reply: JsonObject) => void
  readonly reject: (error: Error) => void
}

const DEFAULT_MAX_FRAME_BYTES = 64 * 1024 * 1024
const DEFAULT_IDLE_MS = 60_000

function isRecord(value: unknown): value is JsonObject { return typeof value === 'object' && value !== null && !Array.isArray(value) }

export class SidecarClient {
  #child: ChildProcessWithoutNullStreams | undefined
  readonly #pending = new Map<number, Pending>()
  #nextId = 1
  #stderr = ''
  #buffer = ''
  #exited = false
  #dead = false
  #expectedExit = false
  #closedError: Error | undefined
  #exitPromise: Promise<void> | undefined
  #resolveExit: (() => void) | undefined
  #closePromise: Promise<void> | undefined
  #startPromise: Promise<void> | undefined
  #idleTimer: ReturnType<typeof setTimeout> | undefined
  #maxFrameBytes: number
  #idleMs: number
  #stderrTailChars: number
  #label: string
  readonly #options: SidecarOptions
  #onUnexpectedExit: ((error: DriverFault) => void) | undefined

  constructor(options: SidecarOptions) {
    this.#options = options
    this.#maxFrameBytes = options.maxFrameBytes !== undefined && Number.isFinite(options.maxFrameBytes) && options.maxFrameBytes > 0
      ? Math.floor(options.maxFrameBytes) : DEFAULT_MAX_FRAME_BYTES
    this.#idleMs = options.idleMs !== undefined && Number.isFinite(options.idleMs) && options.idleMs >= 0 ? Math.floor(options.idleMs) : DEFAULT_IDLE_MS
    this.#stderrTailChars = options.stderrTailChars ?? 4000
    this.#label = options.label ?? 'sidecar'
  }

  get started(): boolean { return this.#child !== undefined }
  get dead(): boolean { return this.#dead }
  get idleExited(): boolean { return this.#dead && this.#closedError instanceof DriverFault && this.#closedError.driverCode === 'DC_SIDECAR_IDLE' }
  get failure(): Error | undefined { return this.#closedError }
  get stderrTail(): string { return this.#stderr.slice(-this.#stderrTailChars) }
  get pendingCount(): number { return this.#pending.size }
  set onUnexpectedExit(handler: ((error: DriverFault) => void) | undefined) { this.#onUnexpectedExit = handler }

  /** Spawns the process. Resolves once it is running; a spawn failure is a `disconnect` fault. */
  start(): Promise<void> {
    if (this.#dead) return Promise.reject(this.#closedError ?? sessionClosedFault())
    if (this.#startPromise !== undefined) return this.#startPromise
    if (this.#child !== undefined) return Promise.resolve()
    this.#exitPromise = new Promise<void>((resolve) => { this.#resolveExit = resolve })
    let child: ChildProcessWithoutNullStreams
    try {
      const { spawn: spec } = this.#options
      child = spawn(spec.command, [...(spec.args ?? [])], {
        env: spec.env ?? process.env, cwd: spec.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      }) as ChildProcessWithoutNullStreams
    } catch (error) {
      this.#resolveExitFn()
      const fault = new DriverFault('disconnect', `The ${this.#label} could not be started: ${error instanceof Error ? error.message : String(error)}`, { driverCode: 'DC_SIDECAR_SPAWN' })
      this.#die(fault, false)
      return Promise.reject(fault)
    }
    this.#child = child
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { this.#stderr = `${this.#stderr}${chunk}`.slice(-Math.max(this.#stderrTailChars * 2, 8000)) })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.#onStdout(chunk))
    child.on('error', (error) => {
      this.#resolveExitFn()
      this.#die(new DriverFault('disconnect', `The ${this.#label} failed: ${error.message}`, { driverCode: 'DC_SIDECAR_ERROR' }), true)
    })
    child.on('exit', (code, signal) => {
      this.#resolveExitFn()
      if (!this.#expectedExit) {
        const tail = this.#stderr.trim()
        const suffix = tail === '' ? '' : `: ${tail.slice(-500)}`
        this.#die(new DriverFault('disconnect', `The ${this.#label} exited unexpectedly (code ${code ?? 'null'}, signal ${signal ?? 'null'})${suffix}`, { driverCode: 'DC_SIDECAR_EXIT' }), true)
      } else {
        this.#closedError ??= sessionClosedFault()
        this.#die(this.#closedError, false)
      }
    })
    child.stdin.on('error', () => { /* an EPIPE after the sidecar died is reported through the exit handler */ })
    this.#armIdle()
    const spawned = new Promise<void>((resolve, reject) => {
      let settled = false
      child.once('spawn', () => {
        if (settled) return
        settled = true
        resolve()
      })
      child.once('error', (error) => {
        if (settled) return
        settled = true
        reject(this.#closedError ?? new DriverFault('disconnect', `The ${this.#label} could not be started: ${error.message}`, { driverCode: 'DC_SIDECAR_SPAWN' }))
      })
    })
    this.#startPromise = spawned.then(() => {
      if (this.#dead) throw this.#closedError ?? sessionClosedFault()
    })
    return this.#startPromise
  }

  /** Sends one request and resolves with the reply body (every field but `id` and `ok`). */
  request<T extends JsonObject = JsonObject>(payload: JsonObject, options: SidecarRequestOptions = {}): Promise<T> {
    if (this.#dead) return Promise.reject(this.#closedError ?? sessionClosedFault())
    if (options.signal?.aborted) return Promise.reject(cancelledFault())
    if (Object.prototype.hasOwnProperty.call(payload, 'id') || Object.prototype.hasOwnProperty.call(payload, 'ok')) {
      return Promise.reject(new DriverFault('protocol', `A ${this.#label} request payload cannot set reserved fields "id" or "ok".`, { driverCode: 'DC_SIDECAR_RESERVED_FIELD' }))
    }
    const child = this.#child
    if (child === undefined) return Promise.reject(new DriverFault('protocol', `The ${this.#label} was not started.`, { driverCode: 'DC_SIDECAR_NOT_STARTED' }))
    this.#disarmIdle()
    const id = this.#nextId++
    const line = `${JSON.stringify({ ...payload, id })}\n`
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const settle = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        this.#armIdle()
      }
      const onAbort = (): void => {
        const pending = this.#pending.get(id)
        if (pending === undefined) return
        this.#pending.delete(id)
        settle()
        pending.reject(cancelledFault())
        try { options.onAbort?.(id) } catch { /* cancellation is best-effort; the request already settled */ }
      }
      this.#pending.set(id, {
        resolve: (reply) => {
          settle()
          const { id: _id, ok: _ok, ...body } = reply
          resolve(body as T)
        },
        reject: (error) => { settle(); reject(error) },
      })
      if (options.signal !== undefined) options.signal.addEventListener('abort', onAbort, { once: true })
      if (options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          const pending = this.#pending.get(id)
          if (pending === undefined) return
          this.#pending.delete(id)
          settle()
          pending.reject(timeoutFault(`The ${this.#label} did not answer within ${Math.floor(options.timeoutMs!)} ms.`))
          try { options.onAbort?.(id) } catch { /* cancellation is best-effort; the request already settled */ }
        }, Math.floor(options.timeoutMs))
        timer.unref?.()
      }
      try {
        child.stdin.write(line, (error) => {
          if (error === null || error === undefined) return
          const pending = this.#pending.get(id)
          if (pending === undefined) return
          this.#pending.delete(id)
          settle()
          pending.reject(new DriverFault('disconnect', `Could not write to the ${this.#label}: ${error.message}`, { driverCode: 'DC_SIDECAR_SEND' }))
        })
      } catch (error) {
        const pending = this.#pending.get(id)
        if (pending === undefined) return
        this.#pending.delete(id)
        settle()
        pending.reject(new DriverFault('disconnect', `Could not write to the ${this.#label}: ${error instanceof Error ? error.message : String(error)}`, { driverCode: 'DC_SIDECAR_SEND' }))
      }
    })
  }

  #onStdout(chunk: string): void {
    this.#buffer += chunk
    for (;;) {
      const newline = this.#buffer.indexOf('\n')
      if (newline < 0) break
      const line = this.#buffer.slice(0, newline).trim()
      this.#buffer = this.#buffer.slice(newline + 1)
      if (line === '') continue
      this.#dispatch(line)
      if (this.#dead) { this.#buffer = ''; return }
    }
    if (Buffer.byteLength(this.#buffer, 'utf8') > this.#maxFrameBytes) {
      this.#buffer = ''
      this.#protocolFailure(`The ${this.#label} sent a frame larger than ${this.#maxFrameBytes} bytes.`)
    }
  }

  /** A reply the client cannot trust ends the sidecar: every pending request rejects and the process is killed. */
  #protocolFailure(message: string): void {
    const fault = new DriverFault('protocol', message, { driverCode: 'DC_SIDECAR_FRAME' })
    this.#die(fault, true)
    void this.close(0).catch(() => undefined)
  }

  #dispatch(line: string): void {
    if (Buffer.byteLength(line, 'utf8') > this.#maxFrameBytes) {
      this.#protocolFailure(`The ${this.#label} sent a frame larger than ${this.#maxFrameBytes} bytes.`)
      return
    }
    let frame: unknown
    try { frame = JSON.parse(line) } catch {
      this.#protocolFailure(`The ${this.#label} sent a frame that is not JSON.`)
      return
    }
    if (!isRecord(frame) || typeof frame.id !== 'number') return
    const pending = this.#pending.get(frame.id)
    if (pending === undefined) return
    this.#pending.delete(frame.id)
    if (frame.ok === true && isRecord(frame)) pending.resolve(frame)
    else pending.reject(new SidecarReplyError(isRecord(frame.error) ? frame.error : { message: 'The sidecar reported a failure without an error object.' }))
  }

  #armIdle(): void {
    this.#disarmIdle()
    if (this.#idleMs <= 0 || this.#dead || this.#pending.size > 0) return
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined
      if (this.#dead || this.#pending.size > 0) return
      const fault = new DriverFault('disconnect', `The ${this.#label} exited after ${this.#idleMs} ms without a request.`, { driverCode: 'DC_SIDECAR_IDLE' })
      this.#die(fault, false)
      void this.close(500).catch(() => undefined)
    }, this.#idleMs)
    this.#idleTimer.unref?.()
  }

  #disarmIdle(): void {
    if (this.#idleTimer !== undefined) { clearTimeout(this.#idleTimer); this.#idleTimer = undefined }
  }

  #resolveExitFn(): void {
    if (this.#exited) return
    this.#exited = true
    this.#resolveExit?.()
    this.#resolveExit = undefined
  }

  #die(error: Error, unexpected: boolean): void {
    if (this.#dead) return
    this.#dead = true
    this.#disarmIdle()
    if (this.#closedError === undefined) this.#closedError = error
    const pending = [...this.#pending.values()]
    this.#pending.clear()
    for (const entry of pending) entry.reject(this.#closedError)
    if (unexpected && !this.#expectedExit) {
      try { this.#onUnexpectedExit?.(this.#closedError instanceof DriverFault ? this.#closedError : new DriverFault('disconnect', this.#closedError.message)) } catch { /* the handler must not break cleanup */ }
    }
  }

  async #waitExit(milliseconds: number): Promise<boolean> {
    if (this.#exited) return true
    const exitPromise = this.#exitPromise
    if (exitPromise === undefined) return true
    return await settleWithin(exitPromise, milliseconds)
  }

  #killProcess(): void {
    const child = this.#child
    if (child === undefined || this.#exited) return
    try { if (child.exitCode === null && child.signalCode === null) child.kill() } catch { /* already gone */ }
  }

  #killHard(): void {
    const child = this.#child
    if (child === undefined || this.#exited) return
    try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') } catch { /* already gone */ }
  }

  /** Common tail of kill/close: send an optional shutdown request, wait, kill, wait again. */
  async #shutdown(error: Error, graceMs: number): Promise<void> {
    this.#expectedExit = true
    this.#disarmIdle()
    if (!this.#dead) this.#die(error, false)
    const child = this.#child
    if (child !== undefined && !this.#exited) {
      const shutdown = this.#options.shutdownRequest
      if (shutdown !== undefined && child.stdin.writable) {
        try { child.stdin.write(`${JSON.stringify({ id: this.#nextId++, ...shutdown })}\n`) } catch { /* the exit path below still applies */ }
      }
      const exited = await this.#waitExit(graceMs)
      if (!exited) {
        this.#killProcess()
        if (!await this.#waitExit(1000)) {
          this.#killHard()
          await this.#waitExit(1000)
        }
      }
    }
    this.#resolveExitFn()
    this.#closedError ??= error
  }

  /** Force-stop at once: pending requests reject with `error` immediately; the process is awaited. */
  kill(error: Error): Promise<void> {
    this.#disarmIdle()
    if (!this.#dead) this.#die(error, false)
    const child = this.#child
    if (child === undefined || this.#exited) { this.#resolveExitFn(); return Promise.resolve() }
    if (this.#closePromise !== undefined) return this.#closePromise
    this.#closePromise = (async () => {
      this.#expectedExit = true
      this.#killProcess()
      if (!await this.#waitExit(2000)) {
        this.#killHard()
        await this.#waitExit(1000)
      }
      this.#resolveExitFn()
      this.#closedError ??= error
    })()
    return this.#closePromise
  }

  /** Graceful end of an idle sidecar: shutdown request, then kill after `graceMs`; idempotent. */
  close(graceMs = 2000): Promise<void> {
    if (this.#closePromise !== undefined) return this.#closePromise
    const child = this.#child
    if (child === undefined) {
      this.#disarmIdle()
      this.#expectedExit = true
      this.#die(this.#closedError ?? sessionClosedFault(), false)
      this.#closePromise = Promise.resolve()
      return this.#closePromise
    }
    if (this.#pending.size > 0 && !this.#dead) return this.kill(this.#closedError ?? sessionClosedFault())
    this.#closePromise = this.#shutdown(this.#closedError ?? sessionClosedFault(), graceMs)
    return this.#closePromise
  }
}

function sessionClosedFault(): DriverFault {
  return new DriverFault('disconnect', 'The sidecar is closed.', { driverCode: 'DC_SIDECAR_CLOSED' })
}

function cancelledFault(): DriverFault {
  return new DriverFault('cancelled', 'The sidecar request was cancelled.', { driverCode: 'DC_CANCELLED' })
}

/* -------------------------------------------------------------------------- */
/* Server-side helpers (for sidecars written in TypeScript)                   */
/* -------------------------------------------------------------------------- */

/** Reads JSON-lines requests from `input`, calls `handle` for each and writes one reply line per request. */
export async function serveSidecar(
  input: Readable,
  output: Writable,
  handle: (payload: JsonObject, write: (frame: JsonValue) => void) => Promise<JsonObject | void> | JsonObject | void,
  options: { readonly onShutdown?: () => void | Promise<void> } = {},
): Promise<void> {
  const write = (frame: JsonValue): void => { output.write(`${JSON.stringify(frame)}\n`) }
  let buffer = ''
  input.setEncoding('utf8')
  for await (const chunk of input) {
    buffer += chunk
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline < 0) break
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line === '') continue
      let frame: unknown
      try { frame = JSON.parse(line) } catch { continue }
      if (!isRecord(frame) || typeof frame.id !== 'number') continue
      if (frame.kind === 'shutdown') {
        await options.onShutdown?.()
        write({ id: frame.id, ok: true })
        return
      }
      try {
        const body = await handle(frame, write)
        const { id: _ignoredId, ok: _ignoredOk, ...rest } = body ?? {}
        write({ ...rest, id: frame.id, ok: true })
      } catch (error) {
        write({ id: frame.id, ok: false, error: error instanceof Error ? { message: error.message, ...errorDetails(error) } : { message: String(error) } })
      }
    }
  }
  await options.onShutdown?.()
}

function errorDetails(error: Error & { code?: unknown; errcode?: unknown; errstr?: unknown }): JsonObject {
  const details: Record<string, JsonValue> = {}
  if (typeof error.code === 'string' || typeof error.code === 'number') details.code = error.code
  if (typeof error.errcode === 'number') details.errcode = error.errcode
  if (typeof error.errstr === 'string') details.errstr = error.errstr
  return details
}
