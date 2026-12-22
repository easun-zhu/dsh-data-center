import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_RUNTIME_CONFIG } from '../packages/data-center/src/host/config.ts'
import { createRuntimeEnvironment } from '../packages/data-center/src/host/runtime/environment.ts'
import { ResultStore } from '../packages/data-center/src/host/runtime/result-store.ts'
import { WorkScheduler } from '../packages/data-center/src/host/runtime/work-scheduler.ts'
import { createTestKernel } from './helpers/kernel.ts'

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

test('runtime environment injects clock and id source', () => {
  let id = 0
  const environment = createRuntimeEnvironment({
    clock: { now: () => 123 },
    ids: { next: (prefix) => `${prefix}_${++id}` },
  })
  try {
    const store = new ResultStore(() => DEFAULT_RUNTIME_CONFIG, environment)
    const result = store.create({
      runId: 'run' as never, owner: { kind: 'user', id: 'u' }, statementIndex: 0, columns: [],
      scope: { connectionId: 'c', connectionRevision: 1, driverId: 'd', productId: 'p', driverVersion: '1', namespace: [], access: 'read-write' },
      generationId: 'g', maxRows: 1, maxBytes: 100, ttlMs: 10, totalLimitBytes: 100,
    })
    assert.equal(result.resultId, 'res_1')
    assert.equal(result.createdAt, 123)
    assert.equal(result.expiresAt, 133)
  } finally { environment.dispose() }
})

test('multi-pool work reserves all capacity atomically and never holds a free pool while another is full', async () => {
  const environment = createRuntimeEnvironment()
  const scheduler = new WorkScheduler(environment.capacity, environment.scheduler)
  try {
    let releaseTask!: () => void
    const blockingTask = new Promise<void>((resolve) => { releaseTask = resolve })
    const blocker = scheduler.submit({
      id: 'task-blocker', queueGroup: 'blocker', queueMax: 0, waitTimeoutMs: 10_000,
      demands: [{ pool: 'tasks', limit: 1 }], start: () => blockingTask, discard: () => undefined,
    })
    assert.equal(blocker.state, 'running')
    let started = 0
    const handle = scheduler.submit({
      id: 'export', queueGroup: 'tasks', queueMax: 1, waitTimeoutMs: 10_000,
      demands: [{ pool: 'tasks', limit: 1 }, { pool: 'runs', limit: 1 }],
      start: () => { started += 1 }, discard: () => assert.fail('queued work must start after the blocking claim is released'),
    })
    assert.equal(handle.state, 'queued')
    assert.equal(environment.capacity.used('tasks'), 1)
    assert.equal(environment.capacity.used('runs'), 0, 'the scheduler must not leak a partial runs reservation')
    releaseTask()
    await tick()
    assert.equal(handle.state, 'finished')
    assert.equal(started, 1)
    assert.deepEqual(environment.capacity.snapshot(), {})
  } finally {
    scheduler.shutdown()
    environment.dispose()
  }
})

test('queueMax zero still permits immediate work and rejects only when no capacity is available', async () => {
  const environment = createRuntimeEnvironment()
  const scheduler = new WorkScheduler(environment.capacity, environment.scheduler)
  let release!: () => void
  const blocker = new Promise<void>((resolve) => { release = resolve })
  try {
    const first = scheduler.submit({
      id: 'first', queueGroup: 'runs', queueMax: 0, waitTimeoutMs: 10_000,
      demands: [{ pool: 'runs', limit: 1 }], start: () => blocker, discard: () => undefined,
    })
    assert.equal(first.state, 'running')
    assert.throws(() => scheduler.submit({
      id: 'second', queueGroup: 'runs', queueMax: 0, waitTimeoutMs: 10_000,
      demands: [{ pool: 'runs', limit: 1 }], start: () => undefined, discard: () => undefined,
    }), (error: { code?: string }) => error.code === 'database/busy')
    release()
    await tick()
    const third = scheduler.submit({
      id: 'third', queueGroup: 'runs', queueMax: 0, waitTimeoutMs: 10_000,
      demands: [{ pool: 'runs', limit: 1 }], start: () => undefined, discard: () => undefined,
    })
    assert.equal(third.state, 'running')
    await tick()
    assert.equal(third.state, 'finished')
  } finally {
    scheduler.shutdown()
    environment.dispose()
  }
})

