import test from 'node:test'
import assert from 'node:assert/strict'
import { withRuntimeDeadline } from '../packages/data-center/src/host/application/runtime-time.ts'
import { createVirtualEnvironment } from './helpers/virtual-time.ts'

test('application deadlines are armed and cleared only through the injected virtual scheduler', async () => {
  const virtual = createVirtualEnvironment()
  let aborted = false
  const pending = withRuntimeDeadline(virtual.environment, 100, (signal) => new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      aborted = true
      reject(signal.reason)
    }, { once: true })
  }))
  const outcome = pending.then(() => undefined, (error: Error) => error.name)
  await virtual.advance(99)
  assert.equal(aborted, false)
  assert.equal(virtual.scheduler.pending, 1)
  await virtual.advance(1)
  assert.equal(await outcome, 'TimeoutError')
  assert.equal(aborted, true)
  assert.equal(virtual.scheduler.pending, 0)

  const completed = await withRuntimeDeadline(virtual.environment, 100, async () => 'done')
  assert.equal(completed, 'done')
  assert.equal(virtual.scheduler.pending, 0, 'a completed application call leaves no ambient timer behind')
  virtual.environment.dispose()
})
