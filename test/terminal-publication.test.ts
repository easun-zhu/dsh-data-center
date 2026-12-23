import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRuntimeEnvironment } from '../packages/data-center/src/host/runtime/environment.ts'
import {
  createControlOutbox, createControlUnitOfWork, createWorkspaceOutbox, createWorkspaceUnitOfWork, historyIdForRun,
} from '../packages/data-center/src/host/storage/repositories.ts'
import { openDataCenterDomains } from '../packages/data-center/src/host/storage/spec.ts'
import { TerminalProcessor, type TerminalHandlers } from '../packages/data-center/src/host/terminal-processor.ts'
import type { RunSnapshot, TargetScope, TaskView } from '../packages/data-center/src/shared/types.ts'
import { createTestKernel } from './helpers/kernel.ts'
import { MemoryStorageDomain } from './helpers/memory-storage.ts'

const CONTROL_STATE = { domain: 'dsh_data_center_control', key: 'state' } as const
const target: TargetScope = {
  connectionId: 'c1', connectionRevision: 1, driverId: 'fake', productId: 'fake', driverVersion: '1.0.0', namespace: [], access: 'read-write',
}

function snapshot(runId: string): RunSnapshot {
  const id = runId as RunSnapshot['runId']
  return {
    runId: id, state: 'completed', target, generationId: 'g1', traceId: 'tr_test_trace_0001', createdAt: 1, finishedAt: 2,
    resultIds: [], owner: { kind: 'user', id: 'u1' },
    statements: [{ index: 0, sql: 'SELECT 1', category: 'read', risk: 'read', status: 'completed', rowCount: 1 }],
    terminal: { seq: 2, runId: id, at: 2, traceId: 'tr_test_trace_0001', type: 'run/terminal', state: 'completed', leaseDisposition: 'released', resultIds: [], statements: [] },
  }
}

function taskView(id: string): TaskView {
  return {
    id: id as TaskView['id'], kind: 'export', title: 'Export', owner: { kind: 'user', id: 'u1' }, scope: target, generationId: 'g1', traceId: 'tr_test_trace_0001',
    createdAt: 1, finishedAt: 2, state: 'succeeded', progress: 1, message: 'Exported 1 row', counters: { rows: 1, bytes: 10 }, artifacts: [],
  }
}

async function recorder(): Promise<{ calls: string[]; handlers: TerminalHandlers }> {
  const calls: string[] = []
  const noop = async (): Promise<void> => undefined
  const handlers: TerminalHandlers = {
    connectionSaved: noop, connectionDeleted: noop, bindingChanged: noop, policyChanged: noop, catalogInvalidated: noop, workspaceChanged: noop,
    credentialChanged: async (subject) => { calls.push(`credential:${subject}`) },
    runTerminal: async (value) => { calls.push(`run:${value.runId}`) },
    taskTerminal: async (value) => { calls.push(`task:${value.id}`) },
  }
  return { calls, handlers }
}

async function drainTimers(ms = 0): Promise<void> { await new Promise((resolve) => setTimeout(resolve, ms)) }

test('mandatory terminal publications retry a transient outbox failure and resolve only once durable', async () => {
  const storage = new MemoryStorageDomain()
  const environment = createRuntimeEnvironment()
  const stores = await openDataCenterDomains(storage)
  const control = createControlUnitOfWork(stores)
  const outbox = createControlOutbox(control, () => environment.clock.now())
  const { calls, handlers } = await recorder()
  const processor = new TerminalProcessor({
    control: outbox, workspace: createWorkspaceOutbox(createWorkspaceUnitOfWork(stores), () => environment.clock.now()),
    handlers, environment, maxJournalEntries: 32,
    publicationPolicy: { initialDelayMs: 5, maxDelayMs: 10, shutdownBudgetMs: 500 },
  })
  await processor.start()
  try {
    let failures = 2
    storage.setWriteHook((domain, _table, key) => {
      if (domain === CONTROL_STATE.domain && key === CONTROL_STATE.key && failures > 0) {
        failures -= 1
        throw new Error('injected outbox outage')
      }
    })
    const run = snapshot('run_durable')
    const task = taskView('task_durable')
    await processor.publishRunTerminal(run)
    await processor.publishTaskTerminal(task)
    await processor.publishCredentialChanged('credential-key', false)
    assert.equal(failures, 0, 'the first two control-state writes failed and were retried')
    await processor.drain()
    assert.deepEqual(calls, ['run:run_durable', 'task:task_durable', 'credential:credential-key'])
    const kinds = processor.status(0).events.map((event) => `${event.kind}:${event.id}`)
    assert.deepEqual(kinds, ['run:run_durable', 'task:task_durable', 'credential:credential-key'])
    assert.equal(processor.metrics().pendingPublications, 0)
    assert.equal(outbox.size(), 0)
  } finally {
    await processor.shutdown()
    await stores.close()
    environment.dispose()
  }
})

