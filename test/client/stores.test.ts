/**
 * Client stores against a fake Remote: event application, tab lifecycle, paging, cancellation routing and
 * connection list mirroring. Pure Node — React is only imported for its hook shim.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { BrowseState, ConnectionView, ResultAppend, ResultFetchEvent, RunEvent, StatementReport, TableDescription } from '../../src/shared/index.ts'
import { createBrowseStore, createConnectionsStore, createEditorStore, createResultsStore, filterConnections, sqlNamespaceOf, tableKey } from '../../src/client/stores/index.ts'
import type { DatabaseApi, RemoteResult } from '../../src/client/remote/index.ts'

const ok = <T>(value: T): RemoteResult<T> => ({ ok: true, value })

interface FakePage { rows: unknown[][]; nextCursor: string | null; bufferedRows: number; truncated: boolean; hasMore?: boolean }

function fakeApi(options: {
  events?: RunEvent[]
  pages?: Record<string, FakePage>
  /** What 续取 answers per result id, in order; an error as `{ error: { code, message } }`. */
  appends?: Record<string, (ResultAppend | { readonly error: { code: string; message: string; details?: unknown } })[]>
  /** What the 「查看全部」 stream yields per result id. */
  fetchEvents?: Record<string, ResultFetchEvent[]>
  connections?: ConnectionView[]
  browse?: Record<string, unknown>
} = {}): DatabaseApi & {
  cancelled: string[]; runs: unknown[]; connectCalls: string[]; disconnectCalls: string[]; listCalls: string[]
  fetchMoreCalls: { runId: string; resultId: string; count?: number }[]
  fetchStreams: { runId: string; resultId: string; aborted: boolean }[]
  released: string[]
} {
  const cancelled: string[] = []
  const runs: unknown[] = []
  const connectCalls: string[] = []
  const disconnectCalls: string[] = []
  const listCalls: string[] = []
  const fetchMoreCalls: { runId: string; resultId: string; count?: number }[] = []
  const fetchStreams: { runId: string; resultId: string; aborted: boolean }[] = []
  const released: string[] = []
  return {
    cancelled,
    runs,
    connectCalls,
    disconnectCalls,
    listCalls,
    fetchMoreCalls,
    fetchStreams,
    released,
    async listConnections() { return ok(options.connections ?? []) },
    async saveConnection(input) { return ok({ ...input, id: 'c1', database: '', credentialConfigured: true, revision: 1 } as unknown as ConnectionView) },
    async deleteConnection() { return ok(undefined) },
    async testConnection() { return ok({ product: 'MySQL', version: '8.4.13', flavor: 'native', supported: true, minimumVersion: '8.0', stringEscapes: 'backslash' }) },
    async connect(id) {
      connectCalls.push(id)
      const info = { product: 'MySQL', version: '8.4.13', flavor: 'native' as const, supported: true, minimumVersion: '8.0', stringEscapes: 'backslash' as const }
      return ok(id === 'boom' ? { state: 'error' as const, error: { code: 'database/connection-refused', message: 'refused', details: { host: 'h', port: 1 } } } : { state: 'connected' as const, info })
    },
    async disconnect(id) { disconnectCalls.push(id); return ok(undefined) },
    async connectionStates() { return ok({}) },
    async listDatabases(id) { listCalls.push(`databases:${id}`); return ok(options.browse?.databases as never ?? []) },
    async listTables(id, database) { listCalls.push(`tables:${id}:${database}`); return ok(options.browse?.tables as never ?? []) },
    async describeTable(id, ref) { listCalls.push(`describe:${id}:${ref.database}.${ref.table}`); return ok(options.browse?.description as never ?? null) },
    async getDdl(id, ref) { listCalls.push(`ddl:${id}:${ref.database}.${ref.table}`); return ok(options.browse?.ddl as never ?? '') },
    async listDbSessions(id) { listCalls.push(`sessions:${id}`); return ok(options.browse?.sessions as never ?? []) },
    async killDbSession() { throw new Error('not used') },
    async listProcedures() { throw new Error('not used') },
    async getRoutineSource() { throw new Error('not used') },
    async searchObjects() { throw new Error('not used') },
    async listHistory() { throw new Error('not used') },
    async deleteHistory() { throw new Error('not used') },
    async clearHistory() { throw new Error('not used') },
    async historyOptions() { return ok(null) },
    async saveHistoryOptions() { return ok(undefined) },
    async beginTx() { throw new Error('not used') },
    async commitTx() { throw new Error('not used') },
    async rollbackTx() { throw new Error('not used') },
    async transactions() { return ok([]) },
    async editorLayout() { return ok(null) },
    async saveEditorLayout() { return ok(undefined) },
    async formatOptions() { return ok(null) },
    async saveFormatOptions() { return ok(undefined) },
    async aiOptions() { return ok(null) },
    async saveAiOptions() { return ok(undefined) },
    async resultsOptions() { return ok(null) },
    async saveResultsOptions() { return ok(undefined) },
    watch() { throw new Error('not used') },
    async explain() { throw new Error('not used') },
    run(req, signal) {
      runs.push(req)
      const events = options.events ?? []
      return {
        [Symbol.asyncIterator]() {
          let index = 0
          return {
            next: async () => (index < events.length ? { value: events[index++]!, done: false } : { value: undefined as never, done: true }),
            async return() { void signal; return { value: undefined as never, done: true } },
          }
        },
      }
    },
    async cancel(runId) { cancelled.push(runId); return ok(true) },
    async runStatus() { throw new Error('not used') },
    async resultPage(_runId, resultId, cursor) {
      const page = options.pages?.[`${resultId}:${cursor ?? ''}`]
      if (page === undefined) throw new Error(`no page for ${resultId}:${cursor}`)
      return ok({ hasMore: false, ...page } as never)
    },
    async resultFetchMore(runId, resultId, count) {
      fetchMoreCalls.push({ runId, resultId, count })
      const next = options.appends?.[resultId]?.shift()
      if (next === undefined) throw new Error(`no append for ${resultId}`)
      return 'error' in next ? { ok: false, error: next.error } : ok(next)
    },
    fetchResults(runId, resultId, signal) {
      const stream = { runId, resultId, aborted: false }
      fetchStreams.push(stream)
      const events = options.fetchEvents?.[resultId] ?? []
      return {
        [Symbol.asyncIterator]() {
          let index = 0
          return {
            next: async () => {
              if (signal.aborted) { stream.aborted = true; return { value: undefined as never, done: true } }
              return index < events.length ? { value: events[index++]!, done: false } : { value: undefined as never, done: true }
            },
            async return() { return { value: undefined as never, done: true } },
          }
        },
      }
    },
    async releaseResult(runId, resultId) { released.push(`${runId}:${resultId}`); return ok(undefined) },
    async releaseResults(runId) { released.push(runId); return ok(undefined) },
    exportStream() { throw new Error('not used') },
    async aiPolicy() { throw new Error('not used') },
    async readTableRows() { throw new Error('not used') },
    async previewTableEdit() { throw new Error('not used') },
    async applyTableEdit() { throw new Error('not used') },
    async updateAiPolicy() { throw new Error('not used') },
    async bindSession() { throw new Error('not used') },
    async sessionBindings() { return { ok: true, value: [] } },
    async setSessionDatabase(sessionId, database) { return { ok: true, value: { sessionId, connectionId: 'c1', boundAt: 1, database, role: 'primary' as const } } },
    async addSessionConnection() { throw new Error('not used') },
    async removeSessionConnection() { throw new Error('not used') },
    async clientTrace() { return ok(undefined) },
  }
}

