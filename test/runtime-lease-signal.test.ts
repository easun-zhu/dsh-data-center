/**
 * `SessionRuntime.use()` merges the lease's abort signal into every facet signal (design §3
 * "SessionRuntime: use() 把 lease 级信号并进 facet 调用"): fencing or destroying a lease reaches the
 * in-flight driver call at once, instead of leaving it to the caller's own signal or the deadline.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_RUNTIME_CONFIG } from '../packages/data-center/src/host/config.ts'
import { createTestKernel, type TestKernel } from './helpers/kernel.ts'
import type { FakeSession } from './helpers/fake-driver.ts'

const owner = { kind: 'tab', id: 'tab-1' } as const

async function connection(env: TestKernel) {
  return env.kernel.connectionService.save({ name: 'lease-signal', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
}

async function until(predicate: () => boolean, label: string, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** Resolves true once `signal` aborts (at once when it already has). */
function aborted(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(true)
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(true), { once: true }))
}

test('a lease fenced while a facet call is in flight aborts that call through the merged signal', async () => {
  // A long statement timeout: without the merge the begin below would only end at this deadline.
  const env = await createTestKernel({ config: { ...DEFAULT_RUNTIME_CONFIG, query: { ...DEFAULT_RUNTIME_CONFIG.query, statementTimeoutMs: 10_000 } } })
  try {
    const saved = await connection(env)
    const definition = await env.kernel.resolver.resolve({ connectionId: saved.id })
    let beginSignal: AbortSignal | undefined
    const originalConnect = env.driver.runtime.connect.bind(env.driver.runtime)
    env.driver.runtime.connect = async (request) => {
      const session = await originalConnect(request) as FakeSession
      // A driver that honours its signal: it ends the call when the signal aborts, nothing else stops it.
      session.transaction.begin = async (signal) => {
        beginSignal = signal
        await aborted(signal)
        throw Object.assign(new Error('the driver saw the abort'), { name: 'AbortError' })
      }
      return session
    }
    const pending = env.kernel.transactionsManager.begin(definition, owner)
    await until(() => beginSignal !== undefined, 'the begin call to reach the driver')
    const invalidation = env.kernel.invalidateConnection(saved.id)
    await assert.rejects(pending, (error: { code?: string }) => error.code === 'database/cancelled')
    await invalidation
    assert.equal(beginSignal?.aborted, true)
    assert.equal(env.kernel.transactionsManager.list().length, 0)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('use() hands the operation and every facet a signal that follows both the lease and the caller signal', async () => {
  const env = await createTestKernel()
  try {
    const saved = await connection(env)
    const definition = await env.kernel.resolver.resolve({ connectionId: saved.id })
    // Capture the signal a facet method actually receives.
    let facetSignal: AbortSignal | undefined
    const originalConnect = env.driver.runtime.connect.bind(env.driver.runtime)
    env.driver.runtime.connect = async (request) => {
      const session = await originalConnect(request) as FakeSession
      const originalProbe = session.probe.bind(session)
      session.probe = async (signal) => { facetSignal = signal; return originalProbe(signal) }
      return session
    }
    const lease = await env.kernel.sessionRuntime.acquire(definition, 'browse', owner)
    const session = env.driver.runtime.opened.at(-1) as FakeSession

    // The caller's signal reaches the operation and the facet; the lease itself stays usable.
    const caller = new AbortController()
    let operationSignal: AbortSignal | undefined
    await env.kernel.sessionRuntime.use(lease, async (operations, signal) => {
      operationSignal = signal
      await operations.probe(caller.signal)
    }, { signal: caller.signal, timeoutMs: 5_000 })
    assert.equal(operationSignal?.aborted, false)
    assert.equal(facetSignal?.aborted, false)
    caller.abort()
    assert.equal(operationSignal?.aborted, true, 'the operation signal follows the caller signal')
    assert.equal(facetSignal?.aborted, true, 'the facet signal follows it too')
    assert.equal(session.closed, false, 'a caller abort alone leaves the lease usable')

    // Fencing the lease aborts the next in-flight operation's signal without any caller signal.
    const fenced = env.kernel.sessionRuntime.use(lease, (_session, signal) => aborted(signal), { timeoutMs: 5_000 })
    env.kernel.sessionRuntime.fenceLease(lease, 'user')
    await assert.rejects(fenced, (error: { code?: string }) => error.code === 'database/cancelled')
    assert.equal(session.cancelCalls, 1, 'fencing told the driver to cancel')
    await env.kernel.sessionRuntime.destroy(lease, 'shutdown')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})
