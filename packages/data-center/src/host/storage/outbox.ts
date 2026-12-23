/**
 * Durable ordered outbox stored inside the same atomic aggregate state as its domain changes.
 * Delivery is at-least-once: handlers must be idempotent, and an entry is removed only after its
 * handler succeeds.
 */
import type { OutboxRecordBase } from '../../shared/types.ts'
import type { StateUnitOfWork } from './state-unit-of-work.ts'

export interface OutboxStateAdapter<S, E extends OutboxRecordBase & { readonly event: unknown }> {
  records(state: S): readonly E[]
  nextSeq(state: S): number
  replace(state: S, records: readonly E[], nextSeq: number): S
}

export class DurableOutbox<S, E extends OutboxRecordBase & { readonly event: unknown }> {
  readonly #uow: StateUnitOfWork<S>
  readonly #adapter: OutboxStateAdapter<S, E>
  readonly #now: () => number
  readonly #listeners = new Set<(record: E) => void>()
  readonly #pending = new Set<Promise<unknown>>()

  constructor(uow: StateUnitOfWork<S>, adapter: OutboxStateAdapter<S, E>, now: () => number) {
    this.#uow = uow
    this.#adapter = adapter
    this.#now = now
    // Aggregate transactions append outbox rows inside the same state record without going
    // through append(); subscribe to the unit of work so those rows wake listeners immediately.
    uow.subscribe(() => {
      const head = this.peek()
      if (head !== undefined) for (const listener of [...this.#listeners]) listener(head)
    })
  }

  peek(): E | undefined {
    return this.#adapter.records(this.#uow.read())[0]
  }

  size(): number {
    return this.#adapter.records(this.#uow.read()).length
  }

  append(event: E['event'], at = this.#now()): Promise<E> {
    const write = this.#uow.transact((state) => {
      const seq = this.#adapter.nextSeq(state)
      const record = {
        schemaVersion: 1, seq, at, attempts: 0, event,
      } as E
      const next = this.#adapter.replace(state, [...this.#adapter.records(state), record], seq + 1)
      return { state: next, result: record }
    })
    this.#track(write)
    return write
  }

  ack(seq: number): Promise<void> {
    const write = this.#uow.transact((state) => {
      const remaining = this.#adapter.records(state).filter((record) => record.seq !== seq)
      return {
        state: this.#adapter.replace(state, remaining, this.#adapter.nextSeq(state)),
        result: undefined,
      }
    })
    this.#track(write)
    return write
  }

  fail(seq: number, error: unknown, nextAttemptAt: number): Promise<void> {
    const message = error instanceof Error ? error.message : String(error)
    const write = this.#uow.transact((state) => {
      const records = this.#adapter.records(state)
      const index = records.findIndex((record) => record.seq === seq)
      if (index < 0) {
        return { state, result: undefined }
      }
      const current = records[index]!
      const failed = {
        ...current, attempts: current.attempts + 1, nextAttemptAt,
        lastError: message.length > 500 ? `${message.slice(0, 497)}...` : message,
      } as E
      const next = records.map((record, candidate) => candidate === index ? failed : record)
      return {
        state: this.#adapter.replace(state, next, this.#adapter.nextSeq(state)),
        result: undefined,
      }
    })
    this.#track(write)
    return write
  }

  subscribe(listener: (record: E) => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  async flush(): Promise<void> {
    await this.#uow.flush()
    await Promise.allSettled([...this.#pending])
  }

  #track(promise: Promise<unknown>): void {
    this.#pending.add(promise)
    void promise.finally(() => { this.#pending.delete(promise) }).catch(() => undefined)
  }
}
