/**
 * DatabaseService: the owner gate (D8), the single road to a driver, manual policy, bounded results and
 * expiry, cancellation through the registry, and the live policy.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError, type RunEvent } from '../../src/shared/index.ts'
import { callerFromAuthenticatedPeer, callerFromToolInvocation, DatabaseService } from '../../src/host/domain/index.ts'
import { FAKE_BROWSE, makeHarness, rows, status, collect, hang, runAll, TEST_RECORD, type FakeBrowse } from '../helpers/fakes.ts'

const OWNER = callerFromAuthenticatedPeer({ principal: { kind: 'owner' } })

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try { await promise; return 'resolved' } catch (error) { return (error as DomainError).code ?? String(error) }
}

/** The DomainError a promise rejects with; fails the test when it resolves. */
async function errOf(promise: Promise<unknown>): Promise<DomainError> {
  try { await promise } catch (error) { return error as DomainError }
  throw new Error('expected a rejection')
}

test('service: a caller object that the Host did not issue is refused before anything runs', async () => {
  const { service, adapter } = await makeHarness({ script: [rows([['n', 'LONGLONG']], [['1']])] })
  const forged = { kind: 'owner', principalId: 'owner' } as unknown as Parameters<typeof service.runManual>[0]
  const code = await codeOf(runAll(service, forged, { connectionId: 'c1', sql: 'SELECT 1' }))
  assert.equal(code, 'database/permission-denied')
  assert.equal(adapter.connections.length, 0)
})

test('service: an agent caller cannot use the manual path', async () => {
  const { service } = await makeHarness()
  const agent = callerFromToolInvocation({ agent: { id: 'session-1' } })
  assert.equal(await codeOf(runAll(service, agent, { connectionId: 'c1', sql: 'SELECT 1' })), 'database/permission-denied')
})

test('service: a manual run streams its events and the result is pageable from the bounded store', async () => {
  const { service, adapter } = await makeHarness({ script: [rows([['n', 'LONGLONG']], [['1'], ['2'], ['3']])] })
  const events = await runAll(service, OWNER, { connectionId: 'c1', sql: 'SELECT n FROM t' })
  assert.equal(events[0]?.type, 'run/started')
  const created = events.find((event: RunEvent) => event.type === 'result/created')
  if (created?.type !== 'result/created') throw new Error('no result')
  const page = await service.resultPage(OWNER, 'run-1', created.resultId, null, 2)
  assert.equal(page.rows.length, 2)
  assert.equal(page.nextCursor, '2')
  const rest = await service.resultPage(OWNER, 'run-1', created.resultId, page.nextCursor, 2)
  assert.equal(rest.rows.length, 1)
  assert.equal(rest.nextCursor, null)
  assert.equal(adapter.connections.length, 1, 'one dedicated connection per run')
  assert.equal(adapter.connections[0]!.closed, true, 'released after the run')
  assert.equal(events.at(-1)?.type, 'run/completed')
})

test('service: Host-owned request fields are refused, never ignored', async () => {
  const { service } = await makeHarness()
  const forged = { connectionId: 'c1', sql: 'SELECT 1', origin: 'manual' } as unknown as Parameters<typeof service.runManual>[1]
  assert.equal(await codeOf(runAll(service, OWNER, forged)), 'database/invalid-request')
  assert.equal(await codeOf(runAll(service, OWNER, { connectionId: 'c1', sql: '   ' })), 'database/invalid-request')
  assert.equal(await codeOf(runAll(service, OWNER, { connectionId: 'nope', sql: 'SELECT 1' })), 'database/connection-not-found')
})

test('service: a read-only connection refuses a write before the driver sees anything', async () => {
  const { service, adapter } = await makeHarness({ script: [status(1)], caps: { readOnly: true } })
  const code = await codeOf(runAll(service, OWNER, { connectionId: 'c1', sql: 'DELETE FROM t' }))
  assert.equal(code, 'database/policy-denied')
  assert.equal(adapter.connections[0]?.executed.length, 0)
  assert.equal(adapter.connections[0]?.closed, true, 'the connection opened for the probe is released on refusal')
})

