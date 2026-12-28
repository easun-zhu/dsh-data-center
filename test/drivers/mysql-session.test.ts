import assert from 'node:assert/strict'
import test from 'node:test'
import { columnsOf } from '@dsh-data-center/driver-sdk/wire'
import type { FieldLike } from '../../packages/driver-mysql/src/codec.ts'
import type { MysqlConnectConfig } from '../../packages/driver-mysql/src/config.ts'
import { dialectRuntime } from '../../packages/driver-mysql/src/dialect.ts'
import { DriverFault, classifyMysqlError } from '../../packages/driver-mysql/src/errors.ts'
import { MYSQL_PROFILES } from '../../packages/driver-mysql/src/profiles.ts'
import { OCEANBASE_MYSQL_PROFILE } from '../../packages/driver-oceanbase/src/profiles.ts'
import { createProductRuntime } from '../../packages/driver-mysql/src/runtime.ts'
import { foldForeignKeys, foldIndexes, MysqlSession, normalizeSignature, parseRoutineRef, signatureOfParameters } from '../../packages/driver-mysql/src/session.ts'
import { isDriverError } from '@dsh-data-center/driver-sdk/runtime'

interface ExecOptions { sql: string; values?: unknown[]; rowsAsArray?: boolean; method?: 'query' }
type Responder = (options: ExecOptions) => [unknown, FieldLike[] | undefined] | Promise<[unknown, FieldLike[] | undefined]>

/** A mysql2 promise connection as the session sees it; `serverStatus` is what the raw connection would expose. */
class FakeMysql {
  readonly threadId = 77
  calls: ExecOptions[] = []
  destroyed = false
  ended = false
  /** mysql2's raw connection keeps the server's status flags; `undefined` models a library that does not expose them. */
  readonly connection: { serverStatus?: number } = {}
  #responder: Responder = () => [[], []]

  constructor(responder?: Responder) { if (responder !== undefined) this.#responder = responder }
  respond(responder: Responder): void { this.#responder = responder }
  /** The current responder (lets a test wrap the previous one). */
  currentResponder(): Responder { return this.#responder }
  on(_event: string, _listener: (...args: unknown[]) => void): this { return this }
  destroy(): void { this.destroyed = true }
  async end(): Promise<void> { this.ended = true }
  async execute(options: ExecOptions): Promise<[unknown, FieldLike[] | undefined]> {
    this.calls.push(options)
    return await this.#responder(options)
  }
  async query(options: ExecOptions): Promise<[unknown, FieldLike[] | undefined]> {
    this.calls.push({ ...options, method: 'query' })
    return await this.#responder(options)
  }
}

const CONFIG: MysqlConnectConfig = {
  host: 'localhost', port: 3306, user: 'root', tls: 'disabled', connectTimeout: 1000, statementMs: 0, readOnly: false,
}

const IN_TRANS = 1

function sessionWith(fake: FakeMysql, config: MysqlConnectConfig = CONFIG): MysqlSession {
  return new MysqlSession(fake as never, config, MYSQL_PROFILES.mysql, {} as never)
}

const ID_FIELD: FieldLike = { name: 'id', type: 8, flags: 1 }
const NAME_FIELD: FieldLike = { name: 'name', type: 253, flags: 0 }

function idRows(ids: readonly number[], asArray: boolean): unknown[] {
  return asArray ? ids.map((id) => [String(id)]) : ids.map((id) => ({ id: String(id) }))
}

function pagedResponder(allIds: readonly number[]): Responder {
  return (options) => {
    const sql = options.sql
    if (sql === 'SELECT * FROM (SELECT ? AS x) AS `dc_page` LIMIT 2 OFFSET 0') return [idRows([5], options.rowsAsArray === true), [ID_FIELD]]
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

/** SQL text of every call so far. */
function sqls(fake: FakeMysql): string[] { return fake.calls.map((call) => call.sql) }

test('session execute: SELECT is wrapped with LIMIT+1, capped, continues by offset, and asks for warnings after every page', async () => {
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
  assert.deepEqual(sqls(fake), ['SELECT * FROM (SELECT * FROM t) AS `dc_page` LIMIT 3 OFFSET 0', 'SHOW WARNINGS'])
  assert.equal(fake.calls[0]?.rowsAsArray, true)

  const second = await session.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal })
  assert.deepEqual(second.rows.map((row) => row[0]), [{ kind: 'int64', value: '3' }, { kind: 'int64', value: '4' }])
  assert.equal(second.hasMore, true)
  assert.equal(fake.calls[2]?.sql, 'SELECT * FROM (SELECT * FROM t) AS `dc_page` LIMIT 3 OFFSET 2')

  const third = await session.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal })
  assert.deepEqual(third.rows.map((row) => row[0]), [{ kind: 'int64', value: '5' }])
  assert.equal(third.hasMore, false)
  assert.equal(fake.calls[4]?.sql, 'SELECT * FROM (SELECT * FROM t) AS `dc_page` LIMIT 3 OFFSET 4')

  await session.continuation!.close()
  await session.continuation!.close()
  await assert.rejects(session.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal }), (error: unknown) => error instanceof DriverFault && error.kind === 'unsupported')
})

test('session execute and continuation enforce maxBytes page budgets without skipping rows', async () => {
  const fake = new FakeMysql(pagedResponder([1, 2, 3, 4, 5]))
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const first = await session.execute({ sql: 'SELECT * FROM t', maxRows: 5, fetchSize: 5, offset: 0, continuable: true, maxBytes: 50, signal })
  const firstRows = first.results[0]!
  assert.equal(firstRows.kind, 'rows')
  if (firstRows.kind !== 'rows') return
  assert.equal(firstRows.rows.length, 1, 'one row fits the 50-byte page; the next would cross it')
  assert.equal(firstRows.hasMore, true)
  const ids = [firstRows.rows[0]![0]]
  let more: boolean = firstRows.hasMore
  while (more) {
    const page = await session.continuation!.fetch({ maxRows: 5, fetchSize: 5, maxBytes: 50, signal })
    assert.ok(page.rows.length <= 1, 'every continuation page uses the byte budget')
    ids.push(...page.rows.map((row) => row[0]))
    more = page.hasMore
  }
  assert.deepEqual(ids, [1, 2, 3, 4, 5].map((value) => ({ kind: 'int64', value: String(value) })))
  await session.continuation!.close()
})

