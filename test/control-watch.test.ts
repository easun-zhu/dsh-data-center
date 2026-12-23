/**
 * Control-plane watch: the Host replays delivered invalidation events and reports evicted positions
 * with minSeq; the Client loop consumes them, recovers from a gap via a snapshot refresh and
 * reconnects without timers polling feature lists.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestKernel } from './helpers/kernel.ts'
import { DEFAULT_RUNTIME_CONFIG } from '../packages/data-center/src/host/config.ts'
import { createControlWatch } from '../packages/data-center/src/client/store/control-watch.ts'
import type { ControlInvalidationEvent } from '../packages/data-center/src/shared/types.ts'

const tick = (ms = 2): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function eventually(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (condition()) return
    await tick()
  }
  throw new Error('condition not reached')
}

test('Host watchControl streams delivered invalidation events and ends when aborted', async () => {
  const env = await createTestKernel()
  try {
    const controller = new AbortController()
    const iterator = env.kernel.terminalProcessor.watch(0, controller.signal)[Symbol.asyncIterator]()
    const nextEvent = iterator.next()

    const policy = await env.kernel.policy.get()
    await env.kernel.policy.update({ allowInsert: true }, policy.revision)
    const first = await nextEvent
    assert.equal(first.done, false)
    assert.equal(first.value.kind, 'policy')
    assert.equal(first.value.revision, policy.revision + 1)
    assert.equal(first.value.seq, 1)

    const saved = await env.kernel.connectionService.save({ name: 'watch-db', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const second = await iterator.next()
    assert.equal(second.done, false)
    assert.equal(second.value.kind, 'connection')
    assert.equal(second.value.id, saved.id)
    assert.equal(second.value.seq, 2)

    controller.abort()
    const end = await iterator.next()
    assert.equal(end.done, true)
  } finally { await env.close() }
})

test('Host watchControl reports evicted positions with minSeq and resumes from minSeq - 1', async () => {
  const env = await createTestKernel({ config: { ...DEFAULT_RUNTIME_CONFIG, query: { ...DEFAULT_RUNTIME_CONFIG.query, eventLogEntries: 3 } } })
  try {
    let policy = await env.kernel.policy.get()
    for (let i = 0; i < 5; i += 1) {
      policy = await env.kernel.policy.update({ allowInsert: i % 2 === 0 }, policy.revision)
      await env.kernel.terminalProcessor.drain()
    }
    const status = env.kernel.terminalProcessor.status(0)
    assert.equal(status.resyncRequired, true)
    assert.ok(status.minSeq > 1, 'the oldest events were evicted by the bounded journal')

    const gapController = new AbortController()
    const stale = env.kernel.terminalProcessor.watch(0, gapController.signal)[Symbol.asyncIterator]()
    await assert.rejects(() => stale.next(), (error: { code?: string; details?: { minSeq?: number } }) =>
      error.code === 'database/events-resync-required' && error.details?.minSeq === status.minSeq)
    gapController.abort()

    const controller = new AbortController()
    const resumed = env.kernel.terminalProcessor.watch(status.minSeq - 1, controller.signal)[Symbol.asyncIterator]()
    const event = await resumed.next()
    assert.equal(event.done, false)
    assert.equal(event.value.seq, status.minSeq)
    controller.abort()
    assert.equal((await resumed.next()).done, true)
  } finally { await env.close() }
})

test('Client control watch reconnects after stream end with a fresh cursor and refreshes snapshots', async () => {
  const cursors: number[] = []
  const events: ControlInvalidationEvent[] = []
  let calls = 0
  let resyncs = 0
  const api = {
    watchControl: (afterSeq: number, signal: AbortSignal) => ({
      async *[Symbol.asyncIterator](): AsyncGenerator<ControlInvalidationEvent> {
        calls += 1
        cursors.push(afterSeq)
        if (calls === 1) {
          yield { seq: 1, at: 1, kind: 'connection', id: 'c-1' }
          return // Host restarted: the stream ends normally
        }
        await new Promise<void>((resolve) => { signal.addEventListener('abort', () => resolve(), { once: true }) })
      },
    }),
  }
  const watch = createControlWatch({
    api: api as never,
    onInvalidation: (event) => { events.push(event) },
    onResync: () => { resyncs += 1 },
    reconnectDelayMs: 1,
  })
  watch.start()
  assert.equal(watch.running(), true)
  watch.start()
  assert.equal(calls, 1, 'start is idempotent')
  await eventually(() => calls === 2)
  assert.deepEqual(cursors, [0, 0], 'the reconnect starts from a fresh journal cursor')
  assert.equal(resyncs, 1, 'a reconnect refreshes feature snapshots')
  assert.deepEqual(events.map((event) => event.seq), [1])
  watch.stop()
  assert.equal(watch.running(), false)
})

test('Client control watch refreshes snapshots on resync and resumes from minSeq - 1', async () => {
  const cursors: number[] = []
  const events: number[] = []
  let calls = 0
  let resyncs = 0
  const api = {
    watchControl: (afterSeq: number, signal: AbortSignal) => ({
      async *[Symbol.asyncIterator](): AsyncGenerator<ControlInvalidationEvent> {
        calls += 1
        cursors.push(afterSeq)
        if (calls === 1) throw Object.assign(new Error('gap'), { code: 'database/events-resync-required', details: { minSeq: 4 } })
        yield { seq: 4, at: 1, kind: 'catalog', id: 'c-1' }
        await new Promise<void>((resolve) => { signal.addEventListener('abort', () => resolve(), { once: true }) })
      },
    }),
  }
  const watch = createControlWatch({
    api: api as never,
    onInvalidation: (event) => { events.push(event.seq) },
    onResync: () => { resyncs += 1 },
    reconnectDelayMs: 0,
  })
  watch.start()
  await eventually(() => events.length === 1)
  assert.deepEqual(cursors, [0, 3], 'resumes from minSeq - 1 after the gap refresh')
  assert.equal(resyncs, 1)
  assert.deepEqual(events, [4])
  watch.stop()
})
