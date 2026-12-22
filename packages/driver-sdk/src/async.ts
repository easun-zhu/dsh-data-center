/**
 * Promise plumbing shared by every driver's connect / cancel / close paths. Nothing here opens a
 * socket; the driver supplies the work and the cleanup hooks.
 */
import { cancelledFault, timeoutFault, type DriverFault } from './errors.ts'

/** True when `promise` settled within `ms`; the promise's rejection is always consumed. */
export function settleWithin(promise: Promise<unknown>, ms: number, onTimeout?: () => void): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { onTimeout?.() } catch { /* the timeout path must still settle */ }
      resolve(false)
    }, Math.max(0, ms))
    timer.unref?.()
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(true)
    }
    promise.then(finish, finish)
  })
}

export type Settled<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }

export interface RaceAbortOptions<T> {
  /** Called once when the signal fired first (including when it was already aborted). */
  readonly onAbort?: () => void
  /** Rejection reason for an abort; defaults to a `cancelled` DriverFault. */
  readonly abortedError?: () => DriverFault
  /** Deadline in milliseconds; when it fires first the race rejects with `timeoutError`. */
  readonly timeoutMs?: number
  /** Rejection reason for a deadline; defaults to a `timeout` DriverFault. */
  readonly timeoutError?: () => DriverFault
  /** Called once when the deadline fired first (drop a socket that stopped answering, …). */
  readonly onTimeout?: () => void
  /**
   * How a lost race's work ends: called with the late settlement so the driver can release what the
   * work produced (a connection that finished connecting after the caller stopped waiting, …).
   */
  readonly onLate?: (settled: Settled<T>) => void
}

/**
 * Await `work`, but stop waiting as soon as `signal` aborts or the optional deadline passes. The work itself is
 * never cancelled by this helper: a lost race has its rejection consumed and its settlement handed to `onLate`,
 * so the driver decides how to stop the underlying operation (break, destroy, kill) in `onAbort`.
 */
export function raceAbort<T>(work: Promise<T>, signal: AbortSignal | undefined, options: RaceAbortOptions<T> = {}): Promise<T> {
  if (signal === undefined && options.timeoutMs === undefined) return work
  return new Promise<T>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', onSignal)
    }
    const lose = (reason: DriverFault, hook: (() => void) | undefined): void => {
      if (settled) return
      settled = true
      cleanup()
      try { hook?.() } catch { /* a cleanup hook must not mask the cancellation */ }
      const onLate = options.onLate
      if (onLate !== undefined) {
        work.then(
          (value) => { try { onLate({ ok: true, value }) } catch { /* best effort */ } },
          (error: unknown) => { try { onLate({ ok: false, error }) } catch { /* best effort */ } },
        )
      } else {
        work.catch(() => undefined)
      }
      reject(reason)
    }
    const onSignal = (): void => { lose((options.abortedError ?? cancelledFault)(), options.onAbort) }
    const onTimeout = (): void => {
      const timeoutError = options.timeoutError
      lose(timeoutError === undefined ? timeoutFault('The operation timed out.') : timeoutError(), options.onTimeout)
    }
    if (signal !== undefined) {
      if (signal.aborted) { onSignal(); return }
      signal.addEventListener('abort', onSignal, { once: true })
    }
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(onTimeout, Math.max(1, options.timeoutMs))
      timer.unref?.()
    }
    work.then(
      (value) => { if (settled) return; settled = true; cleanup(); resolve(value) },
      (error: unknown) => { if (settled) return; settled = true; cleanup(); reject(error) },
    )
  })
}

/**
 * End a resource gracefully, but stop waiting after `graceMs` and destroy it. Destroying is a last
 * resort: the graceful end gets another `destroyGraceMs` to finish before we give up on it.
 */
export async function closeWithGrace(
  close: () => Promise<void>, destroy: () => void, graceMs = 800, destroyGraceMs = 250,
): Promise<void> {
  const ending = Promise.resolve().then(() => close()).then(() => undefined, () => undefined)
  if (await settleWithin(ending, graceMs)) return
  try { destroy() } catch { /* already gone */ }
  await settleWithin(ending, destroyGraceMs)
}
