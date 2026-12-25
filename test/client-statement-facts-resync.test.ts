import test from 'node:test'
import assert from 'node:assert/strict'
import type { RunEvent, StatementSummary } from '../packages/data-center/src/shared/types.ts'
import { appendLog, emptyLog } from '../packages/data-center/src/client/workbench/event-log.ts'
import { statementFacts } from '../packages/data-center/src/client/workbench/statement-facts.ts'

const summary = (index: number, extra: Partial<StatementSummary> = {}): StatementSummary => ({
  index, sql: `statement ${String(index)}`, category: 'insert', risk: 'write', status: 'completed', ...extra,
})
const base = { runId: 'run-1' as never, at: 0, traceId: 'tr_test_trace_0001' }

test('statement facts keep later completed events visible after a mid-run snapshot resync', () => {
  const log = appendLog(emptyLog<RunEvent>(), {
    type: 'statement/completed', seq: 2, ...base, index: 1, status: 'completed', rowCount: 0, hasMore: false,
    truncated: [], commandTag: 'INSERT 0 2', affectedRows: 2, outParams: { p: { kind: 'int64', value: '7' } },
    diagnostics: [{ eventId: 'run-1:s1:d0', level: 'warning', message: 'late warning' }],
  })
  // A resync snapshot can hold pending statements while the run is still live. Its statements
  // must not freeze the cards until terminal.
  const facts = statementFacts({ statements: [summary(0, { commandTag: 'SELECT 1' }), summary(1)], log, settled: false })
  assert.deepEqual(facts.map((fact) => [fact.index, fact.commandTag, fact.affectedRows]), [[0, 'SELECT 1', undefined], [1, 'INSERT 0 2', 2]])
  assert.equal(facts[1]?.sql, 'statement 1', 'snapshot SQL is kept when the event has none')
  assert.equal(facts[1]?.outParams?.p?.kind, 'int64')
  assert.equal(facts[1]?.diagnostics?.[0]?.message, 'late warning')
  // Once settled the terminal summaries win over older log events.
  const settled = statementFacts({ statements: [summary(1, { commandTag: 'INSERT 0 2', durationMs: 9 })], log, settled: true })
  assert.equal(settled.length, 1)
  assert.equal(settled[0]?.durationMs, 9)
  assert.equal(settled[0]?.diagnostics, undefined)
})
