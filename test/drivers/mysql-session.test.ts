import assert from 'node:assert/strict'
import test from 'node:test'
import { columnsOf } from '@dsh-data-center/driver-sdk/wire'
import type { FieldLike } from '../../packages/driver-mysql/src/codec.ts'
import type { MysqlConnectConfig } from '../../packages/driver-mysql/src/config.ts'
import { dialectRuntime } from '../../packages/driver-mysql/src/dialect.ts'
import { DriverFault } from '../../packages/driver-mysql/src/errors.ts'
import { MYSQL_PROFILES } from '../../packages/driver-mysql/src/profiles.ts'
import { createProductRuntime } from '../../packages/driver-mysql/src/runtime.ts'
import { foldIndexes, MysqlSession } from '../../packages/driver-mysql/src/session.ts'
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
  const outcome = await session.execute({ sql: 'SELECT * FROM t', maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal })
  assert.equal(outcome.results.length, 1)
  const first = outcome.results[0]!
  assert.equal(first.kind, 'rows')
  if (first.kind !== 'rows') return
  assert.equal(first.columns.length, 1)
  assert.deepEqual(first.rows.map((row) => row[0]), [{ kind: 'int64', value: '1' }, { kind: 'int64', value: '2' }])
  // `hasMore` is the data fact that the server has unfetched rows (here: the LIMIT+1 probe saw a third row).
  assert.equal(first.hasMore, true)
  assert.equal(first.commandTag, 'SELECT')
  assert.deepEqual(first.warnings, [])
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

test('session execute: a truncated non-continuable read reports hasMore as a data fact but keeps no cursor; non-SELECT and parameterised SQL run directly; DML is a status result', async () => {
  const fake = new FakeMysql(pagedResponder([1, 2, 3, 4, 5]))
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const capped = await session.execute({ sql: 'SELECT * FROM t', maxRows: 2, fetchSize: 2, offset: 0, continuable: false, signal })
  const cappedRows = capped.results[0]!
  assert.equal(cappedRows.kind, 'rows')
  if (cappedRows.kind === 'rows') {
    assert.equal(cappedRows.rows.length, 2)
    // The LIMIT+1 probe saw a third row: the server has more. That fact is reported regardless of
    // `continuable`, so the Host can mark the run as truncated by the statement limit.
    assert.equal(cappedRows.hasMore, true)
  }
  // But no cursor was opened for a non-continuable run, so there is nothing to continue.
  await assert.rejects(session.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal }), (error: unknown) => error instanceof DriverFault && error.kind === 'unsupported')

  fake.calls = []
  const show = await session.execute({ sql: 'SHOW TABLES', maxRows: 1, fetchSize: 1, offset: 0, continuable: true, signal })
  assert.equal(fake.calls[0]?.sql, 'SHOW TABLES')
  const showResult = show.results[0]!
  assert.equal(showResult.kind, 'rows')
  if (showResult.kind === 'rows') {
    assert.equal(showResult.rows.length, 3)
    assert.equal(showResult.hasMore, false)
    assert.equal(showResult.commandTag, 'SHOW')
  }

  fake.calls = []
  const parameterised = await session.execute({
    sql: 'SELECT ? AS x', params: [{ kind: 'int64', value: '5' }], maxRows: 1, fetchSize: 1, offset: 0, continuable: true, signal,
  })
  assert.equal(fake.calls[0]?.sql, 'SELECT ? AS x')
  assert.deepEqual(fake.calls[0]?.values, ['5'])
  const parameterisedResult = parameterised.results[0]!
  assert.equal(parameterisedResult.kind, 'rows')
  if (parameterisedResult.kind === 'rows') {
    assert.equal(parameterisedResult.rows.length, 1)
    assert.equal(parameterisedResult.hasMore, false)
  }

  fake.calls = []
  const dml = await session.execute({ sql: 'UPDATE t SET x = 1', maxRows: 100, fetchSize: 100, offset: 0, continuable: true, signal })
  assert.equal(fake.calls[0]?.sql, 'UPDATE t SET x = 1')
  assert.equal(dml.results.length, 1)
  // No columns: the statement's status with the synthesised tag and the server's matched-row count.
  assert.deepEqual(dml.results[0], { kind: 'status', commandTag: 'UPDATE', affectedRows: 3, warnings: [] })
  assert.equal('columns' in dml.results[0]!, false, 'a status result carries no columns or rows')
})

