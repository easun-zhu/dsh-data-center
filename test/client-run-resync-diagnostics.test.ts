import test from 'node:test'
import assert from 'node:assert/strict'
import { createRunStore, statementsOf } from '../packages/data-center/src/client/store/runStore.ts'
import { statementFacts } from '../packages/data-center/src/client/workbench/statement-facts.ts'
import { DatabaseClientError } from '../packages/data-center/src/client/generated-api.ts'

const tab = { id: 't1', title: 'SQL', text: 'select 1', targetRef: { connectionId: 'c1', expectedRevision: 1 }, createdAt: 0 }
const scope = { connectionId: 'c1', connectionRevision: 1, driverId: 'd', productId: 'p', driverVersion: '1', namespace: [], access: 'read-write' as const }
const diagnostics = [{ level: 'warning' as const, message: 'warning before the retained journal window' }]
const statement = { index: 0, sql: 'select 1', category: 'read', risk: 'read', status: 'completed' as const, commandTag: 'SELECT 1', diagnostics, rowCount: 0 }
const terminal = { seq: 10, runId: 'run-1', at: 0, traceId: 'tr_x', type: 'run/terminal' as const, state: 'completed' as const, leaseDisposition: 'released' as const, resultIds: [], statements: [statement] }
const snapshot = { runId: 'run-1', state: 'completed' as const, target: scope, generationId: 'g', traceId: 'tr_x', createdAt: 0, resultIds: [], statements: [statement], terminal, owner: { kind: 'user' as const, id: 'u' } }

test('a run resync backfills diagnostics from the snapshot so the inline message card of the statement does not lose them', async () => {
  let watchCalls = 0
  const api = {
    startRun: async () => ({ runId: 'run-1', state: 'running' }),
    watchRun: async function* (_runId: string, _afterSeq: number) {
      watchCalls += 1
      if (watchCalls === 1) throw new DatabaseClientError('database/events-resync-required', 'resync', { minSeq: 5 })
      yield terminal
    },
    runStatus: async () => ({ run: snapshot, events: [], minSeq: 5, nextSeq: 11 }),
    cancelRun: async () => ({ accepted: true, state: 'cancelled' }), explain: async () => ({ text: 'x' }),
  }
  const runs = createRunStore({
    api: api as never,
    results: { register() {}, loadRun: async () => ({}), releaseRun() {} } as never,
    editor: { tabOf: () => tab, selectionOf: () => ({ from: 0, to: 0 }), openSqlInTab: () => 't1' } as never,
    drivers: () => ({ apiVersion: 3, packs: [] }),
    connections: () => ([{ id: 'c1', name: 'db', driverId: 'd', productId: 'p', options: {}, secretStatus: [], readOnly: false, color: 'neutral', revision: 1, createdAt: 0, updatedAt: 0, driverInstalled: true }] as never),
    connect: async () => true, snapshotOf: () => undefined,
    transactions: { ensureManualTransaction: async () => undefined, beginOptionsFor: () => undefined }, runOptions: () => ({}),
    ui: { notify() {}, dismissNotice() {}, setOverlay() {} },
  })
  await runs.execute('t1')
  for (let index = 0; index < 10 && runs.runOf('t1')?.state !== 'completed'; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(runs.runOf('t1')?.state, 'completed')
  assert.equal(watchCalls, 2)
  assert.equal(runs.runOf('t1')?.terminal?.statements[0]?.diagnostics?.length, 1)
  // The result cards read the facts through the settled statement summaries, so the message shows without a completion event.
  const run = runs.runOf('t1')!
  assert.deepEqual(statementFacts({ statements: statementsOf(run), log: run.log, settled: true }).map((fact) => fact.diagnostics?.map((item) => item.message)), [[diagnostics[0]!.message]])
})
