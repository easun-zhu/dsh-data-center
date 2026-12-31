import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestKernel } from './helpers/kernel.ts'
import type { FakeBehavior } from './helpers/fake-driver.ts'

test('resolveResultEdit proves one base table, direct column mappings and a projected primary key', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '结果编辑', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id, expectedRevision: saved.revision }
    const binding = await env.kernel.edit.resolveResult({
      target, sql: 'SELECT id, name AS label FROM items i WHERE id > 0 ORDER BY id LIMIT 20', columns: ['id', 'label'],
    })
    assert.equal(binding.supported, true)
    if (!binding.supported) return
    assert.equal(binding.object.name, 'items')
    assert.deepEqual(binding.columns, [
      { resultIndex: 0, resultName: 'id', columnName: 'id' },
      { resultIndex: 1, resultName: 'label', columnName: 'name' },
    ])
    assert.deepEqual(binding.description.rowIdentity, { kind: 'primary-key', columns: ['id'] })
    assert.equal(binding.requiresIdentityConfirmation, false)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)

    const star = await env.kernel.edit.resolveResult({ target, sql: 'SELECT i.* FROM items i', columns: ['id', 'name'] })
    assert.equal(star.supported, true)
    if (star.supported) assert.deepEqual(star.columns.map((entry) => entry.columnName), ['id', 'name'])
  } finally { await env.close() }
})

test('resolveResultEdit explains read-only results instead of guessing across joins, expressions or missing locators', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '只读结果', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id, expectedRevision: saved.revision }
    const result = (sql: string, columns: string[]) => env.kernel.edit.resolveResult({ target, sql, columns })
    assert.deepEqual(await result('SELECT i.id FROM items i JOIN other o ON o.id = i.id', ['id']), { supported: false, reason: 'not-simple-select' })
    assert.deepEqual(await result('SELECT upper(name) AS name FROM items', ['name']), { supported: false, reason: 'not-simple-select' })
    assert.deepEqual(await result('SELECT name FROM items', ['name']), { supported: false, reason: 'identity-not-projected' })
    assert.deepEqual(await result('SELECT id, name AS wrong FROM items', ['id', 'name']), { supported: false, reason: 'columns-not-mappable' })
    const caseFolded = await result('SELECT id FROM items', ['ID'])
    assert.equal(caseFolded.supported, true)
    if (caseFolded.supported) {
      assert.equal(caseFolded.object.name, 'items')
      assert.deepEqual(caseFolded.columns, [{ resultIndex: 0, resultName: 'ID', columnName: 'id' }])
      assert.equal(caseFolded.requiresIdentityConfirmation, false)
    }
  } finally { await env.close() }

  const readOnly = await createTestKernel()
  try {
    const saved = await readOnly.kernel.connectionService.save({ name: '只读连接', driverId: 'fake', productId: 'fake', options: {}, readOnly: true })
    assert.deepEqual(await readOnly.kernel.edit.resolveResult({
      target: { connectionId: saved.id, expectedRevision: saved.revision }, sql: 'SELECT id FROM items', columns: ['id'],
    }), { supported: false, reason: 'read-only' })
  } finally { await readOnly.close() }
})

test('resolveResultEdit carries unique-key confirmation and rejects tables without any stable row identity', async () => {
  const behavior: FakeBehavior = {
    describe: {
      columns: [
        { name: 'id', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: true, generated: false, identity: false },
        { name: 'code', ordinal: 1, nativeType: 'TEXT', logicalType: 'text', nullable: false, editable: true, generated: false, identity: false },
        { name: 'name', ordinal: 2, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false },
      ],
      rowIdentity: { kind: 'unique-key', columns: ['code'] },
      rowIdentityCandidates: [{ index: 'ux_items_code', columns: ['code'] }],
    },
  }
  const env = await createTestKernel({ behavior })
  try {
    const saved = await env.kernel.connectionService.save({ name: '唯一键结果', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id, expectedRevision: saved.revision }
    const ok = await env.kernel.edit.resolveResult({ target, sql: 'SELECT id, code, name FROM items', columns: ['id', 'code', 'name'] })
    assert.equal(ok.supported, true)
    if (ok.supported) assert.equal(ok.requiresIdentityConfirmation, true)
    assert.deepEqual(await env.kernel.edit.resolveResult({ target, sql: 'SELECT id, name FROM items', columns: ['id', 'name'] }), {
      supported: false, reason: 'identity-not-projected',
    })
  } finally { await env.close() }

  const none = await createTestKernel({ behavior: { describe: { rowIdentity: { kind: 'none', columns: [] }, rowIdentityCandidates: [] } } })
  try {
    const saved = await none.kernel.connectionService.save({ name: '无行标识', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    assert.deepEqual(await none.kernel.edit.resolveResult({
      target: { connectionId: saved.id, expectedRevision: saved.revision }, sql: 'SELECT id, name FROM items', columns: ['id', 'name'],
    }), { supported: false, reason: 'no-row-identity' })
  } finally { await none.close() }
})

test('INSERT-only preview and apply do not require choosing a unique-key locator', async () => {
  const behavior: FakeBehavior = {
    describe: {
      columns: [
        { name: 'id', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: true },
        { name: 'code', ordinal: 1, nativeType: 'TEXT', logicalType: 'text', nullable: false, editable: true, generated: false, identity: false },
        { name: 'name', ordinal: 2, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false },
      ],
      rowIdentity: { kind: 'unique-key', columns: ['code'] },
      rowIdentityCandidates: [{ index: 'ux_items_code', columns: ['code'] }],
    },
  }
  const env = await createTestKernel({ behavior })
  try {
    const saved = await env.kernel.connectionService.save({ name: '无主键新增', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id, expectedRevision: saved.revision }
    const preview = await env.kernel.edit.previewBatch({
      target,
      object: { namespace: ['main'], name: 'items' },
      operations: [{ kind: 'insert', values: { code: { kind: 'text', value: 'C1' }, name: { kind: 'text', value: 'created' } } }],
    })
    assert.equal(preview.statements.length, 1)
    const applied = await env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest })
    assert.equal(applied.affectedRows, 1)
  } finally { await env.close() }
})

test('an UPDATE that reports more than the one expected row is rolled back, never reported as success', async () => {
  const env = await createTestKernel({ behavior: { editAffectedRows: 2 } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '误伤保护', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id, expectedRevision: saved.revision }
    const preview = await env.kernel.edit.preview({
      target, object: { namespace: ['main'], name: 'items' },
      operation: { kind: 'update', key: { id: { kind: 'int64', value: '1' } }, values: { name: { kind: 'text', value: 'changed' } } },
    })
    await assert.rejects(() => env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest }),
      (error: { code?: string; details?: { expected?: number; actual?: number } }) =>
        error.code === 'database/edit-conflict' && error.details?.expected === 1 && error.details?.actual === 2)
    const session = env.driver.runtime.opened.find((candidate) => candidate.commitCalls > 0 || candidate.rollbackCalls > 0)
    assert.equal(session?.commitCalls, 0)
    assert.equal(session?.rollbackCalls, 1)
  } finally { await env.close() }
})
