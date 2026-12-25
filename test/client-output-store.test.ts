/**
 * Result area v3, part 1: the 输出 log (server messages from statement completions and
 * continuation pages, deduplicated across stream resyncs) and the pure statement-fact model the
 * result tabs, command-tag cards and the overview are built from.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import type { RunEvent, StatementSummary } from '../packages/data-center/src/shared/types.ts'
import { createOutputStore } from '../packages/data-center/src/client/store/outputStore.ts'
import { createResultStore } from '../packages/data-center/src/client/store/resultStore.ts'
import { createRunStore } from '../packages/data-center/src/client/store/runStore.ts'
import { EMPTY_DRIVERS } from '../packages/data-center/src/client/store/connectionsStore.ts'
import { appendLog, emptyLog } from '../packages/data-center/src/client/workbench/event-log.ts'
import { isStatusFact, outParamText, resultTabLabel, showsStatementOverview, statementCountOf, statementFacts, statusFactsOf } from '../packages/data-center/src/client/workbench/statement-facts.ts'
import type { EditorTabRecord } from '../packages/data-center/src/shared/types.ts'

const notice = (message: string, level: 'info' | 'notice' | 'warning' = 'notice', eventId = message) => ({
  eventId, level, message, ...(level === 'warning' ? { code: 'W1', sqlState: '01000' } : {}),
})

test('output store: entries carry level, code and source label; statement completions replayed after a resync are recorded once', () => {
  let clock = 1000
  const output = createOutputStore({ describe: (source) => `db · SQL 1 · 语句 ${String(source.statementIndex + 1)}`, now: () => (clock += 5) })
  assert.equal(output.record({ runId: 'run-1', statementIndex: 0 }, []), 0)
  assert.equal(output.record({ runId: 'run-1', statementIndex: 0 }, undefined), 0)
  assert.equal(output.record({ runId: 'run-1', statementIndex: 0 }, [notice('relation does not exist, creating'), notice('index created', 'info'), notice('deprecated syntax', 'warning')]), 3)
  // The Host replays `statement/completed` when the stream resyncs: the same statement is not logged twice.
  assert.equal(output.record({ runId: 'run-1', statementIndex: 0 }, [notice('relation does not exist, creating')]), 0)
  assert.equal(output.record({ runId: 'run-1', statementIndex: 1 }, [notice('second statement')]), 1)
  // Continuation pages get distinct event ids from the Host; replaying the same id is ignored.
  assert.equal(output.record({ runId: 'run-1', statementIndex: 0, resultIndex: 0 }, [notice('page one')]), 1)
  assert.equal(output.record({ runId: 'run-1', statementIndex: 0, resultIndex: 0 }, [notice('page two')]), 1)
  assert.equal(output.record({ runId: 'run-1', statementIndex: 0, resultIndex: 0 }, [notice('page two')]), 0)
  const entries = output.store.get().entries
  assert.deepEqual(entries.map((entry) => [entry.id, entry.level, entry.message, entry.source]), [
    [1, 'notice', 'relation does not exist, creating', 'db · SQL 1 · 语句 1'],
    [2, 'info', 'index created', 'db · SQL 1 · 语句 1'],
    [3, 'warning', 'deprecated syntax', 'db · SQL 1 · 语句 1'],
    [4, 'notice', 'second statement', 'db · SQL 1 · 语句 2'],
    [5, 'notice', 'page one', 'db · SQL 1 · 语句 1'],
    [6, 'notice', 'page two', 'db · SQL 1 · 语句 1'],
  ])
  assert.deepEqual([entries[2]!.code, entries[2]!.sqlState, entries[2]!.at], ['W1', '01000', 1005], 'one batch shares one timestamp')
  assert.equal(entries[0]!.code, undefined)
  output.clear()
  assert.deepEqual(output.store.get().entries, [])
  // Clearing forgets the dedup keys too: a rerun of the same statement number logs again.
  assert.equal(output.record({ runId: 'run-2', statementIndex: 0 }, [notice('again')]), 1)
})

test('output store: the log is capped, dropping the oldest entries first', () => {
  const output = createOutputStore({ describe: () => undefined })
  for (let index = 0; index < 1200; index += 1) output.record({ runId: 'run', statementIndex: index }, [notice(`m${String(index)}`)])
  const entries = output.store.get().entries
  assert.equal(entries.length, 1000)
  assert.equal(entries[0]!.message, 'm200')
  assert.equal(entries[999]!.message, 'm1199')
  assert.equal(entries[0]!.source, undefined, 'an undescribed source leaves no label')
})

/* ------------------------------ producers ---------------------------------- */

