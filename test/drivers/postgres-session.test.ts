import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import type { ConnectRequest, ContinueRequest, DriverError, ExecuteRequest } from '@dsh-data-center/driver-sdk/runtime'
import { driverId, productId } from '@dsh-data-center/driver-sdk/wire'
import { runContractSuite } from '@dsh-data-center/driver-sdk/contract'
import type { EditBuildRequest, ProductManifest, ResultSet } from '@dsh-data-center/driver-sdk/wire'
import type {
  PostgresClientConfig, PostgresClientLike, PostgresCursorFactory, PostgresCursorLike, PostgresQueryConfig, PostgresQueryResult,
} from '../../packages/driver-postgres/src/client.ts'
import { createPostgresProductRuntime, parsePostgresOptions, sslOption, statementTimeoutMs } from '../../packages/driver-postgres/src/runtime.ts'
import { classifyError } from '../../packages/driver-postgres/src/errors.ts'
import { PostgresSession } from '../../packages/driver-postgres/src/session.ts'
import { contribution } from '../../packages/driver-postgres/src/index.ts'
import { postgresQueryTypes } from '../../packages/driver-postgres/src/codec.ts'
import { createPgCursor } from '../../packages/driver-postgres/src/cursor.ts'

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

/**
 * An in-memory portal over the FakeClient: the statement is executed once on the first read and
 * later reads slice the buffered rows. Exercises the session state machine; the pg-cursor adapter
 * itself is covered by its own test below.
 */
function fakeCursorFactory(client: FakeClient, log: string[] = []): PostgresCursorFactory {
  return (_client, text, values): PostgresCursorLike => {
    let rows: unknown[][] | undefined
    let fields: readonly { name: string; dataTypeID: number }[] = []
    let position = 0
    let closed = false
    return {
      get fields() { return fields },
      async read(count: number) {
        if (closed) throw new Error('read after close')
        log.push(`read:${count}`)
        if (rows === undefined) {
          const opened = await client.query({ text, values: [...values], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes })
          rows = opened.rows
          fields = opened.fields
        }
        const batch = rows.slice(position, position + count)
        position += batch.length
        return batch
      },
      async close() { if (!closed) { closed = true; log.push('close') } },
    }
  }
}

function makeSession(
  client: PostgresClientLike,
  options: { pid?: number; access?: 'read-only' | 'read-write'; createCancelClient?: () => PostgresClientLike; createCursor?: PostgresCursorFactory; statementTimeoutMs?: number } = {},
): PostgresSession {
  return new PostgresSession({
    client, pid: options.pid ?? 42, access: options.access ?? 'read-write', defaultNamespace: ['public'],
    createCancelClient: options.createCancelClient ?? (() => { throw new Error('no cancel client expected') }),
    createCursor: options.createCursor ?? (client instanceof FakeClient ? fakeCursorFactory(client) : undefined),
    ...(options.statementTimeoutMs === undefined ? {} : { statementTimeoutMs: options.statementTimeoutMs }),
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

test('postgres session execute: a plain SELECT runs once in a server-side portal and continues from the same cursor', async () => {
  const fields = [{ name: 'id', dataTypeID: 23 }, { name: 'big', dataTypeID: 20 }]
  const responses: PostgresQueryResult[] = [
    result([[1, '9007199254740993'], [2, '9007199254740994'], [3, '9007199254740995']], fields),
  ]
  const client = new FakeClient(() => {
    const next = responses.shift()
    if (next === undefined) throw new Error('continuing must not re-execute the statement')
    return next
  })
  const session = makeSession(client)
  const outcome = await session.execute(executeRequest('SELECT id, big FROM big', { maxRows: 2 }))
  assert.equal(client.queries[0]!.text, 'SELECT id, big FROM big', 'the portal executes the statement as written')
  assert.equal(client.queries[0]!.rowMode, 'array')
  assert.equal(client.queries[0]!.queryMode, 'extended')
  assert.deepEqual(client.queries[0]!.values, [])
  assert.notEqual(client.queries[0]!.types, undefined)
  const first = outcome.results[0]!
  assert.equal(first.kind, 'rows')
  assert.equal(outcome.results.length, 1)
  assert.equal(outcome.outParams, undefined)
  const page = first as Extract<ResultSet, { kind: 'rows' }>
  assert.deepEqual(page.columns.map((column) => [column.name, column.nativeType, column.logicalType, column.editable]), [
    ['id', 'int4', 'integer', true], ['big', 'int8', 'integer', true],
  ])
  assert.equal(page.rows.length, 2)
  assert.deepEqual(page.rows[0], [{ kind: 'number', value: 1 }, { kind: 'int64', value: '9007199254740993' }])
  assert.equal(page.hasMore, true)
  assert.equal(page.commandTag, 'SELECT', 'a suspended portal has no command tag yet; the leading keyword reports the statement')
  assert.deepEqual(page.warnings, [])

  const more: Awaited<ReturnType<PostgresSession['continuation']['fetch']>> = await session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL })
  assert.equal(more.rows.length, 1)
  assert.equal(more.hasMore, false)
  assert.deepEqual(more.rows[0], [{ kind: 'number', value: 3 }, { kind: 'int64', value: '9007199254740995' }])
  const exhausted = await session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL })
  assert.deepEqual(exhausted, { rows: [], hasMore: false })
  assert.equal(client.queries.length, 1)
  // The session exposes its dialect; PostgreSQL continues by cursor, never by re-querying with LIMIT/OFFSET.
  assert.equal(session.dialect.quoteIdentifier('a"b'), '"a""b"')
  assert.equal(session.dialect.paginateRead, undefined)
  await session.continuation.close()
  await session.continuation.close()
  await session.close()
})

