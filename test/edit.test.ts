import test from 'node:test'
import assert from 'node:assert/strict'
import type { EditOperation } from '@dsh-data-center/driver-sdk/wire'
import { createTestKernel } from './helpers/kernel.ts'
import type { FakeBehavior } from './helpers/fake-driver.ts'
import { moveCell } from '../packages/data-center/src/client/workbench/helpers.ts'
import { MAX_BATCH_PARAMS } from '../packages/data-center/src/host/application/edit.ts'

test('edit preview is digest-bound, applies parameterised DML in one transaction, and cannot replay', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '编辑库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id, expectedRevision: 1 }
    const operation = {
      kind: 'update' as const, key: { id: { kind: 'int64' as const, value: '1' } }, values: { name: { kind: 'text' as const, value: "O'Reilly" } },
    }
    const preview = await env.kernel.edit.preview({ target, object: { namespace: ['main'], name: 'items' }, operation })
    assert.equal(preview.statements.length, 1)
    assert.match(preview.statements[0]!.sql, /UPDATE "main"\."items" SET "name" = \$1 WHERE "id" = \$2/)
    assert.equal(preview.digest.length, 64)

    const applied = await env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest })
    assert.equal(applied.applied, true)
    assert.equal(applied.affectedRows, 1)
    const session = env.driver.runtime.opened.find((candidate) => candidate.executed.some((request) => request.params?.length === 2))!
    const executed = session.executed.find((request) => request.params?.length === 2)!
    assert.deepEqual(executed.params?.map((cell) => cell.kind), ['text', 'int64'])
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    await assert.rejects(() => env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest }), (error: { code?: string }) => error.code === 'database/approval-stale')
  } finally { await env.close() }
})

test('concurrent apply calls claim one preview atomically: exactly one UPDATE reaches the driver', async () => {
  const env = await createTestKernel({ behavior: { slowMs: 40 } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '并发编辑', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const preview = await env.kernel.edit.preview({
      target: { connectionId: saved.id, expectedRevision: 1 }, object: { namespace: ['main'], name: 'items' },
      operation: { kind: 'update', key: { id: { kind: 'int64', value: '1' } }, values: { name: { kind: 'text', value: 'once' } } },
    })
    const outcomes = await Promise.allSettled([
      env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest }),
      env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest }),
    ])
    assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1)
    const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')!
    assert.equal((rejected.reason as { code?: string }).code, 'database/approval-stale')
    const updates = env.driver.runtime.opened.flatMap((session) => session.executed).filter((request) => request.sql.startsWith('UPDATE '))
    assert.equal(updates.length, 1, 'the losing caller never starts a second UPDATE transaction')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('optimistic concurrency: expected row values widen WHERE, and a row that no longer matches is a conflict', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '编辑库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id }
    const operation: EditOperation = {
      kind: 'update', key: { id: { kind: 'int64', value: '1' } }, values: { name: { kind: 'text', value: 'renamed' } },
      expected: { name: { kind: 'text', value: 'old' }, id: { kind: 'int64', value: '1' } },
    }
    const preview = await env.kernel.edit.preview({ target, object: { namespace: ['main'], name: 'items' }, operation })
    assert.equal(preview.statements[0]!.sql, 'UPDATE "main"."items" SET "name" = $1 WHERE "id" = $2 AND "name" = $3', 'key columns are not compared twice')
    const nullPreview = await env.kernel.edit.preview({
      target, object: { namespace: ['main'], name: 'items' },
      operation: { kind: 'delete', key: { id: { kind: 'int64', value: '3' } }, expected: { name: { kind: 'null' } } },
    })
    assert.equal(nullPreview.statements[0]!.sql, 'DELETE FROM "main"."items" WHERE "id" = $1 AND "name" IS NULL', 'a NULL expectation renders IS NULL')
    const applied = await env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest })
    assert.equal(applied.affectedRows, 1)
    // An unknown expected column is a client error, never silently ignored.
    await assert.rejects(() => env.kernel.edit.preview({
      target, object: { namespace: ['main'], name: 'items' },
      operation: { kind: 'delete', key: { id: { kind: 'int64', value: '2' } }, expected: { nope: { kind: 'text', value: 'x' } } },
    }), (error: { code?: string }) => error.code === 'database/bad-request')
  } finally { await env.close() }

  const conflicting = await createTestKernel({ behavior: { editAffectsZero: true } })
  try {
    const saved = await conflicting.kernel.connectionService.save({ name: '编辑库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id }
    const preview = await conflicting.kernel.edit.preview({ target, object: { namespace: ['main'], name: 'items' }, operation: { kind: 'delete', key: { id: { kind: 'int64', value: '9' } } } })
    await assert.rejects(() => conflicting.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest }), (error: { code?: string; details?: { statement?: number } }) =>
      error.code === 'database/edit-conflict' && error.details?.statement === 0)
    assert.equal(conflicting.kernel.transactionsManager.activeCount(), 0, 'the conflict rolled the edit transaction back')
  } finally { await conflicting.close() }
})

