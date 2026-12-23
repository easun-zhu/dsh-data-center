import assert from 'node:assert/strict'
import test from 'node:test'
import type { ConnectRequest, ContinueRequest, DriverError, ExecuteRequest } from '@dsh-data-center/driver-sdk/runtime'
import { driverId, productId } from '@dsh-data-center/driver-sdk/wire'
import { runContractSuite } from '@dsh-data-center/driver-sdk/contract'
import type { EditBuildRequest, ProductManifest } from '@dsh-data-center/driver-sdk/wire'
import type { PostgresClientConfig, PostgresClientLike, PostgresQueryConfig, PostgresQueryResult } from '../../packages/driver-postgres/src/client.ts'
import { createPostgresProductRuntime, parsePostgresOptions, sslOption } from '../../packages/driver-postgres/src/runtime.ts'
import { PostgresSession } from '../../packages/driver-postgres/src/session.ts'
import { contribution } from '../../packages/driver-postgres/src/index.ts'
import { paginateRead } from '../../packages/driver-postgres/src/dialect.ts'

type Handler = (config: PostgresQueryConfig) => Promise<PostgresQueryResult> | PostgresQueryResult

class FakeClient implements PostgresClientLike {
  readonly queries: PostgresQueryConfig[] = []
  readonly listeners = new Map<string, (error: unknown) => void>()
  handler: Handler
  connectCalls = 0
  endCalls = 0
  connectGate: Promise<void> | undefined
  connectError: unknown

  constructor(handler: Handler = () => emptyResult()) { this.handler = handler }

  async connect(): Promise<void> {
    this.connectCalls += 1
    if (this.connectGate !== undefined) await this.connectGate
    if (this.connectError !== undefined) throw this.connectError
  }
  async end(): Promise<void> { this.endCalls += 1 }
  on(event: string, listener: (error: unknown) => void): this { this.listeners.set(event, listener); return this }
  async query(config: PostgresQueryConfig): Promise<PostgresQueryResult> {
    this.queries.push(config)
    return await this.handler(config)
  }
}

function emptyResult(): PostgresQueryResult { return { rows: [], fields: [], rowCount: 0, command: null } }
function result(rows: unknown[][], fields: { name: string; dataTypeID: number }[] = [], extra: Partial<PostgresQueryResult> = {}): PostgresQueryResult {
  return { rows, fields, rowCount: rows.length, command: 'SELECT', ...extra }
}
const SIGNAL = new AbortController().signal

function makeSession(client: PostgresClientLike, options: { pid?: number; access?: 'read-only' | 'read-write'; createCancelClient?: () => PostgresClientLike } = {}): PostgresSession {
  return new PostgresSession({
    client, pid: options.pid ?? 42, access: options.access ?? 'read-write', defaultNamespace: ['public'],
    createCancelClient: options.createCancelClient ?? (() => { throw new Error('no cancel client expected') }),
  })
}

function executeRequest(sql: string, extra: Partial<ExecuteRequest> = {}): ExecuteRequest {
  return { sql, maxRows: 10, fetchSize: 10, offset: 0, continuable: true, signal: SIGNAL, ...extra }
}

function connectRequest(extra: Partial<ConnectRequest> = {}): ConnectRequest {
  return {
    connectionId: 'conn-1', revision: 1, driverId: driverId('postgres'), productId: productId('postgres'),
    options: { host: 'db.example', port: 5432, user: 'u', database: 'd', ssl: 'prefer' }, secrets: { password: 'pw' },
    namespace: ['public'], access: 'read-only', timeouts: { connectMs: 1000, statementMs: 1000 }, signal: new AbortController().signal,
    ...extra,
  }
}