test('postgres session cursor: each fetch honours its own maxRows, look-ahead survives uneven pages and offset never rewrites SQL', async () => {
  const fields = [{ name: 'id', dataTypeID: 23 }]
  const client = new FakeClient((config) => {
    assert.equal(config.text, 'SELECT id FROM t')
    return result([[1], [2], [3], [4], [5], [6], [7], [8]], fields)
  })
  const log: string[] = []
  const session = makeSession(client, { createCursor: fakeCursorFactory(client, log) })
  const first = await session.execute(executeRequest('SELECT id FROM t', { maxRows: 3, offset: 5 }))
  assert.equal(client.queries[0]!.text, 'SELECT id FROM t', 'cursor mode has no LIMIT/OFFSET wrapper, and offset is ignored like the other cursor drivers')
  const page = first.results[0] as Extract<ResultSet, { kind: 'rows' }>
  assert.deepEqual(page.rows, [[{ kind: 'number', value: 1 }], [{ kind: 'number', value: 2 }], [{ kind: 'number', value: 3 }]])
  assert.equal(page.hasMore, true)
  const one = await session.continuation.fetch({ maxRows: 1, fetchSize: 1, signal: SIGNAL } satisfies ContinueRequest)
  assert.deepEqual(one.rows, [[{ kind: 'number', value: 4 }]])
  assert.equal(one.hasMore, true)
  const rest = await session.continuation.fetch({ maxRows: 4, fetchSize: 4, signal: SIGNAL })
  assert.deepEqual(rest.rows, [[{ kind: 'number', value: 5 }], [{ kind: 'number', value: 6 }], [{ kind: 'number', value: 7 }], [{ kind: 'number', value: 8 }]])
  assert.equal(rest.hasMore, false)
  assert.equal(client.queries.length, 1, 'all batches came from one execution of the portal')
  assert.deepEqual(log, ['read:4', 'read:1', 'read:4', 'close'])
  assert.deepEqual(await session.continuation.fetch({ maxRows: 4, fetchSize: 4, signal: SIGNAL }), { rows: [], hasMore: false }, 'an exhausted cursor fetches nothing')
  await session.continuation.close()
  await session.close()
})