const STATEMENT_REPORT = { index: 0, rawSql: 'SELECT 1', categories: ['read'], status: 'done' as const, durationMs: 2, resultId: 'r1', rows: 2 }
const STATUS = { runId: 'run-1', connectionId: 'c1', state: 'completed' as const, startedAt: 0, durationMs: 3, statements: [STATEMENT_REPORT] }

test('results: the toolbar\'s EXPLAIN opens a plan tab with the tree; a refused explain shows its error on the tab', async () => {
  let explainRequest: unknown
  const api = {
    ...fakeApi(),
    async explain(req: unknown) {
      explainRequest = req
      return ok({ connectionId: 'c1', sql: 'SELECT 1', analyze: false, format: 'json' as const, plan: '{"query_block":{}}', durationMs: 2, summary: { nodes: [{ depth: 0, operation: 'query_block' }], tables: [] } })
    },
  }
  const store = createResultsStore(api)
  await store.startExplain({ connectionId: 'c1', sql: 'SELECT 1', database: 'app' })
  assert.deepEqual(explainRequest, { connectionId: 'c1', sql: 'SELECT 1', database: 'app' })
  const tab = store.getSnapshot().tabs[0]!
  assert.equal(tab.kind, 'plan')
  assert.equal(tab.plan?.summary?.nodes[0]?.operation, 'query_block')
  assert.equal(tab.loadingMore, false)
  assert.equal(tab.title, 'EXPLAIN · 2 ms')
  assert.equal(store.getSnapshot().activeKey, tab.key)
  const failing = createResultsStore({ ...fakeApi(), async explain() { return { ok: false, error: { code: 'database/invalid-request', message: 'one statement', details: {} } } } })
  await failing.startExplain({ connectionId: 'c1', sql: 'a; b' })
  assert.equal(failing.getSnapshot().tabs[0]!.kind, 'plan')
  assert.equal(failing.getSnapshot().tabs[0]!.error?.code, 'database/invalid-request')
  assert.equal(failing.getSnapshot().tabs[0]!.loadingMore, false)
})

test('results: fetchAll pages through the whole bounded result an export wants', async () => {
  const api = fakeApi({
    events: [
      { type: 'run/started', runId: 'run-1', connectionId: 'c1', statementCount: 1 },
      { type: 'result/created', runId: 'run-1', resultId: 'r1', statementIndex: 0, columns: [{ name: 'n', type: 'LONGLONG' }] },
      { type: 'run/completed', runId: 'run-1', durationMs: 3, status: STATUS },
    ],
    pages: {
      'r1:': { rows: [['1'], ['2']], nextCursor: '2', bufferedRows: 4, truncated: false },
      'r1:2': { rows: [['3'], ['4']], nextCursor: null, bufferedRows: 4, truncated: false },
    },
  })
  const store = createResultsStore(api)
  await store.startRun({ connectionId: 'c1', sql: 'SELECT 1' })
  assert.equal(store.getSnapshot().tabs[0]?.rows.length, 2, 'the first page arrives with completion')
  const full = await store.fetchAll(store.getSnapshot().tabs[0]!.key)
  assert.deepEqual(full.rows, [['1'], ['2'], ['3'], ['4']])
  assert.equal(full.nextCursor, null)
  assert.equal(full.kind, 'data')
})

