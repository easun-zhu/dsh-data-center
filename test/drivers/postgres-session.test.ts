import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import type { ConnectRequest, ContinueRequest, DriverError, ExecuteRequest } from '@dsh-data-center/driver-sdk/runtime'
import { driverId, productId } from '@dsh-data-center/driver-sdk/wire'
import { runContractSuite } from '@dsh-data-center/driver-sdk/contract'
import type { EditBuildRequest, ProductManifest, ResultSet } from '@dsh-data-center/driver-sdk/wire'
import type {
  PostgresClientConfig, PostgresClientLike, PostgresCommandComplete, PostgresCursorFactory, PostgresCursorLike, PostgresField, PostgresNotice, PostgresQueryConfig,
  PostgresQueryResult,
} from '../../packages/driver-postgres/src/client.ts'
import { createPostgresProductRuntime, parsePostgresOptions, readTlsFile, sslOption, statementTimeoutMs } from '../../packages/driver-postgres/src/runtime.ts'
import { classifyError } from '../../packages/driver-postgres/src/errors.ts'
import { cancelTargetMatches, normalizeStatement, PostgresSession, statementMd5 } from '../../packages/driver-postgres/src/session.ts'
import { cursorPlan } from '../../packages/driver-postgres/src/dialect.ts'
import { contribution } from '../../packages/driver-postgres/src/index.ts'
import { postgresQueryTypes } from '../../packages/driver-postgres/src/codec.ts'
import { createPgCursor } from '../../packages/driver-postgres/src/cursor.ts'
import { errorSamples, lexicalSamples } from './postgres-samples.ts'

type Handler = (config: PostgresQueryConfig) => Promise<PostgresQueryResult> | PostgresQueryResult

class FakeClient implements PostgresClientLike {
  readonly queries: PostgresQueryConfig[] = []
  readonly listeners = new Map<string, ((payload: unknown) => void)[]>()
  handler: Handler
  connectCalls = 0
  endCalls = 0
  connectGate: Promise<void> | undefined
  connectError: unknown
  readonly destroyed: Error[] = []
  readonly connection = {
    stream: { destroy: (error?: Error) => { this.destroyed.push(error ?? new Error('destroyed')) } },
    on: (event: 'commandComplete', listener: (message: PostgresCommandComplete) => void): unknown => { this.addListener(event, listener as (payload: unknown) => void); return this },
  }

  constructor(handler: Handler = () => emptyResult()) { this.handler = handler }

  async connect(): Promise<void> {
    this.connectCalls += 1
    if (this.connectGate !== undefined) await this.connectGate
    if (this.connectError !== undefined) throw this.connectError
  }
  async end(): Promise<void> { this.endCalls += 1 }
  on(event: 'error', listener: (error: unknown) => void): this
  on(event: 'notice', listener: (notice: PostgresNotice) => void): this
  on(event: string, listener: (...args: never[]) => void): this { this.addListener(event, listener as (payload: unknown) => void); return this }
  private addListener(event: string, listener: (payload: unknown) => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
  }
  /** Test seam: a server notice / protocol message as pg would emit it. */
  emit(event: 'notice' | 'commandComplete', payload: unknown): void { for (const listener of this.listeners.get(event) ?? []) listener(payload) }
  async query(config: PostgresQueryConfig): Promise<PostgresQueryResult> {
    this.queries.push(config)
    return await this.handler(config)
  }
}

function emptyResult(): PostgresQueryResult { return { rows: [], fields: [], rowCount: 0, command: null } }
function result(rows: unknown[][], fields: readonly PostgresField[] = [], extra: Partial<PostgresQueryResult> = {}): PostgresQueryResult {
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
    let command: string | undefined
    let fields: readonly { name: string; dataTypeID: number }[] = []
    let position = 0
    let closed = false
    return {
      get fields() { return fields },
      get command() { return command },
      get done() { return rows !== undefined && position >= rows.length },
      async read(count: number) {
        if (closed) throw new Error('read after close')
        log.push(`read:${count}`)
        if (rows === undefined) {
          const opened = await client.query({ text, values: [...values], rowMode: 'array', queryMode: 'extended', types: postgresQueryTypes })
          rows = opened.rows
          fields = opened.fields
          command = opened.command ?? undefined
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
  options: { pid?: number; access?: 'read-only' | 'read-write'; createCancelClient?: () => PostgresClientLike; createCursor?: PostgresCursorFactory; statementTimeoutMs?: number; closeTimeoutMs?: number } = {},
): PostgresSession {
  return new PostgresSession({
    client, pid: options.pid ?? 42, access: options.access ?? 'read-write', defaultNamespace: ['public'],
    createCancelClient: options.createCancelClient ?? (() => { throw new Error('no cancel client expected') }),
    createCursor: options.createCursor ?? (client instanceof FakeClient ? fakeCursorFactory(client) : undefined),
    ...(options.statementTimeoutMs === undefined ? {} : { statementTimeoutMs: options.statementTimeoutMs }),
    ...(options.closeTimeoutMs === undefined ? {} : { closeTimeoutMs: options.closeTimeoutMs }),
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
  assert.equal(page.commandTag, 'SELECT', 'a suspended portal has no command tag yet; the primary keyword reports the statement')
  assert.deepEqual(page.warnings, [])

  const more: Awaited<ReturnType<PostgresSession['continuation']['fetch']>> = await session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL })
  assert.equal(more.rows.length, 1)
  assert.equal(more.hasMore, false)
  assert.deepEqual(more.rows[0], [{ kind: 'number', value: 3 }, { kind: 'int64', value: '9007199254740995' }])
  assert.deepEqual(more.warnings, [])
  const exhausted = await session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL })
  assert.deepEqual(exhausted, { rows: [], hasMore: false, warnings: [] })
  assert.equal(client.queries.length, 1)
  // The session exposes its dialect; PostgreSQL continues by cursor, never by re-querying with LIMIT/OFFSET.
  assert.equal(session.dialect.quoteIdentifier('a"b'), '"a""b"')
  assert.equal(session.dialect.paginateRead, undefined)
  await session.continuation.close()
  await session.continuation.close()
  await session.close()
})