test('postgres session cursor: bound parameters ride the same portal and can continue', async () => {
  const fields = [{ name: 'id', dataTypeID: 23 }]
  const client = new FakeClient((config) => {
    assert.equal(config.text, 'SELECT id FROM t WHERE id >= $1')
    assert.deepEqual(config.values, ['7'])
    return result([[7], [8], [9]], fields)
  })
  const session = makeSession(client)
  const first = await session.execute(executeRequest('SELECT id FROM t WHERE id >= $1', { maxRows: 1, params: [{ kind: 'int64', value: '7' }] }))
  const page = first.results[0] as Extract<ResultSet, { kind: 'rows' }>
  assert.deepEqual(page.rows, [[{ kind: 'number', value: 7 }]])
  assert.equal(page.hasMore, true)
  const more = await session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL })
  assert.deepEqual(more.rows, [[{ kind: 'number', value: 8 }], [{ kind: 'number', value: 9 }]])
  assert.equal(more.hasMore, false)
  assert.equal(client.queries.length, 1)
  await session.continuation.close()
  await session.close()
})

test('postgres session cursor: an exhausted or non-continuable read closes its portal and still reports the rows left; other SQL cannot queue behind an open cursor', async () => {
  const fields = [{ name: 'id', dataTypeID: 23 }]
  const client = new FakeClient(() => result([[1], [2], [3]], fields))
  const log: string[] = []
  const session = makeSession(client, { createCursor: fakeCursorFactory(client, log) })
  const page = await session.execute(executeRequest('SELECT id FROM t', { maxRows: 2, continuable: false }))
  const cut = page.results[0] as Extract<ResultSet, { kind: 'rows' }>
  assert.equal(cut.rows.length, 2)
  assert.equal(cut.hasMore, true, 'hasMore is a data fact: the look-ahead row says the server has more even though the portal was not kept')
  assert.deepEqual(log, ['read:3', 'close'], 'a non-continuable read releases the portal immediately')
  assert.deepEqual(await session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL }), { rows: [], hasMore: false }, 'nothing is left to continue')

  log.length = 0
  await session.execute(executeRequest('SELECT id FROM t', { maxRows: 1 }))
  assert.deepEqual(log, ['read:2'])
  await assert.rejects(() => session.catalog.namespaces(SIGNAL),
    (error: unknown) => (error as DriverError).driverCode === 'DC_CURSOR_ACTIVE')

  // Transaction control and a new execute both release the suspended portal before running SQL.
  await session.transaction.rollback(SIGNAL)
  assert.deepEqual(log, ['read:2', 'close'])
  assert.equal(client.queries.at(-1)!.text, 'ROLLBACK')

  log.length = 0
  await session.execute(executeRequest('SELECT id FROM t', { maxRows: 1 }))
  await session.execute(executeRequest('SELECT id FROM t', { maxRows: 1 }))
  assert.deepEqual(log, ['read:2', 'close', 'read:2'])
  await session.continuation.close()
  assert.deepEqual(log, ['read:2', 'close', 'read:2', 'close'])
  // A single-page read that fits in maxRows closes its portal too.
  log.length = 0
  const fitting = await session.execute(executeRequest('SELECT id FROM t', { maxRows: 3 }))
  assert.equal((fitting.results[0] as Extract<ResultSet, { kind: 'rows' }>).hasMore, false)
  assert.deepEqual(log, ['read:4', 'close'])
  await session.close()
})

interface PgCursorInternals {
  submit(connection: unknown): void
  handleRowDescription(message: unknown): void
  handleDataRow(message: unknown): void
  handlePortalSuspended(): void
  handleCommandComplete(message: unknown): void
  handleReadyForQuery(): void
}