test('results: a tab carries its grid view; fetchAll keeps it, so a sort made before the last page covers every row once it arrives', async () => {
  const api = fakeApi({
    events: [
      { type: 'run/started', runId: 'run-1', connectionId: 'c1', statementCount: 1 },
      { type: 'result/created', runId: 'run-1', resultId: 'r1', statementIndex: 0, columns: [{ name: 'n', type: 'INT' }] },
      { type: 'run/completed', runId: 'run-1', durationMs: 3, status: STATUS },
    ],
    pages: {
      'r1:': { rows: [['3'], ['1']], nextCursor: '2', bufferedRows: 3, truncated: false },
      'r1:2': { rows: [['2']], nextCursor: null, bufferedRows: 3, truncated: false },
    },
  })
  const store = createResultsStore(api)
  await store.startRun({ connectionId: 'c1', sql: 'SELECT n FROM t' })
  const key = store.getSnapshot().tabs[0]!.key
  assert.deepEqual(store.getSnapshot().tabs[0]!.view, { sort: [], filters: [], hidden: [], widths: {} })
  // What the grid does on a header click: pull the remaining pages, then record the sort.
  const pulling = store.fetchAll(key)
  store.setView(key, (view) => ({ ...view, sort: [...view.sort, { column: 'n', direction: 'desc' }] }))
  const full = await pulling
  assert.equal(full.rows.length, 3)
  assert.deepEqual(full.view.sort, [{ column: 'n', direction: 'desc' }], 'paging never resets the view')
  store.setView('missing', (view) => view)
  store.setView(key, (view) => ({ ...view, hidden: ['n'] }))
  assert.deepEqual(store.getSnapshot().tabs[0]!.view.hidden, ['n'])
})

const CUT_STATUS = { ...STATUS, statements: [{ ...STATEMENT_REPORT, hasMore: true as const, continuation: 'cursor' as const }] }
const cutEvents = (continuation: 'cursor' | 'offset' = 'cursor'): RunEvent[] => [
  { type: 'run/started', runId: 'run-1', connectionId: 'c1', statementCount: 1 },
  { type: 'result/created', runId: 'run-1', resultId: 'r1', statementIndex: 0, columns: [{ name: 'n', type: 'LONGLONG' }] },
  { type: 'statement/completed', runId: 'run-1', index: 0, durationMs: 2, resultId: 'r1', rows: 2, hasMore: true, continuation },
  { type: 'run/completed', runId: 'run-1', durationMs: 3, status: { ...CUT_STATUS, statements: [{ ...STATEMENT_REPORT, hasMore: true, continuation }] } },
]

test('续取: a result whose source stayed open shows hasMore; 下一页 asks the Host for a batch and the new rows arrive behind the cursor', async () => {
  const api = fakeApi({
    events: cutEvents('offset'),
    pages: {
      'r1:': { rows: [['1'], ['2']], nextCursor: null, bufferedRows: 2, truncated: false, hasMore: true },
      'r1:2': { rows: [['3'], ['4']], nextCursor: null, bufferedRows: 4, truncated: false, hasMore: true },
    },
    appends: { r1: [{ appended: 2, bufferedRows: 4, hasMore: true, truncated: false }] },
  })
  const store = createResultsStore(api)
  await store.startRun({ connectionId: 'c1', sql: 'SELECT n FROM t' })
  const tab = store.getSnapshot().tabs[0]!
  assert.equal(tab.hasMore, true, 'the statement report said the source is open')
  assert.equal(tab.continuation, 'offset')
  await store.fetchNext(tab.key)
  assert.deepEqual(api.fetchMoreCalls, [{ runId: 'run-1', resultId: 'r1', count: undefined }])
  const after = store.getSnapshot().tabs[0]!
  assert.deepEqual(after.rows, [['1'], ['2'], ['3'], ['4']], 'the batch was read back from the Host store')
  assert.equal(after.bufferedRows, 4)
  assert.equal(after.hasMore, true)
  // The source is gone (idle timeout): a notice, not an error; the rows stay.
  api.resultFetchMore = async () => ({ ok: false, error: { code: 'database/result-source-closed', message: 'closed' } })
  await store.fetchNext(tab.key)
  const closed = store.getSnapshot().tabs[0]!
  assert.equal(closed.hasMore, false)
  assert.equal(closed.sourceNotice?.code, 'database/result-source-closed')
  assert.equal(closed.error, null)
  assert.equal(closed.rows.length, 4)
  // A tab without a source only drains what the Host holds; no fetch is asked.
  await store.fetchNext(tab.key)
  assert.equal(api.fetchMoreCalls.length, 1, 'no fetch is asked of a source that is gone')
})

