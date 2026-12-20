/**
 * The Agent entry (design §6, §9, §10, D9, D15, D16, D19) over the fake adapter:
 *   - the target comes from the conversation binding, never from an argument;
 *   - prepare freezes a manifest: plain reads allow, writes name their switch or ask;
 *   - execute re-derives the manifest under the facts now and refuses on any difference;
 *   - the tools/pre-execute gate maps that to deny / ask / allow, and `never` sessions never ask;
 *   - the four tool definitions stay inside DSH's tool-schema subset and their values validate.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { assertSupportedJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_AI_POLICY, SessionBindings, callerFromAuthenticatedPeer, callerFromToolInvocation, clipCell, describeDenial,
  inspectRequest, summarizePlan,
} from '../../src/host/domain/index.ts'
import { AgentToolSet, NEVER_POLICY_TEXT, explainPresentationMeta, markdownTable, presentCall, renderInspect, runPresentationMeta, type ToolExecLike } from '../../src/host/agent-tools.ts'
import { FAKE_BROWSE, makeHarness, rows, runAll, status, TEST_RECORD } from '../helpers/fakes.ts'
import type { PlanOutcome } from '../../src/host/ports/index.ts'

const SESSION = {}
const AGENT = { id: 'sess-1', session: SESSION }
const OWNER = callerFromAuthenticatedPeer({ principal: { kind: 'owner' } })
const AGENT_CALLER = callerFromToolInvocation({ agent: { id: 'sess-1' } })
const exec = (name: string, args: unknown, callId = 'call-1', signal = new AbortController().signal): ToolExecLike => ({ name, arguments: args, callId, agent: AGENT, signal })
const allow = async () => ({ kind: 'allow' as const })

async function boundHarness(options: Parameters<typeof makeHarness>[0] = {}) {
  const harness = await makeHarness({ browse: FAKE_BROWSE, ...options })
  await harness.service.addSessionConnection(OWNER, 'sess-1', 'c1')
  const caller = harness.service.callerFromInvocation({ agent: AGENT })
  return { ...harness, caller }
}

test('an unbound conversation cannot use the tools: the error points at the @ mention', async () => {
  const { service } = await makeHarness()
  const caller = service.callerFromInvocation({ agent: AGENT })
  await assert.rejects(service.agent.prepare(caller, 'db_read', { sql: 'SELECT 1' }), (error: { code?: string; message?: string }) => {
    assert.equal(error.code, 'database/connection-not-bound')
    assert.match(error.message ?? '', /@/)
    return true
  })
})

test('binding (D15 / D21): the first connection is the primary, once; more connections are comparisons; the set is listed and persisted', async () => {
  const { service, bindingStore, store } = await makeHarness({ bindings: true })
  const binding = await service.addSessionConnection(OWNER, 'sess-1', 'c1')
  assert.equal(binding.connectionId, 'c1')
  assert.equal(binding.role, 'primary')
  assert.equal(bindingStore?.records.get('sess-1__c1')?.connectionId, 'c1')
  assert.ok(binding.boundAt > 0)
  // The same connection again only changes its database scope; another saved connection joins as a comparison.
  assert.equal((await service.addSessionConnection(OWNER, 'sess-1', 'c1')).role, 'primary')
  await store.put({ ...TEST_RECORD, id: 'c2', name: 'other' })
  const comparison = await service.addSessionConnection(OWNER, 'sess-1', 'c2')
  assert.equal(comparison.role, 'comparison')
  assert.deepEqual(service.sessionBindings().map(({ sessionId, connectionId, role }) => ({ sessionId, connectionId, role })), [
    { sessionId: 'sess-1', connectionId: 'c1', role: 'primary' }, { sessionId: 'sess-1', connectionId: 'c2', role: 'comparison' },
  ])
  // bindSession (the workbench pane) still names the primary once and refuses another connection (D15).
  await assert.rejects(service.bindSession(OWNER, 'sess-1', 'c2'), { code: 'database/invalid-request' })
  await assert.rejects(service.addSessionConnection(OWNER, 'sess-1', 'nope'), { code: 'database/connection-not-found' })
  await assert.rejects(service.addSessionConnection(OWNER, '', 'c1'), { code: 'database/invalid-request' })
  await assert.rejects(service.removeSessionConnection(OWNER, 'sess-1', 'c1'), { code: 'database/invalid-request' }, 'the primary cannot be removed')
  await service.removeSessionConnection(OWNER, 'sess-1', 'c2')
  assert.deepEqual(service.sessionBindings().map(({ connectionId }) => connectionId), ['c1'])
  assert.equal(bindingStore?.records.has('sess-1__c2'), false)
  assert.equal(await service.removeSessionConnection(AGENT_CALLER, 'sess-1', 'c2').then(() => 'ok', (error: { code?: string }) => error.code), 'database/permission-denied')
  // SessionBindings.restore replays stored rows: a legacy row (no role) is a primary; two primaries for one
  // session (legacy + rewritten) keep the newest and demote the other.
  const fresh = new SessionBindings()
  fresh.restore([
    { sessionId: 'a', connectionId: 'c1', boundAt: 1, database: null, role: 'primary' },
    { sessionId: 'a', connectionId: 'c2', boundAt: 2, database: 'app', role: 'primary' },
    { sessionId: 'b', connectionId: 'c1', boundAt: 3, database: null, role: 'comparison' },
  ])
  assert.equal(fresh.connectionOf('a'), 'c2', 'two primaries in the rows (legacy + rewritten): the newest keeps the seat')
  assert.deepEqual(fresh.bindingsOf('a').map(({ connectionId, role }) => ({ connectionId, role })), [{ connectionId: 'c2', role: 'primary' }, { connectionId: 'c1', role: 'comparison' }])
  // A legacy row (no role) rewritten later as the primary takes the seat back.
  fresh.restore([{ sessionId: 'a', connectionId: 'c1', boundAt: 5, database: null }])
  assert.equal(fresh.connectionOf('a'), 'c1')
  assert.deepEqual(fresh.bindingsOf('a').map(({ connectionId, role }) => ({ connectionId, role })), [{ connectionId: 'c1', role: 'primary' }, { connectionId: 'c2', role: 'comparison' }])
  assert.equal(fresh.bindingOf('b'), undefined, 'a comparison alone is no primary')
})

test('a conversation may be narrowed to one database of its connection, and runs execute in that database (M3 round 1)', async () => {
  const { service, bindingStore, adapter } = await makeHarness({ bindings: true, browse: FAKE_BROWSE })
  const owner = OWNER
  // An `@<connection>/<database>` mention: the database must be one the account sees.
  const binding = await service.addSessionConnection(owner, 'sess-1', 'c1', 'app')
  assert.equal(binding.connectionId, 'c1')
  assert.equal(binding.database, 'app')
  assert.equal(bindingStore?.records.get('sess-1__c1')?.database, 'app')
  await assert.rejects(service.addSessionConnection(owner, 'sess-2', 'c1', 'nope'), (error: { code?: string; details?: { databases?: string[] } }) => {
    assert.equal(error.code, 'database/object-not-found')
    assert.deepEqual(error.details?.databases, ['information_schema', 'mysql', 'app'])
    return true
  })
  // Unlike the connection (D15) the database may change at any time; null = the connection's configured default.
  assert.equal((await service.setSessionDatabase(owner, 'sess-1', null)).database, null)
  assert.equal((await service.setSessionDatabase(owner, 'sess-1', 'mysql', null)).database, 'mysql')
  assert.equal(bindingStore?.records.get('sess-1__c1')?.database, 'mysql')
  await assert.rejects(service.setSessionDatabase(owner, 'sess-9', 'app'), { code: 'database/connection-not-bound' })
  // A manual run connects with the requested database; absent = the record's default; blank is refused.
  await runAll(service, owner, { connectionId: 'c1', sql: 'SELECT 1', database: 'app' })
  assert.equal(adapter.lastResolved?.database, 'app')
  await runAll(service, owner, { connectionId: 'c1', sql: 'SELECT 1' })
  assert.equal(adapter.lastResolved?.database, 'test')
  await assert.rejects(runAll(service, owner, { connectionId: 'c1', sql: 'SELECT 1', database: '  ' }), { code: 'database/invalid-request' })
  // The tools run in the conversation's database and say so in the connection view.
  const caller = service.callerFromInvocation({ agent: AGENT })
  const prepared = await service.agent.prepare(caller, 'db_read', { sql: 'SELECT 1' })
  assert.equal(prepared.ok, true)
  if (!prepared.ok) return
  const result = await service.agent.execute(caller, prepared.run, { signal: new AbortController().signal })
  assert.equal(adapter.lastResolved?.database, 'mysql')
  assert.equal(result.connection.database, 'mysql')
})

test('owner-only bindSession refuses an Agent caller and a foreign principal', async () => {
  const { service } = await makeHarness()
  await assert.rejects(service.bindSession(callerFromToolInvocation({ agent: AGENT }), 'sess-9', 'c1'), { code: 'database/permission-denied' })
  assert.throws(() => callerFromAuthenticatedPeer({ principal: { kind: 'remote' } }), { code: 'database/permission-denied' })
  await service.bindSession(callerFromAuthenticatedPeer({ principal: { kind: 'owner' } }), 'sess-9', 'c1')
  assert.equal(service.sessionBindings().length, 1)
})

test('db_read: plain reads prepare as allow, run their exact slices on a dedicated connection, and come back bounded', async () => {
  const { service, adapter, caller } = await boundHarness({
    script: [rows([['id', 'INT'], ['name', 'VAR_STRING']], [[1, 'a'], [2, 'b']]), rows([['n', 'BIGINT']], [['7']])],
  })
  const prepared = await service.agent.prepare(caller, 'db_read', { sql: 'SELECT id, name FROM app.orders; SELECT COUNT(*) AS n FROM app.orders', maxRows: 1 })
  assert.equal(prepared.ok, true)
  if (!prepared.ok) return
  assert.equal(prepared.run.prepared?.decision.outcome, 'allow')
  assert.equal(prepared.run.maxRows, 1)
  const result = await service.agent.execute(caller, prepared.run, { signal: new AbortController().signal })
  assert.equal(result.decision, 'allow')
  assert.equal(result.state, 'completed')
  assert.deepEqual(result.statements.map((statement) => statement.status), ['done', 'done'])
  assert.deepEqual(result.results.map((resultSet) => resultSet.rows.length), [1, 1])
  assert.deepEqual(result.results.map((resultSet) => resultSet.truncated), [true, false])
  assert.equal(result.connection.name, 'test')
  // The prepare step read capabilities over a transient connection; the run itself opened its own.
  assert.equal(adapter.connections.length, 2)
  assert.deepEqual(adapter.connections[1]!.executed, ['SELECT id, name FROM app.orders', 'SELECT COUNT(*) AS n FROM app.orders'])
  assert.equal(adapter.connections[0]!.executed.length, 0)
  assert.ok(adapter.connections.every((connection) => connection.closed))
})

test('db_read refuses writes, locking reads and Host-owned or unknown arguments before anything reaches a driver', async () => {
  const { service, adapter, caller } = await boundHarness()
  const refuse = (tool: string, args: unknown, code: string) => assert.rejects(service.agent.prepare(caller, tool as 'db_read', args), { code })
  // Shape errors (Host-owned fields, unknown arguments, ranges, a legacy name) open no connection at all.
  await refuse('db_read', { sql: 'SELECT 1', connectionId: 'c2' }, 'database/invalid-request')
  await refuse('db_read', { sql: 'SELECT 1', params: [1] }, 'database/invalid-request')
  await refuse('db_read', { sql: 'SELECT 1', maxRows: 501 }, 'database/invalid-request')
  await refuse('db_read', { sql: 'SELECT 1', sessionId: 'x' }, 'database/invalid-request')
  await refuse('db_query', { sql: 'SELECT 1' }, 'database/invalid-request')
  assert.equal(adapter.connections.length, 0)
  // Classification needs the server's string-escape semantics: one transient read of the capabilities,
  // cached for every later call; nothing is executed on it.
  await refuse('db_read', { sql: 'DELETE FROM app.orders' }, 'database/write-not-allowed')
  await refuse('db_read', { sql: 'SELECT * FROM app.orders FOR UPDATE' }, 'database/write-not-allowed')
  assert.equal(adapter.connections.length, 1)
  assert.ok(adapter.connections.every((connection) => connection.executed.length === 0 && connection.closed))
})

test('db_execute under the default policy is denied and names the switch and the statement; db_execute refuses plain reads and raw transaction control', async () => {
  const { service, caller } = await boundHarness()
  const denied = await service.agent.prepare(caller, 'db_execute', { statements: ['UPDATE app.orders SET email = NULL WHERE id = 1', 'DELETE FROM app.orders WHERE id = 2'] })
  assert.equal(denied.ok, false)
  if (denied.ok) return
  assert.equal(denied.decision.outcome, 'deny')
  assert.match(denied.reason.en, /Not allowed on "test"/)
  assert.match(denied.reason.en, /allowUpdate, allowDelete/)
  assert.match(denied.reason.en, /statement 1, 2/)
  assert.match(denied.reason.zh, /allowUpdate, allowDelete/)
  await assert.rejects(service.agent.prepare(caller, 'db_execute', { script: 'SELECT 1' }), { code: 'database/invalid-request' })
  await assert.rejects(service.agent.prepare(caller, 'db_execute', { script: 'BEGIN; UPDATE app.orders SET id = id; COMMIT' }), { code: 'database/invalid-request' })
  await assert.rejects(service.agent.prepare(caller, 'db_execute', { statements: ['UPDATE app.orders SET id = id'], stopOnError: 'yes' }), { code: 'database/invalid-request' })
})

test('an allowed write asks with a one-line displayReason, and after the grant runs exactly the frozen slices as decision ask', async () => {
  const { service, policy, adapter, caller } = await boundHarness({ script: [status(3)] })
  await policy.update(callerFromAuthenticatedPeer({ principal: { kind: 'owner' } }), { allowUpdate: true })
  const prepared = await service.agent.prepare(caller, 'db_execute', { statements: ["UPDATE app.orders SET email = 'x' WHERE id = 1"] })
  assert.equal(prepared.ok, true)
  if (!prepared.ok) return
  assert.equal(prepared.run.prepared?.decision.outcome, 'ask')
  const reason = prepared.run.prepared!.displayReason
  assert.equal(reason.en.includes('\n'), false)
  assert.match(reason.en, /^test · 1 statement\(s\) · 1 write\(s\) \[update\] · first write: UPDATE app\.orders SET email = 'x' WHERE id = 1 · Needs confirmation: allowed writes still need confirmation$/)
  assert.match(reason.zh, /^test · 1 条语句 · 1 条写 \[update\] · 首条写：UPDATE app\.orders SET email = 'x' WHERE id = 1 · 需要确认：允许的写操作仍需确认$/)
  const result = await service.agent.execute(caller, prepared.run, { signal: new AbortController().signal })
  assert.equal(result.decision, 'ask')
  assert.equal(result.state, 'completed')
  assert.deepEqual(result.statements.map((statement) => [statement.categories, statement.affectedRows]), [[['update'], 3]])
  assert.deepEqual(adapter.connections.at(-1)!.executed, ["UPDATE app.orders SET email = 'x' WHERE id = 1"])
})

test('a locking read asks even with every write switch off, and a read-only connection refuses it', async () => {
  const { service, caller, policy } = await boundHarness()
  const locking = await service.agent.prepare(caller, 'db_execute', { statements: ['SELECT * FROM app.orders WHERE id = 1 FOR UPDATE'] })
  assert.equal(locking.ok, true)
  assert.equal(locking.ok && locking.run.prepared?.decision.outcome, 'ask')
  assert.match(locking.ok ? locking.run.prepared!.displayReason.en : '', /locks/)
  const readOnly = await makeHarness({ browse: FAKE_BROWSE, caps: { readOnly: true } })
  await readOnly.service.addSessionConnection(OWNER, 'sess-1', 'c1')
  const refused = await readOnly.service.agent.prepare(readOnly.service.callerFromInvocation({ agent: AGENT }), 'db_execute', { statements: ['SELECT * FROM app.orders WHERE id = 1 FOR UPDATE'] })
  assert.equal(refused.ok, false)
  assert.match(refused.ok ? '' : refused.reason.en, /read-only/)
})

test('execute re-derives the manifest: a policy change or another statement after the approval is approval-stale and executes nothing', async () => {
  const { service, policy, adapter, caller } = await boundHarness({ script: [status(3)] })
  const owner = callerFromAuthenticatedPeer({ principal: { kind: 'owner' } })
  await policy.update(owner, { allowUpdate: true })
  const prepared = await service.agent.prepare(caller, 'db_execute', { statements: ["UPDATE app.orders SET email = 'x' WHERE id = 1"] })
  assert.equal(prepared.ok, true)
  if (!prepared.ok) return
  // The user flips a confirmation rule while the approval card is up: revision moves, the manifest is stale.
  await policy.update(owner, { confirmNoWhere: false })
  await assert.rejects(service.agent.execute(caller, prepared.run, { signal: new AbortController().signal }), { code: 'database/approval-stale' })
  assert.equal(adapter.connections.filter((connection) => connection.executed.length > 0).length, 0)
  // A tampered manifest never matches its own digest either.
  await policy.update(owner, { confirmNoWhere: true })
  const again = await service.agent.prepare(caller, 'db_execute', { statements: ["UPDATE app.orders SET email = 'x' WHERE id = 1"] })
  if (!again.ok) return
  const tampered = { ...again.run, prepared: { ...again.run.prepared!, statements: again.run.prepared!.statements.map((statement) => ({ ...statement, rawSql: 'UPDATE app.orders SET email = NULL' })) } }
  await assert.rejects(service.agent.execute(caller, tampered, { signal: new AbortController().signal }), { code: 'database/approval-stale' })
  assert.equal(adapter.connections.filter((connection) => connection.executed.length > 0).length, 0)
})

test('the pre-execute gate: allow delegates, ask carries displayReason and remembers the run, deny names the switch, and a `never` session never asks', async () => {
  const { service, policy, adapter } = await boundHarness({
    script: [(_options, sql) => Promise.resolve(/^UPDATE/i.test(sql) ? status(1) : rows([['v', 'INT']], [[1]]))],
  })
  const owner = callerFromAuthenticatedPeer({ principal: { kind: 'owner' } })
  await policy.update(owner, { allowUpdate: true })
  let policyNow: string | undefined
  const tools = new AgentToolSet({ database: () => Promise.resolve(service), approval: () => ({ overrideOf: () => policyNow, config: { policy: 'ask' } }) })

  const readGate = await tools.preExecute(exec('db_read', { sql: 'SELECT 1' }), allow)
  assert.equal(readGate.kind, 'allow')
  assert.equal(tools.pendingCount(), 1)

  const writeGate = await tools.preExecute(exec('db_execute', { statements: ['UPDATE app.orders SET email = NULL WHERE id = 1'] }, 'call-2'), allow)
  assert.equal(writeGate.kind, 'ask')
  if (writeGate.kind === 'ask') {
    assert.match(writeGate.displayReason?.zh ?? '', /test · 1 条语句 · 1 条写/)
    assert.match(writeGate.reason ?? '', /first write: UPDATE app\.orders SET email = NULL WHERE id = 1/)
  }
  assert.equal(tools.pendingCount(), 2)

  const drop = await tools.preExecute(exec('db_execute', { statements: ['DROP TABLE app.orders'] }, 'call-3'), allow)
  assert.equal(drop.kind, 'deny')
  if (drop.kind === 'deny') {
    assert.equal(drop.info?.code, 'database/policy-denied')
    assert.match(drop.reason, /allowDrop/)
  }
  assert.equal(tools.pendingCount(), 2)

  policyNow = 'never'
  const never = await tools.preExecute(exec('db_execute', { statements: ['UPDATE app.orders SET email = NULL WHERE id = 1'] }, 'call-4'), allow)
  assert.equal(never.kind, 'deny')
  if (never.kind === 'deny') {
    assert.equal(never.info?.code, 'database/approval-policy-never')
    assert.equal(never.reason, NEVER_POLICY_TEXT)
  }
  // With the policy back on ask, the same call asks; a call without an agent identity is denied.
  policyNow = undefined
  const asks = await tools.preExecute(exec('db_execute', { statements: ['UPDATE app.orders SET email = NULL WHERE id = 1'] }, 'call-4'), allow)
  assert.equal(asks.kind, 'ask')
  const noAgent = await tools.preExecute({ ...exec('db_read', { sql: 'SELECT 1' }, 'call-6'), agent: undefined }, allow)
  assert.equal(noAgent.kind, 'deny')
  if (noAgent.kind === 'deny') assert.equal(noAgent.info?.code, 'database/permission-denied')
  const other = await tools.preExecute({ ...exec('bash', { command: 'ls' }) }, allow)
  assert.equal(other.kind, 'allow')

  // The body consumes the remembered manifest of its own call; a db_execute without one fails closed.
  const dbExecute = tools.definitions.find((definition) => definition.name === 'db_execute')!
  const dbRead = tools.definitions.find((definition) => definition.name === 'db_read')!
  const readValue = await dbRead.execute({ sql: 'SELECT 1' }, exec('db_read', { sql: 'SELECT 1' }) as never) as { state: string }
  assert.equal(readValue.state, 'completed')
  assert.equal(tools.pendingCount(), 2)
  const writeValue = await dbExecute.execute({}, exec('db_execute', { statements: ['UPDATE app.orders SET email = NULL WHERE id = 1'] }, 'call-4') as never) as { decision: string; statements: { affectedRows: number }[] }
  assert.equal(writeValue.decision, 'ask')
  assert.deepEqual(writeValue.statements.map((statement) => statement.affectedRows), [1])
  assert.equal(tools.pendingCount(), 1)
  // No remembered manifest (another dispatch path, or a retry): the body asks here — never runs unconfirmed.
  const asked: unknown[] = []
  const inline = new AgentToolSet({
    database: () => Promise.resolve(service),
    approval: () => ({ overrideOf: () => undefined, request: async (request) => { asked.push(request); return asked.length === 1 ? 'rejected' : 'allowed-once' } }),
  })
  await assert.rejects(inline.definitions.find((definition) => definition.name === 'db_execute')!.execute({}, exec('db_execute', { statements: ['UPDATE app.orders SET email = NULL WHERE id = 1'] }, 'call-9') as never), { code: 'database/approval-required' })
  assert.equal(adapter.connections.filter((connection) => connection.executed.some((sql) => /^UPDATE/i.test(sql))).length, 1)
  const granted = await inline.definitions.find((definition) => definition.name === 'db_execute')!.execute({}, exec('db_execute', { statements: ['UPDATE app.orders SET email = NULL WHERE id = 1'] }, 'call-10') as never) as { decision: string }
  assert.equal(granted.decision, 'ask')
  assert.equal((asked[0] as { displayReason: { zh: string } }).displayReason.zh.includes('\n'), false)
  assert.equal(asked.length, 2)
  // Without any approval service the inline ask fails closed too.
  const bare = new AgentToolSet({ database: () => Promise.resolve(service) })
  await assert.rejects(bare.definitions.find((definition) => definition.name === 'db_execute')!.execute({}, exec('db_execute', { statements: ['UPDATE app.orders SET email = NULL WHERE id = 1'] }, 'call-11') as never), { code: 'database/approval-required' })
  assert.equal(adapter.connections.filter((connection) => connection.executed.some((sql) => /^UPDATE/i.test(sql))).length, 2)
})

test('db_inspect: serverInfo carries the live policy, objects lists databases or tables, describe / ddl / sessions reuse the browse reads; arguments are closed', async () => {
  const { service, policy, adapter, caller } = await boundHarness()
  await policy.update(callerFromAuthenticatedPeer({ principal: { kind: 'owner' } }), { allowInsert: true })
  const prepare = async (args: unknown) => { const result = await service.agent.prepare(caller, 'db_inspect', args); assert.equal(result.ok, true); return result.ok ? result.run : (undefined as never) }
  const info = await service.agent.inspect(caller, await prepare({ action: 'serverInfo' }))
  assert.equal(info.connection.id, 'c1')
  assert.equal(info.server?.version, '8.4.13')
  assert.equal(info.policy?.allowInsert, true)
  const databases = await service.agent.inspect(caller, await prepare({ action: 'objects' }))
  assert.deepEqual(databases.databases?.map((database) => database.name), ['information_schema', 'mysql', 'app'])
  const tables = await service.agent.inspect(caller, await prepare({ action: 'objects', scope: { database: 'app' } }))
  assert.deepEqual(tables.tables?.map((table) => table.name), ['orders'])
  const described = await service.agent.inspect(caller, await prepare({ action: 'describe', ref: { database: 'app', table: 'orders' } }))
  assert.equal(described.description?.rowIdentity, 'primary-key')
  assert.equal(described.description?.columns.length, 3)
  const ddl = await service.agent.inspect(caller, await prepare({ action: 'ddl', ref: { database: 'app', table: 'orders' } }))
  assert.match(ddl.ddl ?? '', /CREATE TABLE `orders`/)
  const sessions = await service.agent.inspect(caller, await prepare({ action: 'sessions' }))
  assert.equal(sessions.sessions?.[0]?.id, 7)
  const routines = await service.agent.inspect(caller, await prepare({ action: 'routines', scope: { database: 'app' } }))
  assert.equal(routines.database, 'app')
  assert.deepEqual(routines.routines?.map((routine) => `${routine.kind}:${routine.name}`), ['procedure:total_orders', 'function:order_total'])
  assert.throws(() => inspectRequest({ action: 'routines' }), { code: 'database/invalid-request' })
  assert.throws(() => inspectRequest({ action: 'routines', scope: { database: '' } }), { code: 'database/invalid-request' })
  assert.throws(() => inspectRequest({ action: 'routines', ref: { database: 'a', table: 'b' } }), { code: 'database/invalid-request' })
  assert.equal(adapter.connections.filter((connection) => connection.executed.length > 0).length, 0)
  assert.throws(() => inspectRequest({ action: 'drop' }), { code: 'database/invalid-request' })
  assert.throws(() => inspectRequest({ action: 'describe' }), { code: 'database/invalid-request' })
  assert.throws(() => inspectRequest({ action: 'serverInfo', ref: { database: 'a', table: 'b' } }), { code: 'database/invalid-request' })
  assert.throws(() => inspectRequest({ action: 'objects', scope: { database: '' } }), { code: 'database/invalid-request' })
  assert.throws(() => inspectRequest({ action: 'sessions', scope: {} }), { code: 'database/invalid-request' })
  assert.throws(() => inspectRequest({ action: 'objects', scope: { database: 'a', extra: 1 } }), { code: 'database/invalid-request' })
  assert.throws(() => inspectRequest({ action: 'serverInfo', connectionId: 'c1' }), { code: 'database/invalid-request' })
})

test('D27: a labelled connection reaches the model (serverInfo line, connection view) and the tool card (presentation meta); an unlabelled one shows nothing', async () => {
  const { service, caller } = await boundHarness({ record: { ...TEST_RECORD, environment: 'prod', color: 'error' } })
  const prepare = async (args: unknown) => { const result = await service.agent.prepare(caller, 'db_inspect', args); assert.equal(result.ok, true); return result.ok ? result.run : (undefined as never) }
  const info = await service.agent.inspect(caller, await prepare({ action: 'serverInfo' }))
  assert.equal(info.connection.environment, 'prod')
  assert.equal(info.connection.color, 'error')
  const text = renderInspect(info).map((block) => (block.type === 'text' ? block.text : '')).join('\n')
  assert.match(text, /"test" \(mysql, 127\.0\.0\.1:3308\/test, environment: prod\)/, 'the connection line names the environment')
  assert.match(text, /Environment: prod\. Treat a production target with extra care/, 'and the serverInfo rendering says what to do about it')
  // The tool card's durable payload carries name + label + tint, never a coordinate.
  const { service: plainService, caller: plainCaller } = await boundHarness()
  const prepared = await plainService.agent.prepare(plainCaller, 'db_read', { sql: 'SELECT 1' })
  assert.equal(prepared.ok, true)
  if (prepared.ok) {
    const run = await plainService.agent.execute(plainCaller, prepared.run, { signal: new AbortController().signal })
    const meta = runPresentationMeta(run) as { connection?: unknown }
    assert.deepEqual(meta.connection, { name: 'test' }, 'unlabelled: the name only, no empty label key')
  }
  const { service: labelledService, caller: labelledCaller } = await boundHarness({ record: { ...TEST_RECORD, environment: 'prod', color: 'error' } })
  const labelled = await labelledService.agent.prepare(labelledCaller, 'db_read', { sql: 'SELECT 1' })
  assert.equal(labelled.ok, true)
  if (labelled.ok) {
    const run = await labelledService.agent.execute(labelledCaller, labelled.run, { signal: new AbortController().signal })
    const meta = runPresentationMeta(run) as { connection?: unknown }
    assert.deepEqual(meta.connection, { name: 'test', environment: 'prod', color: 'error' })
  }
})

test('db_explain: estimated plans go through the planner facet with a compact tree; analyze needs a plain read and a capable server', async () => {
  const plan: PlanOutcome = {
    format: 'json',
    plan: JSON.stringify({ query_block: { select_id: 1, cost_info: { query_cost: '0.75' }, table: { table_name: 'orders', access_type: 'ref', possible_keys: ['PRIMARY', 'ux_email'], key: 'ux_email', used_key_parts: ['email'], rows_examined_per_scan: 1, rows_produced_per_join: 1, filtered: '100.00', cost_info: { read_cost: '0.25', eval_cost: '0.10', prefix_cost: '0.35', data_read_per_join: '1K' }, used_columns: ['id', 'customer_id', 'email'] } } }),
    durationMs: 4,
  }
  const { service, adapter, caller } = await boundHarness({ plans: [plan] })
  const prepared = await service.agent.prepare(caller, 'db_explain', { sql: 'SELECT * FROM app.orders WHERE email = ?', analyze: false })
  assert.equal(prepared.ok, true)
  if (!prepared.ok) return
  const result = await service.agent.explain(caller, prepared.run, { signal: new AbortController().signal })
  assert.equal(result.format, 'json')
  assert.equal(result.summary?.tables[0]?.name, 'orders')
  assert.equal(result.summary?.tables[0]?.index, 'ux_email')
  assert.equal(result.summary?.nodes.map((node) => node.operation).join(' > '), 'query_block > ref')
  assert.equal(result.summary?.nodes[1]?.table, 'orders')
  assert.deepEqual(adapter.connections.at(-1)!.explainCalls, [{ sql: 'SELECT * FROM app.orders WHERE email = ?', analyze: false }])
  assert.equal(adapter.connections.at(-1)!.executed.length, 0)
  await assert.rejects(service.agent.prepare(caller, 'db_explain', { sql: 'DELETE FROM app.orders', analyze: true }), { code: 'database/write-not-allowed' })
  await assert.rejects(service.agent.prepare(caller, 'db_explain', { sql: 'EXPLAIN ANALYZE SELECT 1' }), { code: 'database/invalid-request' })
  await assert.rejects(service.agent.prepare(caller, 'db_explain', { sql: 'SELECT 1; SELECT 2' }), { code: 'database/invalid-request' })
  const old = await makeHarness({ browse: FAKE_BROWSE, caps: { version: '5.7.40', explainAnalyze: false }, plans: [] })
  await old.service.addSessionConnection(OWNER, 'sess-1', 'c1')
  const oldPrepared = await old.service.agent.prepare(old.service.callerFromInvocation({ agent: AGENT }), 'db_explain', { sql: 'SELECT 1', analyze: true })
  assert.equal(oldPrepared.ok, true)
  await assert.rejects(old.service.agent.explain(old.service.callerFromInvocation({ agent: AGENT }), oldPrepared.ok ? oldPrepared.run : (undefined as never), { signal: new AbortController().signal }), { code: 'database/version-unsupported' })
})

test('plan summaries: MySQL JSON blocks nest, PostgreSQL nodes carry tables and indexes, non-JSON yields nothing', () => {
  // OceanBase's FORMAT=JSON is a flat operator array (M3 round 8): one node per operator, NAME is the table.
  const oceanbase = summarizePlan('mysql', JSON.stringify([
    { ID: 0, OPERATOR: 'TABLE GET', NAME: 'orders', 'EST.ROWS': 1, 'EST.TIME(us)': 5 },
    { ID: 1, OPERATOR: 'TABLE SCAN', NAME: 'customers', 'EST.ROWS': 1200, 'EST.TIME(us)': 120 },
  ]))!
  assert.deepEqual(oceanbase.nodes, [
    { depth: 0, operation: 'TABLE GET', table: 'orders', rows: 1 }, { depth: 0, operation: 'TABLE SCAN', table: 'customers', rows: 1200 },
  ])
  assert.deepEqual(oceanbase.tables.map((table) => `${table.name}:${table.rows}`), ['orders:1', 'customers:1200'])
  const mysql = summarizePlan('mysql', JSON.stringify({
    query_block: {
      select_id: 1, cost_info: { query_cost: '2.75' },
      ordering_operation: { cost_info: { query_cost: '3.00' }, nested_loop: [
        { table: { table_name: 'customers', access_type: 'ALL', rows_examined_per_scan: 100, filtered: '10.00' } },
        { table: { table_name: 'orders', access_type: 'ref', key: 'fk_customer', rows_examined_per_scan: 12 } },
      ] },
    },
  }))!
  assert.deepEqual(mysql.nodes.map((node) => [node.depth, node.operation, node.table ?? '', node.index ?? '']), [
    [0, 'query_block', '', ''], [1, 'ordering_operation', '', ''], [2, 'ALL', 'customers', 'ALL'], [2, 'ref', 'orders', 'fk_customer'],
  ])
  assert.equal(mysql.nodes[1]?.cost, 3)
  assert.deepEqual(mysql.tables, [{ name: 'customers', rows: 100, index: 'ALL' }, { name: 'orders', rows: 12, index: 'fk_customer' }])
  const postgres = summarizePlan('postgres', JSON.stringify([{
    Plan: {
      'Node Type': 'Nested Loop', 'Total Cost': 12.3456, 'Plan Rows': 3, Plans: [
        { 'Node Type': 'Seq Scan', 'Relation Name': 'customers', 'Total Cost': 2.5, 'Plan Rows': 100, Filter: '(id = 1)' },
        { 'Node Type': 'Index Scan', 'Relation Name': 'orders', 'Index Name': 'orders_customer_idx', 'Total Cost': 0.5, 'Plan Rows': 4 },
      ],
    },
  }]))!
  assert.deepEqual(postgres.nodes.map((node) => [node.depth, node.operation, node.table ?? '', node.index ?? '', node.cost]), [
    [0, 'Nested Loop', '', '', 12.35], [1, 'Seq Scan', 'customers', '', 2.5], [1, 'Index Scan', 'orders', 'orders_customer_idx', 0.5],
  ])
  assert.deepEqual(postgres.tables, [{ name: 'customers', rows: 100 }, { name: 'orders', rows: 4, index: 'orders_customer_idx' }])
  assert.equal(summarizePlan('mysql', 'not json'), undefined)
  assert.equal(summarizePlan('mysql', '{}'), undefined)
})

test('cells handed to the model are clipped to maxCellBytes; the approval text never mentions secrets', () => {
  assert.equal(clipCell('short', 8), 'short')
  const clipped = clipCell('x'.repeat(100), 10) as string
  assert.ok(clipped.length <= 10 && clipped.endsWith('…'))
  assert.equal(clipCell(42, 4), 42)
  assert.equal(clipCell(null, 4), null)
  const denial = describeDenial('test', [], [{ code: 'connection-readonly', category: 'update' }])
  assert.match(denial.en, /read-only/)
})

test('the four tool definitions stay inside the tool-schema subset and their real values validate', async () => {
  const { service } = await boundHarness({ script: [rows([['v', 'INT']], [[1]]), status(1)] })
  const tools = new AgentToolSet({ database: () => Promise.resolve(service) })
  assert.deepEqual(tools.definitions.map((definition) => definition.name), ['db_inspect', 'db_read', 'db_explain', 'db_execute'])
  for (const definition of tools.definitions) {
    assertSupportedJsonSchema(definition.output.schema)
    assert.equal(definition.parameters.type, 'object')
    assert.equal(definition.parameters.additionalProperties, false)
    for (const key of (definition.parameters.required as string[] | undefined) ?? []) assert.ok((definition.parameters.properties as Record<string, unknown>)[key], `${definition.name}: ${key}`)
    assert.doesNotMatch(definition.description, /connectionId|sessionId|agentId|origin/)
  }
  const inspect = tools.definitions[0]!
  const infoValue = await inspect.execute({ action: 'serverInfo' }, exec('db_inspect', { action: 'serverInfo' }) as never)
  assert.deepEqual(validateJsonSchemaValue(inspect.output.schema, infoValue), [])
  const read = tools.definitions[1]!
  const readValue = await read.execute({ sql: 'SELECT 1' }, exec('db_read', { sql: 'SELECT 1' }) as never)
  assert.deepEqual(validateJsonSchemaValue(read.output.schema, readValue), [])
  assert.match((read.output.render({ sql: 'SELECT 1' }, readValue as never)[0] as { text: string }).text, /\| v \|/)
  // The durable presentation payload the client's tool card reads: bounded, plain JSON, no canonical value.
  const meta = read.output.presentationMeta!({ sql: 'SELECT 1' }, readValue as never) as { kind: string; statements: { sql: string; status: string }[]; results: { rows: unknown[][]; rowCount: number }[] }
  assert.equal(meta.kind, 'dsh-data-center/run')
  assert.deepEqual(validateJsonSchemaValue({ type: 'object' }, meta), [])
  assert.equal(meta.statements[0]?.sql, 'SELECT 1')
  assert.equal(meta.statements[0]?.status, 'done')
  assert.deepEqual(meta.results[0]?.rows, [[1]])
  const explainMeta = explainPresentationMeta({ connection: { id: 'c1', name: 't', engine: 'mysql', flavor: 'native', host: 'h', port: 1, user: 'u', database: '', readOnly: false, role: 'primary' }, sql: 'SELECT 1', analyze: false, format: 'text', plan: 'x'.repeat(25_000) })
  assert.deepEqual(validateJsonSchemaValue({ type: 'object' }, explainMeta), [])
  assert.ok((explainMeta as unknown as { plan: string }).plan.length < 20_100)
})

function cardOf(args: unknown): { title: string; text: string } {
  const view = presentCall(args)
  const content = view && 'content' in view ? view.content : undefined
  return { title: String(view?.title), text: (content ?? []).filter((block) => block.type === 'text').map((block) => (block as { text: string }).text).join('\n') }
}

test('tool cards list every statement of the call and markdown tables escape pipes', () => {
  const card = cardOf({ statements: ['UPDATE a SET x = 1', 'DELETE FROM b'] })
  assert.equal(card.title, 'db_execute: 2 statement(s)')
  assert.match(card.text, /1\. UPDATE a SET x = 1\n2\. DELETE FROM b/)
  assert.equal(cardOf({ action: 'describe', ref: { database: 'app', table: 'orders' } }).title, 'db_inspect: describe orders')
  assert.equal(cardOf({ sql: 'SELECT 1', analyze: true }).title, 'db_explain (ANALYZE): 1 statement(s)')
  assert.equal(cardOf({ sql: 'SELECT 1' }).title, 'db_read: 1 statement(s)')
  assert.equal(markdownTable(['a', 'b'], [['x|y', null]]), '| a | b |\n| --- | --- |\n| x\\|y | NULL |')
})


test('`target` (D21): a bound connection by name; a comparison connection is read-only by construction; an unbound name is refused before a dial', async () => {
  const { service, store, adapter } = await makeHarness({
    bindings: true, browse: FAKE_BROWSE, script: [rows([['n', 'INT']], [[1]]), status(1)],
    plans: [{ format: 'text', plan: 'plain text plan', durationMs: 1 }],
  })
  await store.put({ ...TEST_RECORD, id: 'c2', name: 'uat', host: '10.0.0.2' })
  await service.addSessionConnection(OWNER, 'sess-1', 'c1')
  const caller = service.callerFromInvocation({ agent: AGENT })
  const prepared = async (tool: 'db_read' | 'db_inspect' | 'db_explain' | 'db_execute', args: Record<string, unknown>) => {
    const outcome = await service.agent.prepare(caller, tool, args)
    assert.equal(outcome.ok, true)
    return outcome.ok ? outcome.run : (undefined as never)
  }

  // Absent target = the primary; a name the user never bound, or a malformed one, is refused before a dial.
  const primary = await prepared('db_read', { sql: 'SELECT 1' })
  assert.equal(primary.connectionId, 'c1')
  assert.equal(primary.role, 'primary')
  assert.equal(primary.target, undefined)
  await assert.rejects(service.agent.prepare(caller, 'db_read', { sql: 'SELECT 1', target: 'uat' }), (error: { code?: string; details?: { targets?: string[] } }) => {
    assert.equal(error.code, 'database/invalid-request')
    assert.deepEqual(error.details?.targets, ['test'])
    return true
  })
  await assert.rejects(service.agent.prepare(caller, 'db_read', { sql: 'SELECT 1', target: '' }), { code: 'database/invalid-request' })
  await assert.rejects(service.agent.prepare(caller, 'db_read', { sql: 'SELECT 1', target: 42 }), { code: 'database/invalid-request' })
  assert.ok(adapter.connections.every((connection) => connection.calls.length === 0), 'a refused target never dials')

  // The user mentions @uat/app: it joins as a comparison connection, resolved by name case-insensitively.
  const uat = await service.addSessionConnection(OWNER, 'sess-1', 'c2', 'app')
  assert.equal(uat.role, 'comparison')
  const run = await prepared('db_read', { sql: 'SELECT 1', target: 'UAT' })
  assert.equal(run.connectionId, 'c2')
  assert.equal(run.role, 'comparison')
  const result = await service.agent.execute(caller, run, { signal: new AbortController().signal })
  assert.equal(result.connection.name, 'uat')
  assert.equal(result.connection.database, 'app')
  assert.equal(result.connection.role, 'comparison')
  assert.equal(result.connection.readOnly, true, 'a comparison connection reports itself read-only')
  assert.equal(adapter.lastResolved?.readOnly, true, 'and its driver session is opened read-only')
  assert.equal(adapter.lastResolved?.database, 'app')
  assert.equal(service.sessionBindings().find((binding) => binding.connectionId === 'c1')?.role, 'primary', 'the primary is untouched')

  // Writes on a comparison connection are refused before anything is prepared; the primary write is still gated by the switches.
  await assert.rejects(service.agent.prepare(caller, 'db_execute', { statements: ['UPDATE app.orders SET email = NULL'], target: 'uat' }), { code: 'database/policy-denied' })
  assert.equal((await service.agent.prepare(caller, 'db_execute', { statements: ['UPDATE app.orders SET email = NULL'] })).ok, false)

  // db_inspect and db_explain take the same target; the connection view names the role.
  const inspected = await service.agent.inspect(caller, await prepared('db_inspect', { action: 'serverInfo', target: 'uat' }))
  assert.equal(inspected.connection.role, 'comparison')
  assert.equal(inspected.connection.name, 'uat')
  const explained = await service.agent.explain(caller, await prepared('db_explain', { sql: 'SELECT 1', target: 'uat' }), { signal: new AbortController().signal })
  assert.equal(explained.connection.role, 'comparison')
  assert.equal(adapter.lastResolved?.readOnly, true)

  // Dropping the comparison makes a run prepared against it stale; a run prepared for the primary stays valid.
  const stale = await prepared('db_read', { sql: 'SELECT 1', target: 'uat' })
  await service.removeSessionConnection(OWNER, 'sess-1', 'c2')
  await assert.rejects(service.agent.execute(caller, stale, { signal: new AbortController().signal }), { code: 'database/approval-stale' })
  assert.equal((await service.agent.execute(caller, primary, { signal: new AbortController().signal })).connection.role, 'primary')
  assert.equal(adapter.lastResolved?.readOnly, false, 'the primary connection opens as the record says')
  assert.equal(DEFAULT_AI_POLICY.revision, 1)
})