test('session execute: an insert reports the AUTO_INCREMENT id; an insert without one reports no id', async () => {
  const fake = new FakeMysql((options) => {
    if (options.sql === 'INSERT INTO t (a) VALUES (1)') return [{ affectedRows: 1, insertId: 42, changedRows: 1 }, undefined]
    if (options.sql === 'INSERT INTO t (a) VALUES (NULL)') return [{ affectedRows: 1, insertId: 0, changedRows: 1 }, undefined]
    return [[], []]
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const withId = await session.execute({ sql: 'INSERT INTO t (a) VALUES (1)', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  assert.deepEqual(withId.results[0], { kind: 'status', commandTag: 'INSERT', affectedRows: 1, changedRows: 1, insertId: '42', warnings: [] })
  const withoutId = await session.execute({ sql: 'INSERT INTO t (a) VALUES (NULL)', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  assert.deepEqual(withoutId.results[0], { kind: 'status', commandTag: 'INSERT', affectedRows: 1, changedRows: 1, warnings: [] })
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
  const firstResult = first.results[0]!
  assert.equal(firstResult.kind === 'rows' && firstResult.hasMore, true)
  await session.execute({ sql: 'SELECT 1', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  await assert.rejects(session.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal }), (error: unknown) => error instanceof DriverFault && error.kind === 'unsupported')

  refuseWrapped = true
  const fallback = await session.execute({ sql: 'SELECT * FROM t', maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal })
  const fallbackResult = fallback.results[0]!
  assert.equal(fallbackResult.kind, 'rows')
  if (fallbackResult.kind === 'rows') {
    // Uncapped by the wrapper's refusal: every row arrives and there is nothing left to continue.
    assert.equal(fallbackResult.rows.length, 5)
    assert.equal(fallbackResult.hasMore, false)
  }
})

test('session transactions: status() asks the server and falls back to maintained manual state; MySQL never aborts', async () => {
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
  assert.deepEqual(await session.transaction!.status(), { open: false, aborted: false })
  await session.transaction!.begin(signal)
  assert.deepEqual(await session.transaction!.status(), { open: true, aborted: false })
  assert.deepEqual(await session.transaction!.commit(signal), { commandTag: 'COMMIT' })
  assert.deepEqual(await session.transaction!.status(), { open: false, aborted: false })

  serverState = undefined
  // Force the manual fallback for a new statement on the same connection.
  await session.execute({ sql: 'SELECT 1', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: new AbortController().signal })
  await session.transaction!.begin(signal)
  assert.deepEqual(await session.transaction!.status(), { open: true, aborted: false })
  await session.execute({ sql: 'CREATE TABLE t2 (id int)', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: new AbortController().signal })
  assert.deepEqual(await session.transaction!.status(), { open: false, aborted: false })
  await session.transaction!.begin(signal)
  await session.transaction!.rollback(signal)
  assert.deepEqual(await session.transaction!.status(), { open: false, aborted: false })
})

test('session transactions: begin honours the declared isolation levels and read-only; an undeclared level is unsupported', async () => {
  const fake = new FakeMysql(() => [[], []])
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const sqls = (): string[] => fake.calls.map((call) => call.sql)

  await session.transaction!.begin(signal)
  assert.deepEqual(sqls(), ['BEGIN'], 'no options: a plain BEGIN')

  fake.calls = []
  await session.transaction!.begin(signal, { isolation: 'serializable' })
  // `SET TRANSACTION ISOLATION LEVEL` scopes to the next transaction, which is the BEGIN that follows.
  assert.deepEqual(sqls(), ['SET TRANSACTION ISOLATION LEVEL SERIALIZABLE', 'BEGIN'])

  fake.calls = []
  await session.transaction!.begin(signal, { readOnly: true, immediate: true })
  assert.deepEqual(sqls(), ['START TRANSACTION READ ONLY'], '`immediate` is not a MySQL concept and is ignored')

  fake.calls = []
  await session.transaction!.begin(signal, { isolation: 'read-committed', readOnly: true })
  assert.deepEqual(sqls(), ['SET TRANSACTION ISOLATION LEVEL READ COMMITTED', 'START TRANSACTION READ ONLY'])

  fake.calls = []
  await assert.rejects(
    session.transaction!.begin(signal, { isolation: 'snapshot' }),
    (error: unknown) => isDriverError(error) && error.kind === 'unsupported' && error.featureId === 'transaction.managed',
  )
  assert.deepEqual(sqls(), [], 'an unsupported level starts nothing')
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
    ['PRIMARY', 'primary', [{ name: 'id', position: 1 }]],
    ['idx_doc', 'nonUnique', [{ name: 'doc', position: 1 }]],
    ['uq_code', 'unique', [{ name: 'code', position: 1 }]],
  ])
  // The plain names in key order, as the row-identity rules consume them.
  assert.deepEqual(described.indexes.map((index) => columnsOf(index)), [['id'], ['doc'], ['code']])
  assert.deepEqual(described.foreignKeys, [{
    name: 'fk_parent', columns: ['id'], references: { namespace: ['shop'], table: 'parents', columns: ['id'] },
  }])
  assert.deepEqual(described.rowIdentity, { columns: ['id'], kind: 'primary-key' })
  assert.deepEqual(described.rowIdentityCandidates, [{ index: 'uq_code', columns: ['code'] }])
  // CHECK constraints and triggers are not read yet; the arrays are present and empty.
  assert.deepEqual(described.checkConstraints, [])
  assert.deepEqual(described.triggers, [])
  assert.deepEqual(described.ref, { namespace: ['shop'], name: 'items', kind: 'table' })
})

test('session catalog: a multi-column index keeps the server\'s SEQ_IN_INDEX order and a functional index uses its expression', () => {
  // Rows arrive as information_schema orders them: by INDEX_NAME, then SEQ_IN_INDEX.
  const indexes = foldIndexes([
    { name: 'PRIMARY', nonUnique: 0, seq: 1, columnName: 'a', indexType: 'BTREE', subPart: null },
    { name: 'PRIMARY', nonUnique: 0, seq: 2, columnName: 'b', indexType: 'BTREE', subPart: null },
    { name: 'idx_expr', nonUnique: 1, seq: 1, columnName: null, expression: '(`x` + 1)', indexType: 'BTREE', subPart: null },
    { name: 'idx_prefix', nonUnique: 1, seq: 1, columnName: 'code', indexType: 'BTREE', subPart: 8 },
  ])
  assert.deepEqual(indexes.map((index) => [index.name, index.columns, index.partial]), [
    ['PRIMARY', [{ name: 'a', position: 1 }, { name: 'b', position: 2 }], undefined],
    ['idx_expr', [{ name: '(`x` + 1)', position: 1 }], undefined],
    ['idx_prefix', [{ name: 'code', position: 1 }], true],
  ])
})

test('session catalog: namespaces are one-level paths with the default database marked', async () => {
  const fake = new FakeMysql((options) => (options.sql.includes('information_schema.SCHEMATA') ? [[{ name: 'mysql' }, { name: 'shop' }], []] : [[], []]))
  const signal = new AbortController().signal
  assert.deepEqual(await sessionWith(fake).catalog!.namespaces(signal), [{ path: ['mysql'] }, { path: ['shop'] }])
  const withDefault = sessionWith(fake, { ...CONFIG, database: 'shop' })
  assert.deepEqual(await withDefault.catalog!.namespaces(signal), [{ path: ['mysql'] }, { path: ['shop'], isDefault: true }])
})

test('session catalog: objects, routines and search honour the kinds filter without inventing kinds', async () => {
  const fake = new FakeMysql((options) => {
    const sql = options.sql
    // Search rows carry `kind`; the procedure row only exists when the ROUTINES half of the UNION ran.
    if (sql.startsWith('SELECT TABLE_SCHEMA AS schemaName')) {
      const found: Record<string, unknown>[] = [{ schemaName: 'shop', name: 'alpha', kind: 'table' }]
      return [sql.includes('UNION ALL') ? [...found, { schemaName: 'shop', name: 'gamma', kind: 'procedure' }] : found, []]
    }
    if (sql.includes('FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?')) {
      return [[
        { name: 'alpha', type: 'BASE TABLE', rowsEstimate: '120', comment: 'a table' },
        { name: 'beta', type: 'VIEW', rowsEstimate: null, comment: '' },
      ], []]
    }
    if (sql.includes('FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?')) {
      return [[{ name: 'gamma', type: 'PROCEDURE' }, { name: 'delta', type: 'FUNCTION' }], []]
    }
    return [[], []]
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal

  const all = await session.catalog!.objects(['shop'], {}, signal)
  assert.deepEqual(all.map((object) => [object.name, object.kind, object.schema]), [['alpha', 'table', 'shop'], ['beta', 'view', 'shop']])
  assert.equal(all[0]?.rowsEstimate, 120)
  assert.equal(all[0]?.comment, 'a table')
  assert.deepEqual((await session.catalog!.objects(['shop'], { kinds: ['view'] }, signal)).map((object) => object.name), ['beta'])
  assert.deepEqual(await session.catalog!.objects(['shop'], { kinds: ['sequence', 'trigger'] }, signal), [])

  const routines = await session.catalog!.routines!(['shop'], {}, signal)
  assert.deepEqual(routines, [{ namespace: ['shop'], name: 'gamma', kind: 'procedure' }, { namespace: ['shop'], name: 'delta', kind: 'function' }])
  assert.deepEqual((await session.catalog!.routines!(['shop'], { kinds: ['function'] }, signal)).map((routine) => routine.name), ['delta'])
  assert.deepEqual(await session.catalog!.routines!(['shop'], { kinds: ['package'] }, signal), [])

  assert.deepEqual((await session.catalog!.search!('a', ['shop'], 10, {}, signal)).map((object) => [object.name, object.kind]), [['alpha', 'table'], ['gamma', 'procedure']])
  fake.calls = []
  const tablesOnly = await session.catalog!.search!('a', ['shop'], 10, { kinds: ['table'] }, signal)
  assert.deepEqual(tablesOnly.map((object) => object.name), ['alpha'])
  assert.ok(fake.calls.every((call) => !call.sql!.includes('UNION ALL')), 'a filter without routine kinds never asks information_schema.ROUTINES')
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
  const signal = new AbortController().signal
  const sessions = await session.sessions!.list(signal)
  assert.equal(sessions.length, 2)
  assert.equal(sessions[0]?.id, 77)
  assert.equal(sessions[0]?.self, true)
  assert.equal(sessions[0]?.namespace, 'app')
  assert.equal(sessions[0]?.statement, null)
  assert.equal(sessions[1]?.self, undefined)
  assert.equal(sessions[1]?.namespace, null)
  await assert.rejects(session.sessions!.kill(77, { mode: 'terminate' }, signal), (error: unknown) => error instanceof DriverFault && error.kind === 'permission')
  await assert.rejects(session.sessions!.kill('not-an-id', { mode: 'terminate' }, signal), (error: unknown) => error instanceof DriverFault && error.kind === 'protocol')
  // The `cancel` mode is not declared (KILL QUERY through administration is a later step): unsupported, with the feature id.
  await assert.rejects(
    session.sessions!.kill(88, { mode: 'cancel' }, signal),
    (error: unknown) => isDriverError(error) && error.kind === 'unsupported' && error.featureId === 'session.kill',
  )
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

test('session: the dialect is session-bound (the runtime no longer carries one)', () => {
  const session = sessionWith(new FakeMysql())
  assert.equal(session.dialect, dialectRuntime)
  assert.equal(typeof session.dialect.paginateRead, 'function')
  assert.equal('dialect' in createProductRuntime(MYSQL_PROFILES.mysql), false)
})

test('session sessions admin: terminate ends another session through a secondary connection and closes it', async () => {
  const signal = new AbortController().signal
  const killer = new FakeKiller()
  const session = sessionWithKiller(new FakeMysql(), killer)
  await session.sessions!.kill(88, { mode: 'terminate' }, signal)
  // `KILL <id>` is `KILL CONNECTION`; the killer connection is closed gracefully afterwards.
  assert.deepEqual(killer.kills, ['KILL 88'])
  assert.equal(killer.ended, 1)
  assert.equal(killer.destroyed, 0)
  await session.sessions!.kill('  88 ', { mode: 'terminate' }, signal)
  assert.deepEqual(killer.kills, ['KILL 88', 'KILL 88'])
})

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
