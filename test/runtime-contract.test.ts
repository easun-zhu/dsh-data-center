/**
 * Runtime fault-injection contract (design §12.2): every scenario here was untested before and each
 * one guards a state-machine or ownership rule that a prior review found violated in practice.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTestKernel, type TestKernel } from './helpers/kernel.ts'
import { DEFAULT_RUNTIME_CONFIG } from '../packages/data-center/src/host/config.ts'
import { ROUTES, type ApiKey, type RouteSpec } from '../packages/data-center/src/shared/api.ts'
import { activeCredentialKey } from './helpers/credential-util.ts'

type Kernel = Awaited<ReturnType<typeof createTestKernel>>['kernel']

async function connection(env: TestKernel, name = 'db') {
  return env.kernel.connectionService.save({ name, driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
}

function queryConfig(patch: Partial<typeof DEFAULT_RUNTIME_CONFIG.query> = {}, connections: Partial<typeof DEFAULT_RUNTIME_CONFIG.connections> = {}) {
  return { ...DEFAULT_RUNTIME_CONFIG, query: { ...DEFAULT_RUNTIME_CONFIG.query, ...patch }, connections: { ...DEFAULT_RUNTIME_CONFIG.connections, ...connections } }
}

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms))

test('multi-statement run: only the last statement keeps a cursor; the handed-off session is closed by the source, not by the run', async () => {
  const env = await createTestKernel({ behavior: { rows: 10 } })
  try {
    const saved = await connection(env)
    const started = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT MANY; UPDATE t SET x = 1; SELECT MANY', maxRows: 20, fetchSize: 3 }, { kind: 'user', id: 'u' })
    const terminal = await env.kernel.supervisor.waitForTerminal(started.runId)
    assert.equal(terminal.state, 'completed')
    assert.equal(terminal.terminal?.leaseDisposition, 'held-for-result-feed')
    assert.deepEqual(terminal.statements.map((statement) => statement.status), ['completed', 'completed', 'completed'])
    assert.equal(terminal.statements[1]?.affectedRows, 1)
    assert.equal(terminal.resultIds.length, 2)
    const middle = env.kernel.resultStore.info(terminal.resultIds[0]!)
    assert.equal(middle.hasMore, false, 'an intermediate result never advertises a continuation')
    assert.equal(middle.sourceClosed, true)
    assert.ok(middle.truncated.includes('statement-limit'))
    const last = env.kernel.resultStore.info(terminal.resultIds[1]!)
    assert.equal(last.hasMore, true)
    assert.equal(last.sourceClosed, false)
    const session = env.driver.runtime.opened.at(-1)!
    assert.equal(session.closed, false, 'the generic finally must not close a session handed to the result source')
    const more = await env.kernel.query.fetchMore({ resultId: terminal.resultIds[1]!, count: 100 })
    assert.equal(more.result.hasMore, false)
    assert.equal(session.closed, true, 'exhausting the source releases the session')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    assert.equal(env.kernel.sources.activeCount(), 0)
  } finally { await env.close() }
})

test('quota: runs queue up to maxQueuedRuns, overflow is busy, and a queued run cancels without a session', async () => {
  const env = await createTestKernel({ behavior: { slowMs: 5_000 }, config: queryConfig({ maxActiveRuns: 1, maxQueuedRuns: 1, queueWaitTimeoutMs: 10_000 }) })
  try {
    const saved = await connection(env)
    const first = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT SLOW' }, { kind: 'user', id: 'u' })
    assert.equal(first.state, 'running')
    const queued = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT SLOW' }, { kind: 'user', id: 'u' })
    assert.equal(queued.state, 'queued')
    await assert.rejects(() => env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT SLOW' }, { kind: 'user', id: 'u' }), (error: { code?: string }) => error.code === 'database/busy')
    assert.equal(env.kernel.supervisor.queuedCount(), 1)
    assert.equal(env.kernel.supervisor.cancel(queued.runId, 'user').accepted, true)
    const queuedTerminal = await env.kernel.supervisor.waitForTerminal(queued.runId)
    assert.equal(queuedTerminal.state, 'cancelled')
    assert.equal(queuedTerminal.terminal?.leaseDisposition, 'released')
    assert.equal(env.driver.runtime.opened.filter((session) => session.executed.length > 0).length, 1, 'a queued run never opened a session')
    env.kernel.supervisor.cancel(first.runId, 'user')
    assert.equal((await env.kernel.supervisor.waitForTerminal(first.runId)).state, 'cancelled')
  } finally { await env.close() }
})

test('capacity: a waiter cancelled while queued is skipped and the next waiter gets the slot immediately', async () => {
  const env = await createTestKernel({ config: queryConfig({ maxOpenSessions: 1, maxSessionsPerConnection: 1, queueWaitTimeoutMs: 5_000 }) })
  try {
    const saved = await connection(env)
    const definition = await env.kernel.resolver.resolve({ connectionId: saved.id })
    const owner = { kind: 'user' as const, id: 'u' }
    const held = await env.kernel.sessionRuntime.acquire(definition, 'ephemeral-run', owner)
    const cancelB = new AbortController()
    const waitingB = env.kernel.sessionRuntime.acquire(definition, 'ephemeral-run', owner, cancelB.signal)
    const waitingC = env.kernel.sessionRuntime.acquire(definition, 'ephemeral-run', owner)
    await tick()
    cancelB.abort()
    await assert.rejects(waitingB, (error: { code?: string }) => error.code === 'database/cancelled')
    await env.kernel.sessionRuntime.release(held, 'released')
    const outcome = await Promise.race([waitingC.then(() => 'served' as const), tick(400).then(() => 'starved' as const)])
    assert.equal(outcome, 'served', 'a dead waiter must not consume the wake-up')
    const leaseC = await waitingC
    await env.kernel.sessionRuntime.release(leaseC, 'released')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('event journal: evicted sequences are reported as resync-required instead of silently awaited', async () => {
  const env = await createTestKernel({ behavior: { rows: 2 }, config: queryConfig({ eventLogEntries: 4 }) })
  try {
    const saved = await connection(env)
    const started = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT MANY; SELECT MANY; SELECT MANY; SELECT MANY; SELECT MANY; SELECT MANY', maxRows: 1, fetchSize: 1 }, { kind: 'user', id: 'u' })
    await env.kernel.supervisor.waitForTerminal(started.runId)
    const status = env.kernel.supervisor.status(started.runId, 0)
    assert.equal(status.resyncRequired, true)
    assert.ok(status.minSeq > 1, 'the oldest events were evicted')
    const replay = env.kernel.supervisor.status(started.runId, status.minSeq - 1)
    assert.equal(replay.resyncRequired, false)
    assert.ok(replay.events.some((event) => event.type === 'run/terminal'), 'the terminal event survives the ring')
    await assert.rejects(async () => { for await (const _event of env.kernel.query.watch(started.runId, 0, new AbortController().signal)) { /* drained */ } }, (error: { code?: string }) => error.code === 'database/events-resync-required')
  } finally { await env.close() }
})

