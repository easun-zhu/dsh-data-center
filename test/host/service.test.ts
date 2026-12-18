/**
 * DatabaseService: the owner gate (D8), the single road to a driver, manual policy, bounded results and
 * expiry, cancellation through the registry, and the live policy.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError, type RunEvent } from '../../src/shared/index.ts'
import { callerFromAuthenticatedPeer, callerFromToolInvocation, DatabaseService } from '../../src/host/domain/index.ts'
import { makeHarness, rows, status, collect, hang, runAll } from '../helpers/fakes.ts'

const OWNER = callerFromAuthenticatedPeer({ principal: { kind: 'owner' } })

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try { await promise; return 'resolved' } catch (error) { return (error as DomainError).code ?? String(error) }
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