test('an invalid terminal event is rejected immediately instead of being retried forever', async () => {
  const storage = new MemoryStorageDomain()
  const environment = createRuntimeEnvironment()
  const stores = await openDataCenterDomains(storage)
  const outbox = createControlOutbox(createControlUnitOfWork(stores), () => environment.clock.now())
  const { calls, handlers } = await recorder()
  const processor = new TerminalProcessor({
    control: outbox, workspace: createWorkspaceOutbox(createWorkspaceUnitOfWork(stores), () => environment.clock.now()),
    handlers, environment, maxJournalEntries: 32,
    publicationPolicy: { initialDelayMs: 5, maxDelayMs: 10, shutdownBudgetMs: 500 },
  })
  await processor.start()
  try {
    const invalid = { ...snapshot('run_bad_shape'), target: { connectionId: 'c1' } } as unknown as RunSnapshot
    await assert.rejects(() => processor.publishRunTerminal(invalid), (error: { name?: string }) => error.name === 'ZodError')
    assert.equal(processor.metrics().pendingPublications, 0)
    assert.equal(outbox.size(), 0)
    assert.deepEqual(calls, [])
  } finally {
    await processor.shutdown()
    await stores.close()
    environment.dispose()
  }
})

test('shutdown bounds a storage outage, rejects the unrecorded terminal and rejects later publications', async () => {
  const storage = new MemoryStorageDomain()
  const environment = createRuntimeEnvironment()
  const stores = await openDataCenterDomains(storage)
  const outbox = createControlOutbox(createControlUnitOfWork(stores), () => environment.clock.now())
  const { calls, handlers } = await recorder()
  const processor = new TerminalProcessor({
    control: outbox, workspace: createWorkspaceOutbox(createWorkspaceUnitOfWork(stores), () => environment.clock.now()),
    handlers, environment, maxJournalEntries: 32,
    publicationPolicy: { initialDelayMs: 5, maxDelayMs: 10, shutdownBudgetMs: 60 },
  })
  await processor.start()
  storage.setWriteHook((domain, _table, key) => {
    if (domain === CONTROL_STATE.domain && key === CONTROL_STATE.key) throw new Error('storage is permanently unavailable')
  })

  const publication = processor.publishRunTerminal(snapshot('run_lost'))
  const outcome = publication.then(() => undefined, (error: { code?: string }) => error.code)
  await drainTimers(15)
  assert.equal(processor.metrics().pendingPublications, 1, 'the publication is still being retried')
  const started = Date.now()
  await processor.shutdown()
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 40, `shutdown waited for the publication budget (${elapsed} ms)`)
  assert.ok(elapsed < 2_000, `shutdown stayed bounded (${elapsed} ms)`)
  assert.equal(await outcome, 'database/shutdown', 'callers learn the terminal was not recorded instead of a silent success')
  assert.deepEqual(calls, [], 'no side-effect handler runs for an unrecorded outbox event')
  await assert.rejects(
    () => processor.publishRunTerminal(snapshot('run_after_shutdown')),
    (error: { code?: string }) => error.code === 'database/shutdown',
  )
  await stores.close()
  environment.dispose()
})

