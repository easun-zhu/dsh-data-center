/**
 * ArtifactStore contract: the artifact directory is independent of task execution. These tests
 * cover the failure modes a task-level test cannot reach deterministically: two writers racing for
 * the last quota bytes, a crash leaving temp files behind, deletion while a download still holds
 * the file, and TTL expiry discovered on access vs. by sweep.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { artifactId, taskId } from '@dsh-data-center/driver-sdk/wire'
import type { TaskArtifact } from '../packages/data-center/src/shared/types.ts'
import { ArtifactStore } from '../packages/data-center/src/host/runtime/artifact-store.ts'
import { DEFAULT_RUNTIME_CONFIG, type RuntimeConfig } from '../packages/data-center/src/host/config.ts'
import { createRuntimeEnvironment } from '../packages/data-center/src/host/runtime/environment.ts'

function config(overrides: Partial<RuntimeConfig['tasks']> = {}): RuntimeConfig {
  return { ...DEFAULT_RUNTIME_CONFIG, tasks: { ...DEFAULT_RUNTIME_CONFIG.tasks, artifactMaxMb: 16, artifactTotalMb: 32, artifactTtlMs: 60_000, ...overrides } }
}

function storeAt(dir: string, runtime: RuntimeConfig, clock: { now: number }): ArtifactStore {
  const environment = createRuntimeEnvironment({ clock: { now: () => clock.now } })
  return new ArtifactStore(dir, () => runtime, environment)
}

function artifact(id: string, task: string, bytes: number, expiresAt: number): TaskArtifact {
  return { id: artifactId(id), taskId: taskId(task), kind: 'export', filename: `${id}.csv`, mime: 'text/csv', bytes, createdAt: 1, expiresAt, state: 'ready' }
}

async function drain(iterable: AsyncIterable<{ base64: string; offset: number; nextOffset: number; done: boolean }>): Promise<string> {
  const parts: string[] = []
  for await (const chunk of iterable) parts.push(chunk.base64)
  return parts.join('')
}

test('ArtifactStore: concurrent writers reserve quota atomically and never oversell', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dc-artifacts-'))
  try {
    const runtime = config({ artifactMaxMb: 1, artifactTotalMb: 1 })
    const clock = { now: 1_000 }
    const store = storeAt(dir, runtime, clock)
    const a = await store.beginWrite({ taskId: taskId('task-a'), filename: 'a.csv', mime: 'text/csv' })
    const b = await store.beginWrite({ taskId: taskId('task-b'), filename: 'b.csv', mime: 'text/csv' })
    await a.write(new Uint8Array(700 * 1024).fill(65))
    assert.equal(store.stats().reservedBytes, 700 * 1024)
    // 700 KiB + 400 KiB would exceed the 1024 KiB total: b is refused before touching the shared headroom.
    await assert.rejects(() => b.write(new Uint8Array(400 * 1024).fill(66)), (error: { code?: string }) => error.code === 'database/artifact-quota')
    assert.equal(store.stats().reservedBytes, 700 * 1024, 'a refused write reserves nothing')
    await b.write(new Uint8Array(324 * 1024).fill(66))
    assert.equal(store.stats().committedBytes + store.stats().reservedBytes, 1024 * 1024)

    const artifactA = await a.commit()
    assert.equal(artifactA.bytes, 700 * 1024)
    const c = await store.beginWrite({ taskId: taskId('task-c'), filename: 'c.csv', mime: 'text/csv' })
    await assert.rejects(() => c.write(new Uint8Array(1)), (error: { code?: string }) => error.code === 'database/artifact-quota')
    await c.abort()

    const artifactB = await b.commit()
    assert.equal(artifactB.bytes, 324 * 1024)
    assert.deepEqual({ committed: store.stats().committedBytes, reserved: store.stats().reservedBytes, count: store.stats().count }, { committed: 1024 * 1024, reserved: 0, count: 2 })
    await store.remove(artifactA.id)
    assert.equal(store.stats().committedBytes, 324 * 1024)
    await store.remove(artifactB.id)
    assert.equal(store.stats().committedBytes, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('ArtifactStore: abort releases the reservation and removes the temp file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dc-artifacts-'))
  try {
    const store = storeAt(dir, config({ artifactTotalMb: 1 }), { now: 1_000 })
    const write = await store.beginWrite({ taskId: taskId('task-a'), filename: 'a.csv', mime: 'text/csv' })
    await write.write('some partial output')
    assert.equal(store.stats().reservedBytes, 19)
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.tmp')).length, 1)
    await write.abort()
    await write.abort()
    assert.equal(store.stats().reservedBytes, 0)
    assert.equal(store.stats().committedBytes, 0)
    assert.deepEqual(readdirSync(dir), [], 'abort leaves no half-written file')
    // The released headroom is immediately usable by the next writer.
    const next = await store.beginWrite({ taskId: taskId('task-b'), filename: 'b.csv', mime: 'text/csv' })
    await next.write(new Uint8Array(1024 * 1024).fill(67))
    await next.commit()
    assert.equal(store.stats().committedBytes, 1024 * 1024)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('ArtifactStore: startup recovery deletes crash leftovers and drops missing, expired or corrupt artifacts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dc-artifacts-'))
  try {
    const keep = artifact('art_keep', 'task-1', 5, 10_000)
    const missing = artifact('art_missing', 'task-1', 5, 10_000)
    const expired = artifact('art_expired', 'task-1', 5, 500)
    const corrupt = artifact('art_corrupt', 'task-1', 5, 10_000)
    writeFileSync(join(dir, 'art_keep.artifact'), 'hello')
    writeFileSync(join(dir, 'art_expired.artifact'), 'hello')
    writeFileSync(join(dir, 'art_corrupt.artifact'), 'hey')
    writeFileSync(join(dir, 'art_crash.artifact.tmp'), 'partial bytes from a crashed export')
    writeFileSync(join(dir, 'art_orphan.artifact'), 'no task record claims this')

    const store = storeAt(dir, config(), { now: 1_000 })
    const restored = await store.restore([
      { taskId: taskId('task-1'), artifact: keep },
      { taskId: taskId('task-1'), artifact: missing },
      { taskId: taskId('task-1'), artifact: expired },
      { taskId: taskId('task-1'), artifact: corrupt },
    ])
    assert.deepEqual([...restored.removed].sort(), ['art_corrupt', 'art_expired', 'art_missing'])
    assert.deepEqual(restored.present.map((entry) => entry.artifact.id), ['art_keep'])
    const names = readdirSync(dir)
    assert.deepEqual(names, ['art_keep.artifact'], 'tmp leftovers and unclaimed final files are gone')
    assert.equal(store.stats().committedBytes, 5)
    const bytes = Buffer.from(await drain(store.download('art_keep')), 'base64').toString('utf8')
    assert.equal(bytes, 'hello')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('ArtifactStore: deleting an artifact during a download defers the unlink until the last handle closes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dc-artifacts-'))
  try {
    const store = storeAt(dir, config(), { now: 1_000 })
    const write = await store.beginWrite({ taskId: taskId('task-a'), filename: 'a.csv', mime: 'text/csv' })
    await write.write('abcdefghij')
    const artifact = await write.commit()
    const path = join(dir, `${artifact.id}.artifact`)

    const iterator = store.download(artifact.id, { chunkSize: 4 })[Symbol.asyncIterator]()
    const first = await iterator.next()
    assert.equal(first.done, false)
    assert.equal(Buffer.from(first.value!.base64, 'base64').toString('utf8'), 'abcd')
    assert.equal(first.value!.nextOffset, 4)

    const removed = await store.remove(artifact.id)
    assert.equal(removed?.id, artifact.id)
    assert.equal(store.get(artifact.id), undefined, 'registry drops the artifact immediately')
    assert.equal(existsSync(path), true, 'the open handle keeps the bytes readable')
    await assert.rejects(async () => { await drain(store.download(artifact.id)) }, (error: { code?: string }) => error.code === 'database/artifact-not-found')

    const rest: string[] = []
    for (;;) {
      const next = await iterator.next()
      if (next.done) break
      rest.push(Buffer.from(next.value.base64, 'base64').toString('utf8'))
    }
    assert.equal(rest.join(''), 'efghij', 'the active download completes after deletion was requested')
    assert.equal(existsSync(path), false, 'the file is unlinked when the last handle closes')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('ArtifactStore: TTL expiry removes artifacts by sweep and on access', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dc-artifacts-'))
  try {
    const clock = { now: 1_000 }
    const store = storeAt(dir, config({ artifactTtlMs: 50 }), clock)
    const first = await store.beginWrite({ taskId: taskId('task-a'), filename: 'a.csv', mime: 'text/csv' })
    await first.write('one')
    const swept = await first.commit()
    const second = await store.beginWrite({ taskId: taskId('task-b'), filename: 'b.csv', mime: 'text/csv' })
    await second.write('two')
    const accessed = await second.commit()
    assert.equal(swept.expiresAt, 1_050)
    assert.equal(accessed.expiresAt, 1_050)

    clock.now = 1_049
    assert.equal(await drain(store.download(swept.id)).then((base64) => Buffer.from(base64, 'base64').toString('utf8')), 'one')
    clock.now = 1_050
    const expired = await store.removeExpired()
    assert.deepEqual(expired.map((artifact) => artifact.id).sort(), [accessed.id, swept.id].sort())
    assert.equal(existsSync(join(dir, `${swept.id}.artifact`)), false)
    assert.equal(store.stats().committedBytes, 0)

    const third = await store.beginWrite({ taskId: taskId('task-c'), filename: 'c.csv', mime: 'text/csv' })
    await third.write('three')
    const late = await third.commit()
    clock.now = late.expiresAt + 1
    await assert.rejects(async () => { await drain(store.download(late.id)) }, (error: { code?: string }) => error.code === 'database/artifact-expired')
    assert.equal(store.get(late.id), undefined, 'accessing an expired artifact removes it')
    assert.equal(existsSync(join(dir, `${late.id}.artifact`)), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