test('postgres session execute: WITH … SELECT and DML … RETURNING ride the same portal; the completed portal reports the verbatim tag', async () => {
  // A page that fits: the portal completes on the first read and pg's result command is used for the tag.
  const withClient = new FakeClient(() => result([[1], [2]], [{ name: 'g', dataTypeID: 23 }], { command: 'SELECT', rowCount: 2 }))
  withClient.emit('commandComplete', { text: 'SELECT 2' })
  const withSession = makeSession(withClient)
  const withPage = (await withSession.execute(executeRequest('WITH x AS (SELECT g FROM s) SELECT g FROM x', { maxRows: 5 }))).results[0] as Extract<ResultSet, { kind: 'rows' }>
  assert.equal(withClient.queries[0]!.text, 'WITH x AS (SELECT g FROM s) SELECT g FROM x')
  assert.equal(withPage.rows.length, 2)
  assert.equal(withPage.hasMore, false)
  await withSession.close()

  // A suspended WITH … SELECT reports the primary keyword, not WITH.
  const suspendedClient = new FakeClient(() => result([[1], [2], [3]], [{ name: 'g', dataTypeID: 23 }]))
  const suspendedSession = makeSession(suspendedClient)
  const suspended = (await suspendedSession.execute(executeRequest('WITH x AS (SELECT g FROM s) SELECT g FROM x', { maxRows: 1 }))).results[0] as Extract<ResultSet, { kind: 'rows' }>
  assert.equal(suspended.rows.length, 1)
  assert.equal(suspended.hasMore, true)
  assert.equal(suspended.commandTag, 'SELECT')
  await suspendedSession.continuation.close()
  await suspendedSession.close()

  // INSERT … RETURNING with more rows than maxRows and no continuation: cut like a read, portal closed, tag from pg's command.
  const returningClient = new FakeClient(() => result([[1], [2], [3]], [{ name: 'id', dataTypeID: 23 }], { rowCount: 3, command: 'INSERT' }))
  const returningSession = makeSession(returningClient)
  const returning = (await returningSession.execute(executeRequest('INSERT INTO t VALUES (1), (2), (3) RETURNING id', { maxRows: 1, continuable: false }))).results[0] as Extract<ResultSet, { kind: 'rows' }>
  assert.equal(returning.rows.length, 1)
  assert.equal(returning.hasMore, true, 'hasMore is a data fact; the write itself completed on the server before the first row')
  assert.equal(returning.commandTag, 'INSERT')
  assert.equal(returningSession.facets.transaction && (await returningSession.facets.transaction.status()).open, false)
  await returningSession.close()
  assert.equal(cursorPlan('INSERT INTO t VALUES (1), (2), (3) RETURNING id'), 'write')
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
  assert.deepEqual(await session.continuation.fetch({ maxRows: 4, fetchSize: 4, signal: SIGNAL }), { rows: [], hasMore: false, warnings: [] }, 'an exhausted cursor fetches nothing')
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
  assert.deepEqual(await session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL }), { rows: [], hasMore: false, warnings: [] }, 'nothing is left to continue')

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

test('postgres session: closing a portal is bounded by its own short deadline and an overrun invalidates the session', async () => {
  const client = new FakeClient(() => result([[1], [2], [3]], [{ name: 'id', dataTypeID: 23 }]))
  let closeCalls = 0
  const hanging: PostgresCursorFactory = (fake, text, values) => {
    const inner = fakeCursorFactory(client)(fake, text, values)
    return {
      get fields() { return inner.fields }, get command() { return inner.command }, get done() { return inner.done },
      read: (rows) => inner.read(rows), close: () => { closeCalls += 1; return new Promise<void>(() => undefined) },
    }
  }
  const session = makeSession(client, { createCursor: hanging, closeTimeoutMs: 20 })
  const page = await session.execute(executeRequest('SELECT id FROM t', { maxRows: 1 }))
  assert.equal((page.results[0] as Extract<ResultSet, { kind: 'rows' }>).hasMore, true)
  const closeCallsBefore = closeCalls
  const started = Date.now()
  await assert.rejects(() => session.continuation.close(), (error: unknown) =>
    (error as DriverError).kind === 'disconnect' && (error as DriverError).driverCode === 'DC_CURSOR_CLOSE_TIMEOUT')
  assert.ok(Date.now() - started < 1000, 'the close does not wait on the statement timeout')
  assert.equal(closeCalls, closeCallsBefore + 1, 'the portal close was attempted once under the deadline')
  assert.equal(client.destroyed.length, 1, 'the socket is dropped when the close deadline passes')
  await assert.rejects(() => session.execute(executeRequest('SELECT 1')), (error: unknown) =>
    (error as DriverError).kind === 'protocol' && (error as DriverError).driverCode === 'DC_SESSION_INVALIDATED')
  await session.close()
  // A closed session forgets its cursor: continuation.close() is a no-op that never talks to the server.
  const closedClient = new FakeClient(() => result([[1], [2], [3]], [{ name: 'id', dataTypeID: 23 }]))
  const closedSession = makeSession(closedClient, { createCursor: hanging, closeTimeoutMs: 20 })
  await closedSession.execute(executeRequest('SELECT id FROM t', { maxRows: 1 }))
  await closedSession.close()
  const afterClose = closeCalls
  await closedSession.continuation.close()
  assert.equal(closeCalls, afterClose, 'nothing is closed on the wire for a session that is already closed')
})