test('续取: 查看全部 follows the stream batch by batch, the grid grows as rows arrive, and a stop keeps what came', async () => {
  const api = fakeApi({
    events: cutEvents(),
    pages: {
      'r1:': { rows: [['1'], ['2']], nextCursor: null, bufferedRows: 2, truncated: false, hasMore: true },
      'r1:2': { rows: [['3'], ['4']], nextCursor: null, bufferedRows: 4, truncated: false, hasMore: true },
      'r1:4': { rows: [['5']], nextCursor: null, bufferedRows: 5, truncated: true, hasMore: false },
    },
    fetchEvents: { r1: [
      { type: 'result/appended', runId: 'run-1', resultId: 'r1', statementIndex: 0, bufferedRows: 4, hasMore: true, truncated: false },
      { type: 'result/appended', runId: 'run-1', resultId: 'r1', statementIndex: 0, bufferedRows: 5, hasMore: false, truncated: true, truncationReason: 'rows' },
    ] },
  })
  const store = createResultsStore(api)
  await store.startRun({ connectionId: 'c1', sql: 'SELECT n FROM t' })
  const key = store.getSnapshot().tabs[0]!.key
  const full = await store.fetchAll(key)
  assert.equal(api.fetchStreams.length, 1)
  assert.deepEqual(full.rows, [['1'], ['2'], ['3'], ['4'], ['5']])
  assert.equal(full.truncated, true)
  assert.equal(full.truncationReason, 'rows')
  assert.equal(full.hasMore, false)
  assert.equal(full.fetchingAll, false, 'the flag is cleared when the stream ends')

  // A stop before any batch: the signal reaches the stream, the rows that were there stay, the source stays open.
  const stoppedApi = fakeApi({
    events: cutEvents(),
    pages: { 'r1:': { rows: [['1'], ['2']], nextCursor: null, bufferedRows: 2, truncated: false, hasMore: true } },
    fetchEvents: { r1: [{ type: 'result/appended', runId: 'run-1', resultId: 'r1', statementIndex: 0, bufferedRows: 4, hasMore: true, truncated: false }] },
  })
  const stoppedStore = createResultsStore(stoppedApi)
  await stoppedStore.startRun({ connectionId: 'c1', sql: 'SELECT n FROM t' })
  const controller = new AbortController()
  controller.abort('user')
  const stopped = await stoppedStore.fetchAll(stoppedStore.getSnapshot().tabs[0]!.key, controller.signal)
  assert.equal(stoppedApi.fetchStreams[0]!.aborted, true)
  assert.deepEqual(stopped.rows, [['1'], ['2']], 'nothing was asked of the source')
  assert.equal(stopped.hasMore, true)
})

test('续取: closing the last tab of a run releases the run, one of several only its result; a replacing run and 清除 release what they drop', async () => {
  const api = fakeApi({ events: cutEvents(), pages: { 'r1:': { rows: [['1']], nextCursor: null, bufferedRows: 1, truncated: false, hasMore: true } } })
  const store = createResultsStore(api)
  await store.startRun({ connectionId: 'c1', sql: 'SELECT 1' })
  store.closeTab('run-1:r1')
  assert.deepEqual(api.released, ['run-1'], 'the last tab takes the run with it')
  // Two result sets: closing one releases only that result.
  const stream = (events: RunEvent[]) => () => ({ [Symbol.asyncIterator]() { let index = 0; return { next: async () => (index < events.length ? { value: events[index++]!, done: false } : { value: undefined as never, done: true }) } } }) as never
  api.run = stream([
    { type: 'run/started', runId: 'run-2', connectionId: 'c1', statementCount: 2 },
    { type: 'result/created', runId: 'run-2', resultId: 'r2', statementIndex: 0, columns: [{ name: 'n', type: 'LONGLONG' }] },
    { type: 'statement/completed', runId: 'run-2', index: 0, durationMs: 1, resultId: 'r2', rows: 1, hasMore: true, continuation: 'cursor' },
    { type: 'result/created', runId: 'run-2', resultId: 'r3', statementIndex: 1, columns: [{ name: 'n', type: 'LONGLONG' }] },
    { type: 'statement/completed', runId: 'run-2', index: 1, durationMs: 1, resultId: 'r3', rows: 1, hasMore: true, continuation: 'cursor' },
    { type: 'run/completed', runId: 'run-2', durationMs: 2, status: { ...STATUS, runId: 'run-2', statements: [] } },
  ])
  api.resultPage = async (_runId, resultId) => ok({ rows: [['1']], nextCursor: null, bufferedRows: 1, truncated: false, hasMore: true, resultId } as never)
  await store.startRun({ connectionId: 'c1', sql: 'SELECT 1; SELECT 2' })
  store.closeTab('run-2:r2')
  assert.equal(api.released.at(-1), 'run-2:r2')
  api.run = stream(cutEvents().map((event) => ({ ...event, runId: 'run-3' }) as RunEvent))
  await store.startRun({ connectionId: 'c1', sql: 'SELECT 1' })
  assert.equal(api.released.at(-1), 'run-2', 'a new run releases the run whose tabs it replaces')
  assert.deepEqual(store.getSnapshot().tabs.map((tab) => tab.key), ['run-3:r1'])
  store.clear()
  assert.equal(api.released.at(-1), 'run-3', '清除 releases the run it drops')
})

test('results: the run stream becomes a tab, the first page is pulled after completion, and cancel reaches the Host with the run id', async () => {
  const api = fakeApi({
    events: [
      { type: 'run/started', runId: 'run-1', connectionId: 'c1', statementCount: 1 },
      { type: 'result/created', runId: 'run-1', resultId: 'r1', statementIndex: 0, columns: [{ name: 'n', type: 'LONGLONG' }] },
      { type: 'statement/completed', runId: 'run-1', index: 0, durationMs: 2, resultId: 'r1', rows: 2 },
      { type: 'run/completed', runId: 'run-1', durationMs: 3, status: STATUS },
    ],
    pages: { 'r1:': { rows: [['1'], ['2']], nextCursor: null, bufferedRows: 2, truncated: false } },
  })
  const store = createResultsStore(api)
  await store.startRun({ connectionId: 'c1', sql: 'SELECT 1' })
  const state = store.getSnapshot()
  assert.equal(state.tabs.length, 1)
  assert.equal(state.tabs[0]?.key, 'run-1:r1')
  assert.equal(state.tabs[0]?.rows.length, 2)
  assert.equal(state.activeKey, 'run-1:r1')
  assert.equal(state.runs['run-1']?.state, 'completed')
  assert.equal(state.running, false)
  store.closeTab('run-1:r1')
  assert.equal(store.getSnapshot().tabs.length, 0)
})