test('service: manual runs are not subject to the AI switches (D3)', async () => {
  const { service, adapter } = await makeHarness({ script: [status(1)] })
  const events = await runAll(service, OWNER, { connectionId: 'c1', sql: 'UPDATE t SET x = 1' })
  assert.equal(events.at(-1)?.type, 'run/completed')
  assert.equal(adapter.connections[0]!.executed.length, 1)
})

test('service: cancel() aborts the active run and the stream ends with run/cancelled; cancel is idempotent', async () => {
  const { service } = await makeHarness({ script: [hang()] })
  const collected: RunEvent[] = []
  const pumping = (async () => {
    for await (const event of service.runManual(OWNER, { connectionId: 'c1', sql: 'SELECT SLEEP(10)' }, new AbortController().signal)) collected.push(event)
  })()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(service.activeRuns(), 1)
  assert.equal(await service.cancel(OWNER, 'run-1'), true)
  await pumping
  assert.equal(collected.at(-1)?.type, 'run/cancelled')
  assert.equal(await service.cancel(OWNER, 'run-1'), false, 'nothing active any more')
  assert.equal((await service.runStatus(OWNER, 'run-1')).state, 'cancelled')
})

test('service: results expire', async () => {
  let now = 1_000
  const { service } = await makeHarness({ script: [rows([['n', 'LONGLONG']], [['1']])], ttlMs: 50, now: () => now })
  const events = await runAll(service, OWNER, { connectionId: 'c1', sql: 'SELECT 1' })
  const created = events.find((event: RunEvent) => event.type === 'result/created')
  if (created?.type !== 'result/created') throw new Error('no result')
  assert.equal((await service.resultPage(OWNER, 'run-1', created.resultId)).rows.length, 1)
  now += 100
  assert.equal(await codeOf(service.resultPage(OWNER, 'run-1', created.resultId)), 'database/result-expired')
})

test('service: the AI policy is readable, updatable by the owner only, and bumps its revision', async () => {
  const { service, policy } = await makeHarness()
  assert.equal(service.aiPolicy().allowInsert, false)
  const next = await service.updateAiPolicy(OWNER, { allowInsert: true })
  assert.equal(next.allowInsert, true)
  assert.equal(next.revision, policy.snapshot().revision)
  assert.equal(await codeOf(service.updateAiPolicy({ kind: 'owner', principalId: 'x' } as never, { allowInsert: true })), 'database/permission-denied')
  assert.equal(await codeOf(service.updateAiPolicy(OWNER, { revision: 99 } as never)), 'database/invalid-request')
})

test('service: shutdown aborts every active run', async () => {
  const { service } = await makeHarness({ script: [hang()] })
  const collected: RunEvent[] = []
  const pumping = (async () => {
    for await (const event of service.runManual(OWNER, { connectionId: 'c1', sql: 'SELECT SLEEP(10)' }, new AbortController().signal)) collected.push(event)
  })()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(service.activeRuns(), 1)
  await service.shutdown()
  await pumping
  assert.equal(collected.at(-1)?.type, 'run/cancelled')
})

test('service: DatabaseService type is exported for the Host entry', () => {
  assert.equal(typeof DatabaseService, 'function')
})

/* ---------- M3 round 4: managed transactions per SQL tab (D12) ---------- */

