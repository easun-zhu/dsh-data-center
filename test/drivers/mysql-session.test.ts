import assert from 'node:assert/strict'
import test from 'node:test'
import type { FieldLike } from '../../packages/driver-mysql/src/codec.ts'
import type { MysqlConnectConfig } from '../../packages/driver-mysql/src/config.ts'
import { DriverFault } from '../../packages/driver-mysql/src/errors.ts'
import { MYSQL_PROFILES } from '../../packages/driver-mysql/src/profiles.ts'
import { MysqlSession } from '../../packages/driver-mysql/src/session.ts'
import { isDriverError } from '@dsh-data-center/driver-sdk/runtime'

interface ExecOptions { sql: string; values?: unknown[]; rowsAsArray?: boolean }
type Responder = (options: ExecOptions) => [unknown, FieldLike[] | undefined] | Promise<[unknown, FieldLike[] | undefined]>

class FakeMysql {
  readonly threadId = 77
  calls: ExecOptions[] = []
  destroyed = false
  ended = false
  #responder: Responder = () => [[], []]

  constructor(responder?: Responder) { if (responder !== undefined) this.#responder = responder }
  respond(responder: Responder): void { this.#responder = responder }
  on(_event: string, _listener: (...args: unknown[]) => void): this { return this }
  destroy(): void { this.destroyed = true }
  async end(): Promise<void> { this.ended = true }
  async execute(options: ExecOptions): Promise<[unknown, FieldLike[] | undefined]> {
    this.calls.push(options)
    return await this.#responder(options)
  }
  async query(options: ExecOptions): Promise<[unknown, FieldLike[] | undefined]> {
    this.calls.push({ ...options, method: 'query' } as ExecOptions)
    return await this.#responder(options)
  }
}

const CONFIG: MysqlConnectConfig = {
  host: 'localhost', port: 3306, user: 'root', tls: 'disabled', connectTimeout: 1000, statementMs: 0, readOnly: false,
}

function sessionWith(fake: FakeMysql, config: MysqlConnectConfig = CONFIG): MysqlSession {
  return new MysqlSession(fake as never, config, MYSQL_PROFILES.mysql, {} as never)
}

const ID_FIELD: FieldLike = { name: 'id', type: 8, flags: 1 }

function idRows(ids: readonly number[], asArray: boolean): unknown[] {
  return asArray ? ids.map((id) => [String(id)]) : ids.map((id) => ({ id: String(id) }))
}

function pagedResponder(allIds: readonly number[]): Responder {
  return (options) => {
    const sql = options.sql
    const match = /LIMIT (\d+) OFFSET (\d+)$/.exec(sql)
    if (match !== null && sql.includes('dc_page')) {
      const limit = Number(match[1])
      const offset = Number(match[2])
      return [idRows(allIds.slice(offset, offset + limit), options.rowsAsArray === true), [ID_FIELD]]
    }
    if (sql === 'UPDATE t SET x = 1') return [{ affectedRows: 3, insertId: 0 }, undefined]
    if (sql === 'SHOW TABLES') return [idRows([1, 2, 3], options.rowsAsArray === true), [ID_FIELD]]
    if (sql.startsWith('SELECT ? AS x')) return [idRows([5], options.rowsAsArray === true), [ID_FIELD]]
    return [[], []]
  }
}

test('session execute: SELECT is wrapped with LIMIT+1, capped, and continues by offset', async () => {
  const fake = new FakeMysql(pagedResponder([1, 2, 3, 4, 5]))
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const first = await session.execute({ sql: 'SELECT * FROM t', maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal })
  assert.equal(first.columns.length, 1)
  assert.deepEqual(first.rows.map((row) => row[0]), [{ kind: 'int64', value: '1' }, { kind: 'int64', value: '2' }])
  assert.equal(first.hasMore, true)
  assert.equal(first.continuation, true)
  assert.equal(fake.calls[0]?.sql, 'SELECT * FROM (SELECT * FROM t) AS `dc_page` LIMIT 3 OFFSET 0')
  assert.equal(fake.calls[0]?.rowsAsArray, true)

  const second = await session.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal })
  assert.deepEqual(second.rows.map((row) => row[0]), [{ kind: 'int64', value: '3' }, { kind: 'int64', value: '4' }])
  assert.equal(second.hasMore, true)
  assert.equal(fake.calls[1]?.sql, 'SELECT * FROM (SELECT * FROM t) AS `dc_page` LIMIT 3 OFFSET 2')

  const third = await session.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal })
  assert.deepEqual(third.rows.map((row) => row[0]), [{ kind: 'int64', value: '5' }])
  assert.equal(third.hasMore, false)
  assert.equal(fake.calls[2]?.sql, 'SELECT * FROM (SELECT * FROM t) AS `dc_page` LIMIT 3 OFFSET 4')

  await session.continuation!.close()
  await session.continuation!.close()
  await assert.rejects(session.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal }), (error: unknown) => error instanceof DriverFault && error.kind === 'unsupported')
})

