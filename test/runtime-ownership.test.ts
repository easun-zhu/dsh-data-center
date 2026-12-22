import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestKernel } from './helpers/kernel.ts'

const alice = { kind: 'user' as const, id: 'alice' }
const bob = { kind: 'user' as const, id: 'bob' }
const permissionDenied = (error: { code?: string }): boolean => error.code === 'database/permission-denied'

test('runs, results and transactions enforce their owner in application and runtime methods', async () => {
  const env = await createTestKernel({ behavior: { rows: 4 } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '所有权', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const started = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT OWNED' }, alice)
    const terminal = await env.kernel.supervisor.waitForTerminal(started.runId)
    const resultId = terminal.resultIds[0]!

    assert.equal(env.kernel.query.status(started.runId, 0, alice).run.owner.id, 'alice')
    await assert.rejects(async () => env.kernel.query.status(started.runId, 0, bob), permissionDenied)
    assert.throws(() => env.kernel.query.cancel(started.runId, bob), permissionDenied)
    assert.throws(() => env.kernel.query.page({ resultId, offset: 0, limit: 10 }, bob), permissionDenied)
    await assert.rejects(async () => env.kernel.query.fetchMore({ resultId }, bob), permissionDenied)
    await assert.rejects(async () => env.kernel.query.releaseResult({ resultId }, bob), permissionDenied)
    await assert.rejects(async () => env.kernel.query.releaseRunResults(started.runId, bob), permissionDenied)

    const tx = await env.kernel.transactions.begin({ connectionId: saved.id }, alice)
    assert.equal(env.kernel.transactions.list(bob).length, 0)
    assert.equal(env.kernel.transactions.list(alice)[0]?.id, tx.id)
    assert.throws(() => env.kernel.transactions.get(tx.id, bob), permissionDenied)
    await assert.rejects(() => env.kernel.transactions.commit(tx.id, bob), permissionDenied)
    await assert.rejects(
      () => env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT 1', transactionId: tx.id }, bob),
      permissionDenied,
    )
    assert.equal((await env.kernel.transactions.rollback(tx.id, alice)).state, 'disposed')
  } finally { await env.close() }
})

test('task views, artifacts, cancellation and downloads are visible only to the task owner', async () => {
  const env = await createTestKernel({ behavior: { rows: 5 } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '导出所有权', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const task = await env.kernel.tasks.startExport({ target: { connectionId: saved.id }, sql: 'SELECT MANY', format: 'csv' }, alice)
    const deadline = Date.now() + 5_000
    let status = env.kernel.tasks.get(task.id, alice)
    while (!['succeeded', 'failed', 'cancelled', 'interrupted'].includes(status.task.state) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      status = env.kernel.tasks.get(task.id, alice)
    }
    assert.equal(status.task.state, 'succeeded')
    const artifact = status.task.artifacts[0]!
    assert.equal(env.kernel.tasks.list(bob).tasks.length, 0)
    assert.throws(() => env.kernel.tasks.get(task.id, bob), permissionDenied)
    assert.throws(() => env.kernel.tasks.artifacts(task.id, bob), permissionDenied)
    await assert.rejects(() => env.kernel.tasks.cancel(task.id, bob), permissionDenied)
    await assert.rejects(() => env.kernel.tasks.deleteArtifact(artifact.id, bob), permissionDenied)
    await assert.rejects(async () => {
      for await (const _chunk of env.kernel.tasks.download({ artifactId: artifact.id }, bob, new AbortController().signal)) { /* empty */ }
    }, permissionDenied)
    assert.equal(env.kernel.tasks.artifacts(task.id, alice).length, 1, 'a denied delete leaves the artifact intact')
    await env.kernel.tasks.deleteArtifact(artifact.id, alice)
    assert.equal(env.kernel.tasks.artifacts(task.id, alice).length, 0)
  } finally { await env.close() }
})

test('an edit preview is owned by its preparer and another caller cannot consume it', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '预览所有权', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const preview = await env.kernel.edit.preview({
      target: { connectionId: saved.id }, object: { namespace: ['main'], name: 'items' },
      operation: { kind: 'update', key: { id: { kind: 'int64', value: '1' } }, values: { name: { kind: 'text', value: 'owner' } } },
    }, alice)
    await assert.rejects(() => env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest }, bob), permissionDenied)
    assert.equal((await env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest }, alice)).applied, true)
  } finally { await env.close() }
})