test('edit preview rejects an opaque column and tables without row identity', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '编辑库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id }
    await assert.rejects(() => env.kernel.edit.preview({
      target, object: { namespace: ['main'], name: 'items' },
      operation: { kind: 'insert', values: { name: { kind: 'opaque', typeName: 'X', display: 'x' } } },
    }), (error: { code?: string }) => error.code === 'database/bad-request')
    await assert.rejects(() => env.kernel.edit.preview({
      target, object: { namespace: ['main'], name: 'items' },
      operation: { kind: 'delete', key: { id: { kind: 'null' } } },
    }), (error: { code?: string }) => error.code === 'database/bad-request')
  } finally { await env.close() }
})

test('batch edit preview binds multiple operations to one digest and applies them in one transaction', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '批量编辑', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id, expectedRevision: 1 }
    const operations: EditOperation[] = [
      { kind: 'update', key: { id: { kind: 'int64', value: '1' } }, values: { name: { kind: 'text', value: 'one' } } },
      { kind: 'insert', values: { name: { kind: 'text', value: 'three' } } },
      { kind: 'delete', key: { id: { kind: 'int64', value: '2' } } },
    ]
    const preview = await env.kernel.edit.previewBatch({ target, object: { namespace: ['main'], name: 'items' }, operations })
    assert.equal(preview.statements.length, 3)
    assert.match(preview.statements[0]!.sql, /^UPDATE /)
    assert.match(preview.statements[1]!.sql, /^INSERT /)
    assert.match(preview.statements[2]!.sql, /^DELETE /)
    const applied = await env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest })
    assert.deepEqual(applied, { applied: true, affectedRows: 3, replayed: false })
    const session = env.driver.runtime.opened.find((candidate) => candidate.executed.length === 3)!
    assert.deepEqual(session.executed.map((request) => request.sql.split(' ')[0]), ['UPDATE', 'INSERT', 'DELETE'])
    assert.equal(session.commitCalls, 1)
    assert.equal(session.rollbackCalls, 0)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    await assert.rejects(() => env.kernel.edit.previewBatch({ target, object: { namespace: ['main'], name: 'items' }, operations: [] }), (error: { code?: string }) => error.code === 'database/bad-request')
  } finally { await env.close() }
})

