import test from 'node:test'
import assert from 'node:assert/strict'
import type { RuntimeKernel } from '../packages/data-center/src/host/kernel.ts'
import { createTestKernel, type TestKernel } from './helpers/kernel.ts'

async function openLease(kernel: RuntimeKernel) {
  const saved = await kernel.connectionService.save({ name: 'db', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
  const definition = await kernel.resolver.resolve({ connectionId: saved.id })
  return kernel.connections.acquire(definition, 'ephemeral-run', { kind: 'user', id: 'u' })
}

const request = (sql: string) => ({ sql, maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: new AbortController().signal })

test('a not-found error is an ordinary failure: the session stays usable and nothing is destroyed', async () => {
  const env: TestKernel = await createTestKernel({ behavior: { failOnExecuteCall: 1, failWithCode: '42P01' } })
  try {
    const lease = await openLease(env.kernel)
    await assert.rejects(
      () => env.kernel.connections.execute(lease, request('SELECT * FROM missing_table')),
      (error: { code?: string; details?: { kind?: string } }) => error.code === 'database/not-found' && error.details?.kind === 'not-found',
    )
    const outcome = await env.kernel.connections.execute(lease, request('SELECT ONE'))
    assert.ok(outcome.rows.length >= 1, 'the same physical session served the next statement')
    await env.kernel.connections.release(lease, 'released')
  } finally { await env.close() }
})

test('a disconnect still marks the session broken so it is never reused', async () => {
  const env: TestKernel = await createTestKernel({ behavior: { failOnExecuteCall: 1, failWithCode: '08006' } })
  try {
    const lease = await openLease(env.kernel)
    await assert.rejects(() => env.kernel.connections.execute(lease, request('SELECT ONE')), (error: { details?: { kind?: string } }) => error.details?.kind === 'disconnect')
    await assert.rejects(() => env.kernel.connections.execute(lease, request('SELECT ONE')), (error: { code?: string; details?: { reason?: string } }) => error.code === 'database/driver' && error.details?.reason === 'session-broken')
    await assert.rejects(() => env.kernel.connections.use(lease, async () => 'used'), (error: { code?: string }) => error.code === 'database/driver', 'no operation runs on a broken session')
    assert.equal(env.kernel.connections.catalogFacet(lease)?.namespaces !== undefined, true, 'the facet itself stays reachable so its owner can still close cursors')
    await env.kernel.connections.destroy(lease, 'shutdown')
    assert.equal(env.kernel.connections.metrics().openSessions, 0)
  } finally { await env.close() }
})