test('service: beginTx / commitTx / rollbackTx are owner-only, one per tab, and report the lease by tab', async () => {
  const { service, adapter } = await makeHarness({ script: [status(1)] })
  const agent = callerFromToolInvocation({ agent: { id: 'session-1' } })
  assert.equal(await codeOf(service.beginTx(agent, 'tab-1', 'c1', null)), 'database/permission-denied')
  assert.equal(await codeOf(service.beginTx(OWNER, '', 'c1', null)), 'database/invalid-request')
  assert.equal(await codeOf(service.beginTx(OWNER, 'tab-1', 'c1', '  ')), 'database/invalid-request')
  assert.equal(await codeOf(service.beginTx(OWNER, 'tab-1', 'nope', null)), 'database/connection-not-found')
  assert.equal(adapter.connections.length, 0, 'nothing opened before the arguments were accepted')
  const tx = await service.beginTx(OWNER, 'tab-1', 'c1', 'app')
  assert.equal(tx.tabId, 'tab-1')
  assert.equal(tx.connectionId, 'c1')
  assert.equal(tx.database, 'app')
  assert.equal(tx.statements, 0)
  assert.deepEqual(await service.transactions(OWNER), [tx])
  assert.equal(adapter.connections[0]!.begins, 1, 'the pinned connection was told BEGIN')
  assert.equal(adapter.lastResolved?.database, 'app', 'the pinned connection was opened in the tab\'s database')
  const again = await errOf(service.beginTx(OWNER, 'tab-1', 'c1', 'app'))
  assert.equal(again.code, 'database/tx-busy')
  assert.equal((again.details as { reason: string }).reason, 'already-holds-transaction')
  assert.equal(await codeOf(service.commitTx(OWNER, 'tab-2')), 'database/tx-not-found')
  assert.equal(await codeOf(service.rollbackTx(agent, 'tab-1')), 'database/permission-denied')
  await service.commitTx(OWNER, 'tab-1')
  assert.equal(adapter.connections[0]!.commits, 1)
  assert.equal(adapter.connections[0]!.closed, true, 'the pinned connection is released with the transaction')
  assert.deepEqual(await service.transactions(OWNER), [])
  assert.equal(await codeOf(service.commitTx(OWNER, 'tab-1')), 'database/tx-not-found')
  const rolled = await service.beginTx(OWNER, 'tab-1', 'c1', null)
  assert.equal(rolled.database, null, 'no database = the connection\'s configured default')
  await service.rollbackTx(OWNER, 'tab-1')
  assert.equal(adapter.connections[1]!.rollbacks, 1)
})

test('service: a run on a tab that holds a transaction stays on the pinned connection and is not released', async () => {
  const { service, adapter } = await makeHarness({ script: [status(1), status(1), rows([['n', 'INT']], [['1']])] })
  await service.beginTx(OWNER, 'tab-1', 'c1', null)
  const pinned = adapter.connections[0]!
  const events = await runAll(service, OWNER, { connectionId: 'c1', sql: 'UPDATE t SET x = 1', tabId: 'tab-1' })
  assert.equal(events.at(-1)?.type, 'run/completed')
  assert.equal(adapter.connections.length, 1, 'no second connection was opened')
  assert.equal(pinned.executed.length, 1)
  assert.equal(pinned.closed, false, 'the pinned connection stays with the lease')
  assert.equal(pinned.rollbacks, 0, 'a completed run does not roll the transaction back')
  const after = (await service.transactions(OWNER))[0]!
  assert.equal(after.statements, 1)
  assert.equal(after.busy, false)
  // A tab without a lease runs on its own connection as before, even while another tab holds one.
  await runAll(service, OWNER, { connectionId: 'c1', sql: 'SELECT 1', tabId: 'tab-2' })
  assert.equal(adapter.connections.length, 2)
  assert.equal(adapter.connections[1]!.closed, true)
  assert.equal(pinned.closed, false)
  await service.commitTx(OWNER, 'tab-1')
})

