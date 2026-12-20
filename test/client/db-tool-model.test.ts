/**
 * The tool cards' model (design §10 toolview): what db_read / db_execute / db_explain show at each
 * stage, read only from the owner props DSH hands a tool view and the durable presentation payload.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { dbExplainCardModel, dbRunCardModel, parseArgsRaw, statementsOfArgs } from '../../src/client/page/dbToolModel.ts'

const runMeta = {
  kind: 'dsh-data-center/run',
  decision: 'ask',
  state: 'completed',
  statements: [
    { index: 0, sql: 'UPDATE app.orders SET email = NULL WHERE id = 1', categories: ['update'], status: 'done', affectedRows: 3, durationMs: 12 },
  ],
  results: [{ columns: [{ name: 'id', type: 'INT' }], rows: [[1], [null]], rowCount: 2, truncated: false }],
}

test('pending cards list the statements from the arguments (parsed, or the raw JSON)', () => {
  assert.deepEqual(statementsOfArgs({ script: 'A; B' }), ['A; B'])
  assert.deepEqual(statementsOfArgs({ statements: ['A', 2] }), ['A', '2'])
  assert.deepEqual(statementsOfArgs({ sql: 'SELECT 1' }), ['SELECT 1'])
  assert.deepEqual(statementsOfArgs('nope'), [])
  assert.deepEqual(parseArgsRaw('{"sql":"SELECT 1"}', undefined), ['SELECT 1'])
  assert.deepEqual(parseArgsRaw('{broken', undefined), [])
  assert.deepEqual(parseArgsRaw(undefined, undefined), [])
  const pending = dbRunCardModel('db_execute', { phase: 'start', block: { argsRaw: JSON.stringify({ statements: ['A', 'B'] }) } })
  assert.equal(pending.state, 'pending')
  assert.equal(pending.summary, '2 statement(s)')
  assert.deepEqual(pending.statements.map((statement) => statement.sql), ['A', 'B'])
  const preparing = dbRunCardModel('db_read', undefined)
  assert.equal(preparing.state, 'pending')
  assert.deepEqual(preparing.statements, [])
})

test('a settled card reads the presentation payload: statements with status, row sets, the decision', () => {
  const model = dbRunCardModel('db_execute', { phase: 'result', block: { meta: runMeta, content: [{ type: 'text', text: 'ignored when meta is present' }] } })
  assert.equal(model.state, 'ok')
  assert.equal(model.summary, '3 row(s) affected')
  assert.equal(model.decision, 'ask')
  assert.equal(model.statements[0]?.affectedRows, 3)
  assert.deepEqual(model.results[0]?.columns, [{ name: 'id', type: 'INT' }])
  assert.equal(model.results[0]?.rows.length, 2)
  const read = dbRunCardModel('db_read', { phase: 'result', block: { meta: { ...runMeta, decision: 'allow', statements: [], results: [{ columns: [{ name: 'v', type: 'INT' }], rows: [[1]], rowCount: 40, truncated: true }] } } })
  assert.equal(read.summary, '40 row(s)')
  assert.equal(read.results[0]?.truncated, true)
})

test('failures: an errored statement names its position; a refused call shows the reason; a result without payload falls back', () => {
  const errored = dbRunCardModel('db_execute', { phase: 'result', block: { meta: { ...runMeta, statements: [{ index: 0, sql: 'A', categories: ['update'], status: 'error' }, { index: 1, sql: 'B', categories: ['update'], status: 'skipped' }] } } })
  assert.equal(errored.state, 'error')
  assert.equal(errored.summary, 'statement 1 failed')
  const refused = dbRunCardModel('db_execute', { phase: 'result', block: { isError: true, error: { name: 'DatabasePolicy', code: 'database/policy-denied', reason: 'Not allowed on "test": switch off: allowDrop' }, argsRaw: '{"statements":["DROP TABLE t"]}' } })
  assert.equal(refused.state, 'error')
  assert.equal(refused.error, 'Not allowed on "test": switch off: allowDrop')
  assert.deepEqual(refused.statements.map((statement) => statement.sql), ['DROP TABLE t'])
  const legacy = dbRunCardModel('db_read', { phase: 'result', block: { argsRaw: '{"sql":"SELECT 1"}', content: [{ type: 'text', text: 'done' }] } })
  assert.equal(legacy.state, 'ok')
  assert.equal(legacy.summary, 'done')
  const foreignMeta = dbRunCardModel('db_read', { phase: 'result', block: { meta: { kind: 'other' } } })
  assert.equal(foreignMeta.results.length, 0)
})

test('explain cards: pending while explaining, the plan summary when settled, the reason when refused', () => {
  assert.deepEqual(dbExplainCardModel(undefined), { state: 'pending', summary: 'explaining', sql: '' })
  const summary = { nodes: [{ depth: 0, operation: 'query_block' }], tables: [{ name: 'orders' }] }
  const model = dbExplainCardModel({ phase: 'result', block: { argsRaw: '{"sql":"SELECT 1","analyze":true}', meta: { kind: 'dsh-data-center/explain', analyze: true, format: 'json', plan: '{}', summary } } })
  assert.equal(model.state, 'ok')
  assert.equal(model.summary, 'actual plan')
  assert.equal(model.sql, 'SELECT 1')
  assert.deepEqual(model.meta?.summary, summary)
  const failed = dbExplainCardModel({ phase: 'result', block: { isError: true, error: { name: 'x', code: 'database/version-unsupported' } } })
  assert.equal(failed.state, 'error')
  assert.equal(failed.error, 'database/version-unsupported')
})

test('a labelled target shows its environment on the card header; records from before D27 show none (M4 round 5)', () => {
  const labelled = dbRunCardModel('db_execute', { phase: 'result', block: { meta: { ...runMeta, connection: { name: 'orders', environment: 'prod', color: 'error' } } } })
  assert.equal(labelled.environment, 'prod')
  assert.equal(labelled.environmentColor, 'error')
  const unlabelled = dbRunCardModel('db_execute', { phase: 'result', block: { meta: { ...runMeta, connection: { name: 'orders' } } } })
  assert.equal('environment' in unlabelled, false, 'no label, no key — deepEqual on the whole model keeps working')
  const legacy = dbRunCardModel('db_execute', { phase: 'result', block: { meta: runMeta } })
  assert.equal('environment' in legacy, false)
  const explained = dbExplainCardModel({ phase: 'result', block: { meta: { kind: 'dsh-data-center/explain', analyze: false, format: 'text', plan: 'x', tables: [], connection: { name: 'orders', environment: 'uat' } } } })
  assert.equal(explained.environment, 'uat')
  assert.equal(explained.environmentColor, undefined)
})