test('batch edit failure rolls back the whole transaction and a failed preview cannot be replayed', async () => {
  const env = await createTestKernel({ behavior: { failOnExecuteCall: 2 } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '批量回滚', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id, expectedRevision: 1 }
    const preview = await env.kernel.edit.previewBatch({
      target, object: { namespace: ['main'], name: 'items' }, operations: [
        { kind: 'update', key: { id: { kind: 'int64', value: '1' } }, values: { name: { kind: 'text', value: 'one' } } },
        { kind: 'delete', key: { id: { kind: 'int64', value: '2' } } },
      ],
    })
    await assert.rejects(() => env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest }), /fake execute failed/)
    const session = env.driver.runtime.opened.find((candidate) => candidate.executed.length === 2)!
    assert.equal(session.commitCalls, 0)
    assert.equal(session.rollbackCalls, 1)
    await assert.rejects(() => env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest }), (error: { code?: string }) => error.code === 'database/approval-stale')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('inserts that run together with the same columns become one multi-row statement through buildBatch; a driver without it builds one per row', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '多行插入', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id, expectedRevision: 1 }
    const operations: EditOperation[] = [
      { kind: 'update', key: { id: { kind: 'int64', value: '1' } }, values: { name: { kind: 'text', value: 'renamed' } } },
      { kind: 'insert', values: { name: { kind: 'text', value: 'a' } } },
      { kind: 'insert', values: { name: { kind: 'text', value: 'b' } } },
      { kind: 'insert', values: { name: { kind: 'text', value: 'c' } } },
      { kind: 'delete', key: { id: { kind: 'int64', value: '2' } } },
    ]
    const preview = await env.kernel.edit.previewBatch({ target, object: { namespace: ['main'], name: 'items' }, operations })
    assert.equal(preview.statements.length, 3, 'update, one multi-row INSERT, delete — in operation order')
    assert.match(preview.statements[0]!.sql, /^UPDATE /)
    assert.equal(preview.statements[1]!.sql, 'INSERT INTO "main"."items" ("name") VALUES ($1), ($2), ($3)')
    assert.equal(preview.statements[1]!.summary, 'INSERT INTO "main"."items" (3 rows, 1 column)')
    assert.match(preview.statements[2]!.sql, /^DELETE /)
    const applied = await env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest })
    assert.deepEqual(applied, { applied: true, affectedRows: 5, replayed: false })
    const session = env.driver.runtime.opened.find((candidate) => candidate.executed.some((request) => request.sql.startsWith('INSERT')))!
    assert.deepEqual(session.executed.map((request) => request.sql.split(' ')[0]), ['UPDATE', 'INSERT', 'DELETE'])
    assert.deepEqual(session.executed[1]!.params?.map((cell) => (cell.kind === 'text' ? cell.value : cell.kind)), ['a', 'b', 'c'], 'every row binds in table-column order')
  } finally { await env.close() }

  const plain = await createTestKernel({ behavior: { noBuildBatch: true } })
  try {
    const saved = await plain.kernel.connectionService.save({ name: '逐行插入', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const preview = await plain.kernel.edit.previewBatch({
      target: { connectionId: saved.id, expectedRevision: 1 }, object: { namespace: ['main'], name: 'items' },
      operations: [{ kind: 'insert', values: { name: { kind: 'text', value: 'a' } } }, { kind: 'insert', values: { name: { kind: 'text', value: 'b' } } }],
    })
    assert.equal(preview.statements.length, 2, 'without buildBatch every insert is its own statement')
    assert.ok(preview.statements.every((statement) => statement.sql === 'INSERT INTO "main"."items" ("name") VALUES ($1)'))
  } finally { await plain.close() }
})

