import test from 'node:test'
import assert from 'node:assert/strict'
import { createResultStore } from '../packages/data-center/src/client/store/resultStore.ts'
import type { ColumnMetadata, ResultPage, ResultSetInfo } from '../packages/data-center/src/shared/types.ts'

const column: ColumnMetadata = { name: 'n', ordinal: 0, nativeType: 'INT', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false }
const scope = { connectionId: 'c1', connectionRevision: 1, driverId: 'fake', productId: 'fake', driverVersion: '0', namespace: [], access: 'read-write' as const }
const info = (resultId: string, statementIndex: number, resultIndex: number, overrides: Partial<ResultSetInfo> = {}): ResultSetInfo => ({
  resultId: resultId as ResultSetInfo['resultId'], runId: 'run-1' as ResultSetInfo['runId'], statementIndex, resultIndex, columns: [column], scope,
  generationId: 'g1', commandTag: 'CALL', rowCount: 1, byteCount: 0, hasMore: true, sourceClosed: false, sourceState: 'open', truncated: [],
  createdAt: 0, expiresAt: 9, activeFetch: false, ...overrides,
})
const row = (value: string) => [{ kind: 'int64' as const, value }]

test('fetchMore registers a dynamically revealed sibling result and applies its page in the same response', async () => {
  const r1 = info('r1', 0, 0)
  const r2 = info('r2', 0, 1, { hasMore: false, sourceClosed: true, sourceState: 'closed', rowCount: 2 })
  const main: ResultPage = { result: { ...r1, rowCount: 2 }, rows: [row('2')], offset: 1 }
  const sibling: ResultPage = { result: r2, rows: [row('10'), row('11')], offset: 0 }
  const api = {
    resultPage: async (): Promise<ResultPage> => ({ result: r1, rows: [row('1')], offset: 0 }),
    fetchMore: async (): Promise<ResultPage> => ({ ...main, related: [sibling] }),
    releaseResult: async () => undefined, releaseRunResults: async () => undefined,
  }
  const results = createResultStore({ api: api as never, fetchSize: () => 200 })
  assert.deepEqual(await results.loadRun('run-1', ['r1']), {})
  assert.deepEqual(results.resultsOfRun('run-1').map((result) => result.info.resultId), ['r1'])

  await results.fetchMore('run-1', 'r1')
  const visible = results.resultsOfRun('run-1')
  assert.deepEqual(visible.map((result) => [result.info.resultId, result.info.resultIndex]), [['r1', 0], ['r2', 1]])
  assert.deepEqual(visible[0]?.rows, [row('1'), row('2')])
  assert.deepEqual(visible[1]?.rows, [row('10'), row('11')])
  assert.equal(results.resultOf('r2')?.info.hasMore, false)
  assert.deepEqual(results.store.get().byRun['run-1'], ['r1', 'r2'], 'the dynamic result id joins the run registration')
})

test('a related page stamped with another run id is not adopted', async () => {
  const r1 = info('r1', 0, 0)
  const foreign = info('r9', 0, 1, { runId: 'run-2' as ResultSetInfo['runId'], rowCount: 1 })
  const api = {
    resultPage: async (): Promise<ResultPage> => ({ result: r1, rows: [row('1')], offset: 0 }),
    fetchMore: async (): Promise<ResultPage> => ({ result: { ...r1, hasMore: false }, rows: [row('2')], offset: 1, related: [{ result: foreign, rows: [row('9')], offset: 0 }] }),
    releaseResult: async () => undefined, releaseRunResults: async () => undefined,
  }
  const results = createResultStore({ api: api as never, fetchSize: () => 200 })
  await results.loadRun('run-1', ['r1'])
  await results.fetchMore('run-1', 'r1')
  assert.deepEqual(results.resultsOfRun('run-1').map((result) => result.info.resultId), ['r1'])
  assert.equal(results.resultOf('r9'), undefined)
})