test('postgres session: server notices become the statement\'s warnings; notices between statements wait for the next one', async () => {
  const client = new FakeClient((config) => {
    if (config.text === 'SELECT noisy()') {
      client.emit('notice', { severity: 'NOTICE', code: '00000', message: 'from the function' })
      client.emit('notice', { severity: 'WARNING', code: '01000', message: 'a warning', hint: 'take care' })
      client.emit('notice', { severity: 'INFO', code: '00000', message: 'an info' })
      client.emit('notice', { severity: 'LOG', code: '00000', message: 'a log' })
      client.emit('notice', { severity: 'DEBUG1', code: '00000', message: 'a debug' })
      return result([[1]], [{ name: 'noisy', dataTypeID: 23 }])
    }
    if (config.text === 'SELECT bad FROM t') {
      client.emit('notice', { severity: 'NOTICE', code: '00000', message: 'right before the failure' })
      throw Object.assign(new Error('syntax error'), { code: '42601' })
    }
    if (config.text === 'DO $$ BEGIN RAISE NOTICE \'in do\'; END $$') {
      client.emit('notice', { severity: 'NOTICE', code: '00000', message: 'in do' })
      return result([], [], { rowCount: null, command: 'DO' })
    }
    return result([[1]], [{ name: 'x', dataTypeID: 23 }])
  })
  const session = makeSession(client)
  client.emit('notice', { severity: 'NOTICE', code: '00000', message: 'arrived while idle' })
  const first = (await session.execute(executeRequest('SELECT noisy()'))).results[0] as Extract<ResultSet, { kind: 'rows' }>
  assert.deepEqual(first.warnings, [
    { level: 'notice', message: 'arrived while idle', code: '00000', sqlState: '00000' },
    { level: 'notice', message: 'from the function', code: '00000', sqlState: '00000' },
    { level: 'warning', message: 'a warning', code: '01000', sqlState: '01000' },
    { level: 'info', message: 'an info', code: '00000', sqlState: '00000' },
    { level: 'info', message: 'a log', code: '00000', sqlState: '00000' },
    { level: 'info', message: 'a debug', code: '00000', sqlState: '00000' },
  ])
  // A failed statement's notices describe the failure and are dropped, not carried to the next statement.
  await assert.rejects(() => session.execute(executeRequest('SELECT bad FROM t', { params: [{ kind: 'int64', value: '1' }] })), (error: unknown) => (error as DriverError).kind === 'syntax')
  assert.deepEqual(((await session.execute(executeRequest('SELECT 1'))).results[0] as Extract<ResultSet, { kind: 'rows' }>).warnings, [])
  // A DO block's notices are the status result's warnings.
  const status = (await session.execute(executeRequest("DO $$ BEGIN RAISE NOTICE 'in do'; END $$"))).results[0] as Extract<ResultSet, { kind: 'status' }>
  assert.equal(status.kind, 'status')
  assert.deepEqual(status.warnings, [{ level: 'notice', message: 'in do', code: '00000', sqlState: '00000' }])
  // Notices raised while a portal is paged belong to the page that was being read.
  const paged = new FakeClient((config) => {
    if (config.text === 'SELECT g FROM s') {
      paged.emit('notice', { severity: 'NOTICE', code: '00000', message: 'first page' })
      return result([[1], [2], [3], [4]], [{ name: 'g', dataTypeID: 23 }])
    }
    return result([])
  })
  const pagedSession = makeSession(paged)
  const firstPage = (await pagedSession.execute(executeRequest('SELECT g FROM s', { maxRows: 2 }))).results[0] as Extract<ResultSet, { kind: 'rows' }>
  assert.equal(firstPage.hasMore, true)
  assert.deepEqual(firstPage.warnings, [{ level: 'notice', message: 'first page', code: '00000', sqlState: '00000' }])
  paged.emit('notice', { severity: 'WARNING', code: '01000', message: 'while paging' })
  const chunk = await pagedSession.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL })
  assert.deepEqual(chunk.warnings, [{ level: 'warning', message: 'while paging', code: '01000', sqlState: '01000' }])
  assert.deepEqual((await pagedSession.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL })).warnings, [])
  await pagedSession.close()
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

test('postgres cursor adapter: pg-cursor opens one named portal, fetches batches through it, exposes the tag once complete and closes it on the wire', async () => {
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
  assert.deepEqual(await first.handle.read(2), [['1'], ['2']], 'rows arrive as the exact server text; the codec decodes them')
  assert.deepEqual(first.handle.fields.map((field) => [field.name, field.dataTypeID]), [['id', 23]])
  assert.equal(first.handle.done, false)
  assert.equal(first.handle.command, undefined, 'no tag while the portal is suspended')
  assert.deepEqual(await first.handle.read(2), [['3'], ['4']])
  assert.deepEqual(await first.handle.read(2), [['5']])
  assert.equal(first.handle.done, true, 'CommandComplete closed the portal')
  assert.equal(first.handle.command, 'SELECT', "pg's Result keeps the first word of the tag")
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
  assert.deepEqual(await early.handle.read(1), [['1']])
  assert.equal(early.messages.some((message) => message.startsWith('close:')), false, 'the portal stays open while rows remain')
  await early.handle.close()
  const earlyState = early.state()
  assert.ok(early.messages.includes(`close:${earlyState.portalName}`))
  assert.ok(early.messages.includes('sync'))
  await early.handle.close()
  assert.equal(early.messages.filter((message) => message.startsWith('close:')).length, 1, 'closing an already closed cursor is a no-op')
})