test('postgres cursor adapter: pg-cursor opens one named portal, fetches batches through it and closes it on the wire', async () => {
  const wireRows = [['1'], ['2'], ['3'], ['4'], ['5']]
  const descriptors = [{ name: 'id', tableID: 0, columnID: 1, dataTypeID: 23, dataTypeSize: 4, dataTypeModifier: -1, format: 'text' }]
  const open = () => {
    const emitter = new EventEmitter()
    const messages: string[] = []
    let cursor: PgCursorInternals | undefined
    let position = 0
    let described = false
    let portalName = ''
    let parsedText = ''
    let boundValues: unknown[] | null = null
    // This stands in for pg.Client + pg's Connection: it feeds protocol messages straight into the Cursor.
    const connection = Object.assign(emitter, {
      parse(message: { text: string }) { messages.push('parse'); parsedText = message.text },
      bind(message: { portal: string; values: unknown[] | null }) { messages.push('bind'); portalName = message.portal; boundValues = message.values },
      describe(message: { type: string; name: string }) { messages.push('describe'); assert.equal(message.name, portalName) },
      flush() { messages.push('flush') },
      execute(message: { portal: string; rows: number }) {
        messages.push(`execute:${message.rows}`)
        assert.equal(message.portal, portalName)
        queueMicrotask(() => {
          if (!described) {
            described = true
            cursor!.handleRowDescription({ fields: descriptors })
            emitter.emit('rowDescription', { fields: descriptors })
          }
          const batch = wireRows.slice(position, position + message.rows)
          position += batch.length
          for (const row of batch) cursor!.handleDataRow({ fields: row })
          if (position < wireRows.length) {
            cursor!.handlePortalSuspended()
          } else {
            cursor!.handleCommandComplete({ text: `SELECT ${wireRows.length}` })
            cursor!.handleReadyForQuery()
          }
        })
      },
      close(message: { type: string; name: string }) { messages.push(`close:${message.name}`) },
      sync() { messages.push('sync'); queueMicrotask(() => emitter.emit('readyForQuery')) },
    })
    const client = {
      query(query: unknown) {
        cursor = query as PgCursorInternals
        cursor.submit(connection)
        return query
      },
    } as unknown as PostgresClientLike
    const handle = createPgCursor(client, 'SELECT id FROM t WHERE id > $1', ['0'])
    return { handle, messages, state: () => ({ cursor, parsedText, boundValues, portalName }) }
  }

  const first = open()
  assert.deepEqual(await first.handle.read(2), [[1], [2]])
  assert.deepEqual(first.handle.fields.map((field) => [field.name, field.dataTypeID]), [['id', 23]])
  assert.deepEqual(await first.handle.read(2), [[3], [4]])
  assert.deepEqual(await first.handle.read(2), [[5]])
  const state = first.state()
  assert.ok(state.cursor !== undefined)
  assert.equal(state.parsedText, 'SELECT id FROM t WHERE id > $1')
  assert.deepEqual(state.boundValues, ['0'])
  assert.deepEqual(first.messages, [
    'parse', 'bind', 'describe', 'flush', 'execute:2', 'flush', 'execute:2', 'flush', 'execute:2', 'flush',
    `close:${state.portalName}`, 'sync',
  ], 'one Parse/Bind opens the portal; every batch is an Execute on the same portal')
  await first.handle.close()
  assert.equal(first.messages.filter((message) => message === 'sync').length, 1, 'an exhausted cursor closes on CommandComplete without extra traffic')

  const early = open()
  assert.deepEqual(await early.handle.read(1), [[1]])
  assert.equal(early.messages.some((message) => message.startsWith('close:')), false, 'the portal stays open while rows remain')
  await early.handle.close()
  const earlyState = early.state()
  assert.ok(early.messages.includes(`close:${earlyState.portalName}`))
  assert.ok(early.messages.includes('sync'))
  await early.handle.close()
  assert.equal(early.messages.filter((message) => message.startsWith('close:')).length, 1, 'closing an already closed cursor is a no-op')
})

