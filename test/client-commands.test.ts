/**
 * Client command layer contract: write flows are owned by commands, coordinate cross-store
 * updates (reload / select / notify) in one place, and expose the read/edit operations views use
 * instead of reaching the generated API client directly.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import type { SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import type { ConnectionTestResult, ConnectionView } from '../packages/data-center/src/shared/types.ts'
import { createConnectionCommands } from '../packages/data-center/src/client/commands/connections.ts'
import { createTableEditCommands } from '../packages/data-center/src/client/commands/table-edit.ts'
import { createCatalogCommands } from '../packages/data-center/src/client/commands/catalog.ts'
import { createBindingCommands } from '../packages/data-center/src/client/commands/bindings.ts'
import { createHistoryCommands } from '../packages/data-center/src/client/commands/history.ts'

test('connection commands own save/delete/import coordination across stores', async () => {
  const events: string[] = []
  const saved = { id: 'conn-1', name: 'db' } as ConnectionView
  let importFails = false
  const commands = createConnectionCommands({
    api: {
      saveConnection: async (input: { name: string }) => { events.push(`api.save:${input.name}`); return saved },
      testConnection: async () => ({ serverVersion: '1.2.3', probeMs: 5 }) as ConnectionTestResult,
      deleteConnection: async (id: string, revision: number) => { events.push(`api.delete:${id}:${revision}`) },
      exportConnections: async () => ({ format: 'dsh-data-center/connections', version: 3, exportedAt: 1, connections: [] }),
      importConnections: async () => {
        events.push('api.import')
        if (importFails) throw new Error('partial import failed')
        return { imported: [], skipped: [{ index: 0, name: 'bad', reason: 'invalid' }] }
      },
    } as never,
    ui: { notify: (message) => { events.push(`notify:${message.slice(0, 4)}`) } },
    reloadConnections: async () => { events.push('reload') },
    selectConnection: (id) => { events.push(`select:${id}`) },
  })

  assert.equal(await commands.save({ name: 'db', driverId: 'd', productId: 'p', options: {}, readOnly: false }), saved)
  assert.deepEqual(events, ['api.save:db', 'reload', 'select:conn-1', 'notify:已保存连'])

  events.length = 0
  await commands.remove({ id: 'conn-1', name: 'db', revision: 3 } as ConnectionView)
  assert.deepEqual(events, ['api.delete:conn-1:3', 'reload', 'notify:已删除连'])

  events.length = 0
  const tested = await commands.test({ driverId: 'd', productId: 'p', options: {} })
  assert.equal(tested.serverVersion, '1.2.3')
  assert.deepEqual(events, ['notify:连接测试'])

  events.length = 0
  await commands.importConnections({ format: 'dsh-data-center/connections', version: 3, exportedAt: 1, connections: [] }, { overwrite: true })
  assert.deepEqual(events, ['api.import', 'reload', 'notify:已导入 '])

  events.length = 0
  importFails = true
  await assert.rejects(() => commands.importConnections({ format: 'dsh-data-center/connections', version: 3, exportedAt: 1, connections: [] }, undefined), /partial import failed/)
  assert.deepEqual(events, ['api.import', 'reload'], 'a failed import still refreshes rows already written and does not notify success')
})

test('table-edit commands own the bounded row-load run and release its result', async () => {
  const calls: string[] = []
  const commands = createTableEditCommands({
    api: {
      startRun: async (request: { sql: string }) => { calls.push(`start:${request.sql}`); return { runId: 'run-1', state: 'running' } },
      cancelRun: async () => ({ accepted: true, state: 'stopping' }),
      watchRun: async function* () { calls.push('watch'); yield { type: 'run/terminal', state: 'completed', resultIds: ['res-1'] } },
      runStatus: async () => { throw new Error('not needed') },
      resultPage: async (request: { resultId: string; limit: number }) => { calls.push(`page:${request.resultId}:${request.limit}`); return { result: {} as never, rows: [[{ kind: 'int64', value: '1' }]], offset: 0 } },
      releaseRunResults: async (runId: string) => { calls.push(`release:${runId}`) },
      previewEditBatch: async (_batch: unknown) => { calls.push('preview'); return { previewId: 'pv-1', digest: 'd', statements: [] } as never },
      applyEdit: async (request: { previewId: string }) => { calls.push(`apply:${request.previewId}`); return { applied: true, affectedRows: 1, replayed: false } },
      resolveResultEdit: async () => { calls.push('resolve-result'); return { supported: false, reason: 'not-simple-select' } as const },
    } as never,
  })
  const authoring = { identifierQuote: '"' } as SqlAuthoringProfile
  const rows = await commands.loadRows({ target: { connectionId: 'c-1' }, object: { namespace: ['main'], name: 'items' }, authoring, maxRows: 200, maxMb: 16 }, new AbortController().signal)
  assert.deepEqual(rows, [[{ kind: 'int64', value: '1' }]])
  assert.deepEqual(calls, ['start:SELECT * FROM "main"."items";', 'watch', 'page:res-1:200', 'release:run-1'])

  calls.length = 0
  assert.deepEqual(await commands.resolveResult({ target: { connectionId: 'c-1' }, sql: 'SELECT 1', columns: ['1'] }), { supported: false, reason: 'not-simple-select' })
  await commands.previewBatch({ target: { connectionId: 'c-1' }, object: { namespace: [], name: 'items' }, operations: [] } as never)
  await commands.apply({ previewId: 'pv-1', digest: 'd' })
  assert.deepEqual(calls, ['resolve-result', 'preview', 'apply:pv-1'])
})

test('table-edit commands cancel a load run when the view aborts', async () => {
  let cancelCalls = 0
  let releaseCalls = 0
  let watching!: () => void
  const watchStarted = new Promise<void>((resolve) => { watching = resolve })
  const commands = createTableEditCommands({
    api: {
      startRun: async () => ({ runId: 'run-hang', state: 'running' }),
      cancelRun: async () => { cancelCalls += 1; return { accepted: true, state: 'stopping' } },
      watchRun: async function* (_runId: unknown, _afterSeq: unknown, signal: AbortSignal) {
        watching()
        yield { type: 'run/started', seq: 1, runId: 'run-hang', at: 1, generationId: 'g-1' }
        await new Promise<never>((_, reject) => {
          const abort = (): void => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          if (signal.aborted) abort()
          else signal.addEventListener('abort', abort, { once: true })
        })
      },
      runStatus: async () => { throw new Error('not needed') },
      resultPage: async () => { throw new Error('not needed') },
      releaseRunResults: async () => { releaseCalls += 1 },
      previewEditBatch: async () => { throw new Error('not needed') },
      applyEdit: async () => { throw new Error('not needed') },
    } as never,
  })
  const controller = new AbortController()
  const pending = commands.loadRows({ target: { connectionId: 'c-1' }, object: { namespace: [], name: 'items' }, authoring: { identifierQuote: '"' } as SqlAuthoringProfile, maxRows: 200, maxMb: 16 }, controller.signal)
  await watchStarted
  controller.abort()
  await assert.rejects(pending, (error: { name?: string }) => error.name === 'AbortError')
  assert.equal(cancelCalls, 1, 'aborting the view cancels the Host run')
  assert.equal(releaseCalls, 1, 'the result lease is always released')
})

test('table-edit row loads select described columns explicitly so an Oracle ROWID identity is present', async () => {
  let startedSql = ''
  const commands = createTableEditCommands({
    api: {
      startRun: async (request: { sql: string }) => { startedSql = request.sql; return { runId: 'run-1', state: 'running' } },
      cancelRun: async () => ({ accepted: true, state: 'cancelling' }),
      watchRun: async function* () { yield { type: 'run/terminal', state: 'completed', resultIds: ['res-1'] } },
      runStatus: async () => { throw new Error('not needed') },
      resultPage: async () => ({ rows: [[{ kind: 'text', value: '1' }, { kind: 'text', value: 'a' }, { kind: 'text', value: 'AAAR...' }]] }),
      releaseRunResults: async () => undefined,
      previewEditBatch: async () => { throw new Error('not needed') },
      applyEdit: async () => { throw new Error('not needed') },
    } as never,
  })
  const rows = await commands.loadRows({
    target: { connectionId: 'c-1' }, object: { namespace: ['main'], name: 'items' }, authoring: { identifierQuote: '"' } as SqlAuthoringProfile,
    maxRows: 200, maxMb: 16, columns: ['ID', 'NAME', 'ROWID'],
  }, new AbortController().signal)
  assert.equal(startedSql, 'SELECT "ID", "NAME", ROWID FROM "main"."items";')
  assert.equal(rows[0]?.length, 3)
})

test('catalog/binding/history commands map remote results for views', async () => {
  const catalogRequests: unknown[] = []
  const catalog = createCatalogCommands({
    api: {
      getDdl: async () => ({ ddl: 'CREATE TABLE x' }),
      listRoutines: async () => ({ items: [{ namespace: ['main'], name: 'p', kind: 'procedure' }, { namespace: ['main'], name: 'pkg', kind: 'package', hasBody: true }] }),
      getRoutineSource: async (_req: never) => ({ ref: { namespace: ['main'], name: 'p' }, source: 'BEGIN END' }),
      searchObjects: async (request: unknown) => { catalogRequests.push(['search', request]); return { items: [{ name: 'items', kind: 'table' }], maybeMore: true } },
      listServerSessions: async () => ({ items: [{ id: 1, self: true }] }),
      killServerSession: async (request: unknown) => { catalogRequests.push(['kill', request]) },
    } as never,
  })
  const target = { connectionId: 'c-1' } as never
  assert.equal(await catalog.getDdl(target, { namespace: ['main'], name: 'x' }), 'CREATE TABLE x')
  assert.deepEqual(await catalog.listRoutines(target), [{ namespace: ['main'], name: 'p', kind: 'procedure' }, { namespace: ['main'], name: 'pkg', kind: 'package', hasBody: true }])
  assert.equal((await catalog.getRoutineSource(target, { namespace: ['main'], name: 'p' })).source, 'BEGIN END')
  assert.deepEqual(await catalog.searchObjects(target, 'item', 10), { items: [{ name: 'items', kind: 'table' }], maybeMore: true })
  await catalog.searchObjects(target, 'item', 10, ['table', 'sequence'])
  assert.deepEqual(await catalog.listServerSessions(target), [{ id: 1, self: true }])
  await catalog.killServerSession(target, 2)
  await catalog.killServerSession(target, 3, 'cancel')
  assert.deepEqual(catalogRequests, [
    ['search', { target, text: 'item', limit: 10 }],
    ['search', { target, text: 'item', limit: 10, kinds: ['table', 'sequence'] }],
    ['kill', { target, sessionId: 2 }],
    ['kill', { target, sessionId: 3, mode: 'cancel' }],
  ], 'kinds and mode travel only when given')

  const bound: string[] = []
  const bindings = createBindingCommands({
    api: {
      listSessionBindings: async (sessionId: string) => [{ sessionId, connectionId: 'c-1' }],
      bindSession: async (input: { sessionId: string; connectionId: string }) => { bound.push(`bind:${input.sessionId}`); return { sessionId: input.sessionId, connectionId: input.connectionId, namespace: [], role: 'primary', schemaVersion: 1, boundAt: 1 } },
      removeSessionBinding: async (sessionId: string, connectionId: string) => { bound.push(`remove:${sessionId}:${connectionId}`) },
    } as never,
  })
  assert.deepEqual(await bindings.list('s-1'), [{ sessionId: 's-1', connectionId: 'c-1' }])
  await bindings.bind({ sessionId: 's-1', connectionId: 'c-1', role: 'primary' })
  await bindings.remove('s-1', 'c-1')
  assert.deepEqual(bound, ['bind:s-1', 'remove:s-1:c-1'])

  const history = createHistoryCommands({
    api: {
      listHistory: async (request: { limit: number }) => ({ items: [{ id: `h-${request.limit}` }] }),
      deleteHistory: async () => undefined,
    } as never,
  })
  assert.deepEqual(await history.list({ limit: 5 }), { items: [{ id: 'h-5' }] })
  await history.remove('h-5' as never)
})
