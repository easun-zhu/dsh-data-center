/**
 * Result area: the pure statement-fact model the result tabs, command-tag cards and the overview
 * are built from, the inline server messages shown on them, and the two producers that keep the
 * messages where they happened (the run's statement summaries and the result view of a
 * continuation page).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import type { RunEvent, StatementSummary } from '../packages/data-center/src/shared/types.ts'
import { createResultStore } from '../packages/data-center/src/client/store/resultStore.ts'
import { createRunStore, statementsOf } from '../packages/data-center/src/client/store/runStore.ts'
import { EMPTY_DRIVERS } from '../packages/data-center/src/client/store/connectionsStore.ts'
import { appendLog, emptyLog } from '../packages/data-center/src/client/workbench/event-log.ts'
import { diagnosticCodeText, diagnosticLevelLabel, diagnosticText, isStatusFact, mergeDiagnostics, outParamText, resultTabLabel, showsStatementOverview, statementCountOf, statementFacts, statusFactsOf } from '../packages/data-center/src/client/workbench/statement-facts.ts'
import type { EditorTabRecord } from '../packages/data-center/src/shared/types.ts'

const notice = (message: string, level: 'info' | 'notice' | 'warning' = 'notice', eventId = message) => ({
  eventId, level, message, ...(level === 'warning' ? { code: 'W1', sqlState: '01000' } : {}),
})

test('inline messages: a result tab shows the statement\'s messages plus its pages\', each Host event once; an unchanged page leaves the list alone', () => {
  const statement = [notice('relation does not exist, creating'), notice('deprecated syntax', 'warning')]
  const none: readonly never[] = []
  assert.equal(mergeDiagnostics(undefined, undefined), undefined)
  assert.equal(mergeDiagnostics(none, undefined), none)
  assert.equal(mergeDiagnostics(statement, undefined), statement, 'a page without messages keeps the statement\'s list object')
  const page = [notice('page one', 'notice', 'run-1:s0:d10'), notice('page two', 'notice', 'run-1:s0:d11')]
  const merged = mergeDiagnostics(statement, page)!
  assert.deepEqual(merged.map((item) => item.message), ['relation does not exist, creating', 'deprecated syntax', 'page one', 'page two'])
  // A sibling page replays an event the view already has: nothing is added and the list is the same object.
  assert.equal(mergeDiagnostics(merged, [page[0]!]), merged)
  assert.equal(mergeDiagnostics(merged, [notice('page three', 'info', 'run-1:s0:d12')])!.length, 5)
  // Without an event identity a message cannot be recognised as a replay; it is kept as it is.
  const plain = [{ level: 'notice' as const, message: 'plain' }]
  assert.equal(mergeDiagnostics(plain, plain)!.length, 2)
})

test('inline messages: level label, code text and the copied line', () => {
  assert.equal(diagnosticLevelLabel('info'), '信息')
  assert.equal(diagnosticLevelLabel('notice'), '提示')
  assert.equal(diagnosticLevelLabel('warning'), '警告')
  assert.equal(diagnosticCodeText({ code: '1365' }), '1365')
  assert.equal(diagnosticCodeText({ code: 'PLW-05018', sqlState: '01000' }), 'PLW-05018 01000')
  assert.equal(diagnosticCodeText({ sqlState: '' }), '')
  assert.equal(diagnosticText(notice('deprecated syntax', 'warning')), '[警告 W1 01000] deprecated syntax')
  assert.equal(diagnosticText(notice('skipping')), '[提示] skipping')
})

/* ------------------------------ producers ---------------------------------- */