test('session initialize: MySQL bounds SELECT statements on the server from timeouts.statementMs; OceanBase and refusals keep the Host timer', async () => {
  const signal = new AbortController().signal
  const version = (fake: FakeMysql): FakeMysql => { fake.respond((options) => (options.sql.startsWith('SELECT VERSION()') ? [[{ version: '8.0.36' }], []] : [[], []])); return fake }

  const bounded = version(new FakeMysql())
  const session = new MysqlSession(bounded as never, { ...CONFIG, statementMs: 60_000 }, MYSQL_PROFILES.mysql, {} as never)
  await session.initialize(signal)
  assert.deepEqual(bounded.calls.map((call) => call.sql), ['SET SESSION max_execution_time = 60000'])
  assert.equal((await session.probe(signal)).facts.statementTimeout, 'server')

  // OceanBase's timeout variables are not verified against a live tenant: nothing is set there.
  const oceanbase = version(new FakeMysql())
  const obSession = new MysqlSession(oceanbase as never, { ...CONFIG, statementMs: 60_000 }, MYSQL_PROFILES['oceanbase-mysql'], {} as never)
  await obSession.initialize(signal)
  assert.deepEqual(oceanbase.calls, [])
  assert.equal((await obSession.probe(signal)).facts.statementTimeout, 'host')

  // 0 disables the bound; a value the unsigned 32-bit variable cannot hold is not attempted.
  for (const statementMs of [0, 5_000_000_000]) {
    const fake = new FakeMysql()
    await new MysqlSession(fake as never, { ...CONFIG, statementMs }, MYSQL_PROFILES.mysql, {} as never).initialize(signal)
    assert.deepEqual(fake.calls, [])
  }

  // MariaDB and 5.7 before 5.7.8 answer "unknown system variable": not a connection problem.
  const refusing = version(new FakeMysql())
  refusing.respond((options) => {
    if (options.sql.startsWith('SET SESSION max_execution_time')) throw Object.assign(new Error("Unknown system variable 'max_execution_time'"), { errno: 1193, code: 'ER_UNKNOWN_SYSTEM_VARIABLE' })
    return options.sql.startsWith('SELECT VERSION()') ? [[{ version: '5.7.44-log' }], []] : [[], []]
  })
  const refused = new MysqlSession(refusing as never, { ...CONFIG, statementMs: 60_000 }, MYSQL_PROFILES.mysql, {} as never)
  await refused.initialize(signal)
  assert.equal((await refused.probe(signal)).facts.statementTimeout, 'host')
  assert.deepEqual(refusing.calls.map((call) => call.sql).filter((sql) => sql.startsWith('SET SESSION')), ['SET SESSION max_execution_time = 60000'])
})

test('session catalog: a missing object is a data error (not-found), never a session-level unknown', async () => {
  const fake = new FakeMysql(() => [[], []])
  await assert.rejects(
    sessionWith(fake).catalog!.describe({ namespace: ['shop'], name: 'missing' }, new AbortController().signal),
    (error: unknown) => isDriverError(error) && error.kind === 'not-found' && error.driverCode === 'DC_OBJECT_NOT_FOUND',
  )
})

