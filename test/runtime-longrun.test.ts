/**
 * Long-run stability checks for the bounded runtime: repeated admission, cursor/result churn,
 * export tasks and artifact quota races must leave no growing bookkeeping behind. Every test
 * drives hundreds of cycles through the real managers and asserts the ledgers return to zero.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { taskId, type CellValue, type ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { DEFAULT_RUNTIME_CONFIG, type RuntimeConfig } from '../packages/data-center/src/host/config.ts'
import { createRuntimeEnvironment } from '../packages/data-center/src/host/runtime/environment.ts'
import { CapacityLedger } from '../packages/data-center/src/host/runtime/capacity-ledger.ts'
import { WorkScheduler } from '../packages/data-center/src/host/runtime/work-scheduler.ts'
import { ArtifactStore } from '../packages/data-center/src/host/runtime/artifact-store.ts'
import { ResultStore } from '../packages/data-center/src/host/runtime/result-store.ts'
import type { OwnerRef, ResultId, RunId, TargetScope } from '../packages/data-center/src/shared/types.ts'
import { createTestKernel } from './helpers/kernel.ts'
import { createVirtualEnvironment } from './helpers/virtual-time.ts'

const OWNER: OwnerRef = { kind: 'user', id: 'longrun' }

test('long-run: WorkScheduler forgets finished handles and prunes empty per-connection groups and timers', async () => {
  const harness = createVirtualEnvironment({ start: 5_000 })
  try {
    const ledger = new CapacityLedger()
    const scheduler = new WorkScheduler(ledger, harness.scheduler)
    // SessionRuntime queues every lease under `connection:<id>`; thousands of connections over a
    // host's lifetime must not leave one empty queue group per connection behind.
    for (let index = 0; index < 2_000; index += 1) {
      const handle = scheduler.submit({
        id: `lease-${index}`, queueGroup: `connection:conn-${index}`, queueMax: Number.MAX_SAFE_INTEGER, waitTimeoutMs: 10_000,
        demands: [{ pool: 'sessions', limit: 2_000 }], start: () => undefined, discard: () => assert.fail('immediate work must not be discarded'),
      })
      assert.equal(handle.state, 'running')
    }
    await harness.flush()
    assert.deepEqual(scheduler.metrics(), { running: 0, queued: 0, groupCount: 0, groups: {} })
    assert.equal(ledger.size, 0)
    assert.equal(harness.scheduler.pending, 0)
    const reused = scheduler.submit({
      id: 'lease-0', queueGroup: 'connection:conn-0', queueMax: 1, waitTimeoutMs: 10_000,
      demands: [{ pool: 'sessions', limit: 4 }], start: () => undefined, discard: () => undefined,
    })
    await harness.flush()
    assert.equal(reused.state, 'finished', 'a completed id may be submitted again')

    let release!: () => void
    const blockerDone = new Promise<void>((resolve) => { release = resolve })
    scheduler.submit({
      id: 'blocker', queueGroup: 'runs', queueMax: 0, waitTimeoutMs: 10_000,
      demands: [{ pool: 'runs', limit: 1 }], start: () => blockerDone, discard: () => assert.fail('running work is not discarded'),
    })
    const reasons = new Map<string, string>()
    for (let index = 0; index < 300; index += 1) {
      const handle = scheduler.submit({
        id: `queued-${index}`, queueGroup: `connection:conn-${index}`, queueMax: 1, waitTimeoutMs: 100,
        demands: [{ pool: 'runs', limit: 1 }], start: () => undefined,
        discard: (reason) => { reasons.set(`queued-${index}`, reason) },
      })
      assert.equal(handle.state, 'queued')
      if (index % 3 === 0) assert.equal(handle.cancel(), true)
    }
    assert.equal(scheduler.metrics().queued, 200)
    assert.equal(scheduler.metrics().groupCount, 200, 'cancelled groups vanish immediately')
    await harness.advance(100)
    assert.equal(scheduler.metrics().queued, 0)
    assert.equal(scheduler.metrics().groupCount, 0, 'timed-out groups vanish too')
    assert.equal(scheduler.metrics().running, 1, 'only the blocker still holds the slot')
    assert.equal(ledger.used('runs'), 1)
    const cancelled = [...reasons.values()].filter((reason) => reason === 'cancelled').length
    const timedOut = [...reasons.values()].filter((reason) => reason === 'timeout').length
    assert.deepEqual({ cancelled, timedOut }, { cancelled: 100, timedOut: 200 })
    release()
    await harness.flush()
    assert.deepEqual(scheduler.metrics(), { running: 0, queued: 0, groupCount: 0, groups: {} })
    assert.equal(ledger.size, 0)
    assert.equal(harness.scheduler.pending, 0)
  } finally {
    harness.environment.dispose()
  }
})

test('long-run: ArtifactStore keeps committed + reserved within quota across hundreds of racing writers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dc-artifacts-longrun-'))
  const clock = { now: 1_000 }
  const environment = createRuntimeEnvironment({ clock: { now: () => clock.now } })
  try {
    const runtime: RuntimeConfig = {
      ...DEFAULT_RUNTIME_CONFIG,
      tasks: { ...DEFAULT_RUNTIME_CONFIG.tasks, artifactMaxMb: 1, artifactTotalMb: 2, artifactTtlMs: 5_000 },
    }
    const store = new ArtifactStore(dir, () => runtime, environment)
    const limit = 2 * 1024 * 1024
    const live = new Map<string, number>()
    let committed = 0
    const check = (): void => {
      const stats = store.stats()
      assert.ok(stats.committedBytes + stats.reservedBytes <= limit, `${stats.committedBytes}+${stats.reservedBytes} > ${limit}`)
      assert.equal(stats.reservedBytes, 0)
      assert.equal(stats.committedBytes, committed)
      assert.equal(stats.count, live.size)
      const files = readdirSync(dir)
      assert.equal(files.filter((name) => name.endsWith('.tmp')).length, 0)
      assert.equal(files.filter((name) => name.endsWith('.artifact')).length, live.size)
    }
    for (let round = 0; round < 24; round += 1) {
      const writers = await Promise.all(Array.from({ length: 12 }, (_, index) => store.beginWrite({
        taskId: taskId(`task_${round}_${index}`), filename: `r${round}-${index}.bin`, mime: 'application/octet-stream',
      })))
      const outcomes = await Promise.all(writers.map(async (write, index) => {
        try {
          await write.write(new Uint8Array(300 * 1024).fill((round * 12 + index) % 251))
          const during = store.stats()
          assert.ok(during.committedBytes + during.reservedBytes <= limit, 'quota holds while writers interleave')
          if ((round * 12 + index) % 5 === 0) {
            await write.abort()
            return undefined
          }
          return await write.commit()
        } catch (error) {
          if ((error as { code?: string }).code !== 'database/artifact-quota') throw error
          await write.abort()
          return undefined
        }
      }))
      for (const artifact of outcomes) {
        if (artifact === undefined) continue
        live.set(artifact.id, artifact.bytes)
        committed += artifact.bytes
      }
      check()
      while (live.size > 4) {
        const oldest = live.keys().next().value as string
        const removed = await store.remove(oldest)
        assert.ok(removed !== undefined)
        committed -= removed.bytes
        live.delete(oldest)
      }
      if (round % 6 === 5) {
        clock.now += 6_000
        for (const artifact of await store.removeExpired()) {
          if (live.delete(artifact.id)) committed -= artifact.bytes
        }
        check()
      }
    }
    clock.now += 10_000
    for (const artifact of await store.removeExpired()) {
      if (live.delete(artifact.id)) committed -= artifact.bytes
    }
    check()
    assert.equal(store.stats().count, 0)
    assert.equal(store.stats().committedBytes, 0)
    assert.deepEqual(readdirSync(dir), [])
  } finally {
    environment.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('long-run: ResultStore never oversells its global byte budget across hundreds of creates, appends, deletes and sweeps', () => {
  const harness = createVirtualEnvironment({ start: 0 })
  try {
    const runtime: RuntimeConfig = { ...DEFAULT_RUNTIME_CONFIG, results: { ...DEFAULT_RUNTIME_CONFIG.results, ttlMs: 500, maxTotalMb: 1 } }
    const store = new ResultStore(() => runtime, harness.environment)
    const scope: TargetScope = {
      connectionId: 'c1', connectionRevision: 1, driverId: 'fake', productId: 'fake', driverVersion: '1', namespace: [], access: 'read-write',
    }
    const columns: ColumnMetadata[] = [{ name: 'v', ordinal: 1, nativeType: 'text', logicalType: 'text', nullable: true, editable: false, generated: false, identity: false }]
    const row = (): CellValue[] => [{ kind: 'text', value: 'x'.repeat(1_000) }]
    const limit = 1024 * 1024
    const create = (index: number) => store.create({
      runId: `run_${index}` as RunId, owner: OWNER, statementIndex: 0, columns, scope, generationId: 'g1',
      maxRows: 100, maxBytes: 64 * 1024, ttlMs: 500, totalLimitBytes: 1024 * 1024,
    })
    const consistent = (): void => {
      const bytes = store.list().reduce((sum, result) => sum + result.byteCount, 0)
      assert.equal(store.totalBytes, bytes)
      assert.ok(store.totalBytes <= limit, `totalBytes ${store.totalBytes} exceeds ${limit}`)
    }
    const ids: ResultId[] = []
    let truncated = 0
    // 140 results x 10 KiB each would be 1.4 MiB: the global cap must stop exactly at 1 MiB.
    for (let index = 0; index < 140; index += 1) {
      const info = create(index)
      ids.push(info.resultId)
      const outcome = store.append(info.resultId, Array.from({ length: 10 }, row))
      if (outcome.truncated.includes('total-bytes')) truncated += 1
      assert.ok(outcome.added >= 0 && outcome.added <= 10)
    }
    assert.ok(truncated > 0, 'the global budget must have rejected later appends')
    assert.ok(store.totalBytes > limit - 11_000 && store.totalBytes <= limit)
    consistent()

    // Delete 60 results and refill the freed space from new results at the same timestamp.
    for (let index = 0; index < 60; index += 1) assert.equal(store.delete(ids[index]!), true)
    consistent()
    for (let index = 200; index < 230; index += 1) {
      const info = create(index)
      ids.push(info.resultId)
      store.append(info.resultId, Array.from({ length: 10 }, row))
      consistent()
    }

    // Everything from t=0 expires together; the byte ledger returns to exactly zero.
    harness.clock.set(1_000)
    const expired = store.sweep(harness.clock.now())
    assert.ok(expired.length >= 100)
    assert.equal(store.size, 0)
    assert.equal(store.totalBytes, 0)
    assert.equal(store.activeSources, 0)

    // A second generation of results is explicitly deleted one by one: no negative/leaked bytes.
    const second = Array.from({ length: 50 }, (_, index) => create(500 + index).resultId)
    for (const id of second) assert.equal(store.append(id, [row(), row()]).added, 2)
    consistent()
    for (const id of second) assert.equal(store.delete(id), true)
    assert.equal(store.totalBytes, 0)
    assert.equal(store.size, 0)
  } finally {
    harness.environment.dispose()
  }
})

test('long-run: 200 runs over 20 connections return sessions, queue groups, dial epochs and results to zero', async () => {
  const env = await createTestKernel()
  try {
    const connections = []
    for (let index = 0; index < 20; index += 1) {
      connections.push(await env.kernel.connectionService.save({ name: `长跑-${index}`, driverId: 'fake', productId: 'fake', options: {}, readOnly: false }))
    }
    let completed = 0
    for (let round = 0; round < 10; round += 1) {
      await Promise.all(connections.map(async (connection) => {
        const started = await env.kernel.query.startRun({
          target: { connectionId: connection.id, expectedRevision: connection.revision }, sql: 'SELECT MANY', maxRows: 4, fetchSize: 2,
        }, OWNER)
        const terminal = await env.kernel.supervisor.waitForTerminal(started.runId)
        assert.equal(terminal.state, 'completed')
        completed += 1
        const resultId = terminal.resultIds[0]
        if (resultId === undefined) return
        if ((round + connection.revision) % 2 === 0) {
          // Drain the cursor to exhaustion: the last fetch closes the source and releases its lease.
          for (;;) {
            const page = await env.kernel.query.fetchMore({ resultId, count: 50 })
            if (!page.result.hasMore) break
          }
        } else {
          // Abandon the rest of the cursor instead: closing the source releases the lease the same way.
          await env.kernel.query.releaseResult({ resultId })
        }
      }))
      assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0, `round ${round}: no lease may survive its run`)
      assert.equal(env.kernel.workScheduler.metrics().groupCount, 0, `round ${round}: connection queue groups must be pruned`)
    }
    assert.equal(completed, 200)
    assert.equal(env.kernel.sources.activeCount(), 0)
    assert.equal(env.kernel.workScheduler.metrics().running, 0)
    assert.equal(env.kernel.workScheduler.metrics().queued, 0)
    assert.equal(env.kernel.transactionsManager.activeCount(), 0)
    assert.equal(env.driver.runtime.opened.every((session) => session.closed), true)
    assert.equal(env.kernel.resultStore.size, 100, 'drained results stay buffered until TTL; released ones are dropped immediately')

    const retention = Math.max(DEFAULT_RUNTIME_CONFIG.query.eventLogTtlMs, DEFAULT_RUNTIME_CONFIG.results.ttlMs)
    await env.kernel.sweep(Date.now() + retention + 60_000)
    assert.equal(env.kernel.resultStore.size, 0)
    assert.equal(env.kernel.resultStore.totalBytes, 0)
    assert.equal(env.kernel.workScheduler.metrics().groupCount, 0)
    assert.equal(env.kernel.supervisor.activeCount(), 0)
  } finally {
    await env.close()
  }
})

test('long-run: connection dial epochs and queue groups are reclaimed after many connect/disconnect cycles', async () => {
  const env = await createTestKernel()
  try {
    for (let index = 0; index < 80; index += 1) {
      const saved = await env.kernel.connectionService.save({ name: `短跑-${index}`, driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
      await env.kernel.connectionSessions.connect(saved.id, saved.revision)
      await env.kernel.disconnectConnection(saved.id)
      await env.kernel.connectionService.delete(saved.id, saved.revision)
    }
    assert.deepEqual(env.kernel.connectionSessions.metrics(), { pins: 0, connecting: 0, epochs: 0 })
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    assert.equal(env.kernel.workScheduler.metrics().groupCount, 0)
    assert.equal(env.driver.runtime.opened.every((session) => session.closed), true)
  } finally {
    await env.close()
  }
})

test('long-run: terminal export tasks and their persisted records are reclaimed after the retention window', async () => {
  const env = await createTestKernel({
    behavior: { rows: 3 },
    config: {
      ...DEFAULT_RUNTIME_CONFIG,
      query: { ...DEFAULT_RUNTIME_CONFIG.query, eventLogTtlMs: 1_000 },
      tasks: { ...DEFAULT_RUNTIME_CONFIG.tasks, artifactTtlMs: 1_000, artifactMaxMb: 1, artifactTotalMb: 4 },
    },
  })
  try {
    const saved = await env.kernel.connectionService.save({ name: '保留期', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const ids: string[] = []
    for (let index = 0; index < 12; index += 1) {
      const started = await env.kernel.tasks.startExport({ target: { connectionId: saved.id }, sql: 'SELECT MANY', format: 'csv' })
      ids.push(started.id)
      const deadline = Date.now() + 5_000
      for (;;) {
        const view = env.kernel.taskCenter.get(started.id as never).task
        if (view.state === 'succeeded') break
        if (Date.now() > deadline) throw new Error(`task ${started.id} did not finish (state=${view.state})`)
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    }
    assert.equal(env.kernel.tasks.list().tasks.length, 12)
    assert.equal(env.kernel.tasksRepo.list().length, 12)
    assert.equal(env.kernel.artifacts.stats().count, 12)

    // Inside both retention windows everything is still listed and persisted.
    const finishedAt = env.kernel.taskCenter.get(ids[0]! as never).task.finishedAt!
    await env.kernel.sweep(finishedAt + 500)
    assert.equal(env.kernel.tasks.list().tasks.length, 12)
    assert.equal(env.kernel.tasksRepo.list().length, 12)

    // Past both windows the artifacts expire, their task references are dropped, and the terminal
    // task entries plus their storage records are pruned (memory and durable table both bounded).
    await env.kernel.sweep(finishedAt + 5_000)
    assert.equal(env.kernel.artifacts.stats().count, 0)
    assert.equal(env.kernel.artifacts.stats().committedBytes, 0)
    assert.equal(env.kernel.tasks.list().tasks.length, 0)
    assert.equal(env.kernel.tasksRepo.list().length, 0)
    assert.throws(() => env.kernel.taskCenter.get(ids[0]! as never), (error: { code?: string }) => error.code === 'database/task-not-found')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally {
    await env.close()
  }
})
