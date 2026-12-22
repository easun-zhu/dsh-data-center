import test from 'node:test'
import assert from 'node:assert/strict'
import { createExportWriter } from '../packages/data-center/src/host/runtime/export-writer.ts'
import type { TaskArtifact } from '../packages/data-center/src/shared/types.ts'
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
    const lines = text.split('\r\n')
    // CSV carries a UTF-8 BOM and CRLF line endings: Excel on Windows reads it as UTF-8.
    assert.equal(lines.length, 12_002)
    assert.equal(lines[0], '\uFEFFn')
    assert.equal(lines.at(-2), '11999')
    assert.equal(lines.at(-1), '')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)

    await env.kernel.tasks.deleteArtifact(artifact.id)
    assert.equal(env.kernel.tasks.artifacts(started.id).length, 0)
    await assert.rejects(() => (async () => { for await (const _ of env.kernel.tasks.download({ artifactId: artifact.id }, owner, controller.signal)) { /* empty */ } })(), (error: { code?: string }) => error.code === 'database/artifact-not-found')
  } finally { await env.close() }
})

async function downloadText(env: Awaited<ReturnType<typeof createTestKernel>>, artifact: TaskArtifact): Promise<string> {
  let text = ''
  for await (const chunk of env.kernel.tasks.download({ artifactId: artifact.id }, { kind: 'user', id: 'local' }, new AbortController().signal)) text += Buffer.from(chunk.base64, 'base64').toString('utf8')
  return text
}

test('export formats: json array, grouped INSERT statements through the dialect literal, and insert needs a table', async () => {
  const env = await createTestKernel({ behavior: { rows: 5 } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '导出库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id }
    await assert.rejects(() => env.kernel.tasks.startExport({ target, sql: 'SELECT MANY', format: 'insert' }), (error: { code?: string }) => error.code === 'database/bad-request')

    const json = await env.kernel.tasks.startExport({ target, sql: 'SELECT MANY', format: 'json' })
    assert.equal((await waitTask(env, json.id)).state, 'succeeded')
    const jsonArtifact = env.kernel.tasks.artifacts(json.id)[0]!
    assert.equal(jsonArtifact.mime, 'application/json;charset=utf-8')
    assert.ok(jsonArtifact.filename.endsWith('.json'))
    const parsed = JSON.parse(await downloadText(env, jsonArtifact)) as { n: { kind: string; value: string } }[]
    assert.equal(parsed.length, 5)
    assert.deepEqual(parsed[0], { n: { kind: 'int64', value: '0' } })

    const insert = await env.kernel.tasks.startExport({ target, sql: 'SELECT MANY', format: 'insert', table: 'nums', rowsPerInsert: 3 })
    assert.equal((await waitTask(env, insert.id)).state, 'succeeded')
    const sql = await downloadText(env, env.kernel.tasks.artifacts(insert.id)[0]!)
    assert.equal(sql, '-- 3 row(s) per statement\nINSERT INTO "nums" ("n") VALUES\n(0),\n(1),\n(2);\nINSERT INTO "nums" ("n") VALUES\n(3),\n(4);\n')

    const qualified = await env.kernel.tasks.startExport({ target, sql: 'SELECT ONE', format: 'insert', table: 'shop.app.items' })
    assert.equal((await waitTask(env, qualified.id)).state, 'succeeded')
    const qualifiedSql = await downloadText(env, env.kernel.tasks.artifacts(qualified.id)[0]!)
    assert.equal(qualifiedSql, '-- 100 row(s) per statement\nINSERT INTO "shop"."app"."items" ("n") VALUES\n(0);\n')
  } finally { await env.close() }
})

test('INSERT export rejects empty table identifier parts before writing rows', () => {
  const dialect = { quoteIdentifier: (name: string) => `"${name}"`, literal: () => '0' }
  for (const table of ['app..items', '.items', 'app.', 'app. .items']) {
    assert.throws(
      () => createExportWriter('insert', dialect, { table }).head([]),
      (error: { code?: string }) => error.code === 'database/bad-request',
      table,
    )
  }
})

test('an INSERT export with an empty table part fails the task and releases its slot', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '导出库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const started = await env.kernel.tasks.startExport({ target: { connectionId: saved.id }, sql: 'SELECT ONE', format: 'insert', table: 'app..items' })
    const done = await waitTask(env, started.id)
    assert.equal(done.state, 'failed')
    assert.equal(done.error?.code, 'database/bad-request')
    assert.equal(env.kernel.taskCenter.activeCount(), 0)
    assert.equal(env.kernel.taskCenter.counters().failed, 1)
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