test('session execute: non-continuable reads cap rows but leave no cursor; non-SELECT and parameterised SQL run directly', async () => {
  const fake = new FakeMysql(pagedResponder([1, 2, 3, 4, 5]))
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const capped = await session.execute({ sql: 'SELECT * FROM t', maxRows: 2, fetchSize: 2, offset: 0, continuable: false, signal })
  assert.equal(capped.rows.length, 2)
  assert.equal(capped.hasMore, true)
  assert.equal(capped.continuation, false)
  await assert.rejects(session.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal }), (error: unknown) => error instanceof DriverFault && error.kind === 'unsupported')

  fake.calls = []
  const show = await session.execute({ sql: 'SHOW TABLES', maxRows: 1, fetchSize: 1, offset: 0, continuable: true, signal })
  assert.equal(fake.calls[0]?.sql, 'SHOW TABLES')
  assert.equal(show.rows.length, 3)
  assert.equal(show.hasMore, false)
  assert.equal(show.continuation, false)

  fake.calls = []
  const parameterised = await session.execute({
    sql: 'SELECT ? AS x', params: [{ kind: 'int64', value: '5' }], maxRows: 1, fetchSize: 1, offset: 0, continuable: true, signal,
  })
  assert.equal(fake.calls[0]?.sql, 'SELECT ? AS x')
  assert.deepEqual(fake.calls[0]?.values, ['5'])
  assert.equal(parameterised.rows.length, 1)
  assert.equal(parameterised.hasMore, false)
  assert.equal(parameterised.continuation, false)

  fake.calls = []
  const dml = await session.execute({ sql: 'UPDATE t SET x = 1', maxRows: 100, fetchSize: 100, offset: 0, continuable: true, signal })
  assert.equal(fake.calls[0]?.sql, 'UPDATE t SET x = 1')
  assert.equal(dml.affectedRows, 3)
  assert.equal(dml.insertId, '0')
  assert.deepEqual(dml.columns, [])
  assert.deepEqual(dml.rows, [])
  assert.equal(dml.hasMore, false)
})