test('inserts writing different column sets are batched per shape', async () => {
  const behavior: FakeBehavior = {
    describe: {
      columns: [
        { name: 'id', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: true },
        { name: 'name', ordinal: 1, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false },
        { name: 'note', ordinal: 2, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false },
      ],
    },
  }
  const env = await createTestKernel({ behavior })
  try {
    const saved = await env.kernel.connectionService.save({ name: '分批形状', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const preview = await env.kernel.edit.previewBatch({
      target: { connectionId: saved.id, expectedRevision: 1 }, object: { namespace: ['main'], name: 'items' },
      operations: [
        { kind: 'insert', values: { name: { kind: 'text', value: 'a' } } },
        { kind: 'insert', values: { name: { kind: 'text', value: 'b' }, note: { kind: 'text', value: 'n1' } } },
        { kind: 'insert', values: { note: { kind: 'text', value: 'n2' }, name: { kind: 'text', value: 'c' } } },
      ],
    })
    assert.deepEqual(preview.statements.map((statement) => statement.sql), [
      'INSERT INTO "main"."items" ("name") VALUES ($1)',
      'INSERT INTO "main"."items" ("name", "note") VALUES ($1, $2), ($3, $4)',
    ], 'the two same-shape inserts share one statement regardless of key order in the request')
  } finally { await env.close() }
})

test('large same-shape insert runs are split into placeholder-budget chunks', async () => {
  const columnCount = 100
  const editable = Array.from({ length: columnCount }, (_item, index) => ({
    name: `c${String(index)}`, ordinal: index + 1, nativeType: 'TEXT', logicalType: 'text' as const,
    nullable: true, editable: true, generated: false, identity: false,
  }))
  const env = await createTestKernel({
    behavior: {
      describe: {
        columns: [
          { name: 'id', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: true },
          ...editable,
        ],
      },
    },
  })
  try {
    const saved = await env.kernel.connectionService.save({ name: '分批插入', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const operations: EditOperation[] = Array.from({ length: 700 }, (_row, row) => ({
      kind: 'insert',
      values: Object.fromEntries(editable.map((column, index) => [column.name, { kind: 'text' as const, value: `${String(row)}-${String(index)}` }])),
    }))
    const preview = await env.kernel.edit.previewBatch({
      target: { connectionId: saved.id, expectedRevision: saved.revision }, object: { namespace: ['main'], name: 'items' }, operations,
    })
    const perChunk = Math.floor(MAX_BATCH_PARAMS / columnCount)
    assert.equal(perChunk, 300)
    assert.equal(preview.statements.length, 3, '700 rows split as 300 + 300 + 100 instead of one over-budget statement')
    assert.deepEqual(preview.statements.map((statement) => (statement.sql.match(/\$\d+/g) ?? []).length), [30_000, 30_000, 10_000])
    assert.ok(preview.statements.every((statement) => (statement.sql.match(/\$\d+/g) ?? []).length <= MAX_BATCH_PARAMS))
    assert.match(preview.statements[0]!.summary, /300 rows, 100 columns/)
    assert.match(preview.statements[2]!.summary, /100 rows, 100 columns/)
  } finally { await env.close() }
})

test('an edit is not applied when the server answers COMMIT with ROLLBACK', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '回滚结果', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const originalConnect = env.driver.runtime.connect.bind(env.driver.runtime)
    env.driver.runtime.connect = async (request) => {
      const session = await originalConnect(request)
      const transaction = session.facets.transaction
      if (transaction === undefined) throw new Error('fake session has no transaction facet')
      const begin = transaction.begin
      transaction.begin = async (signal, options) => {
        await begin(signal, options)
        ;(session as unknown as { aborted: boolean }).aborted = true
      }
      return session
    }
    const preview = await env.kernel.edit.preview({
      target: { connectionId: saved.id }, object: { namespace: ['main'], name: 'items' },
      operation: { kind: 'insert', values: { name: { kind: 'text', value: 'rolled back' } } },
    })
    await assert.rejects(
      () => env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest }),
      (error: { code?: string; details?: { outcome?: string } }) => error.code === 'database/edit-conflict' && error.details?.outcome === 'ROLLBACK',
      'a disposed transaction is not reported as applied when its commit outcome is ROLLBACK',
    )
    const committed = env.driver.runtime.opened.find((session) => session.commitCalls > 0)
    assert.equal(committed?.commitCalls, 1)
    assert.equal(committed?.rollbackCalls, 0, 'the server already rolled back; no second rollback is sent')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    await assert.rejects(() => env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest }), (error: { code?: string }) => error.code === 'database/approval-stale')
  } finally { await env.close() }
})

test('an edit failure keeps the driver classification: kind, vendor code, SQLSTATE and the structured server details', async () => {
  const env = await createTestKernel({ behavior: { failOnExecuteCall: 1, failWithCode: '23505' } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '失败分类', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id, expectedRevision: 1 }
    const preview = await env.kernel.edit.preview({
      target, object: { namespace: ['main'], name: 'items' },
      operation: { kind: 'insert', values: { name: { kind: 'text', value: 'dup' } } },
    })
    await assert.rejects(() => env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest }), (error: unknown) => {
      const failure = error as { code?: string; details?: { kind?: string; driverCode?: string; details?: Record<string, unknown> } }
      return failure.code === 'database/driver' && failure.details?.kind === 'constraint' && failure.details.driverCode === '23505'
        && JSON.stringify(failure.details.details) === JSON.stringify({ constraint: 'items_pkey', table: 'items', column: 'id' })
    })
    // The run's terminal failure carries the same facts, so history, the output panel and tasks show one error card.
    const run = await env.kernel.query.startRun({ target, sql: "INSERT INTO items (name) VALUES ('x')" }, { kind: 'user', id: 'u' })
    const terminal = await env.kernel.supervisor.waitForTerminal(run.runId)
    assert.equal(terminal.terminal?.error?.kind, 'constraint')
    assert.equal(terminal.terminal?.error?.driverCode, '23505')
    assert.deepEqual(terminal.terminal?.error?.details, { constraint: 'items_pkey', table: 'items', column: 'id' })
  } finally { await env.close() }
})