test('postgres session execute: plain SELECT is wrapped, capped, decoded and continued by stored offset', async () => {
  const fields = [{ name: 'id', dataTypeID: 23 }, { name: 'big', dataTypeID: 20 }]
  const responses: PostgresQueryResult[] = [
    result([[1, '9007199254740993'], [2, '9007199254740994'], [3, '9007199254740995']], fields),
    result([[3, '9007199254740995']], fields),
  ]
  const client = new FakeClient(() => {
    const next = responses.shift()
    if (next === undefined) throw new Error('unexpected extra query')
    return next
  })
  const session = makeSession(client)
  const outcome = await session.execute(executeRequest('SELECT id, big FROM big', { maxRows: 2 }))
  assert.equal(client.queries[0]!.text, 'SELECT * FROM (SELECT id, big FROM big) AS "dc_page" LIMIT 3 OFFSET 0')
  assert.equal(client.queries[0]!.rowMode, 'array')
  assert.equal(client.queries[0]!.queryMode, 'extended')
  assert.deepEqual(client.queries[0]!.values, [])
  assert.notEqual(client.queries[0]!.types, undefined)
  assert.deepEqual(outcome.columns.map((column) => [column.name, column.nativeType, column.logicalType, column.editable]), [
    ['id', 'int4', 'integer', true], ['big', 'int8', 'integer', true],
  ])
  assert.equal(outcome.rows.length, 2)
  assert.deepEqual(outcome.rows[0], [{ kind: 'number', value: 1 }, { kind: 'int64', value: '9007199254740993' }])
  assert.equal(outcome.hasMore, true)
  assert.equal(outcome.continuation, true)

  const more: Awaited<ReturnType<PostgresSession['continuation']['fetch']>> = await session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL })
  assert.equal(client.queries[1]!.text, 'SELECT * FROM (SELECT id, big FROM big) AS "dc_page" LIMIT 3 OFFSET 2')
  assert.equal(more.rows.length, 1)
  assert.equal(more.hasMore, false)
  assert.deepEqual(more.rows[0], [{ kind: 'number', value: 3 }, { kind: 'int64', value: '9007199254740995' }])
  const exhausted = await session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL })
  assert.deepEqual(exhausted, { rows: [], hasMore: false })
  assert.equal(client.queries.length, 2)
  await session.continuation.close()
  await session.close()
})

test('postgres session execute: request.offset is used, subsequent fetch honours request.maxRows, column drift is rejected', async () => {
  const fields = [{ name: 'id', dataTypeID: 23 }]
  const responses = [result([[6], [7], [8]], fields), result([[8], [9]], fields)]
  const client = new FakeClient(() => responses.shift()!)
  const session = makeSession(client)
  const first = await session.execute(executeRequest('SELECT id FROM t', { maxRows: 2, offset: 5 }))
  assert.equal(client.queries[0]!.text, 'SELECT * FROM (SELECT id FROM t) AS "dc_page" LIMIT 3 OFFSET 5')
  assert.equal(first.hasMore, true)
  const next = await session.continuation.fetch({ maxRows: 1, fetchSize: 1, signal: SIGNAL } satisfies ContinueRequest)
  assert.equal(client.queries[1]!.text, 'SELECT * FROM (SELECT id FROM t) AS "dc_page" LIMIT 2 OFFSET 7')
  assert.deepEqual(next.rows, [[{ kind: 'number', value: 8 }]])
  assert.equal(next.hasMore, true)
  // A later fetch whose column list changed must not silently return misaligned rows.
  responses.push(result([[9]], [{ name: 'other', dataTypeID: 25 }]))
  await assert.rejects(() => session.continuation.fetch({ maxRows: 1, fetchSize: 1, signal: SIGNAL }),
    (error: unknown) => (error as DriverError).driverCode === 'DC_CONTINUATION_COLUMNS')
  await session.continuation.close()
  await session.close()
})

