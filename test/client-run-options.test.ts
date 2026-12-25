import test from 'node:test'
import assert from 'node:assert/strict'
import type { EditorTabRecord, QueryRunRequest, RunEvent } from '../packages/data-center/src/shared/types.ts'
import { createRunStore, readStopOnErrorPreference, STOP_ON_ERROR_STORAGE_KEY, writeStopOnErrorPreference, type StopOnErrorStorage } from '../packages/data-center/src/client/store/runStore.ts'
import { EMPTY_DRIVERS } from '../packages/data-center/src/client/store/connectionsStore.ts'

function memoryStorage(initial?: Readonly<Record<string, string>>): StopOnErrorStorage & { readonly values: Record<string, string> } {
  const values: Record<string, string> = { ...(initial ?? {}) }
  return {
    values,
    getItem: (key) => values[key] ?? null,
    setItem: (key, value) => { values[key] = value },
  }
}

const tab: EditorTabRecord = { id: 'tab-1', title: 'SQL 1', text: 'SELECT 1; SELECT 2', targetRef: { connectionId: 'a', expectedRevision: 2 }, createdAt: 0 }
const connection = { id: 'a' as never, name: 'a', driverId: 'drv', productId: 'prod', options: {}, secretStatus: [], readOnly: false, color: 'neutral' as const, revision: 2, createdAt: 0, updatedAt: 0, driverInstalled: true }

function harness(options?: { readonly storage?: StopOnErrorStorage; readonly runOptions?: () => { readonly stopOnError?: boolean } }) {
  const requests: QueryRunRequest[] = []
  let runCount = 0
  const api = {
    startRun: async (request: QueryRunRequest) => {
      requests.push(request)
      runCount += 1
      return { runId: `run-${runCount}`, state: 'running' as const }
    },
    watchRun: (runId: string) => (async function* (): AsyncGenerator<RunEvent> {
      yield { type: 'run/terminal', seq: 1, runId: runId as never, at: 0, traceId: 'tr_test_trace_0001', state: 'completed', leaseDisposition: 'released', resultIds: [], statements: [] }
    })(),
    runStatus: async (): Promise<never> => { throw new Error('unused') },
    cancelRun: async (): Promise<never> => { throw new Error('unused') },
    explain: async (): Promise<never> => { throw new Error('unused') },
  }
  const runs = createRunStore({
    api: api as never,
    editor: { tabOf: () => tab, selectionOf: () => ({ from: 0, to: 0 }), openSqlInTab: () => tab.id },
    drivers: () => EMPTY_DRIVERS,
    connections: () => [connection],
    connect: async () => true,
    snapshotOf: () => undefined,
    results: { register: () => undefined, loadRun: async () => ({}), releaseRun: () => undefined } as never,
    transactions: { ensureManualTransaction: async () => undefined, beginOptionsFor: () => undefined },
    runOptions: options?.runOptions ?? (() => ({})),
    ...(options?.storage === undefined ? {} : { stopOnErrorStorage: options.storage }),
    ui: { notify: () => undefined, dismissNotice: () => undefined, setOverlay: () => undefined },
  })
  return { runs, requests }
}

const settle = async (): Promise<void> => { for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setTimeout(resolve, 0)) }

test('stop-on-error preference defaults to true, writes false/true, and reads back persisted values', () => {
  const storage = memoryStorage()
  assert.equal(readStopOnErrorPreference(storage), true)
  writeStopOnErrorPreference(false, storage)
  assert.equal(storage.values[STOP_ON_ERROR_STORAGE_KEY], 'false')
  assert.equal(readStopOnErrorPreference(storage), false)
  writeStopOnErrorPreference(true, storage)
  assert.equal(storage.values[STOP_ON_ERROR_STORAGE_KEY], 'true')
  assert.equal(readStopOnErrorPreference(storage), true)
  assert.equal(readStopOnErrorPreference(memoryStorage({ [STOP_ON_ERROR_STORAGE_KEY]: 'garbage' })), true)
  assert.equal(readStopOnErrorPreference({ getItem: () => { throw new Error('denied') }, setItem: () => undefined }), true)
})

test('run store sends stopOnError:false only after the user opts into continuing, and persists the toggle', async () => {
  const storage = memoryStorage()
  const { runs, requests } = harness({ storage })
  assert.equal(runs.store.get().stopOnError, true)
  await runs.execute(tab.id, 'all')
  await settle()
  assert.equal('stopOnError' in (requests[0] ?? {}), false, 'default true leaves the request on the Host default')

  runs.setStopOnError(false)
  assert.equal(runs.store.get().stopOnError, false)
  assert.equal(storage.values[STOP_ON_ERROR_STORAGE_KEY], 'false')
  await runs.execute(tab.id, 'all')
  await settle()
  assert.equal(requests[1]?.stopOnError, false)
  assert.equal(requests[1]?.sql, 'SELECT 1; SELECT 2')

  // A fresh store (page reload) restores the persisted choice and sends it on its first run.
  const reloaded = harness({ storage })
  assert.equal(reloaded.runs.store.get().stopOnError, false)
  await reloaded.runs.execute(tab.id, 'all')
  await settle()
  assert.equal(reloaded.requests[0]?.stopOnError, false)

  reloaded.runs.setStopOnError(true)
  assert.equal(storage.values[STOP_ON_ERROR_STORAGE_KEY], 'true')
  await reloaded.runs.execute(tab.id, 'all')
  await settle()
  assert.equal('stopOnError' in (reloaded.requests[1] ?? {}), false)
})

test('run options callback can still override the stop-on-error preference', async () => {
  const { runs, requests } = harness({ runOptions: () => ({ stopOnError: false }) })
  assert.equal(runs.store.get().stopOnError, true)
  await runs.execute(tab.id, 'all')
  await settle()
  assert.equal(requests[0]?.stopOnError, false)
})