const tab: EditorTabRecord = { id: 'tab-1', title: 'SQL 1', text: 'SELECT 1', targetRef: { connectionId: 'a', expectedRevision: 2 }, createdAt: 0 }
const connection = { id: 'a' as never, name: 'a', driverId: 'drv', productId: 'prod', options: {}, secretStatus: [], readOnly: false, color: 'neutral' as const, revision: 2, createdAt: 0, updatedAt: 0, driverInstalled: true }
const resultInfo = { resultId: 'r1' as never, runId: 'run-1' as never, statementIndex: 0, resultIndex: 0, columns: [], scope: { connectionId: 'a', connectionRevision: 2, driverId: 'drv', productId: 'prod', driverVersion: '1', namespace: [], access: 'read-write' as const }, generationId: 'g1', rowCount: 1, byteCount: 0, hasMore: true, sourceClosed: false, sourceState: 'open' as const, truncated: [], createdAt: 0, expiresAt: 9, activeFetch: false }
const base = { runId: 'run-1' as never, at: 0, traceId: 'tr_test_trace_0001' }
const settle = async (rounds = 8): Promise<void> => { for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setTimeout(resolve, 0)) }

test('run store: a completed statement emits its server messages; a statement without messages emits nothing', async () => {
  const events: RunEvent[] = [
    { type: 'statement/completed', seq: 1, ...base, index: 0, status: 'completed', rowCount: 0, hasMore: false, truncated: [], commandTag: 'INSERT', affectedRows: 3, diagnostics: [notice('row truncated', 'warning', 'run-1:s0:d0')] },
    { type: 'statement/completed', seq: 2, ...base, index: 1, status: 'completed', rowCount: 0, hasMore: false, truncated: [], commandTag: 'INSERT 0 1', affectedRows: 1 },
    { type: 'run/terminal', seq: 3, ...base, state: 'completed', leaseDisposition: 'released', resultIds: [], statements: [] },
  ]
  const api = {
    startRun: async () => ({ runId: 'run-1' as never, state: 'running' as const }),
    watchRun: async function* () { yield* events },
    runStatus: async () => { throw new Error('unused') }, cancelRun: async () => { throw new Error('unused') }, explain: async () => { throw new Error('unused') },
    resultPage: async () => { throw new Error('unused') }, fetchMore: async () => { throw new Error('unused') }, releaseResult: async () => undefined, releaseRunResults: async () => undefined,
  }
  const results = createResultStore({ api: api as never, fetchSize: () => undefined })
  const begun: unknown[] = []
  const runs = createRunStore({
    api: api as never, results,
    editor: { tabOf: () => tab, selectionOf: () => ({ from: 0, to: 0 }), openSqlInTab: () => tab.id },
    drivers: () => EMPTY_DRIVERS, connections: () => [connection], connect: async () => true, snapshotOf: () => undefined,
    transactions: { ensureManualTransaction: async (...args: unknown[]) => { begun.push(args); return undefined }, beginOptionsFor: () => ({ isolation: 'serializable', readOnly: true }) }, runOptions: () => ({}),
    ui: { notify: () => undefined, dismissNotice: () => undefined, setOverlay: () => undefined },
  })
  const emitted: { runId: string; statementIndex: number; diagnostics: readonly unknown[] }[] = []
  runs.onDiagnostics.listen((event) => emitted.push({ runId: event.runId, statementIndex: event.statementIndex, diagnostics: event.diagnostics }))
  await runs.execute(tab.id, 'all')
  await settle()
  assert.equal(runs.runOf(tab.id)?.state, 'completed')
  assert.deepEqual(emitted, [{ runId: 'run-1', statementIndex: 0, diagnostics: [notice('row truncated', 'warning', 'run-1:s0:d0')] }])
  assert.deepEqual(begun, [[tab.id, tab.targetRef, tab.title, { isolation: 'serializable', readOnly: true }]], 'the tab\'s begin options reach the manual BEGIN')
})

test('result store: a continuation page emits the messages raised while fetching; a page of a replaced run emits nothing', async () => {
  let calls = 0
  const api = {
    resultPage: async () => ({ result: resultInfo, rows: [[{ kind: 'null' }]], offset: 0 }),
    fetchMore: async () => { calls += 1; return { result: { ...resultInfo, hasMore: false, sourceClosed: true, sourceState: 'closed' as const }, rows: [[{ kind: 'text', value: 'x' }]], offset: 1, diagnostics: [notice('cursor switched to next set')] } },
    releaseResult: async () => undefined, releaseRunResults: async () => undefined,
  }
  const results = createResultStore({ api: api as never, fetchSize: () => undefined })
  const emitted: { runId: string; statementIndex: number; resultIndex: number | undefined; diagnostics: readonly unknown[] }[] = []
  results.onDiagnostics.listen((event) => emitted.push({ runId: event.runId, statementIndex: event.statementIndex, resultIndex: event.resultIndex, diagnostics: event.diagnostics }))
  await results.loadRun('run-1', ['r1'])
  await results.fetchMore('run-1', 'r1')
  assert.deepEqual(emitted, [{ runId: 'run-1', statementIndex: 0, resultIndex: 0, diagnostics: [notice('cursor switched to next set')] }])
  // The tab re-ran: the late page of the old run is dropped before it reaches the log.
  results.releaseRun('run-1')
  await results.loadRun('run-2', ['r1'])
  results.releaseRun('run-2')
  await results.fetchMore('run-2', 'r1')
  assert.equal(calls, 1, 'a released run never reaches the Host')
  assert.equal(emitted.length, 1)
})