test('postgres session execute: non-wrappable SQL, bound parameters, DML results and non-continuable reads', async () => {
  const run = async (sql: string, response: PostgresQueryResult, extra: Partial<ExecuteRequest> = {}) => {
    const calls: PostgresQueryConfig[] = []
    const client = new FakeClient((config) => { calls.push(config); return response })
    const session = makeSession(client)
    const outcome = await session.execute(executeRequest(sql, extra))
    await session.close()
    return { calls, outcome }
  }
  const command = await run('UPDATE t SET x = 1', result([], [], { rowCount: 5, command: 'UPDATE' }))
  assert.equal(command.calls[0]!.text, 'UPDATE t SET x = 1')
  assert.equal(command.outcome.affectedRows, 5)
  assert.deepEqual(command.outcome.columns, [])
  assert.equal(command.outcome.hasMore, false)
  assert.equal(command.outcome.continuation, false)

  const returning = await run('INSERT INTO t VALUES (1) RETURNING id', result([[1], [2], [3]], [{ name: 'id', dataTypeID: 23 }], { rowCount: 3, command: 'INSERT' }), { maxRows: 1 })
  assert.equal(returning.calls[0]!.text, 'INSERT INTO t VALUES (1) RETURNING id')
  assert.equal(returning.outcome.rows.length, 3)
  assert.equal(returning.outcome.hasMore, false)
  assert.equal(returning.outcome.continuation, false)
  assert.equal(returning.outcome.affectedRows, 3)

  const withQuery = await run('WITH x AS (SELECT 1) SELECT * FROM x', result([[1], [2], [3]], [{ name: 'id', dataTypeID: 23 }]), { maxRows: 1 })
  assert.equal(withQuery.calls[0]!.text, 'WITH x AS (SELECT 1) SELECT * FROM x')
  assert.equal(withQuery.outcome.rows.length, 3)
  assert.equal(withQuery.outcome.hasMore, false)

  const parameterised = await run('SELECT * FROM t WHERE id = $1', result([[7]], [{ name: 'id', dataTypeID: 23 }]), { maxRows: 1, params: [{ kind: 'int64', value: '7' }] })
  assert.equal(parameterised.calls[0]!.text, 'SELECT * FROM t WHERE id = $1')
  assert.deepEqual(parameterised.calls[0]!.values, ['7'])
  assert.equal(parameterised.outcome.rows.length, 1)
  assert.equal(parameterised.outcome.continuation, false)

  const explain = await run('EXPLAIN SELECT 1', result([['Seq Scan']], [{ name: 'QUERY PLAN', dataTypeID: 25 }]), { maxRows: 1 })
  assert.equal(explain.calls[0]!.text, 'EXPLAIN SELECT 1')
  assert.equal(explain.outcome.rows.length, 1)

  const notContinuable = await run('SELECT * FROM big', result([[1], [2], [3]], [{ name: 'id', dataTypeID: 23 }]), { maxRows: 2, continuable: false })
  assert.equal(notContinuable.calls[0]!.text, 'SELECT * FROM (SELECT * FROM big) AS "dc_page" LIMIT 3 OFFSET 0')
  assert.equal(notContinuable.outcome.rows.length, 2)
  assert.equal(notContinuable.outcome.hasMore, true)
  assert.equal(notContinuable.outcome.continuation, false)
})

test('postgres transactions: pg client status is authoritative, errors keep the transaction open and COMMIT closes it', async () => {
  let status: 'I' | 'T' | 'E' = 'I'
  const client = new FakeClient((config) => {
    const sql = config.text
    if (sql === 'BEGIN') { status = 'T'; return result([], [], { command: 'BEGIN' }) }
    if (sql === 'COMMIT' || sql === 'ROLLBACK') { status = 'I'; return result([], [], { command: sql }) }
    if (sql.includes('bad')) { if (status !== 'I') status = 'E'; throw Object.assign(new Error('syntax error'), { code: '42601' }) }
    return result([[1]], [{ name: 'x', dataTypeID: 23 }])
  }) as FakeClient & { getTransactionStatus?: () => string }
  client.getTransactionStatus = () => status
  const session = makeSession(client)
  assert.equal(await session.transaction.inTransaction(), false)
  await session.transaction.begin(SIGNAL)
  assert.equal(await session.transaction.inTransaction(), true)
  assert.equal(client.queries.at(-1)!.text, 'BEGIN')
  await assert.rejects(() => session.execute(executeRequest('SELECT bad FROM t', { params: [{ kind: 'int64', value: '1' }] })),
    (error: unknown) => (error as { code?: string }).code === '42601')
  assert.equal(status, 'E')
  assert.equal(await session.transaction.inTransaction(), true)
  await session.transaction.rollback(SIGNAL)
  assert.equal(await session.transaction.inTransaction(), false)
  await session.transaction.begin(SIGNAL)
  await session.transaction.commit(SIGNAL)
  assert.equal(await session.transaction.inTransaction(), false)
  assert.equal(client.queries.at(-1)!.text, 'COMMIT')
  await session.close()
})

