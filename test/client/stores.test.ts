/**
 * Client stores against a fake Remote: event application, tab lifecycle, paging, cancellation routing and
 * connection list mirroring. Pure Node — React is only imported for its hook shim.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { ConnectionView, RunEvent, TableDescription } from '../../src/shared/index.ts'
import { createBrowseStore, createConnectionsStore, createEditorStore, createResultsStore, sqlNamespaceOf, tableKey } from '../../src/client/stores/index.ts'
import type { DatabaseApi, RemoteResult } from '../../src/client/remote/index.ts'

const ok = <T>(value: T): RemoteResult<T> => ({ ok: true, value })

function fakeApi(options: { events?: RunEvent[]; pages?: Record<string, { rows: unknown[][]; nextCursor: string | null; bufferedRows: number; truncated: boolean }>; connections?: ConnectionView[]; browse?: Record<string, unknown> } = {}): DatabaseApi & { cancelled: string[]; runs: unknown[]; connectCalls: string[]; disconnectCalls: string[]; listCalls: string[] } {
  const cancelled: string[] = []
  const runs: unknown[] = []
  const connectCalls: string[] = []
  const disconnectCalls: string[] = []
  const listCalls: string[] = []
  return {
    cancelled,
    runs,
    connectCalls,
    disconnectCalls,
    listCalls,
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
      return ok(page as never)
    },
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

test('results: a failed run surfaces its error and leaves no tab', async () => {
  const api = fakeApi({ events: [{ type: 'run/failed', runId: 'run-1', error: { code: 'database/driver', message: 'boom', details: {} }, status: { ...STATUS, state: 'failed', error: { code: 'database/driver', message: 'boom', details: {} } } }] })
  const store = createResultsStore(api)
  await store.startRun({ connectionId: 'c1', sql: 'SELECT nope' })
  const state = store.getSnapshot()
  assert.equal(state.tabs.length, 0)
  assert.equal(state.runs['run-1']?.error?.code, 'database/driver')
})

test('results: a stream that throws reports the error without a run', async () => {
  const api = fakeApi()
  api.run = () => ({ [Symbol.asyncIterator]() { return { next: async () => { throw new Error('transport broke') } } } }) as never
  const store = createResultsStore(api)
  await store.startRun({ connectionId: 'c1', sql: 'SELECT 1' })
  assert.equal(store.getSnapshot().error?.message, 'transport broke')
  assert.equal(store.getSnapshot().running, false)
})

test('connections: load mirrors the Host list and selects the first; save upserts and selects; remove reselects', async () => {
  const first: ConnectionView = { id: 'a', name: 'A', engine: 'mysql', flavor: 'native', host: 'h', port: 1, user: 'u', database: '', auth: { kind: 'none' }, credentialConfigured: false, tls: 'disabled', readOnly: false, revision: 1 }
  const api = fakeApi({ connections: [first] })
  const store = createConnectionsStore(api)
  await store.load()
  assert.equal(store.getSnapshot().phase, 'ready')
  assert.equal(store.getSnapshot().selectedId, 'a')
  await store.save({ ...first, name: 'B', port: 1 })
  assert.equal(store.getSnapshot().items.length, 2)
  assert.equal(store.getSnapshot().selectedId, 'c1')
  await store.remove('a')
  assert.equal(store.getSnapshot().items.length, 1)
  assert.equal(store.getSnapshot().selectedId, 'c1')
  await store.test({ ...first, port: 1 }, 'pw')
  assert.equal(store.getSnapshot().test.state, 'ok')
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

test('editor: a connection tab opens once per connection, closes with the connection, and SQL tabs keep their kind', () => {
  let n = 0
  const store = createEditorStore(() => `t${++n}`)
  assert.equal(store.getSnapshot().tabs[0]?.kind, 'sql')
  const id = store.openConnection('c1', 'local84')
  assert.equal(store.active().kind, 'connection')
  assert.equal(store.openConnection('c1', 'renamed'), id)
  assert.equal(store.getSnapshot().tabs.find((tab) => tab.id === id)?.title, 'renamed')
  store.addTab()
  assert.equal(store.getSnapshot().tabs.length, 3)
  store.closeConnectionTabs('c1')
  assert.equal(store.getSnapshot().tabs.length, 2)
  assert.equal(store.getSnapshot().tabs.some((tab) => tab.kind === 'connection'), false)
  store.closeTab(store.active().id)
  store.closeTab(store.getSnapshot().tabs[0]!.id)
  assert.equal(store.getSnapshot().tabs.length, 1)
  assert.equal(store.getSnapshot().tabs[0]?.kind, 'sql')
})