test('postgres session execute: the verbatim wire tag is read before any catalog lookup; non-cursor SQL, bound parameters and DML results', async () => {
  // A statement whose result has a user type (unknown OID) triggers a pg_type lookup after the statement;
  // the lookup's own CommandComplete must not overwrite the user statement's tag.
  const typed = new FakeClient((config) => {
    if (config.text === 'SELECT mood FROM t') { typed.emit('commandComplete', { text: 'SELECT 1' }); return result([['ok']], [{ name: 'mood', dataTypeID: 16390 }], { command: 'SELECT', rowCount: 1 }) }
    if (config.text.includes('FROM pg_type t')) { typed.emit('commandComplete', { text: 'SELECT 3' }); return result([[16390, 'mood', 'e', 0, 0, 'app']]) }
    return emptyResult()
  })
  const typedSession = makeSession(typed)
  const typedOutcome = await typedSession.execute(executeRequest('SELECT mood FROM t'))
  const typedPage = typedOutcome.results[0] as Extract<ResultSet, { kind: 'rows' }>
  assert.equal(typedPage.commandTag, 'SELECT 1', "the user statement's tag, not the lookup's")
  assert.equal(typedPage.columns[0]!.nativeType, 'mood')
  assert.deepEqual(typedPage.rows[0], [{ kind: 'text', value: 'ok' }])
  await typedSession.close()

  const run = async (sql: string, response: PostgresQueryResult, extra: Partial<ExecuteRequest> = {}, wireTag?: string) => {
    const calls: PostgresQueryConfig[] = []
    const client = new FakeClient((config) => { calls.push(config); if (wireTag !== undefined) client.emit('commandComplete', { text: wireTag }); return response })
    const session = makeSession(client)
    const outcome = await session.execute(executeRequest(sql, extra))
    await session.close()
    assert.equal(outcome.results.length, 1, sql)
    return { calls, result: outcome.results[0]! }
  }
  const command = await run('UPDATE t SET x = 1', result([], [], { rowCount: 5, command: 'UPDATE' }), {}, 'UPDATE 5')
  assert.equal(command.calls[0]!.text, 'UPDATE t SET x = 1')
  assert.deepEqual(command.result, { kind: 'status', commandTag: 'UPDATE 5', affectedRows: 5, warnings: [] }, 'the verbatim tag (UPDATE 5) replaces pg\'s first word')

  const untaggedWire = await run('UPDATE t SET x = 1', result([], [], { rowCount: 5, command: 'UPDATE' }))
  assert.deepEqual(untaggedWire.result, { kind: 'status', commandTag: 'UPDATE', affectedRows: 5, warnings: [] }, 'without the wire tag pg\'s first word is used')

  const withQuery = await run('EXPLAIN SELECT 1', result([['Seq Scan']], [{ name: 'QUERY PLAN', dataTypeID: 25 }]), { maxRows: 1 })
  assert.equal(withQuery.calls[0]!.text, 'EXPLAIN SELECT 1')
  assert.equal((withQuery.result as Extract<ResultSet, { kind: 'rows' }>).rows.length, 1)
  assert.equal((withQuery.result as Extract<ResultSet, { kind: 'rows' }>).commandTag, 'SELECT', 'the fake client spells every command SELECT; the real server reports EXPLAIN')

  const parameterised = await run('SHOW server_version', result([['17.2']], [{ name: 'server_version', dataTypeID: 25 }]), { maxRows: 1 })
  assert.equal(parameterised.calls[0]!.text, 'SHOW server_version')
  assert.equal((parameterised.result as Extract<ResultSet, { kind: 'rows' }>).rows.length, 1)

  // Without a server tag the leading keyword is the command tag; DDL reports zero affected rows.
  const untagged = await run('CREATE TABLE t (id int)', { rows: [], fields: [], rowCount: null, command: null })
  assert.deepEqual(untagged.result, { kind: 'status', commandTag: 'CREATE', affectedRows: 0, warnings: [] })
  const deleted = await run('DELETE FROM t', result([], [], { rowCount: 0, command: 'DELETE 0' }))
  assert.deepEqual(deleted.result, { kind: 'status', commandTag: 'DELETE 0', affectedRows: 0, warnings: [] })
  const copied = await run('COPY t TO STDOUT', result([], [], { rowCount: null, command: 'COPY' }), {}, 'COPY 7')
  assert.deepEqual(copied.result, { kind: 'status', commandTag: 'COPY 7', affectedRows: 7, warnings: [] }, 'the count inside the tag backs the affected rows when pg parsed none')
})

test('postgres session: result columns carry typmod numbers and table sources resolved through pg_type / pg_attribute caches', async () => {
  const fields = [
    { name: 'id', dataTypeID: 23, tableID: 16384, columnID: 1, dataTypeModifier: -1 },
    { name: 'amount', dataTypeID: 1700, tableID: 16384, columnID: 2, dataTypeModifier: 655366 },
    { name: 'twice', dataTypeID: 23, tableID: 0, columnID: 0, dataTypeModifier: -1 },
    { name: 'mood', dataTypeID: 16390, tableID: 16384, columnID: 3, dataTypeModifier: -1 },
    { name: 'moods', dataTypeID: 16395, tableID: 0, columnID: 0, dataTypeModifier: -1 },
    { name: 'pair', dataTypeID: 16392, tableID: 0, columnID: 0, dataTypeModifier: -1 },
    { name: 'price', dataTypeID: 16391, tableID: 0, columnID: 0, dataTypeModifier: 524295 },
  ]
  const lookups: { sql: string; values?: readonly unknown[] }[] = []
  const client = new FakeClient((config) => {
    if (config.text === 'SELECT * FROM t') return result([['1', '1.50', '2', 'ok', '{ok,sad}', '(1,x)', '2.5']], fields)
    lookups.push({ sql: config.text, values: config.values })
    if (config.text.includes('FROM pg_type t')) return result([
      [16390, 'mood', 'e', 0, 0, 'app'], [16395, '_mood', 'b', 16390, 0, 'app'], [16392, 'pair', 'c', 0, 0, 'app'],
      [16391, 'price', 'd', 0, 1700, 'app'],
    ])
    if (config.text.includes('FROM pg_attribute a')) return result([[16384, 1, 'app', 'people', 'id'], [16384, 2, 'app', 'people', 'amount'], [16384, 3, 'app', 'people', 'mood']])
    return emptyResult()
  })
  const session = makeSession(client)
  const outcome = await session.execute(executeRequest('SELECT * FROM t'))
  const page = outcome.results[0] as Extract<ResultSet, { kind: 'rows' }>
  assert.deepEqual(page.columns.map((column) => [column.name, column.nativeType, column.logicalType, column.precision, column.scale, column.source]), [
    ['id', 'int4', 'integer', undefined, undefined, { namespace: 'app', table: 'people', column: 'id' }],
    ['amount', 'numeric', 'decimal', 10, 2, { namespace: 'app', table: 'people', column: 'amount' }],
    ['twice', 'int4', 'integer', undefined, undefined, undefined],
    ['mood', 'mood', 'text', undefined, undefined, { namespace: 'app', table: 'people', column: 'mood' }],
    ['moods', '_mood', 'array', undefined, undefined, undefined],
    ['pair', 'pair', 'unknown', undefined, undefined, undefined],
    ['price', 'price', 'decimal', 8, 3, undefined],
  ])
  assert.deepEqual(page.rows[0], [
    { kind: 'number', value: 1 }, { kind: 'decimal', value: '1.50', scale: 2 }, { kind: 'number', value: 2 }, { kind: 'text', value: 'ok' },
    { kind: 'array', elementType: 'mood', value: [{ kind: 'text', value: 'ok' }, { kind: 'text', value: 'sad' }] },
    { kind: 'opaque', typeName: 'pair', display: '(1,x)', reason: 'unsupported-type' },
    { kind: 'decimal', value: '2.5', scale: 1 },
  ])
  // One pg_type lookup for the unknown OIDs, one pg_attribute lookup for the one table.
  assert.equal(lookups.length, 2)
  assert.ok(lookups[0]!.sql.includes('pg_type'))
  assert.deepEqual(lookups[0]!.values, [[16390, 16395, 16392, 16391]])
  assert.ok(lookups[1]!.sql.includes('pg_attribute'))
  assert.deepEqual(lookups[1]!.values, [[16384]])
  // A second statement over the same table and types answers from the caches.
  await session.execute(executeRequest('SELECT * FROM t'))
  assert.equal(lookups.length, 2)
  await session.close()
})