test('postgres transactions: fallback flag tracks BEGIN/COMMIT/ROLLBACK and errors without getTransactionStatus', async () => {
  const client = new FakeClient((config) => {
    if (config.text.includes('bad')) throw new Error('boom')
    return emptyResult()
  })
  const session = makeSession(client)
  await session.execute(executeRequest('BEGIN'))
  assert.equal(await session.transaction.inTransaction(), true)
  await assert.rejects(() => session.execute(executeRequest('SELECT bad FROM t', { params: [{ kind: 'int64', value: '1' }] })))
  assert.equal(await session.transaction.inTransaction(), true)
  await session.execute(executeRequest('ROLLBACK TO SAVEPOINT s'))
  assert.equal(await session.transaction.inTransaction(), true)
  await session.execute(executeRequest('ROLLBACK'))
  assert.equal(await session.transaction.inTransaction(), false)
  await session.execute(executeRequest('START TRANSACTION'))
  assert.equal(await session.transaction.inTransaction(), true)
  await session.execute(executeRequest('COMMIT'))
  assert.equal(await session.transaction.inTransaction(), false)
  await session.close()
})

test('postgres cancel: second client calls pg_cancel_backend(pid), repeats are safe and unconfirmed cancel invalidates', async () => {
  const primary = new FakeClient()
  const cancelClients: FakeClient[] = []
  const session = makeSession(primary, {
    createCancelClient: () => {
      const killer = new FakeClient(() => result([[true]]))
      cancelClients.push(killer)
      return killer
    },
  })
  // An idle backend is never cancelled: no killer connection is dialled at all.
  await session.cancel('user')
  assert.equal(cancelClients.length, 0)
  await session.close()
  await session.cancel('user')
  assert.equal(cancelClients.length, 0)

  const badPrimary = new FakeClient()
  const badRunning = new FakeClient(() => new Promise<PostgresQueryResult>(() => undefined))
  // The server reports the wrapped statement the session actually sent for a plain read.
  const bad = makeSession(badRunning, { createCancelClient: () => scriptedKiller(paginateRead('SELECT pg_sleep(10)', 10, 0), false) })
  const badPending = bad.execute(executeRequest('SELECT pg_sleep(10)'))
  await new Promise<void>((resolve) => setImmediate(resolve))
  await bad.cancel('user')
  assert.equal(badPrimary.queries.length, 0)
  await assert.rejects(() => bad.execute(executeRequest('SELECT 1')), (error: unknown) =>
    (error as DriverError).kind === 'protocol' && (error as DriverError).driverCode === 'DC_SESSION_INVALIDATED')
  void badPending.catch(() => undefined)
  await bad.close()
})

/** A killer client whose pg_stat_activity answer is scripted; records every pg_cancel_backend call. */
function scriptedKiller(runningQuery: string | null, confirmed: boolean = true): FakeClient & { cancels: { pid: number }[] } {
  const cancels: { pid: number }[] = []
  const killer = new FakeClient((query) => {
    if (query.text.includes('pg_stat_activity')) return result(runningQuery === null ? [] : [[runningQuery]])
    if (query.text.includes('pg_cancel_backend')) { cancels.push({ pid: query.values[0] as number }); return result([[confirmed]]) }
    throw new Error(`unexpected killer query: ${query.text}`)
  }) as FakeClient & { cancels: { pid: number }[] }
  killer.cancels = cancels
  return killer
}

