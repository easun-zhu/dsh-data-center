import test from 'node:test'
import assert from 'node:assert/strict'
import type { TransactionEvent } from '../packages/data-center/src/shared/types.ts'
import { DEFAULT_RUNTIME_CONFIG } from '../packages/data-center/src/host/config.ts'
import { createTestKernel } from './helpers/kernel.ts'

async function nextWhere(afterSeq: number, watch: (signal: AbortSignal) => AsyncIterable<TransactionEvent>, predicate: (event: TransactionEvent) => boolean): Promise<TransactionEvent> {
  const controller = new AbortController()
  try {
    for await (const event of watch(controller.signal)) {
      if (event.seq > afterSeq && predicate(event)) return event
    }
  } finally { controller.abort() }
  throw new Error('watch ended before the expected event')
}

function nextWithin<T>(request: Promise<IteratorResult<T>>, ms: number, controller: AbortController, label: string): Promise<IteratorResult<T>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { controller.abort(); reject(new Error(`timed out waiting for ${label}`)) }, ms)
    request.then(
      (result) => { clearTimeout(timer); resolve(result) },
      (error: unknown) => { clearTimeout(timer); reject(error) },
    )
  })
}

test('transaction state changes are journaled: begin, user commit, idle rollback and loss replay from afterSeq', async () => {
  const env = await createTestKernel({ config: { transactions: { idleMs: 30_000 } } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '事务库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id }
    const watch = (signal: AbortSignal) => env.kernel.transactionsManager.watch(0, signal)

    const tx = await env.kernel.transactionsManager.begin(await env.kernel.resolver.resolve(target), { kind: 'tab', id: 't1' })
    assert.equal(tx.aborted, false)
    assert.deepEqual(tx.savepoints, [])
    const began = await nextWhere(0, watch, (event) => event.transactionId === tx.id)
    assert.equal(began.type, 'tx/state')
    assert.equal(began.state, 'active')
    assert.equal(began.action, 'begin')
    assert.equal(began.aborted, false, 'every event carries the aborted flag as of the change')

    const settled = await env.kernel.transactionsManager.commit(tx.id)
    assert.equal(settled.state, 'disposed')
    assert.equal(settled.outcome, 'COMMIT')
    const committed = await nextWhere(began.seq, watch, (event) => event.transactionId === tx.id)
    assert.equal(committed.action, 'commit')
    assert.equal(committed.state, 'disposed')
    assert.equal(committed.outcome, 'COMMIT')

    // Idle rollback is the sweeper's doing, not the user's.
    const idle = await env.kernel.transactionsManager.begin(await env.kernel.resolver.resolve(target), { kind: 'tab', id: 't2' })
    await env.kernel.transactionsManager.sweep(Date.now() + 60_000)
    const rolled = await nextWhere(committed.seq, watch, (event) => event.transactionId === idle.id && event.action === 'idle-rollback')
    assert.equal(rolled.state, 'disposed')
    assert.equal(env.kernel.transactionsManager.get(idle.id), undefined, 'a settled transaction is cleaned up')

    // Invalidation loses the transaction with the reason attached.
    const lostTx = await env.kernel.transactionsManager.begin(await env.kernel.resolver.resolve(target), { kind: 'tab', id: 't3' })
    await env.kernel.transactionsManager.invalidateConnection(saved.id)
    const lostEvent = await nextWhere(rolled.seq, watch, (event) => event.transactionId === lostTx.id && event.action === 'lost')
    assert.equal(lostEvent.state, 'lost')
    assert.equal(lostEvent.error?.code, 'database/tx-lost')

    const status = env.kernel.transactionsManager.status(0)
    assert.equal(status.resyncRequired, false)
    assert.ok(status.nextSeq > 1)
    assert.ok(status.events.length >= 5)
  } finally { await env.close() }
})

test('watchTransactions follows live changes and ends when the manager shuts down', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '事务库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const controller = new AbortController()
    const seen: string[] = []
    const follower = (async () => { for await (const event of env.kernel.transactions.watch(0, controller.signal)) seen.push(`${event.transactionId}:${event.action}`) })()
    const tx = await env.kernel.transactions.begin({ connectionId: saved.id }, { kind: 'tab', id: 't1' })
    await env.kernel.transactions.rollback(tx.id)
    const deadline = Date.now() + 2000
    while (seen.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.deepEqual(seen, [`${tx.id}:begin`, `${tx.id}:rollback`])
    controller.abort()
    await follower
  } finally { await env.close() }
})