test('postgres session execute: non-wrappable SQL, bound parameters, DML results and non-continuable reads', async () => {
  const run = async (sql: string, response: PostgresQueryResult, extra: Partial<ExecuteRequest> = {}) => {
    const calls: PostgresQueryConfig[] = []
    const client = new FakeClient((config) => { calls.push(config); return response })
    const session = makeSession(client)
    const outcome = await session.execute(executeRequest(sql, extra))
    await session.close()
    assert.equal(outcome.results.length, 1, sql)
    return { calls, result: outcome.results[0]! }
  }
  const command = await run('UPDATE t SET x = 1', result([], [], { rowCount: 5, command: 'UPDATE' }))
  assert.equal(command.calls[0]!.text, 'UPDATE t SET x = 1')
  assert.deepEqual(command.result, { kind: 'status', commandTag: 'UPDATE', affectedRows: 5, warnings: [] })

  const returning = await run('INSERT INTO t VALUES (1) RETURNING id', result([[1], [2], [3]], [{ name: 'id', dataTypeID: 23 }], { rowCount: 3, command: 'INSERT' }), { maxRows: 1 })
  assert.equal(returning.calls[0]!.text, 'INSERT INTO t VALUES (1) RETURNING id')
  assert.deepEqual(returning.result, {
    kind: 'rows', columns: [{ name: 'id', ordinal: 1, nativeType: 'int4', logicalType: 'integer', nullable: true, editable: true, generated: false, identity: false }],
    rows: [[{ kind: 'number', value: 1 }], [{ kind: 'number', value: 2 }], [{ kind: 'number', value: 3 }]],
    hasMore: false, commandTag: 'INSERT', warnings: [],
  }, 'a non-cursor read with columns is a rows result carrying the server tag; the affected count lives in the tag')

  const withQuery = await run('WITH x AS (SELECT 1) SELECT * FROM x', result([[1], [2], [3]], [{ name: 'id', dataTypeID: 23 }]), { maxRows: 1 })
  assert.equal(withQuery.calls[0]!.text, 'WITH x AS (SELECT 1) SELECT * FROM x')
  assert.equal((withQuery.result as Extract<ResultSet, { kind: 'rows' }>).rows.length, 3, 'a CTE is not cursor-eligible: the server returns every row and maxRows does not cut it')
  assert.equal((withQuery.result as Extract<ResultSet, { kind: 'rows' }>).hasMore, false)

  const parameterised = await run('SELECT * FROM t WHERE id = $1', result([[7]], [{ name: 'id', dataTypeID: 23 }]), { maxRows: 1, params: [{ kind: 'int64', value: '7' }] })
  assert.equal(parameterised.calls[0]!.text, 'SELECT * FROM t WHERE id = $1')
  assert.deepEqual(parameterised.calls[0]!.values, ['7'])
  assert.equal((parameterised.result as Extract<ResultSet, { kind: 'rows' }>).rows.length, 1)
  assert.equal((parameterised.result as Extract<ResultSet, { kind: 'rows' }>).hasMore, false)

  const explain = await run('EXPLAIN SELECT 1', result([['Seq Scan']], [{ name: 'QUERY PLAN', dataTypeID: 25 }]), { maxRows: 1 })
  assert.equal(explain.calls[0]!.text, 'EXPLAIN SELECT 1')
  assert.equal((explain.result as Extract<ResultSet, { kind: 'rows' }>).rows.length, 1)
  assert.equal((explain.result as Extract<ResultSet, { kind: 'rows' }>).commandTag, 'SELECT', 'the fake client spells every command SELECT; the real server reports EXPLAIN')

  const notContinuable = await run('SELECT * FROM big', result([[1], [2], [3]], [{ name: 'id', dataTypeID: 23 }]), { maxRows: 2, continuable: false })
  assert.equal(notContinuable.calls[0]!.text, 'SELECT * FROM big')

  // Without a server tag the leading keyword is the command tag; DDL reports zero affected rows.
  const untagged = await run('CREATE TABLE t (id int)', { rows: [], fields: [], rowCount: null, command: null })
  assert.deepEqual(untagged.result, { kind: 'status', commandTag: 'CREATE', affectedRows: 0, warnings: [] })
  const deleted = await run('DELETE FROM t', result([], [], { rowCount: 0, command: 'DELETE 0' }))
  assert.deepEqual(deleted.result, { kind: 'status', commandTag: 'DELETE 0', affectedRows: 0, warnings: [] })
})