const tab: EditorTabRecord = { id: 'tab-1', title: 'SQL 1', text: 'SELECT 1', targetRef: { connectionId: 'a', expectedRevision: 2 }, createdAt: 0 }
const connection = { id: 'a' as never, name: 'a', driverId: 'drv', productId: 'prod', options: {}, secretStatus: [], readOnly: false, color: 'neutral' as const, revision: 2, createdAt: 0, updatedAt: 0, driverInstalled: true }
const resultInfo = { resultId: 'r1' as never, runId: 'run-1' as never, statementIndex: 0, resultIndex: 0, columns: [], scope: { connectionId: 'a', connectionRevision: 2, driverId: 'drv', productId: 'prod', driverVersion: '1', namespace: [], access: 'read-write' as const }, generationId: 'g1', rowCount: 1, byteCount: 0, hasMore: true, sourceClosed: false, sourceState: 'open' as const, truncated: [], createdAt: 0, expiresAt: 9, activeFetch: false }
const base = { runId: 'run-1' as never, at: 0, traceId: 'tr_test_trace_0001' }
const settle = async (rounds = 8): Promise<void> => { for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setTimeout(resolve, 0)) }

test('run store: a completed statement keeps its server messages on the statement summary the result cards read', async () => {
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
  await runs.execute(tab.id, 'all')
  await settle()
  assert.equal(runs.runOf(tab.id)?.state, 'completed')
  // While streaming the completed events stand in; the inline card reads whichever source is current.
  const run = runs.runOf(tab.id)!
  assert.deepEqual(statementFacts({ statements: statementsOf(run), log: run.log, settled: true }).map((fact) => [fact.index, fact.diagnostics]),
    [[0, [notice('row truncated', 'warning', 'run-1:s0:d0')]], [1, undefined]])
  assert.deepEqual(begun, [[tab.id, tab.targetRef, tab.title, { isolation: 'serializable', readOnly: true }]], 'the tab\'s begin options reach the manual BEGIN')
})

test('result store: a continuation page keeps the messages raised while fetching on the result view; a page of a replaced run is dropped', async () => {
  let calls = 0
  const api = {
    resultPage: async () => ({ result: resultInfo, rows: [[{ kind: 'null' }]], offset: 0 }),
    fetchMore: async () => { calls += 1; return { result: { ...resultInfo, hasMore: false, sourceClosed: true, sourceState: 'closed' as const }, rows: [[{ kind: 'text', value: 'x' }]], offset: 1, diagnostics: [notice('cursor switched to next set')] } },
    releaseResult: async () => undefined, releaseRunResults: async () => undefined,
  }
  const results = createResultStore({ api: api as never, fetchSize: () => undefined })
  await results.loadRun('run-1', ['r1'])
  assert.equal(results.resultOf('r1')?.diagnostics, undefined, 'the first page carries no messages')
  await results.fetchMore('run-1', 'r1')
  assert.deepEqual(results.resultOf('r1')?.diagnostics, [notice('cursor switched to next set')])
  // The tab re-ran: the late page of the old run is dropped before it reaches a result view.
  results.releaseRun('run-1')
  await results.loadRun('run-2', ['r1'])
  results.releaseRun('run-2')
  await results.fetchMore('run-2', 'r1')
  assert.equal(calls, 1, 'a released run never reaches the Host')
  assert.equal(results.resultOf('r1'), undefined)
})

test('result store: fetch-all stops on the first failed page and a later closed-source retry does not hide that cause', async () => {
  let calls = 0
  const api = {
    resultPage: async () => ({ result: resultInfo, rows: [[{ kind: 'null' }]], offset: 0 }),
    fetchMore: async () => {
      calls += 1
      if (calls === 1) throw Object.assign(new Error('Cannot do an operation on a closed statement'), { code: 'database/driver' })
      throw Object.assign(new Error('The result source is closed'), { code: 'database/result-source-closed' })
    },
    releaseResult: async () => undefined,
    releaseRunResults: async () => undefined,
  }
  const results = createResultStore({ api: api as never, fetchSize: () => undefined })
  await results.loadRun('run-1', ['r1'])
  await results.fetchAll('run-1', 'r1')
  assert.equal(calls, 1, 'one terminal failure ends the batch instead of hammering the closed source')
  assert.equal(results.resultOf('r1')?.error?.code, 'database/driver')
  assert.match(results.resultOf('r1')?.error?.message ?? '', /closed statement/)

  await results.fetchMore('run-1', 'r1')
  assert.equal(calls, 2)
  assert.equal(results.resultOf('r1')?.error?.code, 'database/driver', 'the first actionable error stays visible')
  assert.match(results.resultOf('r1')?.error?.message ?? '', /closed statement/)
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