test('service: a run on a lease refuses another connection, another database and raw transaction control by name', async () => {
  const other: typeof TEST_RECORD = { ...TEST_RECORD, id: 'c2', name: 'other' }
  const { service, adapter, store } = await makeHarness({ script: [status(1)] })
  await store.put(other)
  await service.beginTx(OWNER, 'tab-1', 'c1', null)
  const elsewhere = await errOf(runAll(service, OWNER, { connectionId: 'c2', sql: 'SELECT 1', tabId: 'tab-1' }))
  assert.equal(elsewhere.code, 'database/tx-busy')
  assert.equal((elsewhere.details as { reason: string }).reason, 'other-connection')
  const otherDb = await errOf(runAll(service, OWNER, { connectionId: 'c1', sql: 'SELECT 1', tabId: 'tab-1', database: 'app' }))
  assert.equal(otherDb.code, 'database/tx-busy')
  assert.equal((otherDb.details as { reason: string }).reason, 'other-database')
  assert.equal((otherDb.details as { database: string }).database, 'app')
  const raw = await errOf(runAll(service, OWNER, { connectionId: 'c1', sql: 'COMMIT', tabId: 'tab-1' }))
  assert.equal(raw.code, 'database/policy-denied')
  assert.deepEqual((raw.details as { reasons: { code: string }[] }).reasons.map((reason) => reason.code), ['raw-transaction-control'])
  assert.equal(adapter.connections[0]!.executed.length, 0, 'nothing reached the driver')
  // KILL is a maintenance statement (the AI's allowMaintain switch), not an unknown one.
  const killed = await runAll(service, OWNER, { connectionId: 'c1', sql: 'KILL 7', tabId: 'tab-1' })
  const done = killed.at(-1) as Extract<RunEvent, { type: 'run/completed' }>
  assert.equal(done.type, 'run/completed')
  assert.deepEqual(done.status.statements[0]!.categories, ['maintain'])
})

test('service: a cancelled run on a lease discards it — rollback if possible, the connection destroyed either way', async () => {
  const { service, adapter } = await makeHarness({ script: [hang()] })
  await service.beginTx(OWNER, 'tab-1', 'c1', null)
  const pinned = adapter.connections[0]!
  const collected: RunEvent[] = []
  const pumping = (async () => {
    for await (const event of service.runManual(OWNER, { connectionId: 'c1', sql: 'SELECT SLEEP(10)', tabId: 'tab-1' }, new AbortController().signal)) collected.push(event)
  })()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal((await service.transactions(OWNER))[0]!.busy, true)
  assert.equal(await service.cancel(OWNER, 'run-1'), true)
  await pumping
  const final = collected.at(-1)
  assert.equal(final?.type, 'run/cancelled')
  assert.equal((final as Extract<RunEvent, { type: 'run/cancelled' }>).status.release, 'destroyed')
  assert.equal(pinned.rollbacks, 1)
  assert.equal(pinned.closed, true)
  assert.deepEqual(await service.transactions(OWNER), [], 'the lease is gone after an unknown driver state')
  assert.equal(await codeOf(service.commitTx(OWNER, 'tab-1')), 'database/tx-not-found')
})

test('service: tx events carry the whole snapshot; table-edit leases are not reported', async () => {
  const { service } = await makeHarness({ script: [status(1)], browse: FAKE_BROWSE })
  const events: import('../../src/shared/index.ts').TxEvent[] = []
  const off = service.onTxEvent((event) => events.push(event))
  await service.beginTx(OWNER, 'tab-1', 'c1', null)
  await service.beginTx(OWNER, 'tab-2', 'c1', null)
  await runAll(service, OWNER, { connectionId: 'c1', sql: 'UPDATE t SET x = 1', tabId: 'tab-1' })
  await service.rollbackTx(OWNER, 'tab-2')
  off()
  await service.commitTx(OWNER, 'tab-1')
  assert.deepEqual(events.map((event) => event.type), [
    'tx/begun', 'tx/begun', 'tx/changed', 'tx/changed', 'tx/rolled-back',
  ])
  assert.deepEqual(events[0]!.snapshot.map((tx) => tx.tabId), ['tab-1'])
  assert.deepEqual(events[1]!.snapshot.map((tx) => tx.tabId), ['tab-1', 'tab-2'])
  assert.equal(events[3]!.snapshot[0]!.statements, 1)
  const terminal = events[4]!
  assert.equal(terminal.type === 'tx/rolled-back' && terminal.tabId, 'tab-2')
  assert.deepEqual(terminal.snapshot.map((tx) => tx.tabId), ['tab-1'])
})

