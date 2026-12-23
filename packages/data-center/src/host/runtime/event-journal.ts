/**
 * Ordered, bounded event journal shared by runs, transactions, tasks and control-plane
 * invalidation streams. Sequence allocation, eviction and wake-ups live here; consumers only
 * define the event shape and retention policy.
 */
export interface JournalEntry {
  readonly seq: number
  readonly at: number
}

export interface EventJournalLimits<E extends JournalEntry> {
  readonly maxEntries: number
  readonly maxBytes?: number
  readonly ttlMs?: number
  readonly sizeOf?: (event: E) => number
  /** Entries that must survive front trimming (for example the terminal event). */
  readonly keep?: (event: E) => boolean
  /** Releases side indexes that were keyed by an evicted event. */
  readonly onEvict?: (event: E) => void
}

export interface EventJournalSnapshot<E extends JournalEntry> {
  readonly events: readonly E[]
  readonly minSeq: number
  readonly nextSeq: number
  readonly resyncRequired: boolean
}

export interface EventWaiter {
  readonly promise: Promise<void>
  cancel(): void
}

export class EventJournal<E extends JournalEntry> {
  readonly #now: () => number
  readonly #events: E[] = []
  readonly #waiters = new Set<() => void>()
  #nextSeq = 1
  #bytes = 0
  #closed = false

  constructor(now: () => number) {
    this.#now = now
  }

  append(build: (seq: number, at: number) => E, limits: EventJournalLimits<E>): E {
    if (this.#closed) throw new Error('EventJournal is closed.')
    const event = build(this.#nextSeq++, this.#now())
    this.#events.push(event)
    this.#bytes += this.#sizeOf(event, limits)
    this.trim(limits)
    this.#notify()
    return event
  }

  trim(limits: EventJournalLimits<E>): void {
    const maxEntries = Math.max(1, Math.trunc(limits.maxEntries))
    const cutoff = limits.ttlMs === undefined ? undefined : this.#now() - limits.ttlMs
    while (this.#events.length > 1) {
      const first = this.#events[0]!
      const exceedsEntries = this.#events.length > maxEntries
      const exceedsBytes = limits.maxBytes !== undefined && this.#bytes > limits.maxBytes
      const expired = cutoff !== undefined && first.at < cutoff
      if (!exceedsEntries && !exceedsBytes && !expired) break
      if (limits.keep?.(first) === true) break
      const removed = this.#events.shift()!
      this.#bytes -= this.#sizeOf(first, limits)
      limits.onEvict?.(removed)
    }
    if (this.#events.length === 0) this.#bytes = 0
  }

  read(afterSeq: number): EventJournalSnapshot<E> {
    const minSeq = this.#events[0]?.seq ?? this.#nextSeq
    return {
      events: this.#events.filter((event) => event.seq > afterSeq),
      minSeq,
      nextSeq: this.#nextSeq,
      resyncRequired: afterSeq < minSeq - 1,
    }
  }

  /** Subscribe before reading so an append between the read and await cannot be lost. */
  wait(signal: AbortSignal): EventWaiter {
    let settled = false
    let resolveWait!: () => void
    const promise = new Promise<void>((resolve) => { resolveWait = resolve })
    const finish = (): void => {
      if (settled) return
      settled = true
      this.#waiters.delete(finish)
      signal.removeEventListener('abort', finish)
      resolveWait()
    }
    if (this.#closed || signal.aborted) finish()
    else {
      this.#waiters.add(finish)
      signal.addEventListener('abort', finish, { once: true })
    }
    return {
      promise,
      cancel: finish,
    }
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.#notify()
  }

  get size(): number { return this.#events.length }
  get bytes(): number { return this.#bytes }

  #sizeOf(event: E, limits: EventJournalLimits<E>): number {
    return limits.sizeOf?.(event) ?? JSON.stringify(event).length
  }

  #notify(): void {
    for (const wake of [...this.#waiters]) wake()
  }
}
