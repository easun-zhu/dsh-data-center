/**
 * The single owner of every timer in the runtime layer. Components never call setTimeout directly:
 * a timer created here is unref'd (never keeps the process alive), is cleared on dispose, and
 * `race` runs an `onTimeout` hook so a caller holding a physical resource aborts and destroys it
 * instead of merely stopping to wait for it.
 */
export interface DeadlineHandle {
  readonly clear: () => void
}

export type DeadlineOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly timedOut: true }

/**
 * The scheduling surface injected through RuntimeEnvironment. Production uses DeadlineScheduler;
 * tests may substitute a deterministic virtual scheduler to drive deadlines exactly.
 */
export interface RuntimeScheduler {
  /** Milliseconds until `callback`; never keeps the process alive; cleared by dispose(). */
  setTimeout(callback: () => void, ms: number): DeadlineHandle
  setInterval(callback: () => void, ms: number): DeadlineHandle
  readonly pending: number
  race<T>(work: Promise<T>, ms: number, onTimeout?: () => void): Promise<DeadlineOutcome<T>>
  dispose(): void
}

function unref(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  ;(timer as unknown as { unref?: () => void }).unref?.()
}

/** Node clamps any larger delay to 1 ms (TimeoutOverflowWarning); a longer request means "no deadline". */
export const MAX_TIMER_MS = 2 ** 31 - 1

export class DeadlineScheduler implements RuntimeScheduler {
  readonly #timers = new Set<ReturnType<typeof setTimeout>>()
  readonly #intervals = new Set<ReturnType<typeof setInterval>>()
  #disposed = false

  /** Milliseconds until `callback`; never keeps the process alive; cleared by dispose(). */
  setTimeout(callback: () => void, ms: number): DeadlineHandle {
    if (this.#disposed) return { clear: () => undefined }
    const timer = setTimeout(() => { this.#timers.delete(timer); callback() }, Math.min(MAX_TIMER_MS, Math.max(1, ms)))
    unref(timer)
    this.#timers.add(timer)
    return { clear: () => { clearTimeout(timer); this.#timers.delete(timer) } }
  }

  setInterval(callback: () => void, ms: number): DeadlineHandle {
    if (this.#disposed) return { clear: () => undefined }
    const timer = setInterval(callback, Math.min(MAX_TIMER_MS, Math.max(1, ms)))
    unref(timer)
    this.#intervals.add(timer)
    return { clear: () => { clearInterval(timer); this.#intervals.delete(timer) } }
  }

  get pending(): number { return this.#timers.size + this.#intervals.size }

  /**
   * Resolve with the work's value, or with `timedOut` once the deadline passes. `onTimeout` runs
   * exactly once at the deadline so the owner can abort/destroy. A rejection of the work itself is
   * rethrown to the caller (never confused with a timeout).
   */
  race<T>(work: Promise<T>, ms: number, onTimeout?: () => void): Promise<DeadlineOutcome<T>> {
    return new Promise<DeadlineOutcome<T>>((resolve, reject) => {
      let settled = false
      const timer = this.setTimeout(() => {
        if (settled) return
        settled = true
        try { onTimeout?.() } catch { /* the hook never decides the outcome */ }
        resolve({ ok: false, timedOut: true })
      }, ms)
      work.then(
        (value) => { if (settled) return; settled = true; timer.clear(); resolve({ ok: true, value }) },
        (error) => { if (settled) return; settled = true; timer.clear(); reject(error) },
      )
    })
  }

  /** Clear every pending timer. The scheduler is unusable afterwards. */
  dispose(): void {
    this.#disposed = true
    for (const timer of this.#timers) clearTimeout(timer)
    for (const timer of this.#intervals) clearInterval(timer)
    this.#timers.clear()
    this.#intervals.clear()
  }
}
