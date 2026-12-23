/**
 * Atomic aggregate + outbox commit over one durable state record.
 *
 * The storage-domain library exposes single-key atomic writes, not cross-key transactions. The
 * control and workspace domains therefore keep one versioned state record per domain: an
 * aggregate mutation and the outbox rows it emits become one table update, so a crash can expose
 * either neither or both, never a committed aggregate with a missing event.
 */
import type { ZodType } from 'zod'
import type { KvTableLike } from './spec.ts'

export interface StateChange<S, R> {
  readonly state: S
  readonly result: R
}

export class StateUnitOfWork<S> {
  readonly #table: KvTableLike<S>
  readonly #key: string
  readonly #initial: S
  readonly #schema: ZodType<S>
  #tail: Promise<void> = Promise.resolve()
  readonly #listeners = new Set<() => void>()

  constructor(table: KvTableLike<S>, key: string, initial: S, schema: ZodType<S>) {
    this.#table = table
    this.#key = key
    this.#initial = schema.parse(initial)
    this.#schema = schema
  }

  read(): S {
    return this.#table.get(this.#key) ?? this.#initial
  }

  transact<R>(mutate: (current: S) => StateChange<S, R>): Promise<R> {
    const run = async (): Promise<R> => {
      const current = this.#table.get(this.#key)
      let result!: R
      if (current === undefined) {
        const change = mutate(this.#initial)
        const next = this.#schema.parse(change.state)
        result = change.result
        await this.#table.put(this.#key, next)
      } else {
        await this.#table.update(this.#key, (stored) => {
          const change = mutate(stored)
          result = change.result
          return this.#schema.parse(change.state)
        })
      }
      this.#notify()
      return result
    }
    const next = this.#tail.then(run, run)
    this.#tail = next.then(() => undefined, () => undefined)
    return next
  }

  async flush(): Promise<void> {
    await this.#tail
  }

  /** Notified after every successful commit, so outbox readers can wake without polling. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) listener()
  }
}