test('postgres cancel: aborting an in-flight execute rejects promptly and asks the cancel connection to stop the backend', async () => {
  const primary = new FakeClient(() => new Promise<PostgresQueryResult>(() => undefined))
  const killer = scriptedKiller(paginateRead('SELECT pg_sleep(10)', 10, 0))
  const session = makeSession(primary, { createCancelClient: () => killer })
  const controller = new AbortController()
  const pending = session.execute(executeRequest('SELECT pg_sleep(10)', { signal: controller.signal }))
  await new Promise<void>((resolve) => setImmediate(resolve))
  controller.abort()
  await assert.rejects(pending, (error: unknown) => (error as DriverError).kind === 'cancelled')
  for (let index = 0; index < 20 && killer.cancels.length === 0; index += 1) await new Promise<void>((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(killer.cancels, [{ pid: 42 }])
  assert.equal(killer.queries[0]!.text.includes('pg_stat_activity'), true)
  await session.close()
})

test('postgres cancel: a statement that finished before the killer connected is not cancelled, the next one is left alone', async () => {
  // The first statement never answers on its own; it is released only after cancel() took its snapshot.
  let release!: (value: PostgresQueryResult) => void
  const gate = new Promise<PostgresQueryResult>((resolve) => { release = resolve })
  const primary = new FakeClient((query) => (query.text === 'SELECT first' ? gate : new Promise<PostgresQueryResult>(() => undefined)))
  const killer = scriptedKiller('SELECT second')
  const session = makeSession(primary, { createCancelClient: () => killer })
  const first = session.execute(executeRequest('SELECT first', { params: [{ kind: 'int64', value: '1' }] }))
  await new Promise<void>((resolve) => setImmediate(resolve))
  const cancelling = session.cancel('user')
  release(result([[1]], [{ name: 'x', dataTypeID: 23 }]))
  await first
  const second = session.execute(executeRequest('SELECT second', { params: [{ kind: 'int64', value: '1' }] }))
  await cancelling
  assert.deepEqual(killer.cancels, [])
  // The session was not invalidated by the skipped cancel and still answers.
  assert.equal((await session.transaction.inTransaction()), false)
  void second.catch(() => undefined)
  await session.close()
})

test('postgres probe: version, escape fact, read-only enforcement and feature gating', async () => {
  const row = (version: string, num: string, standard: string, tx: string) => result([[version, num, `PostgreSQL ${version} on x86_64`, standard, tx, tx, 'appdb', 'public', false]])
  // read-only access asked for `SET SESSION CHARACTERISTICS ... READ ONLY` at connect; the probe trusts the server.
  const session = makeSession(new FakeClient(() => row('17.2', '170002', 'on', 'on')), { access: 'read-only' })
  const ready = await session.probe(SIGNAL)
  assert.equal(ready.serverVersion, '17.2')
  assert.equal(ready.facts.readOnlyEnforcement, 'server')
  assert.equal(ready.facts.stringEscapes, 'standard')
  assert.equal(ready.facts.versionSupported, true)
  assert.equal(ready.facts.version, 'PostgreSQL 17.2 on x86_64')
  assert.equal(ready.facts.currentSchema, 'public')
  assert.equal(ready.features['query.execute']?.state, 'supported')
  assert.deepEqual(ready.features['result.continue'], { state: 'supported', limits: { mode: 'offset', stableOrderRequired: false } })
  assert.equal(ready.features['catalog.browse']?.state, 'supported')
  assert.equal(ready.features['planner.analyze']?.state, 'supported')
  assert.equal(ready.features['data.edit']?.state, 'unavailable')
  assert.equal((ready.features['data.edit'] as { reason?: string }).reason, 'configuration')

  const readWrite = makeSession(new FakeClient(() => row('17.2', '170002', 'off', 'off')), { access: 'read-write' })
  const rw = await readWrite.probe(SIGNAL)
  assert.equal(rw.facts.readOnlyEnforcement, 'policy-only')
  assert.equal(rw.facts.stringEscapes, 'backslash')
  assert.equal(rw.features['data.edit']?.state, 'supported')
  assert.equal(rw.facts.transactionReadOnly, 'off')

  // A server whose default transaction is read-only enforces read-only even for a read-write connection.
  const enforced = makeSession(new FakeClient(() => row('17.2', '170002', 'on', 'on')), { access: 'read-write' })
  assert.equal((await enforced.probe(SIGNAL)).facts.readOnlyEnforcement, 'server')

  const old = makeSession(new FakeClient(() => row('11.9', '110009', 'on', 'off')))
  const legacy = await old.probe(SIGNAL)
  assert.equal(legacy.facts.versionSupported, false)
  for (const feature of Object.values(legacy.features)) {
    assert.equal(feature.state, 'unavailable')
    assert.equal((feature as { reason?: string }).reason, 'version')
  }
})

test('postgres runtime connect: pg.Client config, PID query, read-only server setting and SSL mapping', async () => {
  const configs: PostgresClientConfig[] = []
  const clients: FakeClient[] = []
  const runtime = createPostgresProductRuntime({
    createClient: (config) => {
      configs.push(config)
      const client = new FakeClient((query) => {
        if (query.text === 'SELECT pg_backend_pid()') return result([[4242]])
        if (query.text === 'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY') return result([], [], { rowCount: null, command: 'SET' })
        return emptyResult()
      })
      clients.push(client)
      return client
    },
  })
  const session = await runtime.connect(connectRequest())
  assert.equal(configs.length, 1)
  assert.deepEqual(configs[0], {
    host: 'db.example', port: 5432, user: 'u', database: 'd', password: 'pw', ssl: { rejectUnauthorized: false },
    application_name: 'dsh-data-center', connectionTimeoutMillis: 1000,
  })
  assert.equal(clients[0]!.connectCalls, 1)
  assert.deepEqual(clients[0]!.queries.map((query) => query.text), [
    'SELECT pg_backend_pid()', 'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY', 'SET search_path TO "public"',
  ])
  assert.equal(clients[0]!.queries[0]!.rowMode, 'array')
  assert.equal(clients[0]!.queries[0]!.queryMode, 'extended')
  assert.ok(session.facets.catalog !== undefined && session.facets.planner !== undefined && session.facets.sessions !== undefined && session.facets.edit !== undefined)
  await session.close()
  await session.close()
  assert.equal(clients[0]!.endCalls, 1)

  const rwClients: FakeClient[] = []
  const rwRuntime = createPostgresProductRuntime({
    createClient: (config) => { const client = new FakeClient((query) => query.text === 'SELECT pg_backend_pid()' ? result([[77]]) : emptyResult()); rwClients.push(client); return client },
  })
  const rw = await rwRuntime.connect(connectRequest({ access: 'read-write', namespace: [], options: { host: 'h', port: 6543, user: 'u', database: 'd', ssl: 'disabled' } }))
  assert.deepEqual(rwClients[0]!.queries.map((query) => query.text), ['SELECT pg_backend_pid()'])
  assert.equal((rwClients[0] as unknown as { lastConfig?: unknown }).lastConfig, undefined)
  await rw.close()

  // The target's schema becomes the session search_path, so unqualified names resolve where the tab says.
  const nsClients: FakeClient[] = []
  const nsRuntime = createPostgresProductRuntime({
    createClient: () => { const client = new FakeClient((query) => query.text === 'SELECT pg_backend_pid()' ? result([[79]]) : emptyResult()); nsClients.push(client); return client },
  })
  const ns = await nsRuntime.connect(connectRequest({ access: 'read-write', namespace: ['app "quoted"'] }))
  assert.deepEqual(nsClients[0]!.queries.map((query) => query.text), ['SELECT pg_backend_pid()', 'SET search_path TO "app ""quoted"""'])
  await ns.close()
  const plainClients: FakeClient[] = []
  const plainRuntime = createPostgresProductRuntime({ createClient: () => { const client = new FakeClient((query) => query.text === 'SELECT pg_backend_pid()' ? result([[80]]) : emptyResult()); plainClients.push(client); return client } })
  const plain = await plainRuntime.connect(connectRequest({ access: 'read-write', namespace: [] }))
  assert.deepEqual(plainClients[0]!.queries.map((query) => query.text), ['SELECT pg_backend_pid()'], 'no namespace: the server default search_path applies')
  await plain.close()
  assert.deepEqual(sslOption('prefer'), { rejectUnauthorized: false })
  assert.equal(sslOption('disabled'), false)
  assert.equal(sslOption('require'), true)
})

test('postgres runtime: option validation, defaults, connect timeout and pre-aborted signal', async () => {
  const runtime = createPostgresProductRuntime({ createClient: () => new FakeClient() })
  const invalid = await runtime.validateConnection({
    driverId: driverId('postgres'), productId: productId('postgres'), options: { host: ' ', port: 70000, ssl: 'bogus' }, secrets: {}, readOnly: false,
  })
  assert.deepEqual(invalid.map((issue) => issue.path).sort(), ['database', 'host', 'port', 'ssl', 'user'])
  const valid = await runtime.validateConnection({
    driverId: driverId('postgres'), productId: productId('postgres'), options: { host: 'h', port: 5432, user: 'u', database: 'd', ssl: 'prefer' }, secrets: {}, readOnly: false,
  })
  assert.deepEqual(valid, [])
  assert.deepEqual(parsePostgresOptions({ user: 'u', database: 'd' }).values, { host: 'localhost', port: 5432, user: 'u', database: 'd', ssl: 'prefer' })
  assert.equal(parsePostgresOptions({ user: 'u', database: 'd', ssl: 'require' }).values?.ssl, 'require')

  const never = new FakeClient()
  never.connectGate = new Promise<void>(() => undefined)
  const slowRuntime = createPostgresProductRuntime({ createClient: () => never })
  const started = Date.now()
  await assert.rejects(() => slowRuntime.connect(connectRequest({ timeouts: { connectMs: 25, statementMs: 1000 } })), (error: unknown) =>
    (error as DriverError).kind === 'timeout' && (error as DriverError).driverCode === 'DC_CONNECT_TIMEOUT')
  assert.ok(Date.now() - started < 500)
  assert.equal(never.endCalls >= 1, true)

  const aborted = new AbortController()
  aborted.abort()
  let created = 0
  const abortRuntime = createPostgresProductRuntime({ createClient: () => { created += 1; return new FakeClient() } })
  await assert.rejects(() => abortRuntime.connect(connectRequest({ signal: aborted.signal })), (error: unknown) => (error as DriverError).kind === 'cancelled')
  assert.equal(created, 0)

  const authClient = new FakeClient()
  authClient.connectError = Object.assign(new Error('password authentication failed'), { code: '28P01' })
  const authRuntime = createPostgresProductRuntime({ createClient: () => authClient })
  await assert.rejects(() => authRuntime.connect(connectRequest()), (error: unknown) => authRuntime.classifyError(error).kind === 'auth')
})

test('driver contract suite: manifest, probe and facets agree for the postgres product', async () => {
  const probeRow = ['17.2', '170002', 'PostgreSQL 17.2 on x86_64', 'on', 'off', 'off', 'appdb', 'public', false]
  const plan = [{ Plan: { 'Node Type': 'Seq Scan', 'Total Cost': 42.5, 'Plan Rows': 10, 'Actual Rows': 4, 'Actual Total Time': 0.25 }, 'Execution Time': 0.5 }]
  const client = new FakeClient((query) => {
    if (query.text.startsWith('SELECT current_setting')) return result([probeRow])
    if (query.text.startsWith('EXPLAIN')) return result([[JSON.stringify(plan)]], [{ name: 'QUERY PLAN', dataTypeID: 114 }])
    if (query.text.includes('pg_stat_activity') || query.text.includes('pg_namespace') || query.text.includes('information_schema.tables') || query.text.includes('pg_proc')) return result([])
    if (query.text.includes('pg_class c JOIN pg_namespace')) return result([[16384, 'r', 'people table', 'public', 'people']])
    return emptyResult()
  })
  const session = makeSession(client)
  const edit: EditBuildRequest = {
    table: { namespace: ['public'], name: 'people' },
    columns: [{ name: 'id', ordinal: 1, nativeType: 'int4', logicalType: 'integer', nullable: false, editable: true, generated: false, identity: false }],
    rowIdentity: { columns: ['id'], kind: 'primary-key' },
    operation: { kind: 'update', key: { id: { kind: 'int64', value: '7' } }, values: { id: { kind: 'int64', value: '8' } } },
  }
  const report = await runContractSuite(contribution, {
    connect: async (product: ProductManifest) => { assert.equal(product.id, 'postgres'); return session },
    samples: { execute: { sql: 'SELECT 1' }, namespace: ['public'], explain: 'SELECT * FROM t', edit },
  })
  assert.equal(report.length, 1)
  assert.equal(report[0]!.serverVersion, '17.2')
  assert.equal(report[0]!.features.length, 13)
  for (const feature of report[0]!.features) {
    assert.equal(feature.facet, 'present', feature.id)
    assert.equal(feature.probeState, 'supported', feature.id)
  }
  for (const id of ['query.execute', 'transaction.managed', 'catalog.browse', 'catalog.routines', 'catalog.search', 'planner.estimated', 'session.list', 'data.edit']) {
    assert.equal(report[0]!.features.find((feature) => feature.id === id)?.exercised, true, `${id} should be exercised`)
  }
  assert.deepEqual(client.queries.filter((query) => query.text.startsWith('EXPLAIN')).map((query) => query.text), ['EXPLAIN (FORMAT JSON) SELECT * FROM t'])
})