test('transactions.watch re-reads the journal after a yield so events emitted while the consumer is busy are delivered', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '事务库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const definition = await env.kernel.resolver.resolve({ connectionId: saved.id })
    const tx = await env.kernel.transactionsManager.begin(definition, { kind: 'tab', id: 'watch-race' })
    const controller = new AbortController()
    const iterator = env.kernel.transactionsManager.watch(0, controller.signal)[Symbol.asyncIterator]()
    try {
      const first = await nextWithin(iterator.next(), 2_000, controller, 'begin event')
      assert.equal(first.done, false)
      if (!first.done) assert.equal(first.value.action, 'begin')
      // Settle the transaction while the consumer is busy and no next() is in flight: the old
      // implementation only subscribed after draining its snapshot and lost this wake-up.
      await env.kernel.transactionsManager.rollback(tx.id)
      const second = await nextWithin(iterator.next(), 2_000, controller, 'rollback emitted during the pause')
      assert.equal(second.done, false)
      if (!second.done) {
        assert.equal(second.value.action, 'rollback')
        assert.ok(second.value.seq > first.value.seq)
      }
    } finally {
      controller.abort()
      await iterator.return?.()
    }
  } finally { await env.close() }
})

test('transactions.watch reports resync-required with minSeq and replays from minSeq - 1', async () => {
  const env = await createTestKernel({ config: { query: { ...DEFAULT_RUNTIME_CONFIG.query, eventLogEntries: 1 } } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '事务库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const definition = await env.kernel.resolver.resolve({ connectionId: saved.id })
    await env.kernel.transactionsManager.begin(definition, { kind: 'tab', id: 'evict-1' })
    await env.kernel.transactionsManager.begin(definition, { kind: 'tab', id: 'evict-2' })
    const status = env.kernel.transactionsManager.status(0)
    assert.equal(status.resyncRequired, true)
    assert.ok(status.minSeq > 1, 'the first begin was evicted from the journal')
    await assert.rejects(
      async () => { for await (const _event of env.kernel.transactionsManager.watch(0, new AbortController().signal)) { /* drained */ } },
      (error: { code?: string; details?: { minSeq?: number } }) => error.code === 'database/events-resync-required' && error.details?.minSeq === status.minSeq,
    )
    const controller = new AbortController()
    const iterator = env.kernel.transactionsManager.watch(status.minSeq - 1, controller.signal)[Symbol.asyncIterator]()
    try {
      const replay = await nextWithin(iterator.next(), 2_000, controller, 'retained event')
      assert.equal(replay.done, false)
      if (!replay.done) assert.equal(replay.value.seq, status.minSeq)
    } finally {
      controller.abort()
      await iterator.return?.()
    }
  } finally { await env.close() }
})

test('transactions.watch removes its abort subscription when the consumer stops early', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '事务库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const tx = await env.kernel.transactions.begin({ connectionId: saved.id }, { kind: 'tab', id: 'cleanup' })
    assert.equal(tx.state, 'active')
    const controller = new AbortController()
    let listeners = 0
    const signal = {
      get aborted() { return controller.signal.aborted },
      addEventListener: (type: string, listener: EventListener, options?: AddEventListenerOptions) => {
        if (type === 'abort') listeners += 1
        controller.signal.addEventListener(type, listener, options)
      },
      removeEventListener: (type: string, listener: EventListener) => {
        if (type === 'abort') listeners -= 1
        controller.signal.removeEventListener(type, listener)
      },
    } as unknown as AbortSignal
    const iterator = env.kernel.transactionsManager.watch(0, signal)[Symbol.asyncIterator]()
    const first = await nextWithin(iterator.next(), 2_000, controller, 'begin event')
    assert.equal(first.done, false)
    await iterator.return?.()
    assert.equal(listeners, 0, 'closing the iterator releases its abort listener')
  } finally { await env.close() }
})