/* ----------------------------- statement facts ------------------------------ */

const summary = (index: number, extra: Partial<StatementSummary>): StatementSummary => ({ index, sql: `-- ${String(index)}`, category: 'insert', risk: 'write', status: 'completed', ...extra })
const resultsOf = (...statements: number[]) => statements.map((statementIndex) => ({ info: { statementIndex } }))

test('statement facts: terminal summaries win; while streaming the completed events of the log stand in (without SQL)', () => {
  const log = appendLog(appendLog(emptyLog<RunEvent>(),
    { type: 'statement/completed', seq: 1, ...base, index: 0, status: 'completed', rowCount: 0, hasMore: false, truncated: [], commandTag: 'CREATE TABLE', outParams: { p1: { kind: 'int64', value: '7' } } }),
    { type: 'statement/failed', seq: 2, ...base, index: 1, error: { code: 'database/driver', message: 'boom' } })
  const streamed = statementFacts({ statements: [], log })
  assert.equal(streamed.length, 1, 'failures are errors, not cards')
  assert.deepEqual(streamed[0], { index: 0, sql: undefined, commandTag: 'CREATE TABLE', affectedRows: undefined, changedRows: undefined, outParams: { p1: { kind: 'int64', value: '7' } }, diagnostics: undefined, durationMs: undefined })
  const settled = statementFacts({ statements: [summary(0, { commandTag: 'INSERT 0 3', affectedRows: 3, durationMs: 12 })], log })
  assert.deepEqual(settled.map((fact) => [fact.index, fact.sql, fact.commandTag, fact.durationMs]), [[0, '-- 0', 'INSERT 0 3', 12]])
  assert.deepEqual(statementFacts({ statements: [], log: undefined }), [])
})

test('status cards: only statements without a result set of their own get one; a bare SELECT status does not exist', () => {
  const facts = [
    summary(0, { commandTag: 'SELECT 2', rowCount: 2 }),
    summary(1, { commandTag: 'INSERT 0 3', affectedRows: 3, changedRows: 2 }),
    summary(2, { commandTag: 'UPDATE 5', affectedRows: 5, resultId: 'r1' as never }),
    summary(3, { outParams: { total: { kind: 'number', value: 42 } } }),
  ]
  assert.deepEqual(statusFactsOf({ statements: facts, log: undefined }, resultsOf(0, 2)).map((fact) => fact.index), [1, 3])
  const bare = statementFacts({ statements: [summary(9, {}), summary(10, { commandTag: 'COMMIT' })], log: undefined })
  assert.equal(isStatusFact(bare[0]!), false)
  assert.equal(isStatusFact(bare[1]!), true)
})

test('result tab labels: a single-statement run numbers its sets; a multi-statement run prefixes the statement', () => {
  assert.equal(resultTabLabel([summary(0, {})], resultsOf(0), 0, 0), '结果 1')
  assert.equal(resultTabLabel([summary(0, {})], resultsOf(0, 0, 0), 0, 2), '结果 3')
  const multi = [summary(0, {}), summary(1, {}), summary(2, {})]
  assert.equal(resultTabLabel(multi, resultsOf(0, 1, 2), 1, 0), '语句 2')
  assert.equal(resultTabLabel(multi, resultsOf(0, 1, 1, 2), 1, 1), '语句 2 · 结果 2')
  // While streaming, the statements are not delivered yet: the result sets announce how many statements ran.
  assert.equal(statementCountOf([], resultsOf(0, 1)), 2)
  assert.equal(resultTabLabel([], resultsOf(0, 1), 0, 0), '语句 1')
})

test('statement overview: listed for a multi-statement run, or for a single statement with nothing else to show', () => {
  assert.equal(showsStatementOverview({ statements: [], log: undefined }, []), false)
  assert.equal(showsStatementOverview({ statements: [summary(0, { resultId: 'r1' as never })], log: undefined }, resultsOf(0)), false, 'a result tab shows it')
  assert.equal(showsStatementOverview({ statements: [summary(0, { commandTag: 'INSERT 0 1', affectedRows: 1 })], log: undefined }, []), false, 'a command-tag card shows it')
  assert.equal(showsStatementOverview({ statements: [summary(0, { status: 'failed', error: { code: 'database/driver', message: 'boom' } })], log: undefined }, []), true, 'a failed statement has no card')
  assert.equal(showsStatementOverview({ statements: [summary(0, {}), summary(1, {})], log: undefined }, resultsOf(0)), true)
})

test('OUT parameter values are clipped for the compact line and keep their display text', () => {
  assert.equal(outParamText({ kind: 'int64', value: '123' }), '123')
  assert.equal(outParamText({ kind: 'null' }), 'NULL')
  const long = outParamText({ kind: 'text', value: 'x'.repeat(200) })
  assert.equal(long.length, 81)
  assert.ok(long.endsWith('…'))
})