test('shutdown during an unstoppable statement terminates within the grace + close budget and leaves no session', async () => {
  const env = await createTestKernel({ behavior: { ignoreCancel: true }, config: queryConfig({ cancelGraceMs: 50 }, { closeTimeoutMs: 100 }) })
  try {
    const saved = await connection(env)
    const started = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'HANG' }, { kind: 'user', id: 'u' })
    await tick()
    const t0 = Date.now()
    await env.kernel.shutdown()
    const elapsed = Date.now() - t0
    assert.ok(elapsed < 4_000, `shutdown must be bounded (took ${elapsed} ms)`)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    const run = env.kernel.supervisor.status(started.runId).run
    assert.ok(run.terminal !== undefined)
    assert.equal(run.terminal.leaseDisposition, 'destroyed')
  } finally { await env.close() }
})

test('a driver whose close() hangs cannot pin a run, a slot or the shutdown (zombie sessions are abandoned)', async () => {
  const env = await createTestKernel({ behavior: { closeHangs: true }, config: queryConfig({}, { closeTimeoutMs: 60 }) })
  try {
    const saved = await connection(env)
    const first = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT ONE' }, { kind: 'user', id: 'u' })
    const t0 = Date.now()
    const terminal = await env.kernel.supervisor.waitForTerminal(first.runId)
    assert.ok(Date.now() - t0 < 2_000, 'the run reaches a terminal state although close() never returns')
    assert.equal(terminal.state, 'completed')
    assert.equal(env.kernel.sessionRuntime.metrics().zombieSessions, env.driver.runtime.opened.length, 'every session whose close hung is accounted for as a zombie')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0, 'the slot is freed even though the handle is a zombie')
    const second = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT ONE' }, { kind: 'user', id: 'u' })
    assert.equal((await env.kernel.supervisor.waitForTerminal(second.runId)).state, 'completed', 'the supervisor is not saturated by zombies')
    const t1 = Date.now()
    await env.kernel.shutdown()
    assert.ok(Date.now() - t1 < 2_000, 'shutdown retries zombies once, then lets go')
  } finally { await env.close() }
})