test('session execute: WITH … SELECT is capped like a read; WITH … INSERT runs as written', async () => {
  const fake = new FakeMysql((options) => {
    if (options.sql.startsWith('WITH c AS (SELECT 1 AS id) INSERT')) return [{ affectedRows: 1, insertId: 0, changedRows: 1 }, undefined]
    return pagedResponder([1, 2, 3])(options)
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const read = await session.execute({ sql: 'WITH c AS (SELECT id FROM t) SELECT * FROM c', maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal })
  assert.equal(sqls(fake)[0], 'SELECT * FROM (WITH c AS (SELECT id FROM t) SELECT * FROM c) AS `dc_page` LIMIT 3 OFFSET 0')
  const readResult = read.results[0]!
  assert.equal(readResult.kind === 'rows' && readResult.hasMore, true)
  fake.calls = []
  const write = await session.execute({ sql: 'WITH c AS (SELECT 1 AS id) INSERT INTO t SELECT * FROM c', maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal })
  assert.equal(sqls(fake)[0], 'WITH c AS (SELECT 1 AS id) INSERT INTO t SELECT * FROM c', 'DML is never wrapped')
  assert.equal(write.results[0]!.kind, 'status')
})

test('session execute: warnings — the OK packet\'s count gates SHOW WARNINGS for status results, rows results always ask, levels map, failures are silent', async () => {
  const fake = new FakeMysql((options) => {
    const sql = options.sql
    if (sql === 'INSERT INTO t (a) VALUES (200)') return [{ affectedRows: 1, insertId: 0, warningStatus: 1, changedRows: 0 }, undefined]
    if (sql === 'INSERT INTO t (a) VALUES (1)') return [{ affectedRows: 1, insertId: 0, warningStatus: 0, changedRows: 0 }, undefined]
    if (sql.startsWith('SELECT CAST')) return [[[{ v: '0' }]], [{ name: 'v', type: 253, flags: 0 }]]
    if (sql.startsWith('SELECT broken')) return [[[{ v: 'x' }]], [{ name: 'v', type: 253, flags: 0 }]]
    if (sql === 'SHOW WARNINGS') {
      if (fake.calls.some((call) => call.sql.includes('SELECT broken'))) throw Object.assign(new Error('gone'), { code: 'PROTOCOL_CONNECTION_LOST' })
      return [[
        { Level: 'Note', Code: 1050, Message: "Table 't' already exists" },
        { Level: 'Error', Code: 1062, Message: "Duplicate entry '1' for key 'PRIMARY'" },
        { Level: 'Warning', Code: 1292, Message: "Truncated incorrect INTEGER value: 'abc'" },
      ], []]
    }
    return [[], []]
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const warned = await session.execute({ sql: 'INSERT INTO t (a) VALUES (200)', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  assert.deepEqual((warned.results[0] as { warnings: unknown }).warnings, [
    { level: 'info', code: '1050', message: "Table 't' already exists" },
    { level: 'warning', code: '1062', message: "Duplicate entry '1' for key 'PRIMARY'" },
    { level: 'warning', code: '1292', message: "Truncated incorrect INTEGER value: 'abc'" },
  ])
  assert.deepEqual(sqls(fake), ['INSERT INTO t (a) VALUES (200)', 'SHOW WARNINGS', 'DO 0'], 'a non-zero warning count is followed up, and a non-empty answer resets the message list')
  fake.calls = []
  const silent = await session.execute({ sql: 'INSERT INTO t (a) VALUES (1)', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  assert.deepEqual(sqls(fake), ['INSERT INTO t (a) VALUES (1)'], 'zero warnings cost no round trip')
  assert.deepEqual((silent.results[0] as { warnings: unknown }).warnings, [])
  fake.calls = []
  const cast = await session.execute({ sql: 'SELECT CAST(\'abc\' AS UNSIGNED) AS v', maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal })
  assert.deepEqual(sqls(fake), ['SELECT * FROM (SELECT CAST(\'abc\' AS UNSIGNED) AS v) AS `dc_page` LIMIT 11 OFFSET 0', 'SHOW WARNINGS', 'DO 0'], 'a rows result always asks, and resets the list when the answer is not empty')
  assert.equal(((cast.results[0] as unknown as { warnings: unknown[] }).warnings).length, 3)
  // SHOW WARNINGS itself failing (even fatally: the session is marked broken afterwards) is not fatal for the statement.
  fake.calls = []
  const broken = await session.execute({ sql: 'SELECT broken', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  assert.deepEqual((broken.results[0] as { warnings: unknown }).warnings, [])
})

test('session execute: a CALL returns every result set with its first page, serves the rest from memory, and reveals later sets through next()', async () => {
  // dc_multi: SELECT ids 1..250, SELECT names a..120, then the call's own OK packet (affectedRows 3, one warning).
  const ids = Array.from({ length: 250 }, (_, index) => index + 1)
  const names = Array.from({ length: 120 }, (_, index) => `n${index + 1}`)
  const fake = new FakeMysql((options) => {
    const sql = options.sql
    if (sql === 'CALL dc_multi()') {
      return [
        [ids.map((id) => [String(id)]), names.map((name) => [name]), { fieldCount: 0, affectedRows: 3, insertId: 0, warningStatus: 1, changedRows: 0 }],
        [[ID_FIELD], [NAME_FIELD], undefined],
      ] as never
    }
    if (sql === 'SHOW WARNINGS') return [[{ Level: 'Warning', Code: 1265, Message: 'Data truncated' }], []]
    return [[], []]
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const outcome = await session.execute({ sql: 'CALL dc_multi()', maxRows: 100, fetchSize: 100, offset: 0, continuable: true, signal })
  assert.equal(fake.calls[0]?.method, 'query', 'CALL runs over the text protocol')
  assert.equal(outcome.outParams, undefined)
  assert.equal(outcome.results.length, 3)
  const [first, second, status] = outcome.results as [Extract<typeof outcome.results[0], { kind: 'rows' }>, Extract<typeof outcome.results[0], { kind: 'rows' }>, Extract<typeof outcome.results[0], { kind: 'status' }>]
  assert.equal(first.kind, 'rows')
  assert.equal(first.rows.length, 100)
  assert.equal(first.hasMore, true)
  assert.equal(first.commandTag, 'CALL')
  assert.equal(first.columns[0]?.source, undefined)
  assert.equal(second.kind, 'rows')
  assert.equal(second.rows.length, 100)
  assert.equal(second.hasMore, true)
  assert.equal(status.kind, 'status')
  assert.equal(status.commandTag, 'CALL')
  assert.equal(status.affectedRows, 3)
  assert.deepEqual(first.warnings, [{ level: 'warning', code: '1265', message: 'Data truncated' }], 'the call\'s warnings belong to the statement once (first result)')
  assert.deepEqual(second.warnings, [], 'warnings are not copied onto every result set')
  assert.deepEqual(status.warnings, [], 'the trailing OK packet carries no duplicate diagnostics')
  assert.deepEqual(sqls(fake), ['CALL dc_multi()', 'SHOW WARNINGS', 'DO 0', 'SELECT @@sql_mode AS sql_mode'], 'one SHOW WARNINGS for the whole call, then the reset; a CALL re-reads sql_mode')

  // fetch() drains the active set from memory; the statement is never re-run.
  const page2 = await session.continuation!.fetch({ maxRows: 100, fetchSize: 100, signal })
  assert.equal(page2.rows.length, 100)
  assert.equal(page2.hasMore, true)
  const page3 = await session.continuation!.fetch({ maxRows: 100, fetchSize: 100, signal })
  assert.equal(page3.rows.length, 50)
  assert.equal(page3.hasMore, false)
  // The host now moves to the queued set: next() answers with that set's continuation (its first page went out with execute).
  const next = await session.continuation!.next!()
  assert.ok(next !== undefined && next.kind === 'rows')
  if (next === undefined || next.kind !== 'rows') return
  assert.equal(next.rows.length, 20)
  assert.equal(next.hasMore, false)
  assert.equal(next.columns[0]?.name, 'name')
  assert.equal(await session.continuation!.next!(), undefined, 'nothing is left')
  assert.deepEqual(sqls(fake).slice(4), [], 'no further statement reached the server')
  await session.continuation!.close()

  // next() without exhausting: the remainder of the current set is abandoned and the following set continues from its second page.
  const again = await session.execute({ sql: 'CALL dc_multi()', maxRows: 100, fetchSize: 100, offset: 0, continuable: true, signal })
  assert.equal(again.results.length, 3)
  const skipped = await session.continuation!.next!()
  assert.ok(skipped !== undefined && skipped.kind === 'rows')
  if (skipped === undefined || skipped.kind !== 'rows') return
  assert.equal(skipped.rows.length, 20, 'the second set\'s rows after its first page')
  assert.equal(skipped.hasMore, false)
  assert.equal(await session.continuation!.next!(), undefined)
  // A new statement discards whatever the previous one left.
  await session.execute({ sql: 'CALL dc_multi()', maxRows: 100, fetchSize: 100, offset: 0, continuable: true, signal })
  await session.execute({ sql: 'SELECT 1', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  assert.equal(await session.continuation!.next!(), undefined)
  await assert.rejects(session.continuation!.fetch({ maxRows: 10, fetchSize: 10, signal }), (error: unknown) => error instanceof DriverFault && error.kind === 'unsupported')
})

test('session execute: a CALL with OUT / INOUT parameters binds the inputs, routes the outputs through user variables, and reports outParams', async () => {
  const fake = new FakeMysql((options) => {
    const sql = options.sql
    if (sql === 'SET @dc_out_1 = 5') return [{ affectedRows: 0, insertId: 0 }, undefined]
    if (sql === 'SET @dc_out_2 = NULL') return [{ affectedRows: 0, insertId: 0 }, undefined]
    if (sql === 'CALL dc_pick(?, @dc_out_1, @dc_out_2)') {
      return [[[{ picked: 'x' }], { fieldCount: 0, affectedRows: 1, insertId: 0, warningStatus: 0, changedRows: 0 }], [[{ name: 'picked', type: 253, flags: 0 }], undefined]] as never
    }
    if (sql.startsWith('SELECT @dc_out_1 AS `p1`, @dc_out_2 AS `p2`')) return [[['11', null]], [{ name: 'p1', type: 8, flags: 0 }, { name: 'p2', type: 8, flags: 1 }]]
    return [[], []]
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const outcome = await session.execute({
    sql: 'CALL dc_pick(?, ?, ?)', params: [{ kind: 'int64', value: '7' }, { kind: 'int64', value: '5' }, { kind: 'null' }],
    paramModes: ['in', 'inout', 'out'], maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal,
  })
  assert.deepEqual(fake.calls.map((call) => [call.sql, call.values]).slice(0, 5), [
    ['SET @dc_out_1 = ?', ['5']],
    ['SET @dc_out_2 = NULL', undefined],
    ['CALL dc_pick(?, @dc_out_1, @dc_out_2)', ['7']],
    ['SELECT @@sql_mode AS sql_mode', undefined],
    ['SELECT @dc_out_1 AS `p1`, @dc_out_2 AS `p2`', undefined],
  ])
  assert.equal(fake.calls[2]?.method, 'query')
  assert.equal(fake.calls[0]?.method, undefined, 'the SET runs prepared')
  assert.equal(outcome.results.length, 2)
  assert.deepEqual(outcome.outParams, { p1: { kind: 'int64', value: '11' }, p2: { kind: 'null' } })
  // Modes are validated: the counts must agree, and OUT / INOUT need a CALL.
  fake.calls = []
  await assert.rejects(
    session.execute({ sql: 'CALL dc_pick(?)', params: [{ kind: 'int64', value: '1' }], paramModes: ['in', 'out'], maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal }),
    (error: unknown) => error instanceof DriverFault && error.driverCode === 'DC_PARAM_MODES',
  )
  await assert.rejects(
    session.execute({ sql: 'SELECT ?', params: [{ kind: 'int64', value: '1' }], paramModes: ['out'], maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal }),
    (error: unknown) => isDriverError(error) && error.kind === 'unsupported' && error.driverCode === 'DC_OUT_REQUIRES_CALL',
  )
  await assert.rejects(
    session.execute({ sql: 'CALL dc_pick()', params: [{ kind: 'null' }], paramModes: ['out'], maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal }),
    (error: unknown) => error instanceof DriverFault && error.driverCode === 'DC_PARAM_MODES',
  )
  assert.deepEqual(fake.calls, [], 'a refused request sends nothing')
  // A procedure without result sets is a plain status result.
  fake.respond(() => [{ fieldCount: 0, affectedRows: 2, insertId: 0, warningStatus: 0, changedRows: 0 }, undefined])
  const none = await session.execute({ sql: 'CALL dc_none()', maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal })
  assert.deepEqual(none.results, [{ kind: 'status', commandTag: 'CALL', affectedRows: 2, changedRows: 0, warnings: [] }], 'the call\'s own counters, as the server reports them')
  assert.equal(await session.continuation!.next!(), undefined)
})

test('session initialize: MySQL bounds SELECT statements with max_execution_time, OceanBase with ob_query_timeout, refusals keep the Host timer; the mode and isolation are read once', async () => {
  const signal = new AbortController().signal
  const version = (fake: FakeMysql): FakeMysql => {
    fake.respond((options) => {
      if (options.sql.startsWith('SELECT VERSION()')) return [[{ version: '8.0.36' }], []]
      if (options.sql.startsWith('SELECT @@ob_compatibility_mode')) return [[{ compatibility_mode: 'MYSQL' }], []]
      if (options.sql.startsWith('SELECT @@sql_mode')) return [[{ sql_mode: 'STRICT_TRANS_TABLES' }], []]
      if (options.sql.startsWith('SELECT @@transaction_isolation')) return [[{ v: 'REPEATABLE-READ' }], []]
      return [[], []]
    })
    return fake
  }

  const bounded = version(new FakeMysql())
  const session = new MysqlSession(bounded as never, { ...CONFIG, statementMs: 60_000 }, MYSQL_PROFILES.mysql, {} as never)
  await session.initialize(signal)
  assert.deepEqual(sqls(bounded), ['SELECT @@sql_mode AS sql_mode', 'SET SESSION max_execution_time = 60000', 'SELECT @@transaction_isolation AS v'])
  assert.equal((await session.probe(signal)).facts.statementTimeout, 'server')

  // OceanBase: the timeout variable is in microseconds per its manual; the statement is best effort, not verified on a tenant.
  const oceanbase = version(new FakeMysql())
  const obSession = new MysqlSession(oceanbase as never, { ...CONFIG, statementMs: 60_000 }, OCEANBASE_MYSQL_PROFILE, {} as never)
  await obSession.initialize(signal)
  assert.ok(sqls(oceanbase).includes('SET SESSION ob_query_timeout = 60000000'), sqls(oceanbase).join(', '))
  assert.equal((await obSession.probe(signal)).facts.statementTimeout, 'server')
  const obRefusing = version(new FakeMysql())
  const inner = obRefusing.currentResponder()
  obRefusing.respond((options) => {
    if (options.sql.startsWith('SET SESSION ob_query_timeout')) throw Object.assign(new Error("Unknown system variable 'ob_query_timeout'"), { errno: 1193, code: 'ER_UNKNOWN_SYSTEM_VARIABLE' })
    return inner(options)
  })
  const obRefused = new MysqlSession(obRefusing as never, { ...CONFIG, statementMs: 60_000 }, OCEANBASE_MYSQL_PROFILE, {} as never)
  await obRefused.initialize(signal)
  assert.equal((await obRefused.probe(signal)).facts.statementTimeout, 'host', 'a refusal leaves the Host timer as the only bound')

  // 0 disables the bound; a value the unsigned 32-bit variable cannot hold is not attempted.
  for (const statementMs of [0, 5_000_000_000]) {
    const fake = version(new FakeMysql())
    await new MysqlSession(fake as never, { ...CONFIG, statementMs }, MYSQL_PROFILES.mysql, {} as never).initialize(signal)
    assert.equal(sqls(fake).some((sql) => sql.startsWith('SET SESSION')), false)
  }

  // MariaDB and 5.7 before 5.7.8 answer "unknown system variable": not a connection problem.
  const refusing = version(new FakeMysql())
  refusing.respond((options) => {
    if (options.sql.startsWith('SET SESSION max_execution_time')) throw Object.assign(new Error("Unknown system variable 'max_execution_time'"), { errno: 1193, code: 'ER_UNKNOWN_SYSTEM_VARIABLE' })
    if (options.sql.startsWith('SELECT VERSION()')) return [[{ version: '5.7.44-log' }], []]
    if (options.sql.startsWith('SELECT @@transaction_isolation')) throw Object.assign(new Error("Unknown system variable 'transaction_isolation'"), { code: 'ER_UNKNOWN_SYSTEM_VARIABLE' })
    if (options.sql.startsWith('SELECT @@tx_isolation')) return [[{ v: 'READ-COMMITTED' }], []]
    return [[], []]
  })
  const refused = new MysqlSession(refusing as never, { ...CONFIG, statementMs: 60_000 }, MYSQL_PROFILES.mysql, {} as never)
  await refused.initialize(signal)
  assert.equal((await refused.probe(signal)).facts.statementTimeout, 'host')
  assert.deepEqual(sqls(refusing).filter((sql) => sql.startsWith('SELECT @@tx')), ['SELECT @@tx_isolation AS v'], 'the pre-5.7.20 spelling is tried next')
  const refusedStatus = await refused.transaction!.status()
  assert.deepEqual(refusedStatus, { state: 'none' })
})

test('session: the dialect follows the sql_mode read at initialise and re-read after SET sql_mode; facts report the escapes', async () => {
  let mode = 'STRICT_TRANS_TABLES'
  const fake = new FakeMysql((options) => {
    if (options.sql.startsWith('SELECT @@sql_mode')) return [[{ sql_mode: mode }], []]
    if (options.sql.startsWith('SELECT VERSION()')) return [[{ version: '8.0.36' }], []]
    return [[], []]
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  await session.initialize(signal)
  assert.equal(session.dialect.literal({ kind: 'text', value: 'a\\b' }), "'a\\\\b'")
  mode = 'NO_BACKSLASH_ESCAPES'
  fake.calls = []
  await session.execute({ sql: "SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'", maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  assert.equal(sqls(fake).filter((sql) => sql === 'SELECT @@sql_mode AS sql_mode').length, 1, 'a SET sql_mode statement is followed by a re-read')
  assert.equal(sqls(fake)[0], "SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'")
  assert.equal(session.dialect.literal({ kind: 'text', value: 'a\\b' }), "'a\\b'")
  assert.equal(session.dialect.literal({ kind: 'text', value: "it's" }), "'it''s'")
  const edit = await session.edit.build({
    table: { namespace: ['db'], name: 't' }, columns: [{ name: 'name', ordinal: 0, nativeType: 'varchar(10)', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false }],
    rowIdentity: { columns: ['name'], kind: 'unique-key' }, operation: { kind: 'insert', values: { name: { kind: 'text', value: 'a\\b' } } },
  })
  assert.equal(edit.statements[0]?.preview, "INSERT INTO `db`.`t` (`name`) VALUES ('a\\b')", 'edits escape through the session mode too')
  const probe = await session.probe(signal)
  assert.equal(probe.facts.stringEscapes, 'standard')
  mode = 'STRICT_TRANS_TABLES'
  await session.execute({ sql: 'SET NAMES utf8mb4', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  assert.equal(session.dialect.literal({ kind: 'text', value: 'a\\b' }), "'a\\b'", 'a statement that does not touch sql_mode does not re-read it')
  assert.equal((await session.probe(signal)).facts.stringEscapes, 'backslash', 'the probe re-reads the mode')
  assert.equal(session.dialect.literal({ kind: 'text', value: 'a\\b' }), "'a\\\\b'")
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
    assert.equal(showResult.rows.length, 1, 'the row budget is enforced even for a non-wrapped SHOW result')
    assert.equal(showResult.hasMore, true)
    assert.equal(showResult.commandTag, 'SHOW')
  }

  fake.calls = []
  const parameterised = await session.execute({
    sql: 'SELECT ? AS x', params: [{ kind: 'int64', value: '5' }], maxRows: 1, fetchSize: 1, offset: 0, continuable: true, signal,
  })
  assert.equal(fake.calls[0]?.sql, 'SELECT * FROM (SELECT ? AS x) AS `dc_page` LIMIT 2 OFFSET 0')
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
  assert.deepEqual(sqls(fake), ['UPDATE t SET x = 1'], 'no warnings reported, no SHOW WARNINGS')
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

test('session execute: a new statement discards the previous cursor; wrapper-only refusals are unsupported and never re-run unbounded', async () => {
  const allIds = [1, 2, 3, 4, 5]
  let refuseWrapped = false
  const fake = new FakeMysql((options) => {
    if (refuseWrapped && options.sql.includes('dc_page')) {
      refuseWrapped = false
      throw Object.assign(new Error('Duplicate column name'), { code: 'ER_DUP_FIELDNAME', errno: 1060, sqlState: '42S21' })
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
  await assert.rejects(
    session.execute({ sql: 'SELECT * FROM t', maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal }),
    (error: unknown) => error instanceof DriverFault && error.kind === 'unsupported' && error.driverCode === 'DC_PAGE_UNSUPPORTED',
  )
  assert.deepEqual(sqls(fake).filter((sql) => sql === 'SELECT * FROM t'), [], 'the original statement is never executed uncapped')
  // When the original fails too, its own error is what the caller sees (classified by the runtime, never unknown).
  fake.respond(() => { throw Object.assign(new Error("Unknown column 'x' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR', errno: 1054, sqlState: '42S22' }) })
  await assert.rejects(
    session.execute({ sql: 'SELECT x FROM t', maxRows: 2, fetchSize: 2, offset: 0, continuable: false, signal }),
    (error: unknown) => { const classified = classifyMysqlError(error); return classified.kind === 'not-found' && classified.details?.column === 'x' },
  )
})

test('session transactions: status() reads the protocol flag when mysql2 exposes it, falls back to @@session.in_transaction, then to the manual mirror; MySQL never aborts', async () => {
  let serverState: number | undefined = 0
  const fake = new FakeMysql((options) => {
    const sql = options.sql
    if (/@@session\.in_transaction/i.test(sql)) {
      if (serverState === undefined) throw Object.assign(new Error("Unknown system variable 'in_transaction'"), { code: 'ER_UNKNOWN_SYSTEM_VARIABLE', errno: 1193 })
      return [options.rowsAsArray === true ? [[serverState]] : [{ in_transaction: serverState }], []]
    }
    if (sql === 'BEGIN') { if (serverState !== undefined) serverState = 1; return [{ affectedRows: 0, insertId: 0 }, undefined] }
    if (sql === 'COMMIT' || sql === 'ROLLBACK') { if (serverState !== undefined) serverState = 0; return [{ affectedRows: 0, insertId: 0 }, undefined] }
    if (sql.startsWith('CREATE TABLE')) { if (serverState !== undefined) serverState = 0; return [{ affectedRows: 0, insertId: 0 }, undefined] }
    return [[], []]
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  assert.deepEqual(await session.transaction!.status(), { state: 'none' })
  assert.equal(sqls(fake).filter((sql) => sql.includes('in_transaction')).length, 1)
  await session.transaction!.begin(signal)
  assert.deepEqual(await session.transaction!.status(), { state: 'open', aborted: false })
  assert.deepEqual(await session.transaction!.commit(signal), { commandTag: 'COMMIT' })
  assert.deepEqual(await session.transaction!.status(), { state: 'ended', disposition: 'committed' })

  serverState = undefined
  fake.calls = []
  // Force the manual fallback for a new statement on the same connection.
  await session.execute({ sql: 'SELECT 1', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: new AbortController().signal })
  await session.transaction!.begin(signal)
  assert.deepEqual(await session.transaction!.status(), { state: 'open', aborted: false })
  assert.equal(sqls(fake).filter((sql) => sql.includes('in_transaction')).length, 1, 'the variable is asked once more, refused, and never again')
  await session.transaction!.status()
  assert.equal(sqls(fake).filter((sql) => sql.includes('in_transaction')).length, 1)
  await session.execute({ sql: 'CREATE TABLE t2 (id int)', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: new AbortController().signal })
  assert.deepEqual(await session.transaction!.status(), { state: 'ended', disposition: 'implicit-commit' }, 'an implicit commit is mirrored')
  await session.transaction!.begin(signal)
  await session.transaction!.rollback(signal)
  assert.deepEqual(await session.transaction!.status(), { state: 'ended', disposition: 'rolled-back' })

  // The protocol flag: no round trip at all, and a DDL inside the transaction is seen when the server clears IN_TRANS.
  const protocol = new FakeMysql(() => [{ affectedRows: 0, insertId: 0 }, undefined])
  protocol.connection.serverStatus = 2
  const live = sessionWith(protocol)
  assert.deepEqual(await live.transaction!.status(), { state: 'none' })
  await live.transaction!.begin(signal)
  protocol.connection.serverStatus = 2 | IN_TRANS
  assert.deepEqual(await live.transaction!.status(), { state: 'open', aborted: false })
  await live.execute({ sql: 'CREATE TABLE t3 (id int)', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  protocol.connection.serverStatus = 2
  assert.deepEqual(await live.transaction!.status(), { state: 'ended', disposition: 'implicit-commit' }, 'the implicit commit of the DDL is the server\'s word')
  assert.deepEqual(sqls(protocol), ['BEGIN', 'CREATE TABLE t3 (id int)'], 'status() costs no statement, and an OK packet without warnings costs no SHOW WARNINGS')
})

test('session transactions: begin honours the declared isolation levels and read-only; status().isolation tracks begin() and SET TRANSACTION; an undeclared level is unsupported', async () => {
  // The raw connection's status flags: IN_TRANS set by BEGIN / START TRANSACTION, cleared by COMMIT / ROLLBACK (what mysql2 maintains).
  let inTrans = false
  const fake = new FakeMysql((options) => {
    const sql = options.sql
    if (sql === 'BEGIN' || sql === 'START TRANSACTION READ ONLY') inTrans = true
    if (sql === 'COMMIT' || sql === 'ROLLBACK') inTrans = false
    fake.connection.serverStatus = 2 | (inTrans ? IN_TRANS : 0)
    return [{ affectedRows: 0, insertId: 0 }, undefined]
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const sqlsSoFar = (): string[] => fake.calls.map((call) => call.sql)

  await session.transaction!.begin(signal)
  assert.deepEqual(sqlsSoFar(), ['BEGIN'], 'no options: a plain BEGIN')
  const defaultStatus = await session.transaction!.status()
  assert.equal(defaultStatus.state, 'open')
  assert.equal(defaultStatus.state === 'open' ? defaultStatus.isolation : 'unexpected', undefined, 'without a read session default nothing is claimed')

  fake.calls = []
  await session.transaction!.begin(signal, { isolation: 'serializable' })
  // `SET TRANSACTION ISOLATION LEVEL` scopes to the next transaction, which is the BEGIN that follows.
  assert.deepEqual(sqlsSoFar(), ['SET TRANSACTION ISOLATION LEVEL SERIALIZABLE', 'BEGIN'])
  assert.deepEqual(await session.transaction!.status(), { state: 'open', aborted: false, isolation: 'serializable' })

  fake.calls = []
  await session.transaction!.begin(signal, { readOnly: true, immediate: true })
  assert.deepEqual(sqlsSoFar(), ['START TRANSACTION READ ONLY'], '`immediate` is not a MySQL concept and is ignored')

  fake.calls = []
  await session.transaction!.begin(signal, { isolation: 'read-committed', readOnly: true })
  assert.deepEqual(sqlsSoFar(), ['SET TRANSACTION ISOLATION LEVEL READ COMMITTED', 'START TRANSACTION READ ONLY'])
  const readCommittedStatus = await session.transaction!.status()
  assert.equal(readCommittedStatus.state, 'open')
  assert.equal(readCommittedStatus.state === 'open' ? readCommittedStatus.isolation : 'unexpected', 'read-committed')

  fake.calls = []
  await assert.rejects(
    session.transaction!.begin(signal, { isolation: 'snapshot' }),
    (error: unknown) => isDriverError(error) && error.kind === 'unsupported' && error.featureId === 'transaction.managed',
  )
  assert.deepEqual(sqlsSoFar(), [], 'an unsupported level starts nothing')

  // Hand-written statements drive the same facts: a level for the next transaction, then BEGIN, then COMMIT.
  fake.calls = []
  await session.execute({ sql: 'SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  await session.execute({ sql: 'START TRANSACTION', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  const readUncommittedStatus = await session.transaction!.status()
  assert.equal(readUncommittedStatus.state, 'open')
  assert.equal(readUncommittedStatus.state === 'open' ? readUncommittedStatus.isolation : 'unexpected', 'read-uncommitted')
  await session.execute({ sql: 'COMMIT', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  assert.deepEqual(await session.transaction!.status(), { state: 'ended', disposition: 'committed' })
  // A session default declared by hand is the level of the next BEGIN without an explicit one.
  await session.execute({ sql: "SET @@session.transaction_isolation = 'SERIALIZABLE'", maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  await session.execute({ sql: 'BEGIN', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
  const serializableStatus = await session.transaction!.status()
  assert.equal(serializableStatus.state, 'open')
  assert.equal(serializableStatus.state === 'open' ? serializableStatus.isolation : 'unexpected', 'serializable')
  await session.execute({ sql: 'ROLLBACK', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal })
})

test('session transactions: savepoint / rollbackTo validate the name and send SAVEPOINT / ROLLBACK TO; a missing savepoint is not-found', async () => {
  const fake = new FakeMysql((options) => {
    if (options.sql === 'ROLLBACK TO SAVEPOINT `never`') throw Object.assign(new Error('SAVEPOINT never does not exist'), { code: 'ER_SP_DOES_NOT_EXIST', errno: 1305, sqlState: '42000' })
    return [{ affectedRows: 0, insertId: 0 }, undefined]
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  await session.transaction!.savepoint!('sp1', signal)
  await session.transaction!.rollbackTo!('sp1', signal)
  await session.transaction!.savepoint!('$mixed_1', signal)
  assert.deepEqual(fake.calls.map((call) => call.sql), ['SAVEPOINT `sp1`', 'ROLLBACK TO SAVEPOINT `sp1`', 'SAVEPOINT `$mixed_1`'])
  await assert.rejects(session.transaction!.savepoint!('bad name', signal), (error: unknown) => error instanceof DriverFault && error.driverCode === 'DC_SAVEPOINT_NAME')
  await assert.rejects(session.transaction!.rollbackTo!('a;b', signal), (error: unknown) => error instanceof DriverFault && error.driverCode === 'DC_SAVEPOINT_NAME')
  await assert.rejects(session.transaction!.rollbackTo!('never', signal), (error: unknown) => classifyMysqlError(error).kind === 'not-found')
  assert.equal(fake.calls.at(-1)?.sql, 'ROLLBACK TO SAVEPOINT `never`')
})

test('session catalog: describe builds columns with defaults, comments and bounds, indexes with direction, foreign keys with actions, checks and triggers', async () => {
  const fake = new FakeMysql((options) => {
    const sql = options.sql
    if (sql.includes('FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?') && sql.startsWith('SELECT TABLE_TYPE AS type, TABLE_COMMENT')) {
      return [[{ type: 'BASE TABLE', comment: 'items' }], []]
    }
    if (sql.includes('FROM information_schema.COLUMNS')) {
      return [[
        { name: 'id', nullable: 'NO', columnType: 'bigint unsigned', dataType: 'bigint', extra: 'auto_increment', defaultValue: null, comment: 'primary key', numericPrecision: '20', numericScale: '0', charMaxLength: null, datetimePrecision: null },
        { name: 'code', nullable: 'NO', columnType: 'varchar(20)', dataType: 'varchar', extra: '', defaultValue: "'none'", comment: '', numericPrecision: null, numericScale: null, charMaxLength: '20', datetimePrecision: null },
        { name: 'total', nullable: 'YES', columnType: 'decimal(10,2)', dataType: 'decimal', extra: 'VIRTUAL GENERATED', defaultValue: null, comment: 'computed', numericPrecision: '10', numericScale: '2', charMaxLength: null, datetimePrecision: null },
        { name: 'doc', nullable: 'YES', columnType: 'json', dataType: 'json', extra: 'DEFAULT_GENERATED', defaultValue: '(_utf8mb4\'{}\' cast as json)', comment: '', numericPrecision: null, numericScale: null, charMaxLength: null, datetimePrecision: null },
        { name: 'created_at', nullable: 'YES', columnType: 'timestamp(3)', dataType: 'timestamp', extra: 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP(3)', defaultValue: 'CURRENT_TIMESTAMP(3)', comment: '', numericPrecision: null, numericScale: null, charMaxLength: null, datetimePrecision: '3' },
      ], []]
    }
    if (sql.includes('FROM information_schema.STATISTICS')) {
      assert.ok(sql.includes('COLLATION AS collation') && sql.includes('EXPRESSION AS expression'))
      return [[
        { name: 'PRIMARY', nonUnique: 0, seq: 1, columnName: 'id', indexType: 'BTREE', subPart: null, expression: null, collation: 'A' },
        { name: 'uq_code', nonUnique: 0, seq: 1, columnName: 'code', indexType: 'BTREE', subPart: null, expression: null, collation: 'A' },
        { name: 'idx_total', nonUnique: 1, seq: 1, columnName: 'total', indexType: 'BTREE', subPart: null, expression: null, collation: 'D' },
        { name: 'idx_doc', nonUnique: 1, seq: 1, columnName: 'doc', indexType: 'BTREE', subPart: 8, expression: null, collation: 'A' },
      ], []]
    }
    if (sql.includes('FROM information_schema.KEY_COLUMN_USAGE')) {
      return [[{ name: 'fk_parent', columnName: 'id', ordinal: 1, refSchema: 'shop', refTable: 'parents', refColumn: 'id' }], []]
    }
    if (sql.includes('FROM information_schema.REFERENTIAL_CONSTRAINTS')) {
      return [[{ name: 'fk_parent', onDelete: 'CASCADE', onUpdate: 'SET NULL' }], []]
    }
    if (sql.includes('information_schema.CHECK_CONSTRAINTS')) {
      return [[{ name: 'items_chk_1', expression: '(`total` >= 0)' }], []]
    }
    if (sql.includes('FROM information_schema.TRIGGERS')) {
      return [[{ name: 'items_audit', timing: 'AFTER', event: 'INSERT' }], []]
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
    ['created_at', 'timestamp', true, true, false, false],
  ])
  assert.equal(described.columns[0]?.comment, 'primary key')
  assert.equal(described.columns[0]?.unsigned, true)
  assert.equal(described.columns[0]?.defaultValue, undefined)
  assert.equal(described.columns[1]?.defaultValue, "'none'", 'the default as the server spells it')
  assert.equal(described.columns[1]?.length, 20)
  assert.equal(described.columns[2]?.comment, 'computed')
  assert.equal(described.columns[2]?.precision, 10)
  assert.equal(described.columns[2]?.scale, 2)
  assert.equal(described.columns[3]?.defaultValue, "(_utf8mb4'{}' cast as json)")
  assert.equal(described.columns[4]?.defaultValue, 'CURRENT_TIMESTAMP(3)')
  assert.equal(described.columns[4]?.precision, 3, 'fractional-seconds digits')
  assert.deepEqual(described.indexes.map((index) => [index.name, index.kind, index.columns]), [
    ['PRIMARY', 'primary', [{ name: 'id', position: 1, direction: 'asc' }]],
    ['idx_doc', 'nonUnique', [{ name: 'doc', position: 1, direction: 'asc' }]],
    ['idx_total', 'nonUnique', [{ name: 'total', position: 1, direction: 'desc' }]],
    ['uq_code', 'unique', [{ name: 'code', position: 1, direction: 'asc' }]],
  ])
  assert.equal(described.indexes[1]?.partial, true)
  assert.deepEqual(columnsOf(described.indexes[0]!), ['id'])
  assert.deepEqual(described.foreignKeys, [{
    name: 'fk_parent', columns: ['id'], references: { namespace: ['shop'], table: 'parents', columns: ['id'] }, onDelete: 'CASCADE', onUpdate: 'SET NULL',
  }])
  assert.deepEqual(described.rowIdentity, { columns: ['id'], kind: 'primary-key' })
  assert.deepEqual(described.rowIdentityCandidates, [{ index: 'uq_code', columns: ['code'] }])
  assert.deepEqual(described.checkConstraints, [{ name: 'items_chk_1', expression: 'CHECK (`total` >= 0)' }])
  assert.deepEqual(described.triggers, [{ name: 'items_audit', timing: 'AFTER', event: 'INSERT' }])
  assert.deepEqual(described.ref, { namespace: ['shop'], name: 'items', kind: 'table' })
})

test('session catalog: an older server without EXPRESSION / COLLATION / CHECK_CONSTRAINTS gets the reduced queries and empty extras', async () => {
  const asked: string[] = []
  const fake = new FakeMysql((options) => {
    const sql = options.sql
    asked.push(sql)
    if (sql.includes('FROM information_schema.STATISTICS')) {
      if (sql.includes('EXPRESSION')) throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR', errno: 1054 })
      if (sql.includes('COLLATION')) throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR', errno: 1054 })
      return [[{ name: 'PRIMARY', nonUnique: 0, seq: 1, columnName: 'id', indexType: 'BTREE', subPart: null }], []]
    }
    if (sql.includes('information_schema.CHECK_CONSTRAINTS')) throw Object.assign(new Error("Table 'information_schema.check_constraints' doesn't exist"), { code: 'ER_NO_SUCH_TABLE', errno: 1146 })
    if (sql.startsWith('SELECT TABLE_TYPE AS type, TABLE_COMMENT')) return [[{ type: 'BASE TABLE', comment: '' }], []]
    if (sql.includes('FROM information_schema.COLUMNS')) return [[{ name: 'id', nullable: 'NO', columnType: 'int', dataType: 'int', extra: '' }], []]
    return [[], []]
  })
  const described = await sessionWith(fake).catalog!.describe({ namespace: ['shop'], name: 'legacy' }, new AbortController().signal)
  const statistics = asked.filter((sql) => sql.includes('information_schema.STATISTICS'))
  assert.equal(statistics.length, 3, 'EXPRESSION + COLLATION, then COLLATION only, then neither')
  assert.ok(!statistics[2]!.includes('COLLATION'))
  assert.deepEqual(described.indexes[0]?.columns, [{ name: 'id', position: 1 }])
  assert.deepEqual(described.checkConstraints, [])
  assert.deepEqual(described.triggers, [])
  assert.deepEqual(described.foreignKeys, [])
})

test('session catalog: a multi-column index keeps the server\'s SEQ_IN_INDEX order; foldForeignKeys adds the referential actions', () => {
  // Rows arrive as information_schema orders them: by INDEX_NAME, then SEQ_IN_INDEX.
  const indexes = foldIndexes([
    { name: 'PRIMARY', nonUnique: 0, seq: 1, columnName: 'a', indexType: 'BTREE', subPart: null, collation: 'A' },
    { name: 'PRIMARY', nonUnique: 0, seq: 2, columnName: 'b', indexType: 'BTREE', subPart: null, collation: 'A' },
    { name: 'idx_expr', nonUnique: 1, seq: 1, columnName: null, expression: '(`x` + 1)', indexType: 'BTREE', subPart: null, collation: null },
    { name: 'idx_prefix', nonUnique: 1, seq: 1, columnName: 'code', indexType: 'BTREE', subPart: 8, collation: 'D' },
  ])
  assert.deepEqual(indexes.map((index) => [index.name, index.columns, index.partial]), [
    ['PRIMARY', [{ name: 'a', position: 1, direction: 'asc' }, { name: 'b', position: 2, direction: 'asc' }], undefined],
    ['idx_expr', [{ name: '(`x` + 1)', position: 1 }], undefined],
    ['idx_prefix', [{ name: 'code', position: 1, direction: 'desc' }], true],
  ])
  const keys = foldForeignKeys(
    [{ name: 'fk', columnName: 'a', ordinal: 1, refSchema: 's', refTable: 'p', refColumn: 'id' }, { name: 'fk', columnName: 'b', ordinal: 2, refSchema: 's', refTable: 'p', refColumn: 'id2' }],
    new Map([['fk', { onDelete: 'NO ACTION', onUpdate: 'CASCADE' }]]),
  )
  assert.deepEqual(keys, [{
    name: 'fk', columns: ['a', 'b'], references: { namespace: ['s'], table: 'p', columns: ['id', 'id2'] }, onUpdate: 'CASCADE',
  }])
})

test('session catalog: namespaces are one-level paths with the default database marked', async () => {
  const fake = new FakeMysql((options) => (options.sql.includes('information_schema.SCHEMATA') ? [[{ name: 'mysql' }, { name: 'shop' }], []] : [[], []]))
  const signal = new AbortController().signal
  assert.deepEqual(await sessionWith(fake).catalog!.namespaces(signal), [{ path: ['mysql'] }, { path: ['shop'] }])
  const withDefault = sessionWith(fake, { ...CONFIG, database: 'shop' })
  assert.deepEqual(await withDefault.catalog!.namespaces(signal), [{ path: ['mysql'] }, { path: ['shop'], isDefault: true }])
})

test('session catalog: objects, routines and search honour the kinds filter without inventing kinds; triggers are listed and sequences only where the server has them', async () => {
  const fake = new FakeMysql((options) => {
    const sql = options.sql
    if (sql.startsWith('SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME')) {
      const found: Record<string, unknown>[] = [{ schemaName: 'shop', name: 'alpha', kind: 'table' }]
      return [sql.includes('UNION ALL') ? [...found, { schemaName: 'shop', name: 'gamma', kind: 'procedure' }, { schemaName: 'shop', name: 'trg_a', kind: 'trigger' }] : found, []]
    }
    if (sql.includes('FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?')) {
      return [[
        { name: 'alpha', type: 'BASE TABLE', rowsEstimate: '120', comment: 'a table' },
        { name: 'beta', type: 'VIEW', rowsEstimate: null, comment: '' },
      ], []]
    }
    if (sql.includes('FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?')) {
      return [[{ name: 'trg_a', event: 'INSERT', timing: 'BEFORE', tableName: 'alpha' }], []]
    }
    if (sql.includes('FROM information_schema.SEQUENCES')) {
      throw Object.assign(new Error("Table 'information_schema.SEQUENCES' doesn't exist"), { code: 'ER_NO_SUCH_TABLE', errno: 1146 })
    }
    if (sql.includes('FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?')) {
      return [[{ name: 'gamma', type: 'PROCEDURE' }, { name: 'delta', type: 'FUNCTION' }], []]
    }
    if (sql.includes('FROM information_schema.PARAMETERS')) {
      return [[
        { name: 'gamma', ordinal: '1', dtd: 'int' }, { name: 'gamma', ordinal: '2', dtd: 'varchar(10)' },
        { name: 'delta', ordinal: '0', dtd: 'bigint' }, { name: 'delta', ordinal: '1', dtd: 'DECIMAL(10,2)' },
      ], []]
    }
    return [[], []]
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal

  const all = await session.catalog!.objects(['shop'], {}, signal)
  assert.deepEqual(all.map((object) => [object.name, object.kind, object.schema]), [['alpha', 'table', 'shop'], ['beta', 'view', 'shop'], ['trg_a', 'trigger', 'shop']])
  assert.equal(all[0]?.rowsEstimate, 120)
  assert.equal(all[0]?.comment, 'a table')
  assert.deepEqual(all[2]?.details, { event: 'INSERT', timing: 'BEFORE', table: 'alpha' })
  assert.deepEqual((await session.catalog!.objects(['shop'], { kinds: ['view'] }, signal)).map((object) => object.name), ['beta'])
  fake.calls = []
  assert.deepEqual(await session.catalog!.objects(['shop'], { kinds: ['sequence', 'trigger'] }, signal), [{ name: 'trg_a', kind: 'trigger', schema: 'shop', details: { event: 'INSERT', timing: 'BEFORE', table: 'alpha' } }], 'MySQL 8 has no SEQUENCES view: an empty sequence list, the triggers still there')
  assert.equal(fake.calls.some((call) => call.sql.includes('information_schema.TABLES WHERE TABLE_SCHEMA = ?') && call.sql.includes('TABLE_ROWS')), false, 'a filter without table kinds never asks TABLES')
  assert.deepEqual(await session.catalog!.objects(['shop'], { kinds: ['sequence'] }, signal), [])

  const routines = await session.catalog!.routines!(['shop'], {}, signal)
  assert.deepEqual(routines, [
    { namespace: ['shop'], name: 'gamma', kind: 'procedure', signature: '(int, varchar(10))' },
    { namespace: ['shop'], name: 'delta', kind: 'function', signature: '(decimal(10,2))' },
  ])
  assert.deepEqual((await session.catalog!.routines!(['shop'], { kinds: ['function'] }, signal)).map((routine) => routine.name), ['delta'])
  assert.deepEqual(await session.catalog!.routines!(['shop'], { kinds: ['package'] }, signal), [])

  assert.deepEqual((await session.catalog!.search!('a', ['shop'], 10, {}, signal)).map((object) => [object.name, object.kind]), [['alpha', 'table'], ['gamma', 'procedure'], ['trg_a', 'trigger']])
  fake.calls = []
  const tablesOnly = await session.catalog!.search!('a', ['shop'], 10, { kinds: ['table'] }, signal)
  assert.deepEqual(tablesOnly.map((object) => object.name), ['alpha'])
  assert.ok(fake.calls.every((call) => !call.sql!.includes('UNION ALL')), 'a filter without routine / trigger kinds never asks ROUTINES or TRIGGERS')
})

test('session catalog: routineSource resolves name and name(signature) case-insensitively; a missing routine or signature is not-found', async () => {
  const fake = new FakeMysql((options) => {
    const sql = options.sql
    if (sql.includes('FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND LOWER(ROUTINE_NAME)')) {
      const name = String(options.values?.[1] ?? '').toLowerCase()
      if (name === 'gamma') return [[{ name: 'Gamma', type: 'PROCEDURE' }], []]
      if (name === 'delta') return [[{ name: 'delta', type: 'FUNCTION' }], []]
      return [[], []]
    }
    if (sql.includes('FROM information_schema.PARAMETERS')) {
      return [[{ name: 'gamma', ordinal: '1', dtd: 'INT' }, { name: 'gamma', ordinal: '2', dtd: 'varchar (10)' }], []]
    }
    if (sql.startsWith('SHOW CREATE PROCEDURE')) return [[{ 'Create Procedure': 'CREATE DEFINER=`root`@`localhost` PROCEDURE `Gamma`(IN a int, OUT b varchar(10)) BEGIN END' }], []]
    if (sql.startsWith('SHOW CREATE FUNCTION')) return [[{ 'Create Function': 'CREATE FUNCTION `delta`() RETURNS bigint RETURN 1' }], []]
    return [[], []]
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const source = await session.catalog!.routineSource!({ namespace: ['shop'], name: 'GAMMA(INT, VARCHAR(10))' }, signal)
  assert.equal(source.ref.name, 'Gamma(int, varchar(10))', 'the server\'s canonical name with the normalised signature it matched')
  assert.equal(source.ref.kind, 'procedure')
  assert.match(source.source, /PROCEDURE `Gamma`/)
  const plain = await session.catalog!.routineSource!({ namespace: ['shop'], name: 'delta' }, signal)
  assert.equal(plain.ref.name, 'delta')
  assert.equal(plain.ref.kind, 'function')
  const byKind = await session.catalog!.routineSource!({ namespace: ['shop'], name: 'delta', kind: 'function' }, signal)
  assert.equal(byKind.ref.kind, 'function')
  await assert.rejects(
    session.catalog!.routineSource!({ namespace: ['shop'], name: 'ghost' }, signal),
    (error: unknown) => isDriverError(error) && error.kind === 'not-found' && error.driverCode === 'DC_ROUTINE_NOT_FOUND',
  )
  await assert.rejects(
    session.catalog!.routineSource!({ namespace: ['shop'], name: 'gamma(text)' }, signal),
    (error: unknown) => isDriverError(error) && error.kind === 'not-found' && /has no signature \(text\); it is Gamma\(int, varchar\(10\)\)/.test(error.message),
  )
  await assert.rejects(
    session.catalog!.routineSource!({ namespace: ['shop'], name: 'delta', kind: 'procedure' }, signal),
    (error: unknown) => isDriverError(error) && error.kind === 'not-found',
  )
})

test('routine reference and signature helpers', () => {
  assert.deepEqual(parseRoutineRef('p'), { name: 'p' })
  assert.deepEqual(parseRoutineRef(' p( int , VARCHAR (10) ) '), { name: 'p', signature: ' int , VARCHAR (10) ' })
  assert.deepEqual(parseRoutineRef('p('), { name: 'p(' })
  assert.equal(normalizeSignature('INT , varchar (10)'), 'int,varchar(10)')
  assert.equal(normalizeSignature('`a`, DECIMAL(10, 2)'), 'a,decimal(10,2)')
  assert.equal(normalizeSignature('(INT , VARCHAR (10))'), 'int,varchar(10)', 'outer parentheses are optional')
  assert.equal(signatureOfParameters([{ ordinal: '0', dtd: 'bigint' }, { ordinal: '2', dtd: 'text' }, { ordinal: '1', dtd: 'int' }]), '(int, text)')
  assert.equal(signatureOfParameters([]), undefined)
})

test('session planner: EXPLAIN FORMAT=JSON is parsed; a server without it gets the traditional table, column-aligned and read into access types', async () => {
  const json = [[{ EXPLAIN: '{"query_block": {"select_id": 1, "cost_info": {"query_cost": "1.00"}, "table": {"table_name": "t", "access_type": "ALL", "rows_examined_per_scan": 5}}}' }], []]
  const fake = new FakeMysql((options) => {
    if (options.sql.startsWith('EXPLAIN FORMAT=JSON')) return json as never
    if (options.sql.startsWith('EXPLAIN SELECT')) {
      return [[{ id: '1', select_type: 'SIMPLE', table: 't', partitions: null, type: 'ALL', possible_keys: null, key: null, key_len: null, ref: null, rows: '5', filtered: '100.00', Extra: null }], []]
    }
    return [[], []]
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const estimated = await session.planner!.explain('SELECT * FROM t', { analyze: false, signal })
  assert.equal(estimated.format, 'json')
  assert.equal(estimated.summary?.totalCost, 1)
  assert.deepEqual(estimated.tree?.nodes, [{ depth: 0, operation: 'query_block', cost: 1 }, { depth: 1, operation: 'ALL', table: 't', index: 'ALL', estimatedRows: 5 }], 'an empty key falls back to the access type')

  fake.respond((options) => {
    if (options.sql.startsWith('EXPLAIN FORMAT=JSON')) throw Object.assign(new Error('Incorrect usage'), { code: 'ER_WRONG_USAGE', errno: 1221, sqlState: 'HY000' })
    if (options.sql.startsWith('EXPLAIN SELECT')) return [[{ id: '1', select_type: 'SIMPLE', table: 't', type: 'range', possible_keys: 'PRIMARY', key: 'PRIMARY', rows: '5', filtered: '100.00', Extra: 'Using where' }], []]
    return [[], []]
  })
  const legacy = await session.planner!.explain('SELECT * FROM t WHERE id > 1', { analyze: false, signal })
  assert.equal(legacy.format, 'text')
  assert.match(legacy.text, /^id  select_type  table  type   possible_keys  key      rows  filtered  Extra\n/)
  assert.deepEqual(legacy.tree?.nodes, [{ depth: 0, operation: 'range', table: 't', index: 'PRIMARY', estimatedRows: 5 }])
  // EXPLAIN ANALYZE: the tree text parses, and nothing is executed on the user's behalf beyond the statement.
  fake.respond((options) => (options.sql.startsWith('EXPLAIN ANALYZE') ? [[{ EXPLAIN: '-> Rows fetched before execution  (cost=0..0 rows=1) (actual time=0.00345..0.0035 rows=1 loops=1)\n' }], []] : [[], []]))
  const analyzed = await session.planner!.explain('SELECT 1', { analyze: true, signal })
  assert.equal(analyzed.tree?.nodes[0]?.actualRows, 1)
  assert.equal(analyzed.summary?.actualTimeMs, 0.0035)
  for (const unsupported of [{ verbose: true }, { buffers: true }, { costs: false }] as const) {
    await assert.rejects(() => session.planner!.explain('SELECT 1', { analyze: false, ...unsupported, signal }),
      (error: unknown) => error instanceof DriverFault && error.kind === 'unsupported' && error.driverCode === 'DC_EXPLAIN_OPTION_UNSUPPORTED',
      `MySQL must refuse EXPLAIN options it cannot honor: ${JSON.stringify(unsupported)}`)
  }
})

test('session probe: version, sql_mode fact, plan gates (version for MySQL, probe for OceanBase and Aurora), routine privilege', async () => {
  const signal = new AbortController().signal
  const make = (version: string, options: { analyzeRefused?: boolean; aurora?: string } = {}): FakeMysql => {
    const fake = new FakeMysql((req) => {
      if (req.sql.startsWith('SELECT VERSION()')) return [[{ version }], []]
      if (req.sql.startsWith('SELECT @@sql_mode')) return [[{ sql_mode: 'NO_BACKSLASH_ESCAPES' }], []]
      if (req.sql.startsWith('SELECT @@aurora_version')) {
        if (options.aurora === undefined) throw Object.assign(new Error("Unknown system variable 'aurora_version'"), { code: 'ER_UNKNOWN_SYSTEM_VARIABLE', errno: 1193 })
        return [[{ version: options.aurora }], []]
      }
      if (req.sql.startsWith('EXPLAIN FORMAT=JSON')) return [[{ EXPLAIN: '{}' }], []]
      if (req.sql.startsWith('EXPLAIN ANALYZE')) {
        if (options.analyzeRefused) throw Object.assign(new Error('not supported'), { code: 'ER_NOT_SUPPORTED_YET', errno: 1235 })
        return [[{ EXPLAIN: '-> Rows fetched before execution  (cost=0..0 rows=1)\n' }], []]
      }
      return [[], []]
    })
    return fake
  }
  const mysql = sessionWith(make('8.0.36'))
  const probe = await mysql.probe(signal)
  assert.equal(probe.serverVersion, '8.0.36')
  assert.equal(probe.facts.stringEscapes, 'standard')
  assert.equal(probe.facts.tls, 'disabled')
  assert.equal(probe.facts.auroraVersion, undefined)
  assert.equal(mysql.dialect.literal({ kind: 'text', value: 'a\\b' }), "'a\\b'", 'the probe rebuilds the dialect from the mode it read')
  assert.equal(probe.features['planner.analyze']?.state, 'supported')
  assert.equal(probe.features['planner.estimated']?.state, 'supported')
  // MySQL below 8.0.18 never asks the server; OceanBase and Aurora always do (their version string is no capability).
  const old = sessionWith(make('5.7.44-log'))
  assert.deepEqual((await old.probe(signal)).features['planner.analyze'], { state: 'unavailable', reason: 'version', message: 'EXPLAIN ANALYZE requires MySQL 8.0.18 or later.' })
  const aurora = new MysqlSession(make('8.0.mysql_aurora.3.04.0', { aurora: '3.04.0', analyzeRefused: true }) as never, CONFIG, MYSQL_PROFILES.mysql, {} as never)
  const auroraProbe = await aurora.probe(signal)
  assert.equal(auroraProbe.facts.auroraVersion, '3.04.0')
  assert.equal(auroraProbe.features['planner.analyze']?.state, 'unavailable', 'Aurora is probed, not gated by its MySQL version prefix')
  assert.equal(auroraProbe.features['planner.analyze']?.state === 'unavailable' && auroraProbe.features['planner.analyze'].reason, 'unsupported')
  const oceanbase = new MysqlSession(make('5.7.25-OceanBase_CE-v4.2.1.0', { analyzeRefused: true }) as never, CONFIG, OCEANBASE_MYSQL_PROFILE, {} as never)
  const obProbe = await oceanbase.probe(signal)
  assert.equal(obProbe.features['planner.analyze']?.state === 'unavailable' && obProbe.features['planner.analyze'].reason, 'unsupported')
  // Without the ROUTINES privilege the routines feature is unavailable with the privilege reason.
  const noRoutines = make('8.0.36')
  noRoutines.respond((req) => {
    if (req.sql.startsWith('SELECT VERSION()')) return [[{ version: '8.0.36' }], []]
    if (req.sql.includes('information_schema.ROUTINES')) throw Object.assign(new Error('Access denied'), { code: 'ER_SPECIFIC_ACCESS_DENIED_ERROR', errno: 1227, sqlState: '42000' })
    return [[], []]
  })
  const limited = await sessionWith(noRoutines).probe(signal)
  assert.equal(limited.features['catalog.routines']?.state, 'unavailable')
  assert.equal(limited.features['catalog.routines']?.state === 'unavailable' && limited.features['catalog.routines'].reason, 'privilege')
})

test('session sessions admin: PROCESSLIST rows carry the state as wait event, blockers come from the performance schema when someone is active, both kill modes go through a second connection', async () => {
  const fake = new FakeMysql((options) => {
    if (options.sql.includes('information_schema.PROCESSLIST')) {
      return [
        options.rowsAsArray === true ? [] : [
          { id: '77', user: 'root', host: 'localhost', db: 'app', command: 'Sleep', time: '4', state: '', info: null },
          { id: '88', user: 'app', host: '10.0.0.2', db: null, command: 'Query', time: '1', state: 'Waiting for table metadata lock', info: 'SELECT 1' },
        ],
        [],
      ]
    }
    if (options.sql.includes('performance_schema.data_lock_waits')) return [[{ waiter: '88', blocker: 77 }, { waiter: '88', blocker: 99 }, { waiter: '88', blocker: 77 }], []]
    return [[], []]
  })
  const killer = new FakeKiller()
  const session = sessionWithKiller(fake, killer)
  const signal = new AbortController().signal
  const sessions = await session.sessions!.list(signal)
  assert.equal(sessions.length, 2)
  assert.equal(sessions[0]?.id, 77)
  assert.equal(sessions[0]?.self, true)
  assert.equal(sessions[0]?.namespace, 'app')
  assert.equal(sessions[0]?.statement, null)
  assert.equal(sessions[0]?.waitEvent, null, 'an idle connection waits on nothing')
  assert.equal(sessions[0]?.blockedBy, undefined)
  assert.equal(sessions[1]?.self, undefined)
  assert.equal(sessions[1]?.namespace, null)
  assert.equal(sessions[1]?.waitEvent, 'Waiting for table metadata lock')
  assert.deepEqual(sessions[1]?.blockedBy, [77, 99], 'de-duplicated, in server order')
  assert.ok(fake.calls.some((call) => call.sql!.includes('performance_schema.data_lock_waits')))

  await assert.rejects(session.sessions!.kill(77, { mode: 'terminate' }, signal), (error: unknown) => error instanceof DriverFault && error.kind === 'permission')
  await assert.rejects(session.sessions!.kill('not-an-id', { mode: 'terminate' }, signal), (error: unknown) => error instanceof DriverFault && error.kind === 'protocol')
  await session.sessions!.kill(88, { mode: 'cancel' }, signal)
  assert.deepEqual(killer.kills, ['KILL QUERY 88'])
  await session.sessions!.kill(88, { mode: 'terminate' }, signal)
  assert.deepEqual(killer.kills, ['KILL QUERY 88', 'KILL 88'])
  // An unknown thread answers not-found; the session itself is untouched.
  killer.failNext = Object.assign(new Error('Unknown thread id: 999999'), { code: 'ER_NO_SUCH_THREAD', errno: 1094, sqlState: 'HY000' })
  await assert.rejects(session.sessions!.kill(999999, { mode: 'cancel' }, signal), (error: unknown) => classifyMysqlError(error).kind === 'not-found')
  assert.equal(killer.ended, 3, 'every dialled killer connection is closed, also the one whose KILL failed')
  assert.equal(killer.destroyed, 0)
})

test('session sessions admin: with every session idle the lock-wait view is not consulted; without the privilege, blockers are simply absent', async () => {
  const fake = new FakeMysql((options) => {
    if (options.sql.includes('information_schema.PROCESSLIST')) {
      return [[{ id: '77', user: 'root', host: 'localhost', db: 'app', command: 'Sleep', time: '4', state: '', info: null }, { id: '88', user: 'app', host: 'h', db: null, command: 'Sleep', time: '9', state: '', info: null }], []]
    }
    throw Object.assign(new Error('SELECT command denied'), { code: 'ER_TABLEACCESS_DENIED_ERROR', errno: 1142, sqlState: '42000' })
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const idle = await session.sessions!.list(signal)
  assert.equal(fake.calls.some((call) => call.sql.includes('data_lock_waits')), false)
  assert.equal(idle.length, 2)
  fake.respond((options) => {
    if (options.sql.includes('information_schema.PROCESSLIST')) return [[{ id: '88', user: 'app', host: 'h', db: null, command: 'Query', time: '1', state: 'Sending data', info: 'SELECT 1' }], []]
    throw Object.assign(new Error('SELECT command denied'), { code: 'ER_TABLEACCESS_DENIED_ERROR', errno: 1142, sqlState: '42000' })
  })
  const active = await session.sessions!.list(signal)
  assert.equal(active[0]?.blockedBy, undefined, 'no privilege on performance_schema: no blockers, no error')
  assert.equal(active[0]?.waitEvent, 'Sending data')
})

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

/** A killer connection whose PROCESSLIST answer is scripted; records every KILL it is asked for. */
class FakeKiller {
  readonly kills: string[] = []
  processlist: Record<string, unknown>[] = []
  ended = 0
  destroyed = 0
  failNext: Error | undefined
  on(): this { return this }
  async end(): Promise<void> { this.ended += 1 }
  destroy(): void { this.destroyed += 1 }
  async query(sql: string, _values?: unknown[]): Promise<[unknown, unknown]> {
    if (sql.startsWith('SELECT INFO AS info')) return [this.processlist, []]
    if (sql.startsWith('KILL')) {
      this.kills.push(sql)
      if (this.failNext !== undefined) { const error = this.failNext; this.failNext = undefined; throw error }
      return [{ affectedRows: 0 }, undefined]
    }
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

test('session execute: parameterised SELECT is wrapped and every continuation page binds the same values', async () => {
  const ids = [1, 2, 3, 4, 5]
  const fake = new FakeMysql((options) => {
    const match = /LIMIT (\d+) OFFSET (\d+)$/.exec(options.sql)
    if (options.sql.includes('dc_page') && match !== null && options.sql.includes('WHERE id > ?')) {
      const limit = Number(match[1]); const offset = Number(match[2])
      return [idRows(ids.slice(offset, offset + limit), options.rowsAsArray === true), [ID_FIELD]]
    }
    return [[], []]
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const first = await session.execute({
    sql: 'SELECT id FROM t WHERE id > ? ORDER BY id', params: [{ kind: 'int64', value: '0' }],
    maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal,
  })
  const firstRows = first.results[0]!
  assert.equal(firstRows.kind, 'rows')
  if (firstRows.kind !== 'rows') return
  assert.equal(firstRows.rows.length, 2)
  assert.equal(firstRows.hasMore, true)
  const pageCalls = fake.calls.filter((call) => call.sql.includes('WHERE id > ?'))
  assert.equal(pageCalls[0]?.sql, 'SELECT * FROM (SELECT id FROM t WHERE id > ? ORDER BY id) AS `dc_page` LIMIT 3 OFFSET 0')
  assert.deepEqual(pageCalls[0]?.values, ['0'])
  const page = await session.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal })
  assert.equal(page.rows.length, 2)
  assert.equal(page.hasMore, true)
  assert.deepEqual(page.warnings, [])
  const fetchedCalls = fake.calls.filter((call) => call.sql.includes('WHERE id > ?'))
  assert.equal(fetchedCalls[1]?.sql, 'SELECT * FROM (SELECT id FROM t WHERE id > ? ORDER BY id) AS `dc_page` LIMIT 3 OFFSET 2')
  assert.deepEqual(fetchedCalls[1]?.values, ['0'], 'the encoded binds are replayed on the next page')
})

test('session execute: maxCellBytes truncates both the first page and fetched pages', async () => {
  const TEXT_FIELD: FieldLike = { name: 'v', type: 253, flags: 0, characterSet: 224, columnLength: 40 }
  const fake = new FakeMysql((options) => {
    const match = /LIMIT (\d+) OFFSET (\d+)$/.exec(options.sql)
    if (options.sql.includes('dc_page') && match !== null) {
      const limit = Number(match[1]); const offset = Number(match[2])
      return [['abcdef', 'ghijkl'].slice(offset, offset + limit).map((value) => [value]), [TEXT_FIELD]]
    }
    return [[], []]
  })
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  const first = await session.execute({ sql: 'SELECT v FROM t', maxRows: 1, fetchSize: 1, offset: 0, continuable: true, maxCellBytes: 3, signal })
  const firstRows = first.results[0]!
  assert.equal(firstRows.kind, 'rows')
  if (firstRows.kind !== 'rows') return
  assert.deepEqual(firstRows.rows[0]?.[0], { kind: 'text', value: 'abc', truncated: true })
  const page = await session.continuation!.fetch({ maxRows: 1, fetchSize: 1, signal, maxCellBytes: 3 })
  assert.deepEqual(page.rows[0]?.[0], { kind: 'text', value: 'ghi', truncated: true })
})

test('session transactions: a failed statement forces status() to refresh the cached serverStatus', async () => {
  const fake = new FakeMysql((options) => {
    if (options.sql === 'SELECT 1') { fake.connection.serverStatus = 2; return [[], []] }
    if (options.sql.includes('SELECT dead')) throw Object.assign(new Error('Deadlock found'), { code: 'ER_LOCK_DEADLOCK', errno: 1213, sqlState: '40001', sqlMessage: 'Deadlock found' })
    return [[], []]
  })
  fake.connection.serverStatus = 3
  const session = sessionWith(fake)
  const signal = new AbortController().signal
  await session.transaction!.begin(signal)
  await assert.rejects(session.execute({ sql: 'SELECT dead', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal }))
  assert.deepEqual(await session.transaction!.status(), { state: 'ended', disposition: 'error-rollback' })
  assert.ok(sqls(fake).includes('SELECT 1'), 'status refreshes through a harmless statement after an ERR packet')
})

test('session cancel: unconfirmed KILL throws disconnect and invalidates the primary session', async () => {
  const running = slowSession()
  const killer = new FakeKiller()
  killer.processlist = [{ info: 'SELECT * FROM (SELECT slow) AS `dc_page` LIMIT 1 OFFSET 0' }]
  killer.failNext = Object.assign(new Error('KILL command denied'), { code: 'ER_SPECIFIC_ACCESS_DENIED_ERROR', errno: 1227 })
  const session = sessionWithKiller(running.fake, killer)
  const signal = new AbortController().signal
  const pending = session.execute({ sql: 'SELECT slow', maxRows: 0, fetchSize: 1, offset: 0, continuable: false, signal })
  await new Promise<void>((resolve) => setImmediate(resolve))
  await assert.rejects(session.cancel('user'), (error: unknown) => error instanceof DriverFault && error.kind === 'disconnect' && error.driverCode === 'DC_CANCEL_FAILED')
  assert.equal(session.lastCancelOutcome, 'failed')
  assert.equal(running.fake.destroyed, true)
  running.release()
  await pending.catch(() => undefined)
})

test('session cancel: a parameterised CALL is matched through its actual text even while INFO shows the inner statement', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const fake = new FakeMysql(async (options) => {
    if (options.sql.startsWith('CALL p(?')) { await gate; return [[['42']], [{ name: 'x', type: 8, flags: 1 }]] as never }
    return [[], []]
  })
  const killer = new FakeKiller()
  killer.processlist = [{ info: 'SELECT SLEEP(5)' }]
  const session = sessionWithKiller(fake, killer)
  const signal = new AbortController().signal
  const pending = session.execute({
    sql: 'CALL p(?)', params: [{ kind: 'int64', value: '2' }],
    maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal,
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  await session.cancel('user')
  assert.equal(session.lastCancelOutcome, 'killed')
  assert.deepEqual(killer.kills, ['KILL QUERY 77'])
  release()
  await pending
  await session.close()
})