test('results: a run whose statements return no result set gets a messages-only tab, so its affected rows and timings stay visible', async () => {
  const report = { index: 0, rawSql: 'UPDATE t SET a = 1', categories: ['write'], status: 'done' as const, durationMs: 2, affectedRows: 1 }
  const api = fakeApi({
    events: [
      { type: 'run/started', runId: 'run-1', connectionId: 'c1', statementCount: 1 },
      { type: 'statement/completed', runId: 'run-1', index: 0, durationMs: 2, affectedRows: 1 },
      { type: 'run/completed', runId: 'run-1', durationMs: 3, status: { ...STATUS, statements: [report] } },
    ],
  })
  const store = createResultsStore(api)
  await store.startRun({ connectionId: 'c1', sql: 'UPDATE t SET a = 1' })
  const state = store.getSnapshot()
  assert.equal(state.tabs.length, 1, 'the outcome is a tab, not a flash of `running`')
  assert.equal(state.tabs[0]?.key, 'run-1:messages')
  assert.equal(state.tabs[0]?.columns.length, 0, 'no columns: the view registry offers only 「消息」')
  assert.equal(state.tabs[0]?.resultId, '')
  assert.equal(state.tabs[0]?.error, null, 'no page is pulled for a tab that has no result')
  assert.equal(state.activeKey, 'run-1:messages')
  assert.deepEqual(state.runs['run-1']?.statements, [report])
})

test('results: a failed first statement leaves a messages-only tab that carries the error', async () => {
  const error = { code: 'database/driver', message: 'boom', details: {} }
  const api = fakeApi({ events: [{ type: 'run/failed', runId: 'run-1', error, status: { ...STATUS, state: 'failed', statements: [{ ...STATEMENT_REPORT, status: 'error', error }], error } }] })
  const store = createResultsStore(api)
  await store.startRun({ connectionId: 'c1', sql: 'SELECT nope' })
  const state = store.getSnapshot()
  assert.equal(state.tabs.length, 1, 'the panel and the status bar anchor on tabs; without one the error was invisible')
  assert.equal(state.tabs[0]?.columns.length, 0)
  assert.equal(state.tabs[0]?.error, null)
  assert.equal(state.runs['run-1']?.error?.code, 'database/driver')
})

test('results: a run replaces the previous run\'s tabs, numbers its result sets from 1, leaves plan tabs alone, and a refusal before it starts keeps everything', async () => {
  const api = fakeApi()
  const stream = (events: RunEvent[]) => () => ({ [Symbol.asyncIterator]() { let index = 0; return { next: async () => (index < events.length ? { value: events[index++]!, done: false } : { value: undefined as never, done: true }) } } }) as never
  const page = { rows: [['1']], nextCursor: null, bufferedRows: 1, truncated: false }
  api.resultPage = async () => ok(page as never)
  const result = (runId: string, resultId: string, statementIndex: number): RunEvent[] => [
    { type: 'result/created', runId, resultId, statementIndex, columns: [{ name: 'n', type: 'LONGLONG' }] },
    { type: 'statement/completed', runId, index: statementIndex, durationMs: 2, resultId, rows: 1 },
  ]
  const done = (runId: string, statements: readonly StatementReport[]): RunEvent => ({ type: 'run/completed', runId, durationMs: 3, status: { ...STATUS, runId, statements } })
  const store = createResultsStore(api)
  // First run: one result set.
  api.run = stream([{ type: 'run/started', runId: 'run-1', connectionId: 'c1', statementCount: 1 }, ...result('run-1', 'r1', 0), done('run-1', [STATEMENT_REPORT])])
  await store.startRun({ connectionId: 'c1', sql: 'SELECT 1' })
  assert.equal(store.getSnapshot().tabs.length, 1)
  // An EXPLAIN opens the plan channel next to the result.
  api.explain = async () => ok({ connectionId: 'c1', sql: 'SELECT 1', analyze: false, format: 'text', plan: 'Seq Scan', durationMs: 4 })
  await store.startExplain({ connectionId: 'c1', sql: 'SELECT 1', analyze: false })
  assert.deepEqual(store.getSnapshot().tabs.map((tab) => tab.kind), ['data', 'plan'])
  // Second run, two result sets: the first run's tab goes, the plan stays, numbering restarts at 1.
  api.run = stream([
    { type: 'run/started', runId: 'run-2', connectionId: 'c1', statementCount: 2 },
    ...result('run-2', 'r2', 0), ...result('run-2', 'r3', 1),
    done('run-2', [STATEMENT_REPORT, { ...STATEMENT_REPORT, index: 1, resultId: 'r3' }]),
  ])
  await store.startRun({ connectionId: 'c1', sql: 'SELECT 1; SELECT 2' })
  const state = store.getSnapshot()
  assert.deepEqual(state.tabs.map((tab) => tab.key), ['plan:1', 'run-2:r2', 'run-2:r3'])
  assert.deepEqual(state.tabs.filter((tab) => tab.kind === 'data').map((tab) => tab.ordinal), [1, 2], 'numbered from 1 within the run')
  assert.deepEqual(Object.keys(state.runs), ['run-2'], 'the previous run record goes with its tabs')
  assert.equal(state.activeKey, 'run-2:r3', 'the newest result set is the active tab')
  // A refusal before the run starts (the stream throws before `run/started`) leaves the tabs in place.
  api.run = () => ({ [Symbol.asyncIterator]() { return { next: async () => { throw new Error('refused') } } } }) as never
  await store.startRun({ connectionId: 'c1', sql: 'SELECT nope' })
  assert.equal(store.getSnapshot().tabs.length, 3, 'nothing is replaced before a run has started')
  assert.equal(store.getSnapshot().error?.message, 'refused')
})

