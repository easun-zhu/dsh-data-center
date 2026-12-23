/**
 * Deterministic virtual time for runtime state-machine tests.
 *
 * The scheduler implements the same RuntimeScheduler surface as DeadlineScheduler, but timers only
 * fire when the test advances the clock. Every timer callback is followed by a full microtask
 * drain (setImmediate checkpoint) so promise chains that arm the next deadline are observed before
 * the next due timer is chosen.
 */
import { CapacityLedger } from '../../packages/data-center/src/host/runtime/capacity-ledger.ts'
import type { DeadlineHandle, DeadlineOutcome, RuntimeScheduler } from '../../packages/data-center/src/host/runtime/deadline.ts'
import type { RuntimeEnvironment, RuntimeLogger } from '../../packages/data-center/src/host/runtime/environment.ts'

const checkpoint = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve) })

export class VirtualClock {
  #now: number
  constructor(start = 0) { this.#now = start }
  now(): number { return this.#now }
  /** Only the scheduler moves the clock; exposed so a test can align other injected clocks. */
  set(ms: number): void { this.#now = Math.max(this.#now, ms) }
}

interface ScheduledTimer {
  readonly id: number
  at: number
  readonly everyMs?: number
  readonly callback: () => void
  cancelled: boolean
}

export class VirtualScheduler implements RuntimeScheduler {
  readonly #clock: VirtualClock
  readonly #timers = new Set<ScheduledTimer>()
  #seq = 0
  #disposed = false

  constructor(clock: VirtualClock) { this.#clock = clock }

  get pending(): number { return this.#timers.size }

  setTimeout(callback: () => void, ms: number): DeadlineHandle {
    return this.#schedule(callback, ms, undefined)
  }

  setInterval(callback: () => void, ms: number): DeadlineHandle {
    return this.#schedule(callback, ms, Math.max(1, ms))
  }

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

  dispose(): void {
    this.#disposed = true
    for (const timer of this.#timers) timer.cancelled = true
    this.#timers.clear()
  }

  /**
   * Advance virtual time by `ms`, firing every timer that becomes due in chronological order
   * (ties keep scheduling order). A timer armed by a callback within the same window fires too.
   */
  async advance(ms: number): Promise<void> {
    await this.flush()
    const target = this.#clock.now() + Math.max(0, ms)
    for (;;) {
      const next = this.#nextDue(target)
      if (next === undefined) break
      this.#clock.set(next.at)
      if (next.everyMs === undefined) this.#timers.delete(next)
      else next.at += next.everyMs
      next.callback()
      await this.flush()
    }
    this.#clock.set(target)
    await this.flush()
  }

  /** Let already-scheduled promise continuations settle without moving time. */
  async flush(): Promise<void> { await checkpoint() }

  #nextDue(target: number): ScheduledTimer | undefined {
    let best: ScheduledTimer | undefined
    for (const timer of this.#timers) {
      if (timer.cancelled || timer.at > target) continue
      if (best === undefined || timer.at < best.at || (timer.at === best.at && timer.id < best.id)) best = timer
    }
    return best
  }

  #schedule(callback: () => void, ms: number, everyMs: number | undefined): DeadlineHandle {
    if (this.#disposed) return { clear: () => undefined }
    const timer: ScheduledTimer = {
      id: ++this.#seq, at: this.#clock.now() + Math.max(1, ms), callback, cancelled: false,
      ...(everyMs === undefined ? {} : { everyMs }),
    }
    this.#timers.add(timer)
    return {
      clear: () => {
        timer.cancelled = true
        this.#timers.delete(timer)
      },
    }
  }
}

export interface VirtualHarness {
  readonly environment: RuntimeEnvironment
  readonly clock: VirtualClock
  readonly scheduler: VirtualScheduler
  advance(ms: number): Promise<void>
  flush(): Promise<void>
}

export function createVirtualEnvironment(options: { readonly start?: number; readonly logger?: RuntimeLogger } = {}): VirtualHarness {
  const clock = new VirtualClock(options.start ?? 0)
  const scheduler = new VirtualScheduler(clock)
  let seq = 0
  const environment: RuntimeEnvironment = {
    clock,
    scheduler,
    ids: { next: (prefix) => `${prefix}_${++seq}` },
    random: {
      uuid: () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
      bytes: (size) => new Uint8Array(size),
    },
    capacity: new CapacityLedger(),
    logger: options.logger ?? {},
    dispose: () => scheduler.dispose(),
  }
  return {
    environment, clock, scheduler,
    advance: (ms) => scheduler.advance(ms),
    flush: () => scheduler.flush(),
  }
}
