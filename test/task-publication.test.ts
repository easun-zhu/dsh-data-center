import test from 'node:test'
import assert from 'node:assert/strict'
import { TaskCenter } from '../packages/data-center/src/host/runtime/task-center.ts'
import type { TaskView } from '../packages/data-center/src/shared/types.ts'
import { createTestKernel } from './helpers/kernel.ts'

const config = {
  tasks: { maxConcurrent: 1, queueMax: 1, queueWaitTimeoutMs: 1_000, logBytes: 10_000, artifactTtlMs: 10_000 },
  query: { maxActiveRuns: 1, eventLogTtlMs: 10_000, cancelGraceMs: 10, statementTimeoutMs: 1_000, eventLogEntries: 10 },
  exports: { csvFormulaGuard: true, csvNullText: '' },
}

function environment() {
  let sequence = 0
  return {
    clock: { now: () => ++sequence },
    ids: { next: (prefix: string) => `${prefix}${++sequence}` },
    scheduler: {
      setTimeout: () => ({ clear() {} }),
      race: async (promise: Promise<unknown>) => ({ ok: true as const, value: await promise }),
    },
    logger: {},
  }
}

function exportPlan() {
  return {
    definition: { scope: {}, runtime: { dialect: {} } },
    owner: { kind: 'user' as const, id: 'u' },
    sql: 'select 1', format: 'csv' as const, filename: 'x.csv', title: 'x',
  }
}

test('a failed initial task write leaves no ghost task or counter in memory', async () => {
  const center = new TaskCenter(
    { list: () => [], put: async () => { throw new Error('tasks domain down') } } as never,
    { generationId: () => 'g1' } as never, () => config as never, environment() as never,
    { canSubmit: () => true, submit() { throw new Error('must not submit') } } as never, {} as never,
    { publishTaskTerminal: async () => undefined } as never,
  )
  await assert.rejects(() => center.startExport(exportPlan() as never), /tasks domain down/)
  assert.deepEqual(center.list().tasks, [])
  assert.equal(center.counters().created, 0)
})

test('task success publishes its terminal outbox first; the terminal handler can safely retry persistence', async () => {
  const stored = new Map<string, TaskView>()
  let puts = 0
  let failNextTerminalWrite = false
  const repo = {
    list: () => [...stored.values()],
    put: async (record: TaskView & { schemaVersion: number }) => {
      puts += 1
      if (failNextTerminalWrite) {
        failNextTerminalWrite = false
        throw new Error('terminal write down')
      }
      stored.set(record.id, record)
    },
  }
  let plan: { sink: { write: (rows: unknown, columns: unknown) => Promise<boolean> } } | undefined
  const supervisor = {
    generationId: () => 'g1',
    startAdmittedRun: (candidate: typeof plan) => { plan = candidate; return { runId: 'r1', state: 'running' } },
    waitForTerminal: async () => {
      await plan!.sink.write([[{ kind: 'text', value: 'v' }]], [{ name: 'c' }])
      return { state: 'completed', terminal: {} }
    },
  }
  let wrote = 0
  const output = {
    get bytes() { return wrote },
    async write(value: string) { wrote += value.length },
    async commit() {
      return {
        id: 'a', taskId: 't', kind: 'export', filename: 'x.csv', mime: 'text/csv', bytes: wrote,
        createdAt: 1, expiresAt: 99, state: 'ready',
      }
    },
    async abort() {},
  }
  const published: TaskView[] = []
  let workDone: Promise<void> | undefined
  const center = new TaskCenter(
    repo as never, supervisor as never, () => config as never, environment() as never,
    { canSubmit: () => true, queued: () => 0, submit: (request: { id: string; start: () => void | Promise<void> }) => { workDone = Promise.resolve(request.start()); return { id: request.id, state: 'running', cancel: () => false } } } as never,
    { beginWrite: async () => output } as never,
    { publishTaskTerminal: async (task: TaskView) => { published.push(task) } } as never,
  ) as TaskCenter
  const created = await center.startExport(exportPlan() as never)
  await workDone
  const terminal = published[0]
  assert.equal(terminal?.state, 'succeeded')
  assert.equal(terminal?.artifacts[0]?.bytes, wrote)
  const putsBeforeHandler = puts

  failNextTerminalWrite = true
  await assert.rejects(() => center.applyTerminal(terminal!), /terminal write down/)
  await center.applyTerminal(terminal!)
  assert.equal(puts, putsBeforeHandler + 2)
  const durable = stored.get(created.id)
  assert.equal(durable?.state, 'succeeded')
  assert.deepEqual(durable?.artifacts, terminal?.artifacts)
  assert.equal(durable?.finishedAt, terminal?.finishedAt)
})

test('the durable outbox retries a failed task-domain terminal write and completes audit after recovery', async () => {
  const env = await createTestKernel()
  try {
    const originalPut = env.kernel.tasksRepo.put.bind(env.kernel.tasksRepo)
    let terminalWrites = 0
    env.kernel.tasksRepo.put = async (record) => {
      if (record.state === 'succeeded') {
        terminalWrites += 1
        if (terminalWrites === 1) throw new Error('tasks domain temporarily unavailable')
      }
      await originalPut(record)
    }
    const task = {
      id: 'task_outbox_retry', kind: 'export', title: 'retry', owner: { kind: 'user', id: 'owner' },
      scope: {
        connectionId: 'c1', connectionRevision: 1, driverId: 'fake', productId: 'fake',
        driverVersion: '1.0.0', namespace: [], access: 'read-only',
      },
      generationId: 'g_test', traceId: 'tr_00000000-0000-0000-0000-000000000001',
      state: 'succeeded', progress: 1, message: 'done', counters: {}, artifacts: [],
      createdAt: 1, startedAt: 2, finishedAt: 3,
    } as unknown as TaskView
    await env.kernel.terminalProcessor.publishTaskTerminal(task)
    const deadline = Date.now() + 2_000
    while (Date.now() < deadline && (env.kernel.tasksRepo.get(task.id)?.state !== 'succeeded' || env.kernel.controlOutbox.size() !== 0)) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.equal(terminalWrites, 2)
    assert.equal(env.kernel.tasksRepo.get(task.id)?.state, 'succeeded')
    assert.equal(env.kernel.controlOutbox.size(), 0)
  } finally { await env.close() }
})