test('results: a stream that throws reports the error without a run', async () => {
  const api = fakeApi()
  api.run = () => ({ [Symbol.asyncIterator]() { return { next: async () => { throw new Error('transport broke') } } } }) as never
  const store = createResultsStore(api)
  await store.startRun({ connectionId: 'c1', sql: 'SELECT 1' })
  assert.equal(store.getSnapshot().error?.message, 'transport broke')
  assert.equal(store.getSnapshot().running, false)
})

test('connections: load mirrors the Host list and selects nothing until chosen; save upserts, selects and opens; remove clears the choice', async () => {
  const first: ConnectionView = { id: 'a', name: 'A', engine: 'mysql', flavor: 'native', host: 'h', port: 1, user: 'u', database: '', auth: { kind: 'none' }, credentialConfigured: false, tls: 'disabled', readOnly: false, revision: 1, environment: '', color: 'neutral' }
  const api = fakeApi({ connections: [first] })
  const store = createConnectionsStore(api)
  await store.load()
  assert.equal(store.getSnapshot().phase, 'ready')
  assert.equal(store.getSnapshot().selectedId, null, 'nothing is chosen when the list arrives')
  assert.deepEqual(api.connectCalls, [], 'and nothing is opened')
  await store.save({ ...first, name: 'B', port: 1 })
  assert.equal(store.getSnapshot().items.length, 2)
  assert.equal(store.getSnapshot().selectedId, 'c1')
  assert.deepEqual(api.connectCalls, ['c1'], 'a saved connection opens at once')
  await store.remove('a')
  assert.equal(store.getSnapshot().items.length, 1)
  assert.equal(store.getSnapshot().selectedId, 'c1')
  await store.remove('c1')
  assert.equal(store.getSnapshot().selectedId, null, 'removing the chosen connection leaves the choice empty')
  await store.test({ ...first, port: 1 }, 'pw')
  assert.equal(store.getSnapshot().test.state, 'ok')
})

test('connections: choosing a connection opens it — activate shares one dial and leaves an open connection alone; the placeholder keeps it open (M3 round 12)', async () => {
  const boom: ConnectionView = { id: 'boom', name: 'Boom', engine: 'mysql', flavor: 'native', host: 'h', port: 1, user: 'u', database: '', auth: { kind: 'none' }, credentialConfigured: false, tls: 'disabled', readOnly: false, revision: 1, environment: '', color: 'neutral' }
  const api = fakeApi({ connections: [boom] })
  const store = createConnectionsStore(api)
  await store.load()
  // Two gestures in a row (a click, then the double-click) share one dial.
  const [first, second] = await Promise.all([store.activate('a'), store.activate('a')])
  assert.equal(first.state, 'connected')
  assert.equal(second.state, 'connected')
  assert.deepEqual(api.connectCalls, ['a'])
  assert.equal(store.getSnapshot().selectedId, 'a')
  assert.equal((await store.activate('a')).state, 'connected', 'an open connection is not dialled again')
  assert.deepEqual(api.connectCalls, ['a'])
  // Choosing the placeholder only clears the working connection; disconnecting stays explicit.
  await store.select(null)
  assert.equal(store.getSnapshot().selectedId, null)
  assert.equal(store.isConnected('a'), true)
  // A failed dial is reported where the user chose it.
  assert.equal((await store.activate('boom')).state, 'error')
  assert.equal(store.getSnapshot().selectedId, 'boom')
  assert.equal(store.getSnapshot().browse.boom?.error?.code, 'database/connection-refused')
  // A reload keeps the choice only while it still exists.
  await store.load()
  assert.equal(store.getSnapshot().selectedId, 'boom')
})

test('connections: a dial that lands after a disconnect does not resurrect the connection — what it opened is closed again', async () => {
  let release: ((value: RemoteResult<BrowseState>) => void) | undefined
  const api = {
    ...fakeApi(),
    connect: () => new Promise<RemoteResult<BrowseState>>((resolve) => { release = resolve }),
  } as DatabaseApi
  const calls = api as unknown as ReturnType<typeof fakeApi>
  const store = createConnectionsStore(api)
  const dial = store.activate('a')
  await Promise.resolve()
  assert.equal(store.getSnapshot().browse.a?.state, 'connecting')
  const disconnecting = store.disconnect('a')
  release!({ ok: true, value: { state: 'connected', info: { product: 'MySQL', version: '8.4.13', flavor: 'native', supported: true, minimumVersion: '8.0', stringEscapes: 'backslash' } } })
  await Promise.all([dial, disconnecting])
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(store.getSnapshot().browse.a, undefined, 'the late dial does not bring the state back')
  assert.deepEqual(calls.disconnectCalls, ['a', 'a'], 'the Host side the dial opened is closed again')
})

