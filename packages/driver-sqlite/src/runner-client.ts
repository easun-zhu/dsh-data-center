/**
 * Host-side owner of one child-process SQLite runner over the SDK's JSON-lines sidecar client.
 *
 * The runner is spawned as `process.execPath [...execArgv, <script>]` (never `fork`, which cannot
 * pass a script path together with Node flags); `ELECTRON_RUN_AS_NODE=1` keeps an Electron host
 * honest. `idleMs: 0` because the session owns the runner's lifetime, and the graceful-close frame
 * is the SDK's own `{ kind: 'shutdown' }`, which `serveSidecar` answers before the runner exits.
 */
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { SidecarClient } from '@dsh-data-center/driver-sdk/runtime'
import type { JsonObject } from '@dsh-data-center/driver-sdk/wire'
import { DEFAULT_BUSY_TIMEOUT_MS, type RunnerOpenReply } from './protocol.ts'
import { DriverFault, cancellationError, disconnectedError, openFailure, timeoutError } from './errors.ts'

export interface RunnerScript { readonly url: URL; readonly execArgv: string[] }

/** Prefer the bundled runner next to driver.js, then source-checkout TypeScript fallback. */
export function resolveRunnerScript(): RunnerScript {
  const here = new URL('./', import.meta.url)
  const candidates: RunnerScript[] = [
    { url: new URL('sqlite-runner.js', here), execArgv: ['--no-warnings'] },
    { url: new URL('runner.ts', here), execArgv: ['--no-warnings', '--experimental-strip-types'] },
    { url: new URL('../src/runner.ts', here), execArgv: ['--no-warnings', '--experimental-strip-types'] },
  ]
  for (const candidate of candidates) if (existsSync(candidate.url)) return candidate
  throw new DriverFault('unknown', 'The SQLite runner script was not found next to the driver bundle.', {
    driverCode: 'DC_RUNNER_NOT_FOUND', retryable: false,
  })
}

/** One runner process = one SQLite session; the SDK client is the whole transport. */
export type RunnerClient = SidecarClient

/** Builds the sidecar client for one runner script; `start()` spawns it. */
export function createRunnerClient(runner: RunnerScript): RunnerClient {
  return new SidecarClient({
    spawn: {
      command: process.execPath,
      args: [...runner.execArgv, fileURLToPath(runner.url)],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    },
    idleMs: 0,
    shutdownRequest: { kind: 'shutdown' },
    label: 'SQLite runner',
  })
}

function isTimeoutReason(reason: unknown): boolean {
  return typeof reason === 'object' && reason !== null && (reason as { name?: unknown }).name === 'TimeoutError'
}

export interface OpenRunnerOptions {
  readonly path: string
  readonly readOnly: boolean
  readonly busyTimeoutMs?: number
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
  const client = createRunnerClient(resolveRunnerScript())
  let timedOut = false
  const timeout = (): DriverFault => timeoutError(`The SQLite connection timed out after ${connectMs} ms.`)
  const onAbort = (): void => {
    const aborted = isTimeoutReason(options.signal?.reason) ? timeout() : cancellationError('connect')
    void client.kill(aborted).catch(() => undefined)
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => { timedOut = true; void client.kill(timeout()).catch(() => undefined) }, connectMs)
  try {
    await client.start()
    const reply = await client.request<JsonObject>({
      kind: 'open', path: options.path, readOnly: options.readOnly, busyTimeoutMs: options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS,
    }) as unknown as RunnerOpenReply
    if (timedOut) throw timeout()
    if (options.signal?.aborted) {
      throw isTimeoutReason(options.signal.reason) ? timeout() : cancellationError('connect')
    }
    if (reply.kind !== 'open') throw new DriverFault('protocol', 'Unexpected SQLite runner open reply.', { driverCode: 'DC_PROTOCOL' })
    return { client, version: reply.version }
  } catch (error) {
    const fallback = disconnectedError('The SQLite connection could not be opened.', 'DC_CONNECT_FAILED')
    const cleanup = timedOut ? timeout() : options.signal?.aborted ? (isTimeoutReason(options.signal.reason) ? timeout() : cancellationError('connect')) : fallback
    await client.kill(cleanup).catch(() => undefined)
    if (timedOut) throw timeout()
    if (options.signal?.aborted) throw isTimeoutReason(options.signal.reason) ? timeout() : cancellationError('connect')
    // The runner's own failure (a missing file is SQLITE_CANTOPEN, a locked file SQLITE_BUSY) keeps
    // its code and is classified at the open stage: only here may CANTOPEN end the connection.
    throw openFailure(error, fallback)
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}