test('a run that fails with a disconnect destroys its session and reports the driver kind', async () => {
  const env = await createTestKernel({ behavior: { failOnExecuteCall: 1, failWithCode: '08006' } })
  try {
    const saved = await connection(env)
    const before = env.kernel.sessionRuntime.metrics().counters.destroyed
    const started = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT ONE' }, { kind: 'user', id: 'u' })
    const terminal = await env.kernel.supervisor.waitForTerminal(started.runId)
    assert.equal(terminal.state, 'failed')
    assert.equal(terminal.terminal?.error?.kind, 'disconnect')
    assert.equal(terminal.terminal?.leaseDisposition, 'destroyed')
    assert.equal(env.kernel.sessionRuntime.metrics().counters.destroyed, before + 1)
    assert.equal(env.driver.runtime.opened.at(-1)?.closed, true)
  } finally { await env.close() }
})

test('a dial that never settles times out as database/timeout and leaves no reservation behind', async () => {
  const env = await createTestKernel({ behavior: { connectHangs: true }, config: queryConfig({}, { connectTimeoutMs: 1_000 }) })
  try {
    const saved = await connection(env)
    await assert.rejects(() => env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT ONE' }, { kind: 'user', id: 'u' }), (error: { code?: string }) => error.code === 'database/timeout')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    assert.equal(env.kernel.sessionRuntime.metrics().generations.length, 0, 'a generation without leases is retired')
  } finally { await env.close() }
})

test('transactions: one begin per owner, another namespace is another target, a cancelled waiter is skipped, idle rolls back', async () => {
  const env = await createTestKernel({ config: { ...DEFAULT_RUNTIME_CONFIG, transactions: { idleMs: 60 } } })
  try {
    const saved = await connection(env)
    const definition = await env.kernel.resolver.resolve({ connectionId: saved.id })
    const other = await env.kernel.resolver.resolve({ connectionId: saved.id, namespace: ['elsewhere'] })
    const owner = { kind: 'tab' as const, id: 'tab-1' }
    const [a, b] = await Promise.all([env.kernel.transactionsManager.begin(definition, owner), env.kernel.transactionsManager.begin(definition, owner)])
    assert.equal(a.id, b.id, 'concurrent begins on one owner open one transaction')
    await assert.rejects(() => env.kernel.transactionsManager.begin(other, owner), (error: { code?: string }) => error.code === 'database/tx-busy')

    const first = await env.kernel.transactionsManager.checkout(a.id)
    const cancelB = new AbortController()
    const waitingB = env.kernel.transactionsManager.checkout(a.id, cancelB.signal)
    const waitingC = env.kernel.transactionsManager.checkout(a.id)
    await tick()
    cancelB.abort()
    await assert.rejects(waitingB, (error: { code?: string }) => error.code === 'database/cancelled')
    assert.equal(env.kernel.transactionsManager.get(a.id)?.busy, true)
    await assert.rejects(() => env.kernel.transactionsManager.commit(a.id), (error: { code?: string }) => error.code === 'database/tx-busy')
    first.finish()
    const served = await Promise.race([waitingC.then(() => 'served' as const), tick(400).then(() => 'starved' as const)])
    assert.equal(served, 'served', 'ownership is handed to the next live waiter')
    ;(await waitingC).finish()
    const committed = await env.kernel.transactionsManager.commit(a.id)
    assert.equal(committed.state, 'disposed')

    const idle = await env.kernel.transactionsManager.begin(definition, { kind: 'tab', id: 'tab-2' })
    await env.kernel.transactionsManager.sweep(Date.now() + 1_000)
    assert.equal(env.kernel.transactionsManager.get(idle.id), undefined, 'an idle transaction is rolled back and disposed by the sweep')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('export tasks: cancellation removes the half-written file, maxRows stops the stream, and the task keeps its own quota', async () => {
  const artifactsDir = (env: TestKernel) => join(env.dir, 'storages', 'dsh_data_center_tasks', 'artifacts')
  const slow = await createTestKernel({ behavior: { ignoreCancel: true, slowMs: 25, rows: 100_000 } })
  try {
    const saved = await connection(slow)
    const started = await slow.kernel.tasks.startExport({ target: { connectionId: saved.id }, sql: 'SELECT MANY', format: 'csv' })
    await tick(60)
    assert.equal((await slow.kernel.tasks.cancel(started.id)).state, 'stopping')
    const done = await waitTask(slow.kernel, started.id)
    assert.equal(done.state, 'cancelled')
    assert.equal(done.artifacts.length, 0)
    assert.deepEqual(readdirSync(artifactsDir(slow)).filter((name) => name.endsWith('.tmp')), [], 'no half-written file survives a cancel')
    assert.equal(slow.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await slow.close() }

  const limited = await createTestKernel({ behavior: { rows: 5_000 } })
  try {
    const saved = await connection(limited)
    const started = await limited.kernel.tasks.startExport({ target: { connectionId: saved.id }, sql: 'SELECT MANY', format: 'jsonl', maxRows: 1_234 })
    const done = await waitTask(limited.kernel, started.id)
    assert.equal(done.state, 'succeeded')
    assert.equal(done.counters.rows, 1_234, 'the sink stops the stream at maxRows')
    assert.equal(limited.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await limited.close() }
})

async function waitTask(kernel: Kernel, taskId: string): Promise<Awaited<ReturnType<Kernel['tasks']['get']>>['task']> {
  for (let i = 0; i < 500; i += 1) {
    const view = kernel.tasks.get(taskId as never).task
    if (view.state === 'succeeded' || view.state === 'failed' || view.state === 'cancelled' || view.state === 'interrupted') return view
    await tick(10)
  }
  throw new Error('task did not finish')
}

test('audit: runs, tasks and credential changes reach the append-only log; every security-relevant RPC declares an audit action', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '审计库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, secrets: { password: 's3cret' } })
    const run = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT ONE' }, { kind: 'user', id: 'auditor' })
    await env.kernel.supervisor.waitForTerminal(run.runId)
    const task = await env.kernel.tasks.startExport({ target: { connectionId: saved.id }, sql: 'SELECT MANY', format: 'csv' })
    await waitTask(env.kernel, task.id)
    await env.credentials.modifyRecord(activeCredentialKey(env, saved.id, 'password'), async () => ({ kind: 'api-key', key: 'rotated' }))
    await env.kernel.audit.flush()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const auditPath = join(env.dir, 'storages', 'dsh_data_center_tasks', 'audit.jsonl')
    assert.equal(existsSync(auditPath), true, 'the audit log is a file, not a storage domain')
    const actions = readFileSync(auditPath, 'utf8').trim().split('\n').map((line) => (JSON.parse(line) as { action: string }).action)
    assert.ok(actions.includes('run.execute'), `run.execute missing in ${actions.join(',')}`)
    assert.ok(actions.includes('task.export'), `task.export missing in ${actions.join(',')}`)
    assert.ok(actions.includes('credential.record-changed'), `credential.record-changed missing in ${actions.join(',')}`)
    for (const raw of readFileSync(auditPath, 'utf8').trim().split('\n')) assert.equal(raw.includes('password'), false, 'no audit line carries a secret value')

    const audited = new Set<string>((ROUTES as readonly RouteSpec[]).filter((route) => route.audit !== undefined).map((route) => route.key))
    const mustAudit: readonly ApiKey[] = ['saveConnection', 'deleteConnection', 'testConnection', 'importConnections', 'exportConnections', 'inspectExternalDriver', 'loadExternalDriver', 'unloadExternalDriver', 'killServerSession', 'savepointTransaction', 'rollbackToSavepoint', 'commitTransaction', 'rollbackTransaction', 'explain', 'applyEdit', 'updateAiPolicy', 'updateRuntimeLimits', 'bindSession', 'removeSessionBinding', 'startExport', 'cancelTask', 'deleteArtifact', 'downloadArtifact']
    for (const key of mustAudit) {
      assert.equal(audited.has(key), true, `${key} must declare an audit action`)
    }
  } finally { await env.close() }
})

test('deleting a connection and unloading a driver both settle every live resource they own', async () => {
  const env = await createTestKernel({ behavior: { slowMs: 5_000 } })
  try {
    const doomed = await connection(env, '将删除')
    const pinned = await connection(env, '被驱动卸载')
    const slowRun = await env.kernel.query.startRun({ target: { connectionId: doomed.id }, sql: 'SELECT SLOW' }, { kind: 'user', id: 'u' })
    await env.kernel.connectionSessions.connect(pinned.id)
    const definition = await env.kernel.resolver.resolve({ connectionId: pinned.id })
    const tx = await env.kernel.transactionsManager.begin(definition, { kind: 'tab', id: 't' })
    const pinnedSession = env.driver.runtime.opened.find((session) => session.request.connectionId === pinned.id && session.request.access === 'read-write' && session.executed.length === 0)!

    await env.kernel.connectionService.delete(doomed.id)
    const terminal = await env.kernel.supervisor.waitForTerminal(slowRun.runId)
    assert.equal(terminal.state, 'failed')
    assert.equal(terminal.terminal?.error?.code, 'database/target-stale')

    await env.catalog.unregister('fake')
    assert.equal(env.kernel.connectionSessions.list().length, 0, 'the warm pin is fenced with its driver')
    assert.equal(env.kernel.transactionsManager.get(tx.id), undefined, 'the transaction is lost and disposed')
    assert.equal(pinnedSession.closed, true)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    assert.equal(env.kernel.sessionRuntime.metrics().generations.length, 0, 'every generation of the evicted driver is closed')
    const view = (await env.kernel.connectionService.list()).find((candidate) => candidate.id === pinned.id)
    assert.equal(view?.driverInstalled, false, 'the record survives; the UI learns the driver is gone')
  } finally { await env.close() }
})