test('connections: connect mirrors the Host state (connected or error), disconnect clears it, a dropped browse connection reaches the cache', async () => {
  const api = fakeApi()
  const browse = createBrowseStore(api)
  const dropped: string[] = []
  const store = createConnectionsStore(api, { onDropped: (id) => { dropped.push(id); browse.forget(id) } })
  assert.equal(store.isConnected('a'), false)
  assert.deepEqual(await store.connect('a'), { state: 'connected', info: { product: 'MySQL', version: '8.4.13', flavor: 'native', supported: true, minimumVersion: '8.0', stringEscapes: 'backslash' } })
  assert.equal(store.getSnapshot().browse.a?.state, 'connected')
  assert.equal(store.isConnected('a'), true)
  assert.equal((await store.connect('boom')).state, 'error')
  assert.equal(store.getSnapshot().browse.boom?.error?.code, 'database/connection-refused')
  assert.equal(store.isConnected('boom'), false)
  await store.disconnect('a')
  assert.deepEqual(api.disconnectCalls, ['a'])
  assert.equal(store.getSnapshot().browse.a, undefined)
  assert.deepEqual(dropped, ['a'])
  store.requestCreate()
  assert.deepEqual(store.getSnapshot().formRequest, { kind: 'create' })
  store.requestEdit('a')
  store.requestDelete('a')
  assert.deepEqual(store.getSnapshot().formRequest, { kind: 'edit', id: 'a' })
  assert.equal(store.getSnapshot().deleteRequest, 'a')
  store.clearRequests()
  assert.equal(store.getSnapshot().formRequest, null)
  assert.equal(store.getSnapshot().deleteRequest, null)
})

test('browse: databases, tables and sessions load lazily per connection, keep their errors, and are forgotten with the connection', async () => {
  const api = fakeApi({ browse: { databases: [{ name: 'app', defaultCharacterSet: 'utf8mb4' }] } })
  api.listTables = async () => { api.listCalls.push('tables:a:app'); return { ok: false, error: { code: 'database/unsupported', message: 'no metadata', details: {} } } }
  const store = createBrowseStore(api)
  await store.loadDatabases('a')
  assert.deepEqual(store.getSnapshot().a?.databases, [{ name: 'app', defaultCharacterSet: 'utf8mb4' }])
  await store.loadTables('a', 'app')
  assert.equal(store.getSnapshot().a?.tablesErrors.app?.code, 'database/unsupported')
  assert.equal(store.getSnapshot().a?.loadingTables.app, false)
  await store.loadSessions('a')
  assert.deepEqual(store.getSnapshot().a?.sessions, [])
  assert.deepEqual(api.listCalls, ['databases:a', 'tables:a:app', 'sessions:a'])
  store.forget('a')
  assert.equal(store.getSnapshot().a, undefined)
})

test('browse: a table description and its DDL load per table, keep their errors, and are forgotten with the connection', async () => {
  const description: TableDescription = {
    database: 'app', table: 'orders', kind: 'table', comment: '', rowIdentity: 'primary-key', foreignKeys: [],
    columns: [{ name: 'id', ordinal: 1, type: 'int', nullable: false, defaultValue: null, extra: 'auto_increment', comment: '', primaryKeyPosition: 1 }],
    indexes: [{ name: 'PRIMARY', kind: 'primary', method: 'BTREE', columns: ['id'], comment: '' }],
  }
  const api = fakeApi({ browse: { description } })
  api.getDdl = async (id, ref) => { api.listCalls.push(`ddl:${id}:${ref.database}.${ref.table}`); return { ok: false, error: { code: 'database/unsupported', message: 'no DDL', details: {} } } }
  const store = createBrowseStore(api)
  const key = tableKey({ database: 'app', table: 'orders' })
  assert.notEqual(key, tableKey({ database: 'app.orders', table: '' }), 'a dotted database name cannot collide with a dotted table name')
  assert.notEqual(key, tableKey({ database: 'app', schema: 'orders', table: '' }), 'a dotted schema name cannot collide with a dotted table name')
  assert.notEqual(key, tableKey({ database: 'app', schema: 'public', table: 'orders' }), 'a table with and without a schema are different keys')
  await store.loadDescription('a', { database: 'app', table: 'orders' })
  assert.deepEqual(store.getSnapshot().a?.descriptions[key], description)
  assert.equal(store.getSnapshot().a?.loadingDescriptions[key], false)
  await store.loadDdl('a', { database: 'app', table: 'orders' })
  assert.equal(store.getSnapshot().a?.ddlErrors[key]?.code, 'database/unsupported')
  assert.equal(store.getSnapshot().a?.ddls[key], undefined)
  assert.deepEqual(api.listCalls, ['describe:a:app.orders', 'ddl:a:app.orders'])
  store.forget('a')
  assert.equal(store.getSnapshot().a, undefined)
})

test('browse: the editor namespace lists every table the connection has shown and the columns of those opened, with schema-qualified names', async () => {
  const api = fakeApi({ browse: {
    tables: [{ schema: 'public', name: 'orders', kind: 'table' }, { schema: 'public', name: 'customers', kind: 'table' }],
    description: { database: 'app', schema: 'public', table: 'orders', kind: 'table', comment: '', rowIdentity: 'none', indexes: [], foreignKeys: [],
      columns: [{ name: 'id', ordinal: 1, type: 'int', nullable: false, defaultValue: null, extra: '', comment: '' }] },
  } })
  const store = createBrowseStore(api)
  assert.deepEqual(sqlNamespaceOf(undefined), {})
  await store.loadTables('a', 'app')
  await store.loadDescription('a', { database: 'app', schema: 'public', table: 'orders' })
  assert.deepEqual(sqlNamespaceOf(store.getSnapshot().a), { app: { 'public.orders': ['id'], 'public.customers': [] } })
})