test('postgres transactions: pg client status is authoritative, a failed statement aborts, COMMIT closes and reports its tag', async () => {
  let status: 'I' | 'T' | 'E' = 'I'
  const client = new FakeClient((config) => {
    const sql = config.text
    if (sql.startsWith('BEGIN')) { status = 'T'; return result([], [], { command: 'BEGIN' }) }
    if (sql === 'COMMIT' || sql === 'ROLLBACK') { status = 'I'; return result([], [], { command: sql }) }
    if (sql.includes('bad')) { if (status !== 'I') status = 'E'; throw Object.assign(new Error('syntax error'), { code: '42601' }) }
    return result([[1]], [{ name: 'x', dataTypeID: 23 }])
  }) as FakeClient & { getTransactionStatus?: () => string }
  client.getTransactionStatus = () => status
  const session = makeSession(client)
  assert.deepEqual(await session.transaction.status(), { open: false, aborted: false })
  await session.transaction.begin(SIGNAL)
  assert.deepEqual(await session.transaction.status(), { open: true, aborted: false })
  assert.equal(client.queries.at(-1)!.text, 'BEGIN')
  await assert.rejects(() => session.execute(executeRequest('SELECT bad FROM t', { params: [{ kind: 'int64', value: '1' }] })),
    (error: unknown) => (error as { code?: string }).code === '42601')
  assert.equal(status, 'E')
  assert.deepEqual(await session.transaction.status(), { open: true, aborted: true }, 'ReadyForQuery E means only ROLLBACK is accepted')
  await session.transaction.rollback(SIGNAL)
  assert.deepEqual(await session.transaction.status(), { open: false, aborted: false })
  await session.transaction.begin(SIGNAL)
  assert.deepEqual(await session.transaction.commit(SIGNAL), { commandTag: 'COMMIT' })
  assert.deepEqual(await session.transaction.status(), { open: false, aborted: false })
  assert.equal(client.queries.at(-1)!.text, 'COMMIT')

  // begin() maps the requested isolation level and read-only mode onto PostgreSQL's transaction modes.
  await session.transaction.begin(SIGNAL, { isolation: 'serializable' })
  assert.equal(client.queries.at(-1)!.text, 'BEGIN ISOLATION LEVEL SERIALIZABLE')
  await session.transaction.begin(SIGNAL, { isolation: 'repeatable-read', readOnly: true })
  assert.equal(client.queries.at(-1)!.text, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  await session.transaction.begin(SIGNAL, { readOnly: true })
  assert.equal(client.queries.at(-1)!.text, 'BEGIN READ ONLY')
  const before = client.queries.length
  await assert.rejects(() => session.transaction.begin(SIGNAL, { isolation: 'read-uncommitted' }), (error: unknown) =>
    (error as DriverError).kind === 'unsupported' && (error as DriverError).featureId === 'transaction.managed' && (error as DriverError).driverCode === 'DC_ISOLATION_UNSUPPORTED')
  assert.equal(client.queries.length, before, 'an isolation level PostgreSQL lacks is refused before any SQL runs')
  await session.transaction.rollback(SIGNAL)
  await session.close()
})

test('postgres transactions: fallback flag tracks BEGIN/COMMIT/ROLLBACK and errors without getTransactionStatus', async () => {
  const client = new FakeClient((config) => {
    if (config.text.includes('bad')) throw new Error('boom')
    return emptyResult()
  })
  const session = makeSession(client)
  await session.execute(executeRequest('BEGIN'))
  assert.deepEqual(await session.transaction.status(), { open: true, aborted: false }, 'without protocol state nothing is known to be aborted')
  await assert.rejects(() => session.execute(executeRequest('SELECT bad FROM t', { params: [{ kind: 'int64', value: '1' }] })))
  assert.equal((await session.transaction.status()).open, true)
  await session.execute(executeRequest('ROLLBACK TO SAVEPOINT s'))
  assert.equal((await session.transaction.status()).open, true)
  await session.execute(executeRequest('ROLLBACK'))
  assert.equal((await session.transaction.status()).open, false)
  await session.execute(executeRequest('START TRANSACTION'))
  assert.equal((await session.transaction.status()).open, true)
  await session.execute(executeRequest('COMMIT'))
  assert.equal((await session.transaction.status()).open, false)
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
  const bad = makeSession(badRunning, { createCancelClient: () => scriptedKiller('SELECT pg_sleep(10)', false) })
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
  const killer = scriptedKiller('SELECT pg_sleep(10)')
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
  assert.equal((await session.transaction.status()).open, false)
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
  assert.deepEqual(ready.features['result.continue'], { state: 'supported', limits: { mode: 'cursor' } })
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
    'SELECT pg_backend_pid()', 'SET statement_timeout = 1000', 'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY', 'SET search_path TO "public"',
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
  assert.deepEqual(rwClients[0]!.queries.map((query) => query.text), ['SELECT pg_backend_pid()', 'SET statement_timeout = 1000'])
  assert.equal((rwClients[0] as unknown as { lastConfig?: unknown }).lastConfig, undefined)
  await rw.close()

  // The target's schema becomes the session search_path, so unqualified names resolve where the tab says.
  const nsClients: FakeClient[] = []
  const nsRuntime = createPostgresProductRuntime({
    createClient: () => { const client = new FakeClient((query) => query.text === 'SELECT pg_backend_pid()' ? result([[79]]) : emptyResult()); nsClients.push(client); return client },
  })
  const ns = await nsRuntime.connect(connectRequest({ access: 'read-write', namespace: ['app "quoted"'] }))
  assert.deepEqual(nsClients[0]!.queries.map((query) => query.text), ['SELECT pg_backend_pid()', 'SET statement_timeout = 1000', 'SET search_path TO "app ""quoted"""'])
  await ns.close()
  const plainClients: FakeClient[] = []
  const plainRuntime = createPostgresProductRuntime({ createClient: () => { const client = new FakeClient((query) => query.text === 'SELECT pg_backend_pid()' ? result([[80]]) : emptyResult()); plainClients.push(client); return client } })
  const plain = await plainRuntime.connect(connectRequest({ access: 'read-write', namespace: [] }))
  assert.deepEqual(plainClients[0]!.queries.map((query) => query.text), ['SELECT pg_backend_pid()', 'SET statement_timeout = 1000'], 'no namespace: the server default search_path applies')
  await plain.close()
  assert.deepEqual(sslOption('prefer'), { rejectUnauthorized: false })
  assert.equal(sslOption('disabled'), false)
  assert.equal(sslOption('require'), true)
})

test('postgres runtime: the server-side statement timeout follows timeouts.statementMs; a refused setting keeps the Host timer', async () => {
  assert.equal(statementTimeoutMs(60_000), 60_000)
  assert.equal(statementTimeoutMs(0), undefined)
  assert.equal(statementTimeoutMs(-5), undefined)
  assert.equal(statementTimeoutMs(Number.NaN), undefined)
  assert.equal(statementTimeoutMs(3_000_000_000), undefined, 'statement_timeout is a signed 32-bit millisecond GUC')

  const clients: FakeClient[] = []
  const runtime = createPostgresProductRuntime({
    createClient: () => { const client = new FakeClient((query) => query.text === 'SELECT pg_backend_pid()' ? result([[7]]) : emptyResult()); clients.push(client); return client },
  })
  const bounded = await runtime.connect(connectRequest({ access: 'read-write', namespace: [], timeouts: { connectMs: 1000, statementMs: 60_000 } }))
  try {
    assert.deepEqual(clients[0]!.queries.map((query) => query.text), ['SELECT pg_backend_pid()', 'SET statement_timeout = 60000'])
    assert.equal((await bounded.probe(SIGNAL)).facts.statementTimeout, 'server')
  } finally { await bounded.close() }
  const unbounded = await runtime.connect(connectRequest({ access: 'read-write', namespace: [], timeouts: { connectMs: 1000, statementMs: 0 } }))
  try {
    assert.deepEqual(clients[1]!.queries.map((query) => query.text), ['SELECT pg_backend_pid()'], '0 disables the bound: the Host timer is the only one')
    assert.equal((await unbounded.probe(SIGNAL)).facts.statementTimeout, 'host')
  } finally { await unbounded.close() }

  // A server that refuses the setting (an old proxy, a restricted role) still connects; only the bound is lost.
  const refusing = createPostgresProductRuntime({
    createClient: () => new FakeClient((query) => {
      if (query.text === 'SELECT pg_backend_pid()') return result([[8]])
      if (query.text.startsWith('SET statement_timeout')) throw Object.assign(new Error('permission denied to set parameter "statement_timeout"'), { code: '42501' })
      return emptyResult()
    }),
  })
  const refused = await refusing.connect(connectRequest())
  try {
    assert.equal((await refused.probe(SIGNAL)).facts.statementTimeout, 'host')
  } finally { await refused.close() }

  // 57014 is the user's cancel, or the server enforcing statement_timeout / lock_timeout.
  assert.equal(classifyError(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })).kind, 'timeout')
  assert.equal(classifyError(Object.assign(new Error('canceling statement due to lock timeout'), { code: '57014' })).kind, 'timeout')
  const user = classifyError(Object.assign(new Error('canceling statement due to user request'), { code: '57014' }))
  assert.equal(user.kind, 'cancelled')
  assert.equal(user.retryable, false)
  assert.equal(statementTimeoutMs(2_147_483_647), 2_147_483_647)
})

