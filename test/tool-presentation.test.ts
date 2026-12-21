import test from 'node:test'
import assert from 'node:assert/strict'
import { presentationMetaFor, runPresentationMeta } from '../packages/data-center/src/host/tool-presentation.ts'
import { CARD_MAX_CELL_CHARS, type DbExplainMeta, type DbRunMeta } from '../packages/data-center/src/shared/tool-presentation.ts'
import { dbExplainCardModel, dbRunCardModel } from '../packages/data-center/src/client/workbench/tool-card-model.ts'
import { AgentToolSet } from '../packages/data-center/src/host/agent-tools.ts'

test('run tool metadata is a bounded display projection and never exposes the canonical result buffer', () => {
  const longText = 'x'.repeat(500)
  const value = {
    kind: 'dsh-data-center/run', decision: 'ask', connection: { name: '分析库', environment: 'UAT', color: 'warn' },
    runId: 'run_1', state: 'completed', error: null,
    statements: [
      { index: 0, sql: 'UPDATE "items" SET "name" = $1', category: 'update', risk: 'write', status: 'completed', affectedRows: 2, durationMs: 4 },
    ],
    results: [{
      resultId: 'result_1', columns: [{ name: 'name', ordinal: 0, nativeType: 'TEXT', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false }],
      rows: Array.from({ length: 130 }, () => [{ kind: 'text', value: longText }]), rowCount: 300, hasMore: true, truncated: ['row-limit'],
    }],
  }
  const meta = runPresentationMeta(value) as unknown as DbRunMeta
  assert.equal(meta.kind, 'dsh-data-center/run')
  assert.equal(meta.decision, 'ask')
  assert.deepEqual(meta.connection, { name: '分析库', environment: 'UAT', color: 'warn' })
  assert.equal(meta.statements[0]?.categories[0], 'update')
  assert.equal(meta.statements[0]?.affectedRows, 2)
  assert.equal(meta.results[0]?.rows.length, 100)
  assert.equal(meta.results[0]?.rowCount, 300)
  assert.equal(meta.results[0]?.truncated, true)
  assert.equal(meta.results[0]?.hasMore, true)
  assert.ok((meta.results[0]?.rows[0]?.[0]?.length ?? 0) <= CARD_MAX_CELL_CHARS)
  assert.ok(meta.results[0]?.rows[0]?.[0]?.endsWith('…'))
  assert.equal('value' in (meta.results[0]!.rows[0] as unknown as Record<string, unknown>), false)

  const model = dbRunCardModel('db_execute', { phase: 'result', block: { meta } })
  assert.equal(model.state, 'ok')
  assert.equal(model.summary, '影响 2 行')
  assert.equal(model.environment, 'UAT')
  assert.equal(model.decision, 'ask')
})

test('run card model covers pending, failed, cancelled and missing-metadata fallbacks', () => {
  const pending = dbRunCardModel('db_read', { phase: 'start', block: { args: { sql: 'SELECT 1' } } })
  assert.equal(pending.state, 'pending')
  assert.equal(pending.statements[0]?.sql, 'SELECT 1')
  const failed = dbRunCardModel('db_read', { phase: 'result', block: { isError: true, error: { code: 'database/policy-denied', reason: 'read only' } } })
  assert.equal(failed.state, 'error')
  assert.equal(failed.error, 'read only')
  const noMeta = dbRunCardModel('db_read', { phase: 'result', block: { argsRaw: '{"sql":"SELECT 2"}' } })
  assert.equal(noMeta.state, 'ok')
  assert.equal(noMeta.statements[0]?.sql, 'SELECT 2')
  const errorMeta = dbRunCardModel('db_read', {
    phase: 'result', block: { meta: { kind: 'dsh-data-center/run', state: 'failed', error: 'deadlock', statements: [], results: [] } },
  })
  assert.equal(errorMeta.state, 'error')
  assert.equal(errorMeta.error, 'deadlock')
})

test('explain metadata carries a bounded normalized tree and the explain card uses it without rereading canonical output', () => {
  const tree = {
    nodes: [
      { depth: 0, operation: 'Nested Loop', cost: 2.5, estimatedRows: 2 },
      { depth: 1, operation: 'Seq Scan', table: 'items', estimatedRows: 10 },
    ],
    tables: [{ name: 'items', estimatedRows: 10 }],
  }
  const value = { kind: 'dsh-data-center/explain', analyze: true, format: 'json', text: '{"Plan":{}}', tree, connection: { name: 'db', color: 'business' } }
  const meta = presentationMetaFor(value) as unknown as DbExplainMeta
  assert.equal(meta.kind, 'dsh-data-center/explain')
  assert.equal(meta.analyze, true)
  assert.deepEqual(meta.tables, ['items'])
  assert.equal(meta.tree?.nodes.length, 2)
  assert.equal(meta.connection?.name, 'db')
  const model = dbExplainCardModel({ phase: 'result', block: { meta } })
  assert.equal(model.state, 'ok')
  assert.equal(model.summary, '实际执行计划')
  assert.equal(model.meta?.tree?.nodes[1]?.operation, 'Seq Scan')
  assert.equal(presentationMetaFor({ kind: 'inspect', objects: [] }), null)
  const large = presentationMetaFor({ ...value, text: 'x'.repeat(30_000) }) as unknown as DbExplainMeta
  assert.ok(large.plan.length <= 20_003)
})

test('all four tool definitions expose the presentation projection hook; non-card inspect values project to null', () => {
  const tools = new AgentToolSet({ kernel: () => Promise.reject(new Error('not used')) })
  assert.deepEqual(tools.definitions.map((definition) => definition.name), ['db_inspect', 'db_read', 'db_explain', 'db_execute'])
  for (const definition of tools.definitions) assert.equal(typeof definition.output.presentationMeta, 'function')
  const projector = tools.definitions.find((definition) => definition.name === 'db_read')!.output.presentationMeta!
  const value = { kind: 'dsh-data-center/run', state: 'completed', error: null, runId: 'r', statements: [], results: [] }
  assert.equal((projector({}, value) as { kind?: string }).kind, 'dsh-data-center/run')
  assert.equal(projector({}, { objects: [] }), null)
})