test('editor: the strip starts empty, a connection tab opens once per connection, open SQL titles never repeat, and every tab may close', () => {
  let n = 0
  const store = createEditorStore(() => `t${++n}`)
  assert.deepEqual(store.getSnapshot(), { tabs: [], activeId: null }, 'no sample tab appears on its own')
  assert.equal(store.active(), undefined)
  const id = store.openConnection('c1', 'local84')
  assert.equal(store.active()?.kind, 'connection')
  assert.equal(store.openConnection('c1', 'renamed'), id)
  assert.equal(store.getSnapshot().tabs.find((tab) => tab.id === id)?.title, 'renamed')
  const first = store.addTab()
  assert.equal(store.getSnapshot().tabs.find((tab) => tab.id === first)?.title, 'SQL 1')
  const second = store.addTab()
  assert.equal(store.getSnapshot().tabs.find((tab) => tab.id === second)?.title, 'SQL 2')
  store.closeConnectionTabs('c1')
  assert.equal(store.getSnapshot().tabs.some((tab) => tab.kind === 'connection'), false)
  assert.equal(store.getSnapshot().activeId, second)
  store.closeTab(second)
  const reused = store.addTab()
  assert.equal(store.getSnapshot().tabs.find((tab) => tab.id === reused)?.title, 'SQL 2', 'a number no longer open may be reused')
  const third = store.addTab()
  assert.equal(store.getSnapshot().tabs.find((tab) => tab.id === third)?.title, 'SQL 3', 'a number still open is not')
  store.closeTab(store.getSnapshot().tabs[0]!.id)
  store.closeTab(third)
  store.closeTab(reused)
  assert.deepEqual(store.getSnapshot(), { tabs: [], activeId: null }, 'closing the last tab leaves an empty strip, nothing is re-created')
  assert.equal(store.openSql('SELECT 1'), 't6', 'SQL still finds a tab: a new one')
  assert.deepEqual(store.getSnapshot().tabs.map((tab) => (tab.kind === 'sql' ? tab.text : tab.title)), ['SELECT 1'])
})

test('editor: a saved strip is restored only into an empty store, drops tabs the keeper refuses, and snapshots what is there', () => {
  let n = 0
  const store = createEditorStore(() => `t${++n}`)
  const sql = { kind: 'sql', id: 'a', title: 'SQL 1', text: 'SELECT 1', database: { connectionId: 'c1', name: 'app' } } as const
  const empty = { kind: 'sql', id: 'c', title: 'SQL 2', text: '', database: null } as const
  const layout = { tabs: [sql, { kind: 'connection', id: 'b', title: 'gone', connectionId: 'c9' } as const, empty], activeId: 'b' }
  store.restore(layout, (tab) => tab.kind !== 'connection')
  assert.deepEqual(store.getSnapshot(), { tabs: [sql, empty], activeId: 'c' }, 'the active tab fell back to the last kept one')
  assert.deepEqual(store.snapshot(), { tabs: [sql, empty], activeId: 'c' })
  // A store with tabs of its own is left alone, whatever was saved.
  store.restore({ tabs: [{ kind: 'sql', id: 'z', title: 'SQL 9', text: 'x', database: null }], activeId: 'z' })
  assert.equal(store.getSnapshot().tabs.length, 2)
  store.closeTab('a')
  store.closeTab('c')
  store.restore(null)
  store.restore(undefined)
  assert.deepEqual(store.getSnapshot(), { tabs: [], activeId: null })
  store.restore(layout)
  assert.equal(store.getSnapshot().activeId, 'b', 'without a keeper the saved active tab comes back as is')
})

test('connections: the search box filters by name / host / user / database / environment — words AND, case-insensitive; the store keeps the text (M4 round 5, D27)', async () => {
  const view = (id: string, patch: Partial<ConnectionView>): ConnectionView => ({
    id, name: id, engine: 'mysql', flavor: 'native', host: '127.0.0.1', port: 3306, user: 'root', database: 'app', auth: { kind: 'none' }, credentialConfigured: false, tls: 'disabled', readOnly: false, revision: 1, environment: '', color: 'neutral', ...patch,
  })
  const items = [
    view('prod-orders', { name: 'Orders PROD', host: 'db.prod.internal', user: 'app', database: 'orders', environment: 'prod', color: 'error' }),
    view('uat-orders', { name: 'orders uat', host: '10.0.0.2', user: 'readonly', database: 'orders', environment: 'uat', color: 'warn' }),
    view('local', { name: 'local84', host: '127.0.0.1', port: 3308, user: 'root', database: 'mysql' }),
  ]
  const names = (query: string) => filterConnections(items, query).map((item) => item.id)
  assert.deepEqual(names(''), items.map((item) => item.id), 'an empty query leaves the list alone (same order, same objects)')
  assert.deepEqual(names('   '), items.map((item) => item.id))
  assert.deepEqual(names('orders'), ['prod-orders', 'uat-orders'], 'name match is case-insensitive')
  assert.deepEqual(names('PROD'), ['prod-orders'], 'the environment label is searchable')
  assert.deepEqual(names('orders uat'), ['uat-orders'], 'words AND across fields')
  assert.deepEqual(names('3308 root'), ['local'], 'port and user are fields too')
  assert.deepEqual(names('readonly'), ['uat-orders'], 'user match')
  assert.deepEqual(names('nothing'), [])
  const api = fakeApi({ connections: items })
  const store = createConnectionsStore(api)
  await store.load()
  assert.equal(store.getSnapshot().query, '')
  assert.equal(store.filtered().length, 3)
  store.setQuery('prod')
  assert.deepEqual(store.filtered().map((item) => item.id), ['prod-orders'])
  store.setQuery('prod')
  assert.equal(store.getSnapshot().query, 'prod', 'setting the same text does not churn the snapshot')
  store.setQuery('')
  assert.equal(store.filtered().length, 3)
})
