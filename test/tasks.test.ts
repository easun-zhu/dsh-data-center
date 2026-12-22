import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestKernel } from './helpers/kernel.ts'

async function waitTask(env: Awaited<ReturnType<typeof createTestKernel>>, id: string) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const view = env.kernel.tasks.get(id as never).task
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(view.state)) return view
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('task did not finish')
}

test('export task streams from a continuation, writes an artifact, and can be downloaded and deleted', async () => {
  const env = await createTestKernel({ behavior: { rows: 12_000 } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '导出库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const started = await env.kernel.tasks.startExport({ target: { connectionId: saved.id }, sql: 'SELECT MANY', format: 'csv', filename: 'numbers.csv' })
    assert.equal(started.state === 'queued' || started.state === 'running', true)
    const done = await waitTask(env, started.id)
    assert.equal(done.state, 'succeeded')
    assert.equal(done.counters.rows, 12_000)
    const artifacts = env.kernel.tasks.artifacts(started.id)
    assert.equal(artifacts.length, 1)
    const artifact = artifacts[0]!
    assert.equal(artifact.filename, 'numbers.csv')
    assert.equal(artifact.state, 'ready')
    assert.ok(artifact.bytes > 0)
    let text = ''
    const controller = new AbortController()
    const owner = { kind: 'user', id: 'local' } as const
    await assert.rejects(() => (async () => { for await (const _ of env.kernel.tasks.download({ artifactId: artifact.id }, { kind: 'user', id: 'someone-else' }, controller.signal)) { /* empty */ } })(), (error: { code?: string }) => error.code === 'database/permission-denied', 'another owner cannot download the artifact')
    for await (const chunk of env.kernel.tasks.download({ artifactId: artifact.id }, owner, controller.signal)) {
      text += Buffer.from(chunk.base64, 'base64').toString('utf8')
    }
    const lines = text.trimEnd().split('\n')
    assert.equal(lines.length, 12_001)
    assert.equal(lines[0], 'n')
    assert.equal(lines.at(-1), '11999')
    assert.equal(env.kernel.connections.metrics().openSessions, 0)

    await env.kernel.tasks.deleteArtifact(artifact.id)
    assert.equal(env.kernel.tasks.artifacts(started.id).length, 0)
    await assert.rejects(() => (async () => { for await (const _ of env.kernel.tasks.download({ artifactId: artifact.id }, owner, controller.signal)) { /* empty */ } })(), (error: { code?: string }) => error.code === 'database/artifact-not-found')
  } finally { await env.close() }
})

test('export rejects non-read statements before creating a task', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '导出库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    await assert.rejects(() => env.kernel.tasks.startExport({ target: { connectionId: saved.id }, sql: 'DELETE FROM t', format: 'csv' }), (error: { code?: string }) => error.code === 'database/permission-denied')
    assert.equal(env.kernel.tasks.list().tasks.length, 0)
  } finally { await env.close() }
})