/* ---------- M3 round 4: session kill and routines ---------- */

test('service: killDbSession is owner-only, validates the id and delegates to the browse connection', async () => {
  const { service } = await makeHarness({ browse: FAKE_BROWSE })
  const agent = callerFromToolInvocation({ agent: { id: 'session-1' } })
  assert.equal(await codeOf(service.killDbSession(agent, 'c1', 7)), 'database/permission-denied')
  assert.equal(await codeOf(service.killDbSession(OWNER, 'c1', -1)), 'database/invalid-request')
  assert.equal(await codeOf(service.killDbSession(OWNER, 'c1', 1.5)), 'database/invalid-request')
  assert.equal(await codeOf(service.killDbSession(OWNER, 'c1', 99)), 'database/object-not-found')
  await service.killDbSession(OWNER, 'c1', 7)
  const sessions = await service.listDbSessions(OWNER, 'c1')
  assert.equal(sessions.length, 1, 'the list still comes from the same fake')
})

test('service: listProcedures / getRoutineSource go through the browse read; bad refs are invalid-request', async () => {
  const browse: FakeBrowse = {
    ...FAKE_BROWSE,
    routines: { app: [{ name: 'total_orders', kind: 'procedure', comment: 'Sums orders' }, { name: 'order_total', kind: 'function', returns: 'int' }] },
    routineSources: { 'app.total_orders': { source: 'CREATE PROCEDURE total_orders() BEGIN SELECT COUNT(*) FROM orders; END', language: 'SQL' } },
  }
  const { service } = await makeHarness({ browse })
  const agent = callerFromToolInvocation({ agent: { id: 'session-1' } })
  assert.equal(await codeOf(service.listProcedures(agent, 'c1', 'app')), 'database/permission-denied')
  assert.equal(await codeOf(service.listProcedures(OWNER, 'c1', '')), 'database/invalid-request')
  const routines = await service.listProcedures(OWNER, 'c1', 'app')
  assert.deepEqual(routines.map((routine) => routine.kind), ['procedure', 'function'])
  assert.equal(await codeOf(service.getRoutineSource(OWNER, 'c1', { database: 'app', name: 'total_orders', kind: 'trigger' } as never)), 'database/invalid-request')
  const source = await service.getRoutineSource(OWNER, 'c1', { database: 'app', name: 'total_orders', kind: 'procedure' })
  assert.match(source.source, /CREATE PROCEDURE/)
  assert.equal(await codeOf(service.getRoutineSource(OWNER, 'c1', { database: 'app', name: 'missing', kind: 'function' })), 'database/object-not-found')
  const { service: bare } = await makeHarness()
  assert.equal(await codeOf(bare.listProcedures(OWNER, 'c1', 'app')), 'database/unsupported', 'a product without the routine facet says so')
})

/* ---------- M3 round 5: EXPLAIN from the toolbar ---------- */