test('session execute: a new statement discards the previous cursor; wrap refusals fall back to the original SQL', async () => {
  const allIds = [1, 2, 3, 4, 5]
  let refuseWrapped = false
  const fake = new FakeMysql((options) => {
    if (refuseWrapped && options.sql.includes('dc_page')) {
      refuseWrapped = false
      throw Object.assign(new Error('syntax'), { code: 'ER_PARSE_ERROR', errno: 1064, sqlState: '42000' })
    }
    if (options.sql === 'SELECT * FROM t') return [idRows(allIds, options.rowsAsArray === true), [ID_FIELD]]
    return pagedResponder(allIds)(options)
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const first = await session.execute({ sql: 'SELECT * FROM t', maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal })
  assert.equal(first.continuation, true)
  await session.execute({ sql: 'SELECT 1', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  await assert.rejects(session.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal }), (error: unknown) => error instanceof DriverFault && error.kind === 'unsupported')

  refuseWrapped = true
  const fallback = await session.execute({ sql: 'SELECT * FROM t', maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal })
  assert.equal(fallback.rows.length, 5)
  assert.equal(fallback.hasMore, false)
  assert.equal(fallback.continuation, false)
})

test('session transactions: in_transaction asks the server and falls back to maintained manual state', async () => {
  let serverState: number | undefined = 0
  const fake = new FakeMysql((options) => {
    const sql = options.sql
    if (/@@session\.in_transaction/i.test(sql)) {
      if (serverState === undefined) throw Object.assign(new Error("Unknown system variable 'in_transaction'"), { code: 'ER_UNKNOWN_SYSTEM_VARIABLE', errno: 1193 })
      return [options.rowsAsArray === true ? [[serverState]] : [{ in_transaction: serverState }], []]
    }
    if (sql === 'BEGIN') { serverState = serverState === undefined ? serverState : 1; return [{ affectedRows: 0, insertId: 0 }, undefined] }
    if (sql === 'COMMIT' || sql === 'ROLLBACK') { if (serverState !== undefined) serverState = 0; return [{ affectedRows: 0, insertId: 0 }, undefined] }
    return [[], []]
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  assert.equal(await session.transaction!.inTransaction(), false)
  await session.transaction!.begin(signal)
  assert.equal(await session.transaction!.inTransaction(), true)
  await session.transaction!.commit(signal)
  assert.equal(await session.transaction!.inTransaction(), false)

  serverState = undefined
  // Force the manual fallback for a new statement on the same connection.
  await session.execute({ sql: 'SELECT 1', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: new AbortController().signal })
  await session.transaction!.begin(signal)
  assert.equal(await session.transaction!.inTransaction(), true)
  await session.execute({ sql: 'CREATE TABLE t2 (id int)', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: new AbortController().signal })
  assert.equal(await session.transaction!.inTransaction(), false)
  await session.transaction!.begin(signal)
  await session.transaction!.rollback(signal)
  assert.equal(await session.transaction!.inTransaction(), false)
})

test('session catalog: describe builds columns, indexes, foreign keys and row identity from information_schema', async () => {
  const fake = new FakeMysql((options) => {
    const sql = options.sql
    if (sql.includes('FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?') && sql.startsWith('SELECT TABLE_TYPE AS type, TABLE_COMMENT')) {
      return [[{ type: 'BASE TABLE', comment: 'items' }], []]
    }
    if (sql.includes('FROM information_schema.COLUMNS')) {
      return [[
        { name: 'id', nullable: 'NO', columnType: 'bigint unsigned', dataType: 'bigint', extra: 'auto_increment' },
        { name: 'code', nullable: 'NO', columnType: 'varchar(20)', dataType: 'varchar', extra: '' },
        { name: 'total', nullable: 'YES', columnType: 'decimal(10,2)', dataType: 'decimal', extra: 'VIRTUAL GENERATED' },
        { name: 'doc', nullable: 'YES', columnType: 'json', dataType: 'json', extra: '' },
      ], []]
    }
    if (sql.includes('FROM information_schema.STATISTICS')) {
      return [[
        { name: 'PRIMARY', nonUnique: 0, seq: 1, columnName: 'id', indexType: 'BTREE', subPart: null },
        { name: 'uq_code', nonUnique: 0, seq: 1, columnName: 'code', indexType: 'BTREE', subPart: null },
        { name: 'idx_doc', nonUnique: 1, seq: 1, columnName: 'doc', indexType: 'BTREE', subPart: null },
      ], []]
    }
    if (sql.includes('FROM information_schema.KEY_COLUMN_USAGE')) {
      return [[{ name: 'fk_parent', columnName: 'id', ordinal: 1, refSchema: 'shop', refTable: 'parents', refColumn: 'id' }], []]
    }
    return [[], []]
  })
  const session = sessionWith(fake)
  const described = await session.catalog!.describe({ namespace: ['shop'], name: 'items' }, new AbortController().signal)
  assert.equal(described.kind, 'table')
  assert.equal(described.comment, 'items')
  assert.deepEqual(described.columns.map((column) => [column.name, column.logicalType, column.nullable, column.editable, column.generated, column.identity]), [
    ['id', 'integer', false, true, false, true],
    ['code', 'text', false, true, false, false],
    ['total', 'decimal', true, false, true, false],
    ['doc', 'json', true, true, false, false],
  ])
  assert.deepEqual(described.indexes.map((index) => [index.name, index.kind, index.columns]), [
    ['PRIMARY', 'primary', ['id']],
    ['idx_doc', 'nonUnique', ['doc']],
    ['uq_code', 'unique', ['code']],
  ])
  assert.deepEqual(described.foreignKeys, [{
    name: 'fk_parent', columns: ['id'], references: { namespace: ['shop'], table: 'parents', columns: ['id'] },
  }])
  assert.deepEqual(described.rowIdentity, { columns: ['id'], kind: 'primary-key' })
  assert.deepEqual(described.rowIdentityCandidates, [{ index: 'uq_code', columns: ['code'] }])
})

test('session sessions admin lists PROCESSLIST, marks self and refuses to kill its own thread', async () => {
  const fake = new FakeMysql((options) => {
    if (options.sql.includes('information_schema.PROCESSLIST')) {
      return [
        options.rowsAsArray === true ? [] : [
          { id: '77', user: 'root', host: 'localhost', db: 'app', command: 'Sleep', time: '4', state: '', info: null },
          { id: '88', user: 'app', host: '10.0.0.2', db: null, command: 'Query', time: '1', state: 'executing', info: 'SELECT 1' },
        ],
        [],
      ]
    }
    return [[], []]
  })
  const session = sessionWith(fake)
  const sessions = await session.sessions!.list(new AbortController().signal)
  assert.equal(sessions.length, 2)
  assert.equal(sessions[0]?.id, 77)
  assert.equal(sessions[0]?.self, true)
  assert.equal(sessions[0]?.namespace, 'app')
  assert.equal(sessions[0]?.statement, null)
  assert.equal(sessions[1]?.self, undefined)
  assert.equal(sessions[1]?.namespace, null)
  await assert.rejects(session.sessions!.kill(77, new AbortController().signal), (error: unknown) => error instanceof DriverFault && error.kind === 'permission')
  await assert.rejects(session.sessions!.kill('not-an-id', new AbortController().signal), (error: unknown) => error instanceof DriverFault && error.kind === 'protocol')
})

/** A killer connection whose PROCESSLIST answer is scripted; records every KILL it is asked for. */
class FakeKiller {
  readonly kills: string[] = []
  processlist: Record<string, unknown>[] = []
  ended = 0
  destroyed = 0
  on(): this { return this }
  async end(): Promise<void> { this.ended += 1 }
  destroy(): void { this.destroyed += 1 }
  async query(sql: string, _values?: unknown[]): Promise<[unknown, unknown]> {
    if (sql.startsWith('SELECT INFO AS info')) return [this.processlist, []]
    if (sql.startsWith('KILL')) { this.kills.push(sql); return [{ affectedRows: 0 }, undefined] }
    throw new Error(`unexpected killer statement: ${sql}`)
  }
}

function sessionWithKiller(fake: FakeMysql, killer: FakeKiller, beforeConnect?: Promise<void>): MysqlSession {
  return new MysqlSession(fake as never, CONFIG, MYSQL_PROFILES.mysql, {} as never, {
    createSecondary: async () => { if (beforeConnect !== undefined) await beforeConnect; return killer as never },
  })
}

function slowSession(): { fake: FakeMysql; release: () => void } {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const fake = new FakeMysql(async (options) => { await gate; return [idRows([1], options.rowsAsArray === true), [ID_FIELD]] })
  return { fake, release }
}

test('session cancel: kills only when the connection still runs the tracked statement, never the next one', async () => {
  const signal = new AbortController().signal
  const pageSql = 'SELECT * FROM (SELECT slow) AS `dc_page` LIMIT 1 OFFSET 0'
  const request = (sql: string) => ({ sql, maxRows: 0, fetchSize: 1, offset: 0, continuable: false, signal })

  // 1. The statement is still running: the kill is issued and confirmed.
  const running = slowSession()
  const killer = new FakeKiller()
  killer.processlist = [{ info: `  ${pageSql}  ` }]
  const session = sessionWithKiller(running.fake, killer)
  const pending = session.execute(request('SELECT slow'))
  await new Promise<void>((resolve) => setImmediate(resolve))
  await session.cancel('user')
  assert.deepEqual(killer.kills, ['KILL QUERY 77'])
  assert.equal(session.lastCancelOutcome, 'killed')
  assert.equal(killer.ended, 1)
  running.release()
  await pending
  await session.close()

  // 2. The race: cancel is taken while query 1 runs, but the killer connects only after query 1 finished and
  //    query 2 started. The server now runs query 2, which is not what this cancel is about: nothing is killed.
  const racing = slowSession()
  let killerConnected!: () => void
  const killerGate = new Promise<void>((resolve) => { killerConnected = resolve })
  const lateKiller = new FakeKiller()
  const second = sessionWithKiller(racing.fake, lateKiller, killerGate)
  const first = second.execute(request('SELECT slow'))
  const secondPending = second.execute(request('SELECT other'))
  await new Promise<void>((resolve) => setImmediate(resolve))
  const cancelling = second.cancel('user')
  racing.release()
  await first
  lateKiller.processlist = [{ info: 'SELECT other' }]
  killerConnected()
  await cancelling
  assert.deepEqual(lateKiller.kills, [])
  assert.equal(second.lastCancelOutcome, 'already-finished')
  // The connection is intact: the second statement still completes normally.
  await secondPending
  await second.close()

  // 3. The connection is idle by the time the killer is connected: nothing to kill, nothing broken.
  const idle = slowSession()
  const thirdKiller = new FakeKiller()
  const third = sessionWithKiller(idle.fake, thirdKiller)
  const thirdPending = third.execute(request('SELECT slow'))
  await new Promise<void>((resolve) => setImmediate(resolve))
  const thirdCancel = third.cancel('user')
  thirdKiller.processlist = [{ info: null }]
  await thirdCancel
  assert.deepEqual(thirdKiller.kills, [])
  assert.equal(third.lastCancelOutcome, 'already-finished')
  idle.release()
  await thirdPending
  await third.close()
})