test('postgres session: a suspended portal skips the catalog lookups (the client is busy) and keeps builtin types', async () => {
  let lookupsAllowed = false
  const client = new FakeClient((config) => {
    if (config.text === 'SELECT id, mood FROM t') return result([[1, 'ok'], [2, 'sad'], [3, 'ok']], [{ name: 'id', dataTypeID: 23, tableID: 16384, columnID: 1 }, { name: 'mood', dataTypeID: 16390 }])
    if (lookupsAllowed && config.text.includes('FROM pg_type t')) return result([[16390, 'mood', 'e', 0, 0, 'app']])
    if (lookupsAllowed && config.text.includes('FROM pg_attribute a')) return result([[16384, 1, 'app', 'people', 'id']])
    throw new Error(`no catalog lookup may run while the portal is suspended: ${config.text}`)
  })
  const session = makeSession(client)
  const page = (await session.execute(executeRequest('SELECT id, mood FROM t', { maxRows: 1 }))).results[0] as Extract<ResultSet, { kind: 'rows' }>
  assert.equal(page.hasMore, true)
  assert.equal(page.columns[0]!.source, undefined)
  assert.equal(page.columns[1]!.nativeType, 'oid:16390', 'an unresolved user type stays opaque until the portal completes')
  assert.equal(page.rows[0]![1]!.kind, 'opaque')
  assert.equal(client.queries.length, 1)
  // Once the portal is exhausted the lookups run, but the first page is already out; the next statement benefits.
  await session.continuation.fetch({ maxRows: 5, fetchSize: 5, signal: SIGNAL })
  lookupsAllowed = true
  const again = (await session.execute(executeRequest('SELECT id, mood FROM t', { maxRows: 10 }))).results[0] as Extract<ResultSet, { kind: 'rows' }>
  assert.equal(again.columns[1]!.nativeType, 'mood', 'a completed portal resolves its user type')
  await session.close()
})

