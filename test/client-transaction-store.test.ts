import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseClientError } from '../packages/data-center/src/client/generated-api.ts'
import { createTransactionStore } from '../packages/data-center/src/client/store/transactionStore.ts'
import type { TransactionEvent } from '../packages/data-center/src/shared/types.ts'

const txEvent = (seq: number): TransactionEvent => ({
  seq, at: seq, traceId: 'tr_test_trace_0001', type: 'tx/state', transactionId: 'tx_1' as never, state: 'active', action: 'begin',
})

function within<T>(promise: Promise<T>, ms: number, controller: AbortController, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { controller.abort(); reject(new Error(`timed out waiting for ${label}`)) }, ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error) },
    )
  })
}

async function waitUntil(predicate: () => boolean, label: string, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const unused = async (): Promise<never> => { throw new Error('unexpected call') }

test('transaction watch heals an initial afterSeq=0 resync from details.minSeq and receives events', async () => {
  const controller = new AbortController()
  const watched: number[] = []
  let listCalls = 0
  let arrived!: () => void
  const delivered = new Promise<void>((resolve) => { arrived = resolve })
  const api = {
    beginTransaction: unused, commitTransaction: unused, rollbackTransaction: unused,
    listTransactions: async () => { listCalls += 1; return [] },
    watchTransactions: (afterSeq: number, signal: AbortSignal) => {
      watched.push(afterSeq)
      return (async function* (): AsyncGenerator<TransactionEvent> {
        if (afterSeq === 0) throw new DatabaseClientError('database/events-resync-required', 'Some transaction events were evicted.', { minSeq: 7 })
        if (afterSeq === 6) {
          yield txEvent(7)
          arrived()
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      })()
    },
  }
  const store = createTransactionStore({ api: api as never, ui: { notify: () => undefined }, onError: () => undefined })
  const watching = store.watch(controller.signal)
  try {
    await within(delivered, 2_000, controller, 'an event after the resync')
    await waitUntil(() => listCalls >= 2, 'both reloads')
    assert.deepEqual(watched.slice(0, 2), [0, 6], 'the retry resumes at minSeq - 1 instead of 0')
    assert.equal(watched.slice(1).includes(0), false, 'the evicted cursor is never retried')
  } finally {
    controller.abort()
    await watching
  }
})

test('transaction watch reads minSeq from a wrapped cause and resumes without a retry delay', async () => {
  const controller = new AbortController()
  const watched: number[] = []
  let arrived!: () => void
  const delivered = new Promise<void>((resolve) => { arrived = resolve })
  const api = {
    beginTransaction: unused, commitTransaction: unused, rollbackTransaction: unused,
    listTransactions: async () => [],
    watchTransactions: (afterSeq: number, signal: AbortSignal) => {
      watched.push(afterSeq)
      return (async function* (): AsyncGenerator<TransactionEvent> {
        if (afterSeq === 0) {
          throw new Error('stream wrapper', {
            cause: new DatabaseClientError('database/events-resync-required', 'Some transaction events were evicted.', { minSeq: 4 }),
          })
        }
        if (afterSeq === 3) {
          yield txEvent(4)
          arrived()
        }
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      })()
    },
  }
  const store = createTransactionStore({ api: api as never, ui: { notify: () => undefined }, onError: () => undefined })
  const started = Date.now()
  const watching = store.watch(controller.signal)
  try {
    await within(delivered, 2_000, controller, 'an event after the wrapped resync')
    assert.deepEqual(watched.slice(0, 2), [0, 3])
    assert.ok(Date.now() - started < 800, 'resuming with minSeq does not wait for the 1s backoff')
  } finally {
    controller.abort()
    await watching
  }
})

test('transaction watch backs off when a resync error has no usable minSeq', async () => {
  const controller = new AbortController()
  const watched: number[] = []
  let firstAttempt = 0
  let secondAttempt = 0
  const api = {
    beginTransaction: unused, commitTransaction: unused, rollbackTransaction: unused,
    listTransactions: async () => [],
    watchTransactions: (afterSeq: number, signal: AbortSignal) => {
      watched.push(afterSeq)
      const attempt = watched.length
      if (attempt === 1) firstAttempt = Date.now()
      if (attempt === 2) secondAttempt = Date.now()
      return (async function* (): AsyncGenerator<TransactionEvent> {
        if (attempt === 1) throw new DatabaseClientError('database/events-resync-required', 'Some transaction events were evicted.', {})
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => { resolve() }, { once: true })
        })
      })()
    },
  }
  const store = createTransactionStore({ api: api as never, ui: { notify: () => undefined }, onError: () => undefined })
  const watching = store.watch(controller.signal)
  try {
    await waitUntil(() => watched.length >= 2, 'the backed-off retry', 3_000)
    assert.ok(secondAttempt - firstAttempt >= 800, `the retry was delayed (${secondAttempt - firstAttempt}ms)`)
  } finally {
    controller.abort()
    await watching
  }
})
