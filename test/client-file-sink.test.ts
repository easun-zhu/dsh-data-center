/**
 * Client artifact downloads go through a FileSink: streaming environments write each chunk as it
 * arrives, buffered environments refuse large artifacts before the RPC starts, and a failed or
 * short download aborts the sink instead of committing a partial file.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import type { ArtifactChunk, TaskArtifact } from '../packages/data-center/src/shared/types.ts'
import { createTaskStore, type TaskStoreDependencies } from '../packages/data-center/src/client/store/taskStore.ts'
import { createBrowserFileSinkFactory, MAX_BUFFERED_DOWNLOAD_BYTES, type FileSinkFactory } from '../packages/data-center/src/client/store/file-sink.ts'

function artifactOf(bytes: number): TaskArtifact {
  return { id: 'art-1' as never, taskId: 'task-1' as never, kind: 'export', filename: 'a.csv', mime: 'text/csv', bytes, createdAt: 1, expiresAt: 99_999, state: 'ready' }
}

function chunkOf(text: string, offset: number): ArtifactChunk {
  return { artifact: artifactOf(4), offset, nextOffset: offset + text.length, done: offset + text.length >= 4, base64: Buffer.from(text, 'utf8').toString('base64') }
}

function harness(streaming: boolean) {
  const writes: number[][] = []
  const opened: string[] = []
  let closed = 0
  let aborted = 0
  let downloads = 0
  const chunks = [chunkOf('ab', 0), chunkOf('cd', 2)]
  const fileSink: FileSinkFactory = {
    streaming,
    async open(target) {
      opened.push(target.filename)
      return {
        write: async (chunk) => { writes.push([...chunk]) },
        close: async () => { closed += 1 },
        abort: async () => { aborted += 1 },
      }
    },
  }
  const deps: TaskStoreDependencies = {
    api: {
      startExport: async () => { throw new Error('unused') },
      listTasks: async () => ({ tasks: [] }),
      getTask: async () => { throw new Error('unused') },
      cancelTask: async () => undefined,
      deleteArtifact: async () => undefined,
      downloadArtifact: async function* () { downloads += 1; for (const chunk of chunks) yield chunk },
    } as never,
    ui: { confirm: async () => true, notify: () => undefined, setOverlay: () => undefined },
    exportTarget: () => undefined,
    onError: () => undefined,
    fileSink,
  }
  return { store: createTaskStore(deps), writes, opened, stats: () => ({ closed, aborted, downloads }) }
}

test('FileSink: streaming download writes each received chunk straight to the sink', async () => {
  const env = harness(true)
  await env.store.downloadArtifact(artifactOf(4))
  assert.deepEqual(env.opened, ['a.csv'])
  assert.deepEqual(env.writes, [[97, 98], [99, 100]], 'chunks arrive separately: nothing is merged into one in-memory buffer')
  assert.deepEqual(env.stats(), { closed: 1, aborted: 0, downloads: 1 })
  assert.equal(env.store.store.get().error, undefined)
})

test('FileSink: without streaming, a large artifact is refused before the download stream starts', async () => {
  const env = harness(false)
  await env.store.downloadArtifact(artifactOf(MAX_BUFFERED_DOWNLOAD_BYTES + 1))
  assert.deepEqual(env.opened, [], 'the file picker / sink is never opened')
  assert.equal(env.stats().downloads, 0, 'no RPC bytes are requested')
  const error = env.store.store.get().error
  assert.equal(error?.code, 'client/download-too-large')
  assert.match(error?.message ?? '', /64\.0 MB/)
})

test('FileSink: without streaming, a small artifact still downloads through the buffered sink', async () => {
  const env = harness(false)
  await env.store.downloadArtifact(artifactOf(4))
  assert.deepEqual(env.opened, ['a.csv'])
  assert.deepEqual(env.writes, [[97, 98], [99, 100]])
  assert.deepEqual(env.stats(), { closed: 1, aborted: 0, downloads: 1 })
})

test('FileSink: a byte-count mismatch aborts the sink and reports an error', async () => {
  const env = harness(true)
  await env.store.downloadArtifact(artifactOf(5))
  assert.deepEqual(env.stats(), { closed: 0, aborted: 1, downloads: 1 })
  assert.match(env.store.store.get().error?.message ?? '', /不一致/)
})

test('FileSink: browser factory streams through showSaveFilePicker when the API exists', async () => {
  const written: number[][] = []
  let closed = 0
  let aborted = 0
  const writable = {
    write: async (chunk: Uint8Array) => { written.push([...chunk]) },
    close: async () => { closed += 1 },
    abort: async () => { aborted += 1 },
  }
  const pickerCalls: string[] = []
  const factory = createBrowserFileSinkFactory({
    window: { showSaveFilePicker: async (options: { suggestedName: string }) => { pickerCalls.push(options.suggestedName); return { createWritable: async () => writable } } },
  })
  assert.equal(factory.streaming, true)
  const sink = await factory.open({ filename: 'report.csv', mime: 'text/csv', bytes: 2 })
  await sink.write(new Uint8Array([1, 2]))
  await sink.close()
  await sink.abort()
  assert.deepEqual(pickerCalls, ['report.csv'])
  assert.deepEqual(written, [[1, 2]])
  assert.equal(closed, 1)
  assert.equal(aborted, 1)
})

test('FileSink: browser factory reports non-streaming without the picker API', () => {
  const factory = createBrowserFileSinkFactory({ window: {} })
  assert.equal(factory.streaming, false)
})