test('waitForTerminal resolves only after the terminal outbox record is durable, and the run is still audited after retry', async () => {
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '终态持久化', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    let enteredResolve!: () => void
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve })
    let release!: (error: Error) => void
    let holdNext = true
    env.storage.setWriteHook((domain, _table, key) => {
      if (domain !== CONTROL_STATE.domain || key !== CONTROL_STATE.key || !holdNext) return
      holdNext = false
      enteredResolve()
      return new Promise<void>((_resolve, reject) => { release = reject })
    })

    const run = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT ONE' }, { kind: 'user', id: 'auditor' })
    const terminal = env.kernel.supervisor.waitForTerminal(run.runId)
    let settled = false
    void terminal.then(() => { settled = true }, () => { settled = true })
    await entered
    await drainTimers(5)
    assert.equal(env.kernel.supervisor.status(run.runId).run.state, 'completed', 'the runtime terminal exists while its outbox record is still being written')
    assert.equal(settled, false, 'waitForTerminal must not resolve before the outbox append is durable')

    env.storage.setWriteHook(undefined)
    release(new Error('transient outbox failure'))
    const snapshotValue = await terminal
    assert.equal(snapshotValue.state, 'completed')
    await env.kernel.terminalProcessor.drain()
    assert.equal(env.kernel.controlOutbox.size(), 0, 'the retried outbox record was appended and delivered')
    assert.ok(env.kernel.terminalProcessor.status(0).events.some((event) => event.kind === 'run' && event.id === run.runId))
    const historyId = historyIdForRun(run.runId, snapshotValue.finishedAt ?? Date.now())
    assert.ok(env.kernel.historyRepo.list().items.some((item) => item.id === historyId), 'history was recorded through the durable outbox')
    await env.kernel.audit.flush()
    const audit = readFileSync(join(env.dir, 'storages', 'dsh_data_center_tasks', 'audit.jsonl'), 'utf8')
    assert.ok(audit.includes('"run.execute"'), 'the run audit entry survived the transient outbox failure')
  } finally { await env.close() }
})

test('a failed handler whose failure state cannot be persisted still retries until the lane recovers', async () => {
  const storage = new MemoryStorageDomain()
  const environment = createRuntimeEnvironment()
  const stores = await openDataCenterDomains(storage)
  const control = createControlUnitOfWork(stores)
  const outbox = createControlOutbox(control, () => environment.clock.now())
  await outbox.append({ type: 'binding.changed', sessionId: 'retry-after-fail-write', revision: 1 })
  let calls = 0
  const noop = async (): Promise<void> => undefined
  const handlers: TerminalHandlers = {
    connectionSaved: noop, connectionDeleted: noop, credentialChanged: noop,
    bindingChanged: async () => { calls += 1; if (calls === 1) throw new Error('handler failed') },
    policyChanged: noop, catalogInvalidated: noop, workspaceChanged: noop, runTerminal: noop, taskTerminal: noop,
  }
  let failRetryMetadata = true
  storage.setWriteHook((domain, _table, key) => {
    if (domain === CONTROL_STATE.domain && key === CONTROL_STATE.key && failRetryMetadata) {
      failRetryMetadata = false
      throw new Error('failure metadata write also failed')
    }
  })
  const processor = new TerminalProcessor({
    control: outbox, workspace: createWorkspaceOutbox(createWorkspaceUnitOfWork(stores), () => environment.clock.now()),
    handlers, environment, maxJournalEntries: 32,
    publicationPolicy: { initialDelayMs: 5, maxDelayMs: 10, shutdownBudgetMs: 100 },
  })
  await processor.start()
  await drainTimers(40)
  try {
    assert.equal(calls, 2, 'the scheduled retry recovered even though lane.fail initially threw')
    assert.equal(outbox.size(), 0)
    assert.equal(processor.metrics().pendingControl, 0)
  } finally {
    await processor.shutdown()
    await stores.close()
    environment.dispose()
  }
})

test('a handler that ignores completion is bounded by its deadline and retried without pinning the lane', async () => {
  const storage = new MemoryStorageDomain()
  const environment = createRuntimeEnvironment()
  const stores = await openDataCenterDomains(storage)
  const outbox = createControlOutbox(createControlUnitOfWork(stores), () => environment.clock.now())
  await outbox.append({ type: 'binding.changed', sessionId: 'handler-timeout', revision: 1 })
  let calls = 0
  const noop = async (): Promise<void> => undefined
  const handlers: TerminalHandlers = {
    connectionSaved: noop, connectionDeleted: noop, credentialChanged: noop,
    bindingChanged: async () => {
      calls += 1
      if (calls === 1) return await new Promise<void>(() => undefined)
    },
    policyChanged: noop, catalogInvalidated: noop, workspaceChanged: noop, runTerminal: noop, taskTerminal: noop,
  }
  const processor = new TerminalProcessor({
    control: outbox, workspace: createWorkspaceOutbox(createWorkspaceUnitOfWork(stores), () => environment.clock.now()),
    handlers, environment, maxJournalEntries: 32, handlerTimeoutMs: 10,
    publicationPolicy: { initialDelayMs: 5, maxDelayMs: 10, shutdownBudgetMs: 100 },
  })
  await processor.start()
  await drainTimers(50)
  try {
    assert.equal(calls, 2)
    assert.equal(outbox.size(), 0)
    assert.equal(processor.metrics().failedAttempts, 1)
  } finally {
    await processor.shutdown()
    await stores.close()
    environment.dispose()
  }
})
