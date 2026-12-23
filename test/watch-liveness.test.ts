import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestKernel } from './helpers/kernel.ts'
import { DEFAULT_RUNTIME_CONFIG } from '../packages/data-center/src/host/config.ts'

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function nextWithin<T>(request: Promise<IteratorResult<T>>, ms: number, controller: AbortController, label: string): Promise<IteratorResult<T>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { controller.abort(); reject(new Error(`watch stalled before ${label}`)) }, ms)
    request.then(
      (result) => { clearTimeout(timer); resolve(result) },
      (error: unknown) => { clearTimeout(timer); reject(error) },
    )
  })
}

async function waitFor(predicate: () => boolean, label: string, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await pause(5)
  }
}

test('ExecutionSupervisor.watch re-reads the journal after a yield so events emitted while the consumer is busy are delivered', async () => {
  const env = await createTestKernel({ behavior: { slowMs: 60_000 } })
  const controller = new AbortController()
  try {
    const saved = await env.kernel.connectionService.save({ name: '运行库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const started = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT SLOW' }, { kind: 'user', id: 'u' })
    const iterator = env.kernel.query.watch(started.runId, 0, controller.signal)[Symbol.asyncIterator]()
    try {
      const first = await nextWithin(iterator.next(), 2_000, controller, 'first run event')
      assert.equal(first.done, false)
      // Cancel to completion while the consumer is idle between next() calls.
      assert.equal(env.kernel.supervisor.cancel(started.runId, 'user').accepted, true)
      const terminal = await env.kernel.supervisor.waitForTerminal(started.runId)
      assert.equal(terminal.state, 'cancelled')
      const types: string[] = []
      for (;;) {
        const next = await nextWithin(iterator.next(), 2_000, controller, 'run events after the pause')
        if (next.done) break
        types.push(next.value.type)
        if (next.value.type === 'run/terminal') break
      }
      assert.ok(types.includes('run/terminal'), `watch delivered the terminal event emitted during the pause (saw: ${types.join(', ')})`)
      assert.ok(types.includes('run/stopping'), `watch delivered the stopping event emitted during the pause (saw: ${types.join(', ')})`)
    } finally {
      controller.abort()
      await iterator.return?.()
    }
  } finally { await env.close() }
})

test('TaskCenter.watch re-reads the journal after a yield so events emitted while the consumer is busy are delivered', async () => {
  const env = await createTestKernel({
    behavior: { slowMs: 60_000 },
    config: { tasks: { ...DEFAULT_RUNTIME_CONFIG.tasks, maxConcurrent: 1, queueMax: 4 } },
  })
  const controller = new AbortController()
  try {
    const saved = await env.kernel.connectionService.save({ name: '导出库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id }
    const blocker = await env.kernel.tasks.startExport({ target, sql: 'SELECT SLOW', format: 'csv' })
    const queued = await env.kernel.tasks.startExport({ target, sql: 'SELECT SLOW', format: 'csv' })
    assert.equal(queued.state, 'queued')
    const iterator = env.kernel.tasks.watch(queued.id, 0, controller.signal)[Symbol.asyncIterator]()
    try {
      const first = await nextWithin(iterator.next(), 2_000, controller, 'queued task event')
      assert.equal(first.done, false)
      if (!first.done) {
        assert.equal(first.value.type, 'task/state')
        if (first.value.type === 'task/state') assert.equal(first.value.state, 'queued')
      }
      // Free the slot while the consumer is idle: the queued task starts running.
      await env.kernel.tasks.cancel(blocker.id)
      await waitFor(() => env.kernel.tasks.get(queued.id).task.state === 'running', 'the queued task to start')
      const second = await nextWithin(iterator.next(), 2_000, controller, 'running task event')
      assert.equal(second.done, false)
      if (!second.done) {
        assert.equal(second.value.type, 'task/state')
        if (second.value.type === 'task/state') assert.equal(second.value.state, 'running')
      }
    } finally {
      controller.abort()
      await iterator.return?.()
      await env.kernel.tasks.cancel(queued.id)
      await waitFor(() => ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(env.kernel.tasks.get(queued.id).task.state), 'the queued task to finish')
    }
  } finally { await env.close() }
})
