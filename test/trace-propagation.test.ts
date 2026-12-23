/**
 * End-to-end structured traceId propagation: Remote gateway → application → runtime records →
 * outbox/invalidation journal → audit/history, plus log decoration and error details.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { DatabaseRemoteBase } from '../packages/data-center/src/host/remote/base.ts'
import { DomainError } from '../packages/data-center/src/host/errors.ts'
import { currentTraceId, isTraceId, runWithTraceId, traceAwareLogger } from '../packages/data-center/src/host/observability/trace.ts'
import type { AuditRecord } from '../packages/data-center/src/host/application/audit.ts'
import { createTestKernel } from './helpers/kernel.ts'

class TraceProbe extends DatabaseRemoteBase {
  deleteConnection(connectionId: string, expectedRevision: number): Promise<unknown> {
    return this.unaryRoute('deleteConnection', [connectionId, expectedRevision])
  }

  downloadArtifact(req: { readonly artifactId: string }, signal: AbortSignal): AsyncIterable<unknown> {
    return this.streamRoute('downloadArtifact', [req], signal)
  }
}

function createProbe(routes: Record<string, (...args: never[]) => unknown>) {
  const audit: AuditRecord[] = []
  const ctx = { invocation: { peer: { principal: { kind: 'owner' } } } } as unknown as Context
  const remoteRoutes = {
    ...routes, shutdown: async () => undefined,
    kernel: {
      environment: { clock: { now: () => 100 } },
      audit: { append: async (record: AuditRecord) => { audit.push(record) } },
    },
  }
  const service = Object.assign(Object.create(TraceProbe.prototype), { ctx, routes: Promise.resolve(remoteRoutes) }) as TraceProbe
  return { service: new Proxy(service, {}) as TraceProbe, audit }
}

const owner = { kind: 'user', id: 'tracer' } as const

test('trace ids are opaque structured tokens and log decoration only applies inside a trace scope', () => {
  const lines: string[] = []
  const logger = traceAwareLogger({
    info: (message) => { lines.push(message) },
    warn: (message) => { lines.push(message) },
  })
  runWithTraceId('tr_log_scope_0001', () => {
    logger.info?.('db.test: inside')
    logger.warn?.('db.test: warn inside')
  })
  logger.info?.('db.test: background')
  assert.deepEqual(lines, [
    'db.test: inside trace=tr_log_scope_0001',
    'db.test: warn inside trace=tr_log_scope_0001',
    'db.test: background',
  ])
  assert.equal(currentTraceId(), undefined, 'the trace scope does not leak out')
  assert.equal(isTraceId('tr_log_scope_0001'), true)
  assert.equal(isTraceId('short'), false)
  assert.equal(isTraceId('not a trace'), false)
  runWithTraceId('tr_outer_scope_0001', () => {
    assert.equal(currentTraceId(), 'tr_outer_scope_0001')
    runWithTraceId('tr_inner_scope_0001', () => { assert.equal(currentTraceId(), 'tr_inner_scope_0001') })
    assert.equal(currentTraceId(), 'tr_outer_scope_0001')
  })
})

test('each unary RPC gets a fresh trace that reaches its handler, its audit entry and its error details', async () => {
  const observed: (string | undefined)[] = []
  let failNext = false
  const { service, audit } = createProbe({
    deleteConnection: (async () => {
      observed.push(currentTraceId())
      if (failNext) throw new DomainError('database/revision-conflict', 'it conflicted', { entity: 'connection' })
      return undefined
    }) as never,
  })

  await service.deleteConnection('conn-1', 1)
  failNext = true
  const failure = await service.deleteConnection('conn-1', 2).then(() => undefined, (error: unknown) => error as { code?: string; details?: { traceId?: string; entity?: string } })
  failNext = false
  await service.deleteConnection('conn-1', 3)

  assert.equal(observed.length, 3)
  for (const id of observed) assert.equal(isTraceId(id), true)
  assert.equal(new Set(observed).size, 3, 'every invocation gets its own trace id')
  assert.equal(audit.length, 3)
  assert.deepEqual(audit.map((record) => record.traceId), observed)
  assert.deepEqual(audit.map((record) => record.outcome), ['ok', 'failed', 'ok'])
  assert.equal(failure?.code, 'database/revision-conflict')
  assert.equal(failure?.details?.traceId, observed[1], 'the error returned to the caller carries the same trace id as the audit entry')
  assert.equal(failure?.details?.entity, 'connection', 'existing structured details are preserved')
})

test('a stream RPC keeps one trace for every yielded item and for the failure it throws', async () => {
  const seen: (string | undefined)[] = []
  const artifact = {
    id: 'art_1', taskId: 'task_1', kind: 'export' as const, filename: 'a.csv', mime: 'text/csv', bytes: 3,
    createdAt: 1, expiresAt: 2, state: 'ready' as const,
  }
  const chunk = (offset: number, done: boolean) => ({ artifact, offset, nextOffset: offset + 1, done, base64: '' })
  const { service, audit } = createProbe({
    downloadArtifact: (async function* () {
      seen.push(currentTraceId())
      yield chunk(0, false)
      seen.push(currentTraceId())
      yield chunk(1, true)
      seen.push(currentTraceId())
      throw new DomainError('database/artifact-expired', 'artifact expired', { artifactId: 'art_1' })
    }) as never,
  })

  const received: unknown[] = []
  const controller = new AbortController()
  const failure = await (async () => {
    try {
      for await (const item of service.downloadArtifact({ artifactId: 'art_1' }, controller.signal)) received.push(item)
      return undefined
    } catch (error) { return error as { code?: string; details?: { traceId?: string } } }
  })()
  assert.equal(received.length, 2)
  assert.equal(failure?.code, 'database/artifact-expired')
  assert.equal(isTraceId(seen[0]), true)
  assert.deepEqual(seen, [seen[0], seen[0], seen[0]], 'the whole stream iteration runs under one trace')
  assert.equal(failure?.details?.traceId, seen[0])
  const record = audit.find((entry) => entry.action === 'artifact.download')
  assert.equal(record?.traceId, seen[0])
  assert.equal(record?.outcome, 'failed')
})

test('runtime records generated inside a trace scope carry it to snapshots, events, task, transaction, audit and history', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '追踪库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })

    // Run: trace scope → supervisor → snapshot + every event + terminal outbox journal + audit + history.
    const runTrace = 'tr_e2e_run_0001'
    const run = await runWithTraceId(runTrace, () => env.kernel.query.startRun(
      { target: { connectionId: saved.id }, sql: 'SELECT ONE' }, owner,
    ))
    const snapshot = await env.kernel.supervisor.waitForTerminal(run.runId)
    assert.equal(snapshot.traceId, runTrace)
    assert.equal(snapshot.terminal?.traceId, runTrace)
    const runView = env.kernel.query.status(run.runId, 0, owner)
    assert.ok(runView.events.length > 0)
    assert.equal(runView.events.every((event) => event.traceId === runTrace), true, 'every run event carries the run trace')
    await env.kernel.terminalProcessor.drain()
    const runInvalidation = env.kernel.terminalProcessor.status(0).events.find((event) => event.kind === 'run' && event.id === run.runId)
    assert.equal(runInvalidation?.traceId, runTrace, 'the control invalidation journal carries the run trace')
    const history = env.kernel.historyRepo.list().items.find((item) => item.traceId === runTrace)
    assert.notEqual(history, undefined, 'history records the run trace')
    assert.equal(history?.sql, 'SELECT ONE')

    // Transaction: trace scope → view + begin event; commit/rollback events keep the transaction trace.
    const txTrace = 'tr_e2e_tx_00001'
    const transaction = await runWithTraceId(txTrace, () => env.kernel.transactions.begin({ connectionId: saved.id }, owner))
    assert.equal(transaction.traceId, txTrace)
    const txEvents = env.kernel.transactionsManager.status(0).events.filter((event) => event.transactionId === transaction.id)
    assert.ok(txEvents.length > 0)
    assert.equal(txEvents.every((event) => event.traceId === txTrace), true)
    const rolledBack = await env.kernel.transactions.rollback(transaction.id, owner)
    assert.equal(rolledBack.traceId, txTrace)

    // Task: trace scope → task view + every event + terminal outbox journal + audit.
    const taskTrace = 'tr_e2e_task_001'
    const task = await runWithTraceId(taskTrace, () => env.kernel.tasks.startExport(
      { target: { connectionId: saved.id }, sql: 'SELECT MANY', format: 'csv' }, owner,
    ))
    assert.equal(task.traceId, taskTrace)
    const deadline = Date.now() + 5_000
    let done = env.kernel.tasks.get(task.id, owner).task
    while (!['succeeded', 'failed', 'cancelled', 'interrupted'].includes(done.state) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      done = env.kernel.tasks.get(task.id, owner).task
    }
    assert.equal(done.state, 'succeeded')
    assert.equal(done.traceId, taskTrace)
    const taskEvents = env.kernel.tasks.get(task.id, owner).events
    assert.ok(taskEvents.length > 0)
    assert.equal(taskEvents.every((event) => event.traceId === taskTrace), true, 'every task event carries the task trace')
    await env.kernel.terminalProcessor.drain()
    const taskInvalidation = env.kernel.terminalProcessor.status(0).events.find((event) => event.kind === 'task' && event.id === task.id)
    assert.equal(taskInvalidation?.traceId, taskTrace)

    await env.kernel.audit.flush()
    const audit = readFileSync(join(env.dir, 'storages', 'dsh_data_center_tasks', 'audit.jsonl'), 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line) as AuditRecord)
    assert.equal(audit.find((record) => record.action === 'run.execute')?.traceId, runTrace)
    assert.equal(audit.find((record) => record.action === 'task.export')?.traceId, taskTrace)
  } finally {
    await env.close()
  }
})