test('postgres transactions: ReadyForQuery is authoritative; COMMIT of an aborted transaction answers ROLLBACK; savepoints and isolation', async () => {
  let status: 'I' | 'T' | 'E' = 'I'
  const client = new FakeClient((config) => {
    const sql = config.text
    if (sql.startsWith('BEGIN')) { status = 'T'; return result([], [], { command: 'BEGIN' }) }
    if (sql === 'COMMIT') { const tag = status === 'E' ? 'ROLLBACK' : 'COMMIT'; status = 'I'; return result([], [], { command: tag }) }
    if (sql === 'ROLLBACK') { status = 'I'; return result([], [], { command: 'ROLLBACK' }) }
    if (sql.startsWith('ROLLBACK TO SAVEPOINT')) { status = 'T'; return result([], [], { command: 'ROLLBACK' }) }
    if (sql.startsWith('SAVEPOINT')) return result([], [], { command: 'SAVEPOINT' })
    if (sql.includes('bad')) { if (status !== 'I') status = 'E'; throw Object.assign(new Error('syntax error'), { code: '42601', position: '1' }) }
    return result([[1]], [{ name: 'x', dataTypeID: 23 }])
  }) as FakeClient & { getTransactionStatus?: () => string }
  client.getTransactionStatus = () => status
  const session = makeSession(client)
  assert.deepEqual(await session.transaction.status(), { open: false, aborted: false })
  await session.transaction.begin(SIGNAL)
  assert.deepEqual(await session.transaction.status(), { open: true, aborted: false })
  assert.equal(client.queries.at(-1)!.text, 'BEGIN')
  await assert.rejects(() => session.execute(executeRequest('SELECT bad FROM t', { params: [{ kind: 'int64', value: '1' }] })),
    (error: unknown) => (error as DriverError).kind === 'syntax' && (error as DriverError).sqlState === '42601' && (error as DriverError).details?.position === 1,
    'a server error leaves the session already classified')
  assert.equal(status, 'E')
  assert.deepEqual(await session.transaction.status(), { open: true, aborted: true }, 'ReadyForQuery E means only ROLLBACK is accepted')
  // Committing an aborted transaction is not an error on the server: it answers with the ROLLBACK tag.
  assert.deepEqual(await session.transaction.commit(SIGNAL), { commandTag: 'ROLLBACK' })
  assert.deepEqual(await session.transaction.status(), { open: false, aborted: false })
  await session.transaction.rollback(SIGNAL)
  assert.deepEqual(await session.transaction.status(), { open: false, aborted: false })
  await session.transaction.begin(SIGNAL)
  assert.deepEqual(await session.transaction.commit(SIGNAL), { commandTag: 'COMMIT' })
  assert.deepEqual(await session.transaction.status(), { open: false, aborted: false })
  assert.equal(client.queries.at(-1)!.text, 'COMMIT')

  // begin() maps the requested isolation level and read-only mode onto PostgreSQL's transaction modes; status() echoes the level.
  await session.transaction.begin(SIGNAL, { isolation: 'serializable' })
  assert.equal(client.queries.at(-1)!.text, 'BEGIN ISOLATION LEVEL SERIALIZABLE')
  assert.deepEqual(await session.transaction.status(), { open: true, aborted: false, isolation: 'serializable' })
  await session.transaction.begin(SIGNAL, { isolation: 'repeatable-read', readOnly: true })
  assert.equal(client.queries.at(-1)!.text, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  await session.transaction.begin(SIGNAL, { readOnly: true })
  assert.equal(client.queries.at(-1)!.text, 'BEGIN READ ONLY')
  assert.deepEqual(await session.transaction.status(), { open: true, aborted: false }, 'without an isolation option the level is not reported')
  const before = client.queries.length
  await assert.rejects(() => session.transaction.begin(SIGNAL, { isolation: 'read-uncommitted' }), (error: unknown) =>
    (error as DriverError).kind === 'unsupported' && (error as DriverError).featureId === 'transaction.managed' && (error as DriverError).driverCode === 'DC_ISOLATION_UNSUPPORTED')
  assert.equal(client.queries.length, before, 'an isolation level PostgreSQL lacks is refused before any SQL runs')
  await session.transaction.rollback(SIGNAL)

  // Savepoints: the name is validated (the Host's rule) and quoted on the wire; ROLLBACK TO clears an aborted block.
  await session.transaction.begin(SIGNAL)
  await session.transaction.savepoint!('sp1', SIGNAL)
  assert.equal(client.queries.at(-1)!.text, 'SAVEPOINT "sp1"')
  await assert.rejects(() => session.execute(executeRequest('SELECT bad FROM t')), (error: unknown) => (error as DriverError).kind === 'syntax')
  assert.equal((await session.transaction.status()).aborted, true)
  await session.transaction.rollbackTo!('sp1', SIGNAL)
  assert.equal(client.queries.at(-1)!.text, 'ROLLBACK TO SAVEPOINT "sp1"')
  assert.deepEqual(await session.transaction.status(), { open: true, aborted: false })
  assert.deepEqual(await session.transaction.commit(SIGNAL), { commandTag: 'COMMIT' })
  for (const bad of ['', '1sp', 'sp name', 'sp;drop', 'x'.repeat(65)]) {
    const queriesBefore = client.queries.length
    await assert.rejects(() => session.transaction.savepoint!(bad, SIGNAL), (error: unknown) =>
      (error as DriverError).kind === 'unsupported' && (error as DriverError).driverCode === 'DC_SAVEPOINT_NAME' && (error as DriverError).featureId === undefined)
    await assert.rejects(() => session.transaction.rollbackTo!(bad, SIGNAL), (error: unknown) => (error as DriverError).driverCode === 'DC_SAVEPOINT_NAME')
    assert.equal(client.queries.length, queriesBefore, 'an invalid name never reaches the server')
  }
  // The facet declares savepoint / rollbackTo (the manifest promises them).
  assert.equal(typeof session.facets.transaction?.savepoint, 'function')
  assert.equal(typeof session.transaction.rollbackTo, 'function')
  await session.close()
})

test('postgres transactions: a COMMIT the server does not answer with a known tag is a disconnect; errors keep their kind', async () => {
  const weird = makeSession(new FakeClient(() => result([], [], { command: 'WHAT' })))
  await weird.transaction.begin(SIGNAL).catch(() => undefined)
  await assert.rejects(() => weird.transaction.commit(SIGNAL), (error: unknown) => (error as DriverError).kind === 'disconnect' && (error as DriverError).driverCode === 'DC_COMMIT_UNKNOWN')
  await weird.close()
  const failing = makeSession(new FakeClient(() => { throw Object.assign(new Error('connection terminated'), { code: '08006' }) }))
  await assert.rejects(() => failing.transaction.begin(SIGNAL), (error: unknown) => (error as DriverError).kind === 'disconnect' && (error as DriverError).sqlState === '08006')
  await assert.rejects(() => failing.transaction.commit(SIGNAL), (error: unknown) => (error as DriverError).kind === 'disconnect')
  await failing.close()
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
  // The facet's own begin/commit/rollback drive the same flag.
  await session.transaction.begin(SIGNAL, { isolation: 'serializable' })
  assert.deepEqual(await session.transaction.status(), { open: true, aborted: false, isolation: 'serializable' })
  await session.transaction.commit(SIGNAL)
  assert.deepEqual(await session.transaction.status(), { open: false, aborted: false })
  await session.close()
})

/** A killer client whose pg_stat_activity answer is scripted; records every pg_cancel_backend call. */
function scriptedKiller(runningQuery: string | null, confirmed: boolean | string = true, options: { truncated?: boolean } = {}): FakeClient & { cancels: { pid: number }[] } {
  const cancels: { pid: number }[] = []
  const killer = new FakeClient((query) => {
    if (query.text.includes('pg_stat_activity')) {
      if (runningQuery === null) return result([])
      const length = options.truncated ? 1024 : normalizeStatement(runningQuery).length
      return result([[runningQuery, statementMd5(runningQuery), String(length), '1024']])
    }
    if (query.text.includes('pg_cancel_backend')) { cancels.push({ pid: query.values[0] as number }); return result([[confirmed]]) }
    throw new Error(`unexpected killer query: ${query.text}`)
  }) as FakeClient & { cancels: { pid: number }[] }
  killer.cancels = cancels
  return killer
}

test('postgres cancel: second client matches the running statement by the md5 of its normalised full text, then calls pg_cancel_backend(pid)', async () => {
  const primary = new FakeClient()
  const cancelClients: FakeClient[] = []
  const session = makeSession(primary, {
    createCancelClient: () => {
      const killer = new FakeClient(() => result([['t']]))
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
  // A statement that shares its first 100 characters with the running one but differs later is NOT ours.
  const shared = 'SELECT pg_sleep(10) FROM generate_series(1, 100) AS g /* ' + 'x'.repeat(120) + ' */'
  const bad = makeSession(badRunning, { createCancelClient: () => scriptedKiller(shared + ' AND false', 't') })
  const badPending = bad.execute(executeRequest(shared))
  await new Promise<void>((resolve) => setImmediate(resolve))
  await bad.cancel('user')
  assert.equal(badPrimary.queries.length, 0)
  // Not ours: nothing cancelled, the session stays usable (the pending statement keeps running on the fake).
  assert.equal((await bad.transaction.status()).open, false)
  void badPending.catch(() => undefined)
  await bad.close()

  // Matching: whitespace differences are irrelevant, the md5 is computed over the normalised text, and the cancel is confirmed.
  const killer = scriptedKiller('SELECT   pg_sleep(10)  -- comment\n', 't')
  const running = new FakeClient(() => new Promise<PostgresQueryResult>(() => undefined))
  const pendingSession = makeSession(running, { createCancelClient: () => killer })
  const pending = pendingSession.execute(executeRequest('SELECT pg_sleep(10) -- comment'))
  await new Promise<void>((resolve) => setImmediate(resolve))
  await pendingSession.cancel('user')
  assert.deepEqual(killer.cancels, [{ pid: 42 }])
  assert.ok(killer.queries[0]!.text.includes('md5(regexp_replace(a.query'))
  assert.deepEqual(killer.queries[0]!.values, [42])
  void pending.catch(() => undefined)
  await pendingSession.close()

  // A listing truncated at track_activity_query_size still matches by its normalised prefix.
  const long = 'SELECT ' + "'".repeat(3000) + ' AS text'
  assert.equal(cancelTargetMatches([long.slice(0, 1024), '0'.repeat(32), '1024', '1024'], long), true)
  assert.equal(cancelTargetMatches([long.slice(0, 1024), '0'.repeat(32), '1024', '1024'], long + ' AND 1 = 2'), true, 'the truncated text is a prefix of both')
  assert.equal(cancelTargetMatches(['SELECT 1', statementMd5('SELECT 1'), '8', '1024'], 'SELECT 1'), true)
  assert.equal(cancelTargetMatches(['SELECT 1', statementMd5('SELECT 1'), '8', '1024'], 'SELECT  1 '), true, 'whitespace is normalised before hashing')
  assert.equal(cancelTargetMatches(['SELECT 2', statementMd5('SELECT 2'), '8', '1024'], 'SELECT 1'), false)
  assert.equal(cancelTargetMatches(['SELECT 12', statementMd5('SELECT 12'), '9', '1024'], 'SELECT 1'), false, 'a different complete statement is not a prefix match')
  assert.equal(cancelTargetMatches([null, null, null, null], 'SELECT 1'), false)
  assert.equal(cancelTargetMatches(['SELECT 1', statementMd5('SELECT 1'), '8', '1024'], ''), false)
  assert.equal(normalizeStatement('  a\n\t b  '), 'a b')
  assert.equal(statementMd5('SELECT 1'), 'b1698e52a0f16203489454196a0c6307')
})

test('postgres cancel: aborting an in-flight execute rejects promptly with a classified fault and asks the cancel connection to stop the backend', async () => {
  const primary = new FakeClient(() => new Promise<PostgresQueryResult>(() => undefined))
  const killer = scriptedKiller('SELECT pg_sleep(10)')
  const session = makeSession(primary, { createCancelClient: () => killer })
  const controller = new AbortController()
  const pending = session.execute(executeRequest('SELECT pg_sleep(10)', { signal: controller.signal }))
  await new Promise<void>((resolve) => setImmediate(resolve))
  controller.abort()
  await assert.rejects(pending, (error: unknown) => (error as DriverError).kind === 'cancelled' && (error as DriverError).driverCode === 'DC_CANCELLED')
  for (let index = 0; index < 20 && killer.cancels.length === 0; index += 1) await new Promise<void>((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(killer.cancels, [{ pid: 42 }])
  assert.equal(killer.queries[0]!.text.includes('pg_stat_activity'), true)
  await session.close()
})

test('postgres cancel: a statement that finished before the killer connected is not cancelled, the next one is left alone; an unconfirmed cancel invalidates', async () => {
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

  // pg_cancel_backend answering false cannot be confirmed: the session is invalidated.
  const refusedRunning = new FakeClient(() => new Promise<PostgresQueryResult>(() => undefined))
  const refusedKiller = scriptedKiller('SELECT pg_sleep(1)', 'f')
  const refused = makeSession(refusedRunning, { createCancelClient: () => refusedKiller })
  const refusedPending = refused.execute(executeRequest('SELECT pg_sleep(1)'))
  await new Promise<void>((resolve) => setImmediate(resolve))
  await refused.cancel('user')
  assert.deepEqual(refusedKiller.cancels, [{ pid: 42 }])
  await assert.rejects(() => refused.execute(executeRequest('SELECT 1')), (error: unknown) => (error as DriverError).driverCode === 'DC_SESSION_INVALIDATED')
  void refusedPending.catch(() => undefined)
  await refused.close()
})

test('postgres probe: version, escape fact, read-only enforcement and feature gating', async () => {
  const row = (version: string, num: string, standard: string, tx: string) => result([[version, num, `PostgreSQL ${version} on x86_64`, standard, tx, tx, 'appdb', 'public', 'f']])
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
  assert.deepEqual(ready.features['transaction.managed'], { state: 'supported', limits: { isolations: ['read-committed', 'repeatable-read', 'serializable'], savepoints: true, readOnlyBegin: true } })
  assert.deepEqual(ready.features['session.kill'], { state: 'supported', limits: { modes: ['cancel', 'terminate'] } })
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

test('postgres runtime connect: pg.Client config, PID query, read-only server setting and the four TLS modes', async () => {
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
  assert.equal(typeof session.facets.transaction?.savepoint, 'function')
  assert.equal(typeof session.facets.transaction?.rollbackTo, 'function')
  await session.close()
  await session.close()
  assert.equal(clients[0]!.endCalls, 1)

  const rwClients: FakeClient[] = []
  const rwRuntime = createPostgresProductRuntime({
    createClient: (config) => { configs.push(config); const client = new FakeClient((query) => query.text === 'SELECT pg_backend_pid()' ? result([[77]]) : emptyResult()); rwClients.push(client); return client },
  })
  const rw = await rwRuntime.connect(connectRequest({ access: 'read-write', namespace: [], options: { host: 'h', port: 6543, user: 'u', database: 'd', ssl: 'disabled' } }))
  assert.equal(configs.at(-1)!.ssl, false)
  assert.deepEqual(rwClients[0]!.queries.map((query) => query.text), ['SELECT pg_backend_pid()', 'SET statement_timeout = 1000'])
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

  // TLS modes: libpq's meaning. prefer and require encrypt without verifying; verify-full verifies chain and host name.
  assert.deepEqual(sslOption('prefer'), { rejectUnauthorized: false })
  assert.deepEqual(sslOption('require'), { rejectUnauthorized: false })
  assert.deepEqual(sslOption('verify-full'), { rejectUnauthorized: true })
  assert.equal(sslOption('disabled'), false)
  assert.deepEqual(sslOption('verify-full', { ca: 'PEM' }), { rejectUnauthorized: true, ca: 'PEM' })
  assert.deepEqual(sslOption('require', { cert: 'CERT', key: 'KEY' }), { rejectUnauthorized: false, cert: 'CERT', key: 'KEY' }, 'client certificates ride along')
  assert.equal(sslOption('disabled', { ca: 'PEM' }), false)
  const modes = createPostgresProductRuntime({
    createClient: (config) => { configs.push(config); return new FakeClient((query) => query.text === 'SELECT pg_backend_pid()' ? result([[90]]) : emptyResult()) },
  })
  await (await modes.connect(connectRequest({ access: 'read-write', namespace: [], options: { host: 'h', port: 1, user: 'u', database: 'd', ssl: 'verify-full' } }))).close()
  assert.deepEqual(configs.at(-1)!.ssl, { rejectUnauthorized: true })
  await (await modes.connect(connectRequest({ access: 'read-write', namespace: [], options: { host: 'h', port: 1, user: 'u', database: 'd', ssl: 'require' } }))).close()
  assert.deepEqual(configs.at(-1)!.ssl, { rejectUnauthorized: false })
})

test('postgres runtime: ssl prefer falls back to plaintext once when TLS cannot be established, and only then', async () => {
  const configs: PostgresClientConfig[] = []
  const created: FakeClient[] = []
  const runtime = createPostgresProductRuntime({
    createClient: (config) => {
      configs.push(config)
      const client = new FakeClient((query) => query.text === 'SELECT pg_backend_pid()' ? result([[91]]) : emptyResult())
      // The first dial (TLS) is refused the way a server without TLS refuses it.
      if (config.ssl !== false) client.connectError = new Error('The server does not support SSL connections')
      created.push(client)
      return client
    },
  })
  const session = await runtime.connect(connectRequest({ access: 'read-write', namespace: [], options: { host: 'h', port: 1, user: 'u', database: 'd', ssl: 'prefer' } }))
  assert.equal(created.length, 2, 'one TLS attempt, one plaintext retry')
  assert.deepEqual(configs[0]!.ssl, { rejectUnauthorized: false })
  assert.equal(configs[1]!.ssl, false)
  assert.ok(created[0]!.endCalls >= 1, 'the refused TLS client is closed')
  assert.equal(created[1]!.connectCalls, 1)
  await session.close()

  // `require` never falls back; neither does an authentication failure under prefer.
  const strictCreated: FakeClient[] = []
  const strict = createPostgresProductRuntime({
    createClient: (config) => { const client = new FakeClient(); client.connectError = new Error('The server does not support SSL connections'); strictCreated.push(client); return client },
  })
  await assert.rejects(() => strict.connect(connectRequest({ access: 'read-write', namespace: [], options: { host: 'h', port: 1, user: 'u', database: 'd', ssl: 'require' } })), /does not support SSL/)
  assert.equal(strictCreated.length, 1)
  const authCreated: FakeClient[] = []
  const auth = createPostgresProductRuntime({
    createClient: () => { const client = new FakeClient(); client.connectError = Object.assign(new Error('password authentication failed'), { code: '28P01' }); authCreated.push(client); return client },
  })
  const authFailure = await auth.connect(connectRequest({ access: 'read-write', namespace: [], options: { host: 'h', port: 1, user: 'u', database: 'd', ssl: 'prefer' } })).then(() => undefined, (error: unknown) => error)
  assert.equal(authRuntimeKind(auth, authFailure), 'auth')
  assert.equal(authCreated.length, 1)
})

function authRuntimeKind(runtime: ReturnType<typeof createPostgresProductRuntime>, error: unknown): string | undefined {
  return error === undefined ? undefined : runtime.classifyError(error).kind
}

test('postgres runtime: TLS files are read as PEM text at connect time and validated up front', async () => {
  const configs: PostgresClientConfig[] = []
  const runtime = createPostgresProductRuntime({ createClient: (config) => { configs.push(config); return new FakeClient((query) => query.text === 'SELECT pg_backend_pid()' ? result([[92]]) : emptyResult()) } })
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pg-tls-'))
  const ca = join(dir, 'ca.pem')
  const cert = join(dir, 'client.pem')
  const key = join(dir, 'client.key')
  try {
    writeFileSync(ca, '-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----\n')
    writeFileSync(cert, '-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----\n')
    writeFileSync(key, '-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----\n')
    const options = { host: 'h', port: 1, user: 'u', database: 'd', ssl: 'verify-full', sslCa: ca, sslCert: cert, sslKey: key }
    assert.deepEqual(await runtime.validateConnection({ driverId: 'postgres', productId: 'postgres', options, secrets: {}, readOnly: false }), [])
    const session = await runtime.connect(connectRequest({ access: 'read-write', namespace: [], options }))
    assert.deepEqual(configs.at(-1)!.ssl, {
      rejectUnauthorized: true,
      ca: '-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----\n',
      cert: '-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----\n',
      key: '-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----\n',
    })
    await session.close()
    // A file that cannot be read is a validation issue (and a configuration fault at connect).
    const missing = { ...options, sslCa: `${ca}.missing` }
    assert.deepEqual((await runtime.validateConnection({ driverId: 'postgres', productId: 'postgres', options: missing, secrets: {}, readOnly: false })).map((issue) => issue.path), ['sslCa'])
    await assert.rejects(() => runtime.connect(connectRequest({ access: 'read-write', namespace: [], options: missing })), (error: unknown) =>
      (error as DriverError).kind === 'unsupported' && (error as DriverError).driverCode === 'DC_TLS_FILE')
    assert.throws(() => readTlsFile(`${ca}.missing`, 'sslCa'), /sslCa/)
    assert.deepEqual(parsePostgresOptions({ user: 'u', database: 'd', ssl: 'bogus' }).issues.map((issue) => issue.path), ['ssl'])
    assert.deepEqual(parsePostgresOptions({ user: 'u', database: 'd', sslCa: 5 }).issues.map((issue) => issue.path), ['sslCa'])
    assert.deepEqual(parsePostgresOptions({ user: 'u', database: 'd', sslCa: '  ' }).values, { host: 'localhost', port: 5432, user: 'u', database: 'd', ssl: 'prefer' }, 'a blank path is unset')
    assert.equal(parsePostgresOptions({ user: 'u', database: 'd', ssl: 'verify-full' }).values?.ssl, 'verify-full')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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

test('driver contract suite: manifest, probe and facets agree for the postgres product, with both sample tables', async () => {
  const probeRow = ['17.2', '170002', 'PostgreSQL 17.2 on x86_64', 'on', 'off', 'off', 'appdb', 'public', 'f']
  const plan = [{ Plan: { 'Node Type': 'Seq Scan', 'Total Cost': 42.5, 'Plan Rows': 10, 'Actual Rows': 4, 'Actual Total Time': 0.25 }, 'Execution Time': 0.5 }]
  const client = new FakeClient((query) => {
    if (query.text.startsWith('SELECT current_setting')) return result([probeRow])
    if (query.text.startsWith('EXPLAIN')) return result([[JSON.stringify(plan)]], [{ name: 'QUERY PLAN', dataTypeID: 114 }])
    if (query.text.includes('pg_stat_activity') || query.text.includes('pg_namespace') || query.text.includes('SELECT hits.name') || query.text.includes('pg_proc') || query.text.includes('pg_type') || query.text.includes('pg_attribute')) return result([])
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
    errorSamples,
    lexicalSamples,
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
