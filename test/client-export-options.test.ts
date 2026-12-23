import test from 'node:test'
import assert from 'node:assert/strict'
import type { ExportTaskRequest, TaskView } from '../packages/data-center/src/shared/types.ts'
import { createTaskStore, parseRowsPerInsert, ROWS_PER_INSERT_DEFAULT, ROWS_PER_INSERT_ISSUE, type TaskStoreDependencies } from '../packages/data-center/src/client/store/taskStore.ts'
import type { UiError } from '../packages/data-center/src/client/api.ts'

test('rowsPerInsert parser accepts only integers in 1..1000 and defaults to 100 at the UI', () => {
  assert.equal(ROWS_PER_INSERT_DEFAULT, 100)
  assert.equal(parseRowsPerInsert('100'), 100)
  assert.equal(parseRowsPerInsert(' 1 '), 1)
  assert.equal(parseRowsPerInsert('1000'), 1000)
  for (const invalid of ['', '  ', '0', '1001', '2.5', '1e2', '-1', 'abc']) {
    assert.equal(parseRowsPerInsert(invalid), undefined, `expected ${JSON.stringify(invalid)} to be invalid`)
  }
})

function taskHarness() {
  const started: ExportTaskRequest[] = []
  const errors: UiError[] = []
  const notices: string[] = []
  const task = { id: 'task-1' } as unknown as TaskView
  let calls = 0
  const deps: TaskStoreDependencies = {
    api: {
      startExport: async (request: ExportTaskRequest) => { started.push(request); calls += 1; return task },
      listTasks: async () => ({ tasks: [] }),
      getTask: async () => { throw new Error('unused') },
      cancelTask: async () => undefined,
      deleteArtifact: async () => undefined,
      downloadArtifact: async () => { throw new Error('unused') },
    } as never,
    ui: { confirm: async () => true, notify: (message) => { notices.push(message) }, setOverlay: () => undefined },
    exportTarget: () => (calls >= 0 ? { target: { connectionId: 'a' }, sql: 'SELECT 1' } : undefined),
    onError: (_tabId, error) => { errors.push(error) },
    fileSink: { streaming: true, open: async () => ({ write: async () => undefined, close: async () => undefined, abort: async () => undefined }) },
  }
  return { store: createTaskStore(deps), started, errors, notices }
}

test('INSERT export passes rowsPerInsert through to api.startExport', async () => {
  const { store, started, errors } = taskHarness()
  await store.startExport('tab', 'insert', undefined, { table: 'app.items', rowsPerInsert: 250 })
  assert.equal(errors.length, 0)
  assert.equal(started.length, 1)
  assert.deepEqual(started[0], { target: { connectionId: 'a' }, sql: 'SELECT 1', format: 'insert', table: 'app.items', rowsPerInsert: 250 })
})

test('INSERT export rejects an invalid rowsPerInsert locally without calling the Host', async () => {
  for (const invalid of [0, 1001, 2.5, Number.NaN]) {
    const { store, started, errors } = taskHarness()
    await store.startExport('tab', 'insert', undefined, { table: 'app.items', rowsPerInsert: invalid })
    assert.equal(started.length, 0)
    assert.deepEqual(errors.map((error) => error.message), [ROWS_PER_INSERT_ISSUE])
  }
})

test('other export formats keep their existing request shape (no rowsPerInsert)', async () => {
  const { store, started, errors } = taskHarness()
  await store.startExport('tab', 'csv')
  await store.startExport('tab', 'json')
  assert.equal(errors.length, 0)
  assert.equal('rowsPerInsert' in (started[0] ?? {}), false)
  assert.equal('table' in (started[0] ?? {}), false)
  assert.equal(started[1]?.format, 'json')
})