test('a non-primary unique key needs explicit owner confirmation and is revalidated before apply', async () => {
  const behavior: FakeBehavior = {
    describe: {
      columns: [
        { name: 'seq', ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false },
        { name: 'name', ordinal: 1, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false },
      ],
      indexes: [{ name: 'ux_items_seq', kind: 'unique', columns: [{ name: 'seq', position: 0 }] }],
      rowIdentity: { kind: 'unique-key', columns: ['seq'] },
      rowIdentityCandidates: [{ index: 'ux_items_seq', columns: ['seq'] }],
    },
  }
  const env = await createTestKernel({ behavior })
  try {
    const saved = await env.kernel.connectionService.save({ name: '唯一键确认', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id, expectedRevision: saved.revision }
    const operation: EditOperation = {
      kind: 'update', key: { seq: { kind: 'int64', value: '7' } }, values: { name: { kind: 'text', value: 'changed' } },
    }
    const request = { target, object: { namespace: ['main'], name: 'items' }, operation }
    await assert.rejects(() => env.kernel.edit.preview(request), (error: { code?: string }) => error.code === 'database/row-key-required')
    await assert.rejects(() => env.kernel.edit.preview({ ...request, confirmedKey: ['name'] }), (error: { code?: string }) => error.code === 'database/row-key-invalid')
    const preview = await env.kernel.edit.preview({ ...request, confirmedKey: ['seq'] })
    assert.match(preview.statements[0]!.sql, /WHERE "seq" = \$2/)

    const mutable = behavior.describe as { rowIdentity?: unknown; rowIdentityCandidates?: unknown }
    mutable.rowIdentity = { kind: 'none', columns: [] }
    mutable.rowIdentityCandidates = []
    await assert.rejects(() => env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest }), (error: { code?: string }) => error.code === 'database/row-key-invalid')
    assert.equal(env.driver.runtime.opened.some((session) => session.commitCalls > 0), false)

    mutable.rowIdentity = { kind: 'unique-key', columns: ['seq'] }
    mutable.rowIdentityCandidates = [{ index: 'ux_items_seq', columns: ['seq'] }]
    await assert.rejects(
      () => env.kernel.edit.apply({ previewId: preview.previewId, digest: preview.digest }),
      (error: { code?: string }) => error.code === 'database/approval-stale',
      'claiming a preview for verification consumes it even when the schema check refuses execution',
    )
    const refreshed = await env.kernel.edit.preview({ ...request, confirmedKey: ['seq'] })
    const applied = await env.kernel.edit.apply({ previewId: refreshed.previewId, digest: refreshed.digest })
    assert.equal(applied.applied, true)
  } finally { await env.close() }
})

test('tables without a primary key, rowid or eligible unique key still allow INSERT but reject UPDATE/DELETE', async () => {
  const env = await createTestKernel({ behavior: { describe: { rowIdentity: { kind: 'none', columns: [] }, rowIdentityCandidates: [] } } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '无键只读', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const insert = await env.kernel.edit.preview({
      target: { connectionId: saved.id }, object: { namespace: ['main'], name: 'items' },
      operation: { kind: 'insert', values: { name: { kind: 'text', value: 'x' } } },
    })
    assert.equal(insert.statements.length, 1)
    await assert.rejects(() => env.kernel.edit.preview({
      target: { connectionId: saved.id }, object: { namespace: ['main'], name: 'items' },
      operation: { kind: 'update', key: { id: { kind: 'int64', value: '1' } }, values: { name: { kind: 'text', value: 'x' } } },
    }), (error: { code?: string }) => error.code === 'database/row-key-invalid')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('grid navigation helper walks only editable visible stops and stays inside the grid on arrow keys', () => {
  const stops = [[true, false, true], [false, true, false], [true, true, false]]
  assert.deepEqual(moveCell(stops, 0, 0, 'ArrowRight'), { row: 0, column: 2 })
  assert.equal(moveCell(stops, 0, 2, 'ArrowRight'), undefined)
  assert.deepEqual(moveCell(stops, 2, 0, 'ArrowLeft'), undefined)
  assert.deepEqual(moveCell(stops, 0, 2, 'ArrowDown'), undefined)
  assert.deepEqual(moveCell(stops, 0, 0, 'ArrowDown'), { row: 2, column: 0 })
  assert.deepEqual(moveCell(stops, 2, 1, 'ArrowUp'), { row: 1, column: 1 })
  assert.deepEqual(moveCell(stops, 1, 1, 'ArrowUp'), undefined)
})
