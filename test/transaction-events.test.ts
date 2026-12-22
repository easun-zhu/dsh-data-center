import test from 'node:test'
import assert from 'node:assert/strict'
import type { TransactionEvent } from '../packages/data-center/src/shared/types.ts'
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

test('transaction state changes are journaled: begin, user commit, idle rollback and loss replay from afterSeq', async () => {
  const env = await createTestKernel({ config: { transactions: { idleMs: 30_000 } } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '事务库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id }
    const watch = (signal: AbortSignal) => env.kernel.transactionsManager.watch(0, signal)

    const tx = await env.kernel.transactionsManager.begin(await env.kernel.resolver.resolve(target), { kind: 'tab', id: 't1' })
    const began = await nextWhere(0, watch, (event) => event.transactionId === tx.id)
    assert.equal(began.type, 'tx/state')
    assert.equal(began.state, 'active')
    assert.equal(began.action, 'begin')

    const settled = await env.kernel.transactionsManager.commit(tx.id)
    assert.equal(settled.state, 'disposed')
    const committed = await nextWhere(began.seq, watch, (event) => event.transactionId === tx.id)
    assert.equal(committed.action, 'commit')
    assert.equal(committed.state, 'disposed')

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