test('scheduler round-robins queue groups instead of draining one group first', async () => {
  const environment = createRuntimeEnvironment()
  const scheduler = new WorkScheduler(environment.capacity, environment.scheduler)
  const started: string[] = []
  const releases = new Map<string, () => void>()
  const submit = (id: string, group: string) => scheduler.submit({
    id, queueGroup: group, queueMax: 10, waitTimeoutMs: 10_000,
    demands: [{ pool: 'runs', limit: 1 }],
    start: () => {
      started.push(id)
      return new Promise<void>((resolve) => { releases.set(id, resolve) })
    },
    discard: () => undefined,
  })
  try {
    submit('blocker', 'blocker')
    submit('interactive-1', 'interactive')
    submit('interactive-2', 'interactive')
    submit('background-1', 'background')
    releases.get('blocker')!()
    await tick()
    assert.deepEqual(started, ['blocker', 'interactive-1'])
    releases.get('interactive-1')!()
    await tick()
    assert.deepEqual(started, ['blocker', 'interactive-1', 'background-1'])
    releases.get('background-1')!()
    await tick()
    assert.deepEqual(started, ['blocker', 'interactive-1', 'background-1', 'interactive-2'])
    releases.get('interactive-2')!()
    await tick()
    assert.equal(scheduler.metrics().running, 0)
  } finally {
    scheduler.shutdown()
    environment.dispose()
  }
})

test('interactive runs and export tasks share one run-capacity pool', async () => {
  const env = await createTestKernel({
    behavior: { slowMs: 5_000 },
    config: {
      ...DEFAULT_RUNTIME_CONFIG,
      query: { ...DEFAULT_RUNTIME_CONFIG.query, maxActiveRuns: 1, maxQueuedRuns: 4, statementTimeoutMs: 10_000, runTimeoutMs: 20_000 },
      tasks: { ...DEFAULT_RUNTIME_CONFIG.tasks, maxConcurrent: 1, queueMax: 4 },
    },
  })
  try {
    const saved = await env.kernel.connectionService.save({ name: '共享调度', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const task = await env.kernel.tasks.startExport({ target: { connectionId: saved.id }, sql: 'SELECT SLOW', format: 'csv' }, { kind: 'user', id: 'u' })
    assert.equal(env.kernel.tasks.get(task.id, { kind: 'user', id: 'u' }).task.state, 'running')
    assert.equal(env.kernel.environment.capacity.used('runs'), 1)
    assert.equal(env.kernel.environment.capacity.used('tasks'), 1)

    const interactive = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT SLOW' }, { kind: 'user', id: 'u' })
    assert.equal(interactive.state, 'queued', 'the interactive run cannot bypass the export occupying the only run slot')
    assert.equal(env.kernel.supervisor.status(interactive.runId).run.state, 'queued')

    await env.kernel.tasks.cancel(task.id, { kind: 'user', id: 'u' })
    const deadline = Date.now() + 5_000
    while (env.kernel.supervisor.status(interactive.runId).run.state === 'queued' && Date.now() < deadline) await tick()
    assert.notEqual(env.kernel.supervisor.status(interactive.runId).run.state, 'queued')
    env.kernel.query.cancel(interactive.runId, { kind: 'user', id: 'u' })
    await env.kernel.supervisor.waitForTerminal(interactive.runId)
    await tick()
    assert.deepEqual(env.kernel.environment.capacity.snapshot(), {}, 'both work and physical-session capacity return to zero')
  } finally { await env.close() }
})