test('service: explainManual — one statement, estimated plans for reads and writes, ANALYZE for plain reads only; owner-only; the connection is released', async () => {
  const plan = {
    format: 'json' as const,
    plan: JSON.stringify({ query_block: { select_id: 1, cost_info: { query_cost: '0.75' }, table: { table_name: 'orders', access_type: 'ref', key: 'ux_email', rows_examined_per_scan: 1, cost_info: { prefix_cost: '0.35' } } } }),
    durationMs: 3,
  }
  const { service, adapter } = await makeHarness({ plans: [plan, plan, plan, plan] })
  const agent = callerFromToolInvocation({ agent: { id: 'session-1' } })
  assert.equal(await codeOf(service.explainManual(agent, { connectionId: 'c1', sql: 'SELECT 1' })), 'database/permission-denied')
  assert.equal(await codeOf(service.explainManual(OWNER, { connectionId: 'c1', sql: '   ' })), 'database/invalid-request')
  assert.equal(await codeOf(service.explainManual(OWNER, { connectionId: 'c1', sql: 'SELECT 1', analyze: 'yes' as never })), 'database/invalid-request')
  assert.equal(await codeOf(service.explainManual(OWNER, { connectionId: 'nope', sql: 'SELECT 1' })), 'database/connection-not-found')
  assert.equal(adapter.connections.length, 0, 'shape refusals happen before a dial')
  assert.equal(await codeOf(service.explainManual(OWNER, { connectionId: 'c1', sql: 'SELECT 1; SELECT 2' })), 'database/invalid-request', 'one statement at a time')
  assert.equal(await codeOf(service.explainManual(OWNER, { connectionId: 'c1', sql: 'KILL 7' })), 'database/invalid-request', 'nothing a server explains')
  assert.equal(adapter.connections.length, 2, 'the statement verdicts need the connection\'s escape semantics; both refused connections are released')
  assert.equal(adapter.connections.every((connection) => connection.closed && connection.explainCalls.length === 0), true)
  const result = await service.explainManual(OWNER, { connectionId: 'c1', sql: 'SELECT * FROM t', analyze: true, database: 'app' })
  assert.equal(result.analyze, true)
  assert.equal(result.format, 'json')
  assert.equal(result.sql, 'SELECT * FROM t')
  assert.equal(result.summary?.nodes[0]?.operation, 'query_block')
  assert.equal(adapter.connections[2]!.explainCalls[0]!.sql, 'SELECT * FROM t')
  assert.equal(adapter.connections[2]!.explainCalls[0]!.analyze, true)
  assert.equal(adapter.connections[2]!.closed, true, 'released like a run')
  assert.equal(adapter.lastResolved?.database, 'app')
  // A write gets an estimated plan, never ANALYZE.
  await service.explainManual(OWNER, { connectionId: 'c1', sql: 'UPDATE t SET x = 1' })
  assert.equal(adapter.connections[3]!.explainCalls[0]!.analyze, false)
  const analyze = await errOf(service.explainManual(OWNER, { connectionId: 'c1', sql: 'UPDATE t SET x = 1', analyze: true }))
  assert.equal(analyze.code, 'database/policy-denied')
  assert.deepEqual((analyze.details as { reasons: { code: string; category: string }[] }).reasons, [{ code: 'analyze-write', category: 'update' }])
  const locked = await errOf(service.explainManual(OWNER, { connectionId: 'c1', sql: 'SELECT * FROM t FOR UPDATE', analyze: true }))
  assert.equal(locked.code, 'database/policy-denied', 'a locking read is not a plain read')
  // A read-only connection refuses to explain a write at all (the manual policy of a run).
  const readOnly = await makeHarness({ caps: { readOnly: true }, plans: [plan] })
  assert.equal(await codeOf(readOnly.service.explainManual(OWNER, { connectionId: 'c1', sql: 'UPDATE t SET x = 1' })), 'database/policy-denied')
  assert.equal(await codeOf(readOnly.service.explainManual(OWNER, { connectionId: 'c1', sql: 'SELECT 1' })), 'resolved')
  // ANALYZE needs the capability; a refused plan never reaches the planner.
  const old = await makeHarness({ caps: { explainAnalyze: false }, plans: [plan] })
  assert.equal(await codeOf(old.service.explainManual(OWNER, { connectionId: 'c1', sql: 'SELECT 1', analyze: true })), 'database/version-unsupported')
  assert.equal(old.adapter.connections[0]!.explainCalls.length, 0)
})