test('postgres session: a portal that stays open lifts statement_timeout and the bound returns when the portal closes', async () => {
  const client = new FakeClient((query) => (query.text === 'SELECT g FROM series' ? result([[1], [2], [3], [4], [5]], [{ name: 'g', dataTypeID: 23 }]) : emptyResult()))
  const log: string[] = []
  const session = makeSession(client, { createCursor: fakeCursorFactory(client, log), statementTimeoutMs: 1000 })
  const sets = (): string[] => client.queries.map((query) => query.text).filter((text) => text.startsWith('SET statement_timeout'))
  const hasMore = async (sql: string, extra: Partial<ExecuteRequest> = {}): Promise<boolean> =>
    ((await session.execute(executeRequest(sql, extra))).results[0] as Extract<ResultSet, { kind: 'rows' }>).hasMore
  assert.equal((await session.probe(SIGNAL)).facts.statementTimeout, 'server')

  // Continuable read with more pages: lifted before the portal opens, untouched while it stays open.
  assert.equal(await hasMore('SELECT g FROM series', { maxRows: 2 }), true)
  assert.deepEqual(sets(), ['SET statement_timeout = 0'])
  assert.equal(client.queries[client.queries.length - 2]?.text, 'SET statement_timeout = 0', 'the lift precedes the portal on the wire')
  assert.equal(client.queries[client.queries.length - 1]?.text, 'SELECT g FROM series')
  assert.equal((await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL })).hasMore, true)
  assert.deepEqual(sets(), ['SET statement_timeout = 0'], 'no housekeeping while the portal is open (the client is busy behind it)')
  assert.equal((await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL })).hasMore, false)
  assert.deepEqual(sets(), ['SET statement_timeout = 0', 'SET statement_timeout = 1000'], 'the bound returns once the portal is exhausted')
  assert.equal(log.filter((entry) => entry === 'close').length, 1, 'the exhausted portal was closed exactly once')

  // A new statement closes the previous portal first and restores the bound before it runs.
  assert.equal(await hasMore('SELECT g FROM series', { maxRows: 2 }), true)
  assert.deepEqual(sets(), ['SET statement_timeout = 0', 'SET statement_timeout = 1000', 'SET statement_timeout = 0'])
  assert.equal(await hasMore('SELECT 1 AS n', { continuable: false }), false)
  assert.deepEqual(sets(), ['SET statement_timeout = 0', 'SET statement_timeout = 1000', 'SET statement_timeout = 0', 'SET statement_timeout = 1000'])
  assert.deepEqual(client.queries.slice(-2).map((query) => query.text), ['SET statement_timeout = 1000', 'SELECT 1 AS n'])

  // A single-page continuable read and a non-continuable read: the former lifts and restores at once, the latter never lifts.
  const before = sets().length
  assert.equal(await hasMore('SELECT g FROM series', { maxRows: 10 }), false)
  assert.deepEqual(sets().slice(before), ['SET statement_timeout = 0', 'SET statement_timeout = 1000'])
  assert.equal(await hasMore('SELECT g FROM series', { maxRows: 2, continuable: false }), true, 'truncated, and the result says so')
  assert.equal(sets().length, before + 2, 'a non-continuable read is bounded on the server and needs no lift')
  // Without a server bound (statementMs 0 or refused) nothing is issued.
  const plain = new FakeClient((query) => (query.text === 'SELECT g FROM series' ? result([[1], [2], [3]], [{ name: 'g', dataTypeID: 23 }]) : emptyResult()))
  const plainSession = makeSession(plain)
  const plainPage = (await plainSession.execute(executeRequest('SELECT g FROM series', { maxRows: 2 }))).results[0] as Extract<ResultSet, { kind: 'rows' }>
  assert.equal(plainPage.hasMore, true)
  assert.equal((await plainSession.probe(SIGNAL)).facts.statementTimeout, 'host')
  assert.deepEqual(plain.queries.map((query) => query.text).filter((text) => text.startsWith('SET statement_timeout')), [])
  await session.close()
  await plainSession.close()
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
