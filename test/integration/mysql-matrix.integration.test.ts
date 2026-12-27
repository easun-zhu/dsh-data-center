/**
 * MySQL deep matrix (方案 §2 MySQL / §1.12 合约套件 v3) against a real server. Only DC_MYSQL_URL gates it
 * (`mysql://user:pass@host:port/db`); test objects live in database `dc_s4`, created and dropped here.
 * OceanBase items (`ob_query_timeout`, negative error numbers, the dashed EXPLAIN ANALYZE table, KILL inside
 * a transaction) are covered by unit tests in test/drivers/*.test.ts and remain pending on a live tenant.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { driverId, productId } from '@dsh-data-center/driver-sdk/wire'
import type { ConnectRequest, DriverContribution, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import type { DriverError, ExecuteRequest, ResultSet, StatementOutcome } from '@dsh-data-center/driver-sdk/wire'
import { checkOutcome, checkResultSet } from '@dsh-data-center/driver-sdk/contract'

const URL_ENV = 'DC_MYSQL_URL'
const TARGET = process.env[URL_ENV]
const SKIP = TARGET === undefined || TARGET === '' ? `${URL_ENV} is not set` : false
const SCHEMA = 'dc_s4'

type MysqlSession = Awaited<ReturnType<ProductRuntime['connect']>>
type RowsResult = Extract<ResultSet, { kind: 'rows' }>
type StatusResult = Extract<ResultSet, { kind: 'status' }>

const mysqlTest = (name: string, body: () => Promise<void>): void => {
  test(`MySQL: ${name}`, { skip: SKIP, timeout: 120_000 }, body)
}

let runtimeCache: ProductRuntime | undefined
async function runtime(): Promise<ProductRuntime> {
  if (runtimeCache === undefined) {
    const contribution = (await import('../../packages/driver-mysql/src/index.ts')).contribution as DriverContribution
    runtimeCache = (await contribution.load('mysql')) as ProductRuntime
  }
  return runtimeCache
}

function connectRequest(namespace: readonly string[], extra: Partial<ConnectRequest> = {}): ConnectRequest {
  const parsed = new URL(TARGET!)
  const user = decodeURIComponent(parsed.username)
  const password = decodeURIComponent(parsed.password)
  const database = parsed.pathname.replace(/^\/+/, '')
  return {
    connectionId: 'mysql-matrix', revision: 1, driverId: driverId('mysql2'), productId: productId('mysql'),
    options: { host: parsed.hostname, port: Number(parsed.port || 3306), user, tls: 'prefer', ...(database === '' ? {} : { database }) },
    secrets: password === '' ? {} : { password }, namespace: [...namespace], access: 'read-write',
    timeouts: { connectMs: 20_000, statementMs: 20_000 }, signal: new AbortController().signal, ...extra,
  }
}

async function connect(namespace: readonly string[] = [SCHEMA], extra: Partial<ConnectRequest> = {}): Promise<MysqlSession> {
  return await (await runtime()).connect(connectRequest(namespace, extra))
}

function exec(session: MysqlSession, sql: string, extra: Partial<ExecuteRequest> = {}): Promise<StatementOutcome> {
  return session.execute({ sql, maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: new AbortController().signal, ...extra })
}

function rowsOf(outcome: StatementOutcome): RowsResult {
  const set = outcome.results[0]!
  if (set.kind !== 'rows') throw new Error(`expected a rows result, got "${set.kind}"`)
  return set
}
function statusOf(outcome: StatementOutcome): StatusResult {
  const set = outcome.results[0]!
  if (set.kind !== 'status') throw new Error(`expected a status result, got "${set.kind}"`)
  return set
}
/** The failure of a statement as the runtime classifier reports it. */
async function failure(work: Promise<unknown>): Promise<DriverError> {
  const error = await settle(work)
  assert.ok(error !== undefined, 'the statement should have failed')
  return error
}
/** The classified failure of a statement, or undefined when it succeeded. */
async function settle(work: Promise<unknown>): Promise<DriverError | undefined> {
  const error = await work.then(() => undefined, (reason: unknown) => reason)
  return error === undefined ? undefined : (await runtime()).classifyError(error)
}
/** A cell's text: text as is, bytes (binary collations) decoded as UTF-8, int64 / decimal / json as their string. */
function text(cell: unknown): unknown {
  const value = cell as { kind: string; value?: unknown; raw?: unknown; base64?: unknown }
  if (value.kind === 'bytes') return Buffer.from(String(value.base64), 'base64').toString('utf8')
  return plain(cell)
}

/** Plain value of a cell for assertions. */
function plain(cell: unknown): unknown {
  const value = cell as { kind: string; value?: unknown; raw?: unknown }
  if (value.kind === 'null') return null
  if ('value' in value) return value.value
  if ('raw' in value) return value.raw
  return value.kind
}
/** A statement long enough to be cancelled or timed out; short enough to survive PROCESSLIST.INFO's 100 characters. */
const HEAVY = 'SELECT COUNT(*) FROM information_schema.COLUMNS a, information_schema.COLUMNS b'

const SETUP = [
  'DROP TABLE IF EXISTS dc_s4.child',
  'DROP TABLE IF EXISTS dc_s4.parent',
  'DROP TABLE IF EXISTS dc_s4.audit',
  'DROP TRIGGER IF EXISTS dc_s4.parent_audit',
  'DROP PROCEDURE IF EXISTS dc_s4.dc_multi',
  'DROP PROCEDURE IF EXISTS dc_s4.dc_pick',
  'DROP PROCEDURE IF EXISTS dc_s4.dc_range',
  'DROP PROCEDURE IF EXISTS dc_s4.dc_none',
  'DROP FUNCTION IF EXISTS dc_s4.dc_add',
  "CREATE TABLE dc_s4.parent (id INT PRIMARY KEY, name VARCHAR(30) NOT NULL DEFAULT 'unknown' COMMENT 'the name', amount DECIMAL(10,2) COMMENT 'money', doc JSON, created DATETIME(3), UNIQUE KEY uq_parent_name (name), KEY idx_parent_amount (amount DESC), CONSTRAINT chk_parent_amount CHECK (amount >= 0))",
  "CREATE TABLE dc_s4.child (id INT PRIMARY KEY, pid INT NULL, CONSTRAINT fk_child_parent FOREIGN KEY (pid) REFERENCES dc_s4.parent (id) ON DELETE CASCADE ON UPDATE SET NULL)",
  'CREATE TABLE dc_s4.audit (id INT AUTO_INCREMENT PRIMARY KEY, note VARCHAR(50))',
  "CREATE TRIGGER dc_s4.parent_audit AFTER INSERT ON dc_s4.parent FOR EACH ROW INSERT INTO dc_s4.audit (note) VALUES ('inserted')",
  'CREATE PROCEDURE dc_s4.dc_multi(IN p INT, OUT p2 INT) BEGIN SELECT 1 AS a; SELECT p AS b; SET p2 = p * 2; END',
  "CREATE PROCEDURE dc_s4.dc_pick(IN a INT, INOUT b INT, OUT c VARCHAR(10)) BEGIN SET b = b + a; SET c = 'done'; END",
  'CREATE PROCEDURE dc_s4.dc_range() BEGIN SELECT n AS n FROM (SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5) AS t; SELECT s AS s FROM (SELECT \'x\' AS s UNION ALL SELECT \'y\') AS u; END',
  "CREATE PROCEDURE dc_s4.dc_none() BEGIN INSERT INTO dc_s4.audit (note) VALUES ('from procedure'); END",
  'CREATE FUNCTION dc_s4.dc_add(a INT, b INT) RETURNS INT DETERMINISTIC RETURN a + b',
  "INSERT INTO dc_s4.parent (id, name, amount, doc, created) VALUES (1, 'ann', 12.34, '{\"k\": 12345678901234567890}', '2024-01-02 03:04:05.123'), (2, 'bo', 0, NULL, NULL), (3, 'cy', NULL, NULL, NULL)",
  'INSERT INTO dc_s4.child (id, pid) VALUES (10, 1), (11, 2)',
]

/** A session on dc_s4 with the fixture (re)created; the caller closes it (a failing statement closes it here). */
async function setup(): Promise<MysqlSession> {
  const bootstrap = await connect([])
  try { await exec(bootstrap, `CREATE DATABASE IF NOT EXISTS ${SCHEMA}`) } finally { await bootstrap.close().catch(() => undefined) }
  const session = await connect()
  try {
    for (const sql of SETUP) await exec(session, sql)
  } catch (error) {
    await session.close().catch(() => undefined)
    throw error
  }
  return session
}

mysqlTest('connect, probe and capability facts: version, TLS, string escapes, every declared feature, Aurora absent', async () => {
  // The probe runs on dc_s4 like every other case; setup() creates the database when the server is fresh or a prior run dropped it.
  const session = await setup()
  try {
    const probe = await session.probe(new AbortController().signal)
    assert.match(probe.serverVersion, /^\d+\.\d+\.\d+/)
    assert.equal(probe.facts.readOnlyEnforcement, 'policy-only')
    assert.equal(probe.facts.stringEscapes, 'backslash', 'the container runs the default sql_mode')
    assert.equal(probe.facts.tls, 'tls', 'prefer negotiated TLS with the container\'s self-signed certificate')
    assert.equal(probe.facts.statementTimeout, 'server', 'max_execution_time was set from timeouts.statementMs')
    assert.equal(probe.facts.auroraVersion, undefined, 'SELECT @@aurora_version is refused: not Aurora')
    for (const [id, state] of Object.entries(probe.features)) {
      assert.equal(state.state, 'supported', `${id}: ${JSON.stringify(state)}`)
    }
    assert.deepEqual(probe.features['result.continue'], { state: 'supported', limits: { mode: 'offset', nextResultSet: true } })
    assert.deepEqual(probe.features['session.kill'], { state: 'supported', limits: { modes: ['cancel', 'terminate'] } })
    assert.deepEqual(probe.features['query.execute'], { state: 'supported', limits: { paramModes: ['in', 'out', 'inout'] } })
    const one = rowsOf(await exec(session, 'SELECT 1 AS n'))
    assert.deepEqual(one.rows[0], [{ kind: 'int64', value: '1' }])
    assert.deepEqual(checkOutcome({ results: [one] }), [])
  } finally { await session.close().catch(() => undefined) }
})

mysqlTest('pagination: SELECT and WITH … SELECT pages re-run with LIMIT / OFFSET, hasMore is the data fact, the same session keeps working', async () => {
  const session = await setup()
  try {
    const signal = new AbortController().signal
    const collected: unknown[] = []
    const outcome = await session.execute({ sql: 'SELECT id FROM dc_s4.parent ORDER BY id', maxRows: 1, fetchSize: 1, offset: 0, continuable: true, signal })
    const first = rowsOf(outcome)
    assert.equal(first.rows.length, 1)
    assert.equal(first.hasMore, true)
    assert.equal(first.commandTag, 'SELECT')
    collected.push(plain(first.rows[0]![0]))
    let hasMore: boolean = first.hasMore
    let rounds = 0
    while (hasMore) {
      const chunk = await session.facets.continuation!.fetch({ maxRows: 1, fetchSize: 1, signal })
      assert.deepEqual(checkResultSet({ kind: 'rows', columns: first.columns, ...chunk, commandTag: 'SELECT', warnings: [] }), [])
      for (const row of chunk.rows) collected.push(plain(row[0]))
      hasMore = chunk.hasMore
      assert.ok(++rounds < 10, 'the cursor never exhausted')
    }
    assert.deepEqual(collected, ['1', '2', '3'])
    assert.equal(await session.facets.continuation!.next!(), undefined, 'a single-set statement has nothing further')

    const cte = rowsOf(await exec(session, 'WITH p AS (SELECT id FROM dc_s4.parent) SELECT id FROM p ORDER BY id', { maxRows: 2, continuable: true }))
    assert.equal(cte.rows.length, 2)
    assert.equal(cte.hasMore, true)
    const rest = await session.facets.continuation!.fetch({ maxRows: 5, fetchSize: 5, signal })
    assert.deepEqual(rest.rows.map((row) => plain(row[0])), ['3'])
    assert.equal(rest.hasMore, false)
    // A non-continuable read cut by maxRows still says so, and the next statement is unaffected.
    const cut = rowsOf(await exec(session, 'SELECT id FROM dc_s4.parent', { maxRows: 1 }))
    assert.equal(cut.hasMore, true)
    assert.equal(cut.rows.length, 1)
    assert.deepEqual(rowsOf(await exec(session, 'SELECT 2 AS n')).rows[0]!.map(plain), ['2'])
    // SHOW is not paged: every row arrives, hasMore is false.
    const tables = rowsOf(await exec(session, 'SHOW TABLES LIKE \'parent\'', { maxRows: 1 }))
    assert.equal(tables.rows.length, 1)
    assert.equal(tables.hasMore, false)
  } finally { await session.close().catch(() => undefined) }
})

mysqlTest('values and column metadata: precision / scale / length, unsigned, source, raw JSON, dates as text', async () => {
  const session = await setup()
  try {
    const result = rowsOf(await exec(session, 'SELECT id, name, amount, doc, created, id + 1 AS nxt FROM dc_s4.parent ORDER BY id LIMIT 1'))
    assert.deepEqual(result.columns.map((column) => [column.name, column.nativeType, column.logicalType, column.precision, column.scale, column.length, column.nullable]), [
      ['id', 'INT', 'integer', undefined, undefined, undefined, false],
      ['name', 'VARCHAR', 'text', undefined, undefined, 30, false],
      ['amount', 'DECIMAL', 'decimal', 10, 2, undefined, true],
      ['doc', 'JSON', 'json', undefined, undefined, undefined, true],
      ['created', 'DATETIME', 'timestamp', 3, undefined, undefined, true],
      ['nxt', 'BIGINT', 'integer', undefined, undefined, undefined, false],
    ])
    assert.deepEqual(result.columns[1]?.source, { namespace: 'dc_s4', table: 'parent', column: 'name' })
    assert.equal(result.columns[5]?.source, undefined, 'an expression column has no table source')
    assert.deepEqual(result.rows[0], [
      { kind: 'int64', value: '1' },
      { kind: 'text', value: 'ann' },
      { kind: 'decimal', value: '12.34' },
      { kind: 'json', raw: '{"k": 12345678901234567890}' },
      { kind: 'temporal', subtype: 'timestamp', value: '2024-01-02 03:04:05.123' },
      { kind: 'int64', value: '2' },
    ])
    const unsigned = rowsOf(await exec(session, 'SELECT CAST(1 AS UNSIGNED) AS u, 1.5e0 AS d, NULL AS n'))
    assert.equal(unsigned.columns[0]?.unsigned, true)
    assert.equal(unsigned.columns[1]?.logicalType, 'number')
    assert.deepEqual(unsigned.rows[0]!.slice(2), [{ kind: 'null' }])
  } finally { await session.close().catch(() => undefined) }
})

mysqlTest('error classification against the server: constraint, not-found, data, syntax, cancelled, timeout, transient; details from the message; the session survives', async () => {
  const session = await setup()
  const others: MysqlSession[] = []
  try {
    const expect = async (sql: string, kind: DriverError['kind'], driverCode: string, check?: (error: DriverError) => void): Promise<DriverError> => {
      const error = await failure(exec(session, sql))
      assert.equal(error.kind, kind, `${sql} → ${error.kind} (${error.driverCode}): ${error.message}`)
      assert.equal(error.driverCode, driverCode, sql)
      assert.equal(error.retryable, kind === 'transient' || kind === 'timeout', `${sql}: retryable`)
      check?.(error)
      return error
    }
    await expect("INSERT INTO dc_s4.parent (id, name) VALUES (1, 'ann')", 'constraint', 'ER_DUP_ENTRY', (error) => {
      assert.equal(error.sqlState, '23000')
      assert.deepEqual(error.details, { constraint: 'PRIMARY', table: 'parent' })
    })
    await expect("INSERT INTO dc_s4.parent (id, name) VALUES (7, 'ann')", 'constraint', 'ER_DUP_ENTRY', (error) => {
      assert.deepEqual(error.details, { constraint: 'uq_parent_name', table: 'parent' })
    })
    await expect('INSERT INTO dc_s4.child (id, pid) VALUES (99, 999)', 'constraint', 'ER_NO_REFERENCED_ROW_2', (error) => {
      assert.deepEqual(error.details, { constraint: 'fk_child_parent', table: 'child', column: 'pid' })
    })
    await expect("UPDATE dc_s4.parent SET amount = -1 WHERE id = 1", 'constraint', 'ER_CHECK_CONSTRAINT_VIOLATED', (error) => {
      assert.equal(error.details?.constraint, 'chk_parent_amount')
    })
    await expect("INSERT INTO dc_s4.parent (id, name, amount) VALUES (8, 'x', -5)", 'constraint', 'ER_CHECK_CONSTRAINT_VIOLATED')
    await expect("UPDATE dc_s4.parent SET name = NULL WHERE id = 1", 'constraint', 'ER_BAD_NULL_ERROR', (error) => assert.equal(error.details?.column, 'name'))
    await expect('SELECT * FROM dc_s4.nope', 'not-found', 'ER_NO_SUCH_TABLE', (error) => assert.deepEqual(error.details, { table: 'nope' }))
    await expect('SELECT nope FROM dc_s4.parent', 'not-found', 'ER_BAD_FIELD_ERROR', (error) => assert.equal(error.details?.column, 'nope'))
    await expect('SELEC 1', 'syntax', 'ER_PARSE_ERROR', (error) => assert.equal(error.sqlState, '42000'))
    await expect('ALTER TABLE dc_s4.parent ADD COLUMN id INT', 'syntax', 'ER_DUP_FIELDNAME', (error) => assert.equal(error.details?.column, 'id'))
    await expect('SET @@no_such_variable = 1', 'syntax', 'ER_UNKNOWN_SYSTEM_VARIABLE')
    await expect("INSERT INTO dc_s4.parent (id, name) VALUES (9, REPEAT('x', 31))", 'data', 'ER_DATA_TOO_LONG')
    await expect("INSERT INTO dc_s4.parent (id, name, created) VALUES (9, 'x', 'not-a-date')", 'data', 'ER_TRUNCATED_WRONG_VALUE')
    await expect("INSERT INTO dc_s4.parent (id, name, amount) VALUES (9, 'x', 'abc')", 'data', 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD')
    await expect('CREATE TABLE dc_s4.parent (id INT)', 'data', 'ER_TABLE_EXISTS_ERROR')
    await expect('ROLLBACK TO SAVEPOINT never_was', 'not-found', 'ER_SP_DOES_NOT_EXIST')
    await expect('KILL QUERY 999999', 'not-found', 'ER_NO_SUCH_THREAD')
    assert.deepEqual(rowsOf(await exec(session, 'SELECT 1/0 AS d')).rows[0]!.map(plain), [null], 'a plain division by zero yields NULL in this sql_mode')
    // The statement-level failures never damaged the session. The last successful session statement
    // ended any earlier transaction block, and the driver reports that explicit disposition.
    assert.deepEqual(await session.facets.transaction!.status(), { state: 'ended', disposition: 'implicit-commit' })
    assert.deepEqual(rowsOf(await exec(session, 'SELECT 1 AS n')).rows[0]!.map(plain), ['1'])

    // Lock wait timeout (1205): another session holds the row; the waiting session gives up after a second.
    const locker = await connect()
    others.push(locker)
    const waiter = await connect()
    others.push(waiter)
    await exec(session, 'SET SESSION innodb_lock_wait_timeout = 1')
    await locker.facets.transaction!.begin(new AbortController().signal)
    await exec(locker, 'SELECT * FROM dc_s4.parent WHERE id = 1 FOR UPDATE')
    await expect("UPDATE dc_s4.parent SET amount = amount WHERE id = 1", 'transient', 'ER_LOCK_WAIT_TIMEOUT', (error) => assert.equal(error.retryable, true))
    await locker.facets.transaction!.rollback(new AbortController().signal)

    // Deadlock (1213): two sessions cross their row locks; the victim is chosen by the server.
    await locker.facets.transaction!.begin(new AbortController().signal)
    await waiter.facets.transaction!.begin(new AbortController().signal)
    await exec(locker, 'UPDATE dc_s4.parent SET amount = 1 WHERE id = 1')
    await exec(waiter, 'UPDATE dc_s4.parent SET amount = 2 WHERE id = 2')
    const lockerUpdate = settle(exec(locker, 'UPDATE dc_s4.parent SET amount = 1 WHERE id = 2'))
    await new Promise((resolve) => setTimeout(resolve, 300))
    const waiterUpdate = settle(exec(waiter, 'UPDATE dc_s4.parent SET amount = 2 WHERE id = 1'))
    const [lockerError, waiterError] = await Promise.all([lockerUpdate, waiterUpdate])
    const deadlocks = [lockerError, waiterError].filter((error) => error !== undefined && error.driverCode === 'ER_LOCK_DEADLOCK')
    assert.equal(deadlocks.length, 1, `exactly one victim: ${JSON.stringify([lockerError, waiterError])}`)
    assert.equal(deadlocks[0]!.kind, 'transient')
    assert.equal(deadlocks[0]!.sqlState, '40001')
    assert.equal(deadlocks[0]!.retryable, true)
    await locker.facets.transaction!.rollback(new AbortController().signal).catch(() => undefined)
    await waiter.facets.transaction!.rollback(new AbortController().signal).catch(() => undefined)

    // max_execution_time (3024): the server stops a top-level SELECT itself.
    await exec(session, 'SET SESSION max_execution_time = 300')
    await expect(HEAVY, 'timeout', 'ER_QUERY_TIMEOUT')
    await exec(session, 'SET SESSION max_execution_time = 0')
    assert.deepEqual(await session.facets.transaction!.status(), { state: 'ended', disposition: 'implicit-commit' })
    assert.deepEqual(rowsOf(await exec(session, 'SELECT 1 AS n')).rows[0]!.map(plain), ['1'], 'a timed-out statement leaves the session usable')
    // KILL QUERY through the admin facet (1317) and the blockers listing are exercised by the session administration test.
  } finally {
    for (const other of others) await other.close().catch(() => undefined)
    await session.close().catch(() => undefined)
  }
})

mysqlTest('warnings: truncation notes on DML come from the OK packet\'s count, a rows result asks SHOW WARNINGS, the next statement starts clean', async () => {
  const session = await setup()
  try {
    await exec(session, "SET SESSION sql_mode = ''")
    const inserted = statusOf(await exec(session, "INSERT INTO dc_s4.parent (id, name) VALUES (50, REPEAT('x', 40))"))
    assert.equal(inserted.commandTag, 'INSERT')
    assert.equal(inserted.affectedRows, 1)
    assert.ok(inserted.warnings.length >= 1, 'the truncated value raised a warning')
    assert.ok(inserted.warnings.every((warning) => warning.level === 'warning' || warning.level === 'info'))
    assert.ok(inserted.warnings.some((warning) => warning.code === '1265' && /Data truncated for column 'name'/.test(warning.message)), JSON.stringify(inserted.warnings))
    // A rows result: the warning count is not exposed by mysql2, so the warnings are asked for.
    const cast = rowsOf(await exec(session, "SELECT CAST('abc' AS UNSIGNED) AS v, NULL AS d"))
    assert.deepEqual(cast.warnings.map((warning) => [warning.level, warning.code, warning.message]), [['warning', '1292', "Truncated incorrect INTEGER value: 'abc'"]])
    assert.deepEqual(cast.rows[0]!.map(plain), ['0', null])
    // Warnings belong to their statement.
    assert.deepEqual(rowsOf(await exec(session, 'SELECT 1 AS n')).warnings, [])
    assert.deepEqual(statusOf(await exec(session, "INSERT INTO dc_s4.parent (id, name) VALUES (51, 'fine')")).warnings, [])
    // A later page carries its own (the re-run statement's) warnings: one per row that needed a cast here.
    await exec(session, "INSERT INTO dc_s4.parent (id, name, amount) VALUES (52, 'w', 1)")
    const page = rowsOf(await exec(session, "SELECT CAST(name AS UNSIGNED) AS v FROM dc_s4.parent WHERE id >= 50", { maxRows: 1, continuable: true }))
    assert.ok(page.warnings.length >= 1 && page.warnings.every((warning) => warning.code === '1292'), JSON.stringify(page.warnings))
    const chunk = await session.facets.continuation!.fetch({ maxRows: 5, fetchSize: 5, signal: new AbortController().signal })
    assert.equal(chunk.warnings?.length, page.warnings.length, 'the re-run statement raises the same warnings')
    assert.equal(chunk.hasMore, false)
    await exec(session, "SET SESSION sql_mode = 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'")
  } finally { await session.close().catch(() => undefined) }
})

mysqlTest('CALL: every result set arrives with its first page, later pages and sets come from memory, OUT / INOUT parameters land in outParams', async () => {
  const session = await setup()
  try {
    const signal = new AbortController().signal
    const multi = await session.execute({
      sql: 'CALL dc_s4.dc_pick(?, ?, ?)', params: [{ kind: 'int64', value: '5' }, { kind: 'int64', value: '100' }, { kind: 'null' }],
      paramModes: ['in', 'inout', 'out'], maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal,
    })
    assert.deepEqual(checkOutcome(multi), [])
    assert.equal(multi.results.length, 1, 'a procedure without SELECTs: its own status only')
    const pickStatus = multi.results[0]!
    assert.equal(pickStatus.kind, 'status')
    assert.equal(pickStatus.commandTag, 'CALL')
    assert.deepEqual(multi.outParams, { p1: { kind: 'int64', value: '105' }, p2: { kind: 'text', value: 'done' } })

    const range = await session.execute({ sql: 'CALL dc_s4.dc_range()', maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal })
    assert.equal(range.results.length, 3, 'two rows sets and the call\'s own OK packet')
    const [numbers, letters, status] = range.results as [RowsResult, RowsResult, StatusResult]
    assert.deepEqual(numbers.rows.map((row) => plain(row[0])), ['1', '2'])
    assert.equal(numbers.hasMore, true)
    assert.equal(numbers.commandTag, 'CALL')
    assert.equal(numbers.columns[0]?.source, undefined, 'a procedure\'s result columns carry no table')
    assert.deepEqual(letters.rows.map((row) => plain(row[0])), ['x', 'y'])
    assert.equal(letters.hasMore, false)
    assert.equal(status.kind, 'status')
    // fetch() pages the active set; nothing reaches the server again.
    const page = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal })
    assert.deepEqual(page.rows.map((row) => plain(row[0])), ['3', '4'])
    assert.equal(page.hasMore, true)
    const last = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal })
    assert.deepEqual(last.rows.map((row) => plain(row[0])), ['5'])
    assert.equal(last.hasMore, false)
    // next() moves to the following set; a complete set yields nothing further.
    assert.equal(await session.facets.continuation!.next!(), undefined, 'the letters set was already complete')
    await session.facets.continuation!.close()

    // A second run where the host advances before draining: the rest of the first set is abandoned.
    await session.execute({ sql: 'CALL dc_s4.dc_range()', maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal })
    assert.equal(await session.facets.continuation!.next!(), undefined, 'only the first set had rows beyond its page')
    // OUT of a multi-result procedure: the user variables are read after the call.
    const multiOut = await session.execute({
      sql: 'CALL dc_s4.dc_multi(?, ?)', params: [{ kind: 'int64', value: '21' }, { kind: 'null' }], paramModes: ['in', 'out'],
      maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal,
    })
    assert.equal(multiOut.results.length, 3)
    assert.deepEqual((multiOut.results[0] as RowsResult).rows.map((row) => plain(row[0])), ['1'])
    assert.deepEqual((multiOut.results[1] as RowsResult).rows.map((row) => plain(row[0])), ['21'])
    assert.deepEqual(multiOut.outParams, { p1: { kind: 'int64', value: '42' } })
    // Without paramModes the `?` behaves as before.
    const plainCall = await exec(session, 'CALL dc_s4.dc_multi(3, @dc_any)')
    assert.equal(plainCall.results.length, 3)
    assert.equal(plainCall.outParams, undefined)
    const none = await exec(session, 'CALL dc_s4.dc_none()')
    assert.equal(none.results.length, 1)
    assert.equal((none.results[0] as StatusResult).kind, 'status')
    // OUT / INOUT outside a CALL is refused before anything reaches the server.
    await assert.rejects(
      exec(session, 'SELECT ?', { params: [{ kind: 'null' }], paramModes: ['out'] }),
      (error: unknown) => (error as DriverError).kind === 'unsupported' && (error as DriverError).driverCode === 'DC_OUT_REQUIRES_CALL',
    )
    // A failing procedure is a statement-level error with the server's classification.
    const error = await failure(exec(session, 'CALL dc_s4.dc_ghost()'))
    assert.equal(error.kind, 'not-found')
    assert.equal(error.driverCode, 'ER_SP_DOES_NOT_EXIST')
  } finally { await session.close().catch(() => undefined) }
})

mysqlTest('transactions: protocol status after every statement, isolation facts, read-only begin, savepoints, implicit commit by DDL, failed statements keep the transaction', async () => {
  const session = await setup()
  try {
    const tx = session.facets.transaction!
    const signal = new AbortController().signal
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'implicit-commit' }, 'the setup DDL ended its autocommit transaction before the managed one began')

    // Isolation levels reach the server: the level is the transaction's own, @@transaction_isolation is not touched.
    for (const level of ['read-committed', 'repeatable-read', 'serializable'] as const) {
      await tx.begin(signal, { isolation: level })
      assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: level })
      assert.equal(text(rowsOf(await exec(session, 'SELECT @@transaction_isolation')).rows[0]![0]), 'REPEATABLE-READ', 'the session default is untouched by a next-transaction level')
      await tx.rollback(signal)
      assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'rolled-back' })
    }
    await assert.rejects(() => tx.begin(signal, { isolation: 'snapshot' as never }), (error: unknown) => (error as DriverError).kind === 'unsupported')
    await tx.begin(signal, { readOnly: true })
    const readOnly = await failure(exec(session, "INSERT INTO dc_s4.audit (note) VALUES ('nope')"))
    assert.equal(readOnly.kind, 'permission')
    assert.equal(readOnly.driverCode, 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION')
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: 'repeatable-read' }, 'MySQL never aborts a transaction on a failed statement; the level is the session default')
    await tx.rollback(signal)

    // A plain begin reports the session default (read once after connecting) and hand-written statements drive the same facts.
    await tx.begin(signal)
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: 'repeatable-read' })
    await tx.commit(signal)
    await exec(session, 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')
    await exec(session, 'START TRANSACTION')
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: 'serializable' })
    await exec(session, 'ROLLBACK')
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'rolled-back' })
    await exec(session, "SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED")
    await tx.begin(signal)
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: 'read-committed' })
    await tx.rollback(signal)
    await exec(session, "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ")

    // Savepoints: a failure after SAVEPOINT is undone by ROLLBACK TO; the transaction stays open.
    await tx.begin(signal)
    await tx.savepoint!('sp1', signal)
    await exec(session, "INSERT INTO dc_s4.audit (note) VALUES ('after savepoint')")
    await assert.rejects(exec(session, "INSERT INTO dc_s4.audit (id, note) VALUES (1, 'dup'), (1, 'dup2')"), (error: unknown) => (error as { code?: string }).code === 'ER_DUP_ENTRY')
    assert.equal((await tx.status()).state, 'open')
    await tx.rollbackTo!('sp1', signal)
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: 'repeatable-read' }, 'ROLLBACK TO keeps the transaction and its level')
    assert.equal(plain(rowsOf(await exec(session, "SELECT COUNT(*) AS c FROM dc_s4.audit WHERE note = 'after savepoint'")).rows[0]![0]), '0')
    await assert.rejects(() => tx.savepoint!('bad name', signal), (error: unknown) => (error as DriverError).driverCode === 'DC_SAVEPOINT_NAME')
    await tx.rollbackTo!('never_was', signal).then(() => assert.fail('a missing savepoint must fail'), (error: unknown) => assert.equal((error as { code?: string }).code, 'ER_SP_DOES_NOT_EXIST'))
    await tx.commit(signal)

    // DDL inside a transaction commits it implicitly: status() sees the server's flag clear.
    await tx.begin(signal)
    await exec(session, "INSERT INTO dc_s4.audit (note) VALUES ('committed by ddl')")
    assert.equal((await tx.status()).state, 'open')
    await exec(session, 'CREATE TABLE dc_s4.ddl_in_tx (id INT)')
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'implicit-commit' }, 'the implicit commit is the server\'s word, not a local guess')
    assert.equal(plain(rowsOf(await exec(session, "SELECT COUNT(*) AS c FROM dc_s4.audit WHERE note = 'committed by ddl'")).rows[0]![0]), '1', 'the insert before the DDL was committed')
    await exec(session, 'DROP TABLE dc_s4.ddl_in_tx')
    // CREATE TEMPORARY TABLE is the exception and leaves the transaction open.
    await tx.begin(signal)
    await exec(session, 'CREATE TEMPORARY TABLE dc_s4.tmp_in_tx (id INT)')
    assert.equal((await tx.status()).state, 'open')
    await tx.rollback(signal)
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'rolled-back' })
  } finally { await session.close().catch(() => undefined) }
})

mysqlTest('sql_mode drives the session dialect: NO_BACKSLASH_ESCAPES renders literals without backslash escapes and the probe reports standard escaping', async () => {
  const session = await setup()
  try {
    assert.equal(session.dialect.literal({ kind: 'text', value: 'a\\b' }), "'a\\\\b'")
    await exec(session, "SET SESSION sql_mode = CONCAT(@@sql_mode, ',NO_BACKSLASH_ESCAPES')")
    assert.equal(session.dialect.literal({ kind: 'text', value: 'a\\b' }), "'a\\b'", 'a backslash is an ordinary character under NO_BACKSLASH_ESCAPES')
    assert.equal(session.dialect.literal({ kind: 'text', value: "it's" }), "'it''s'")
    const probe = await session.probe(new AbortController().signal)
    assert.equal(probe.facts.stringEscapes, 'standard')
    // The rendered literal round-trips through the server in that mode.
    const roundTrip = rowsOf(await exec(session, `SELECT ${session.dialect.literal({ kind: 'text', value: "it's a\\b" })} AS v`))
    assert.equal(plain(roundTrip.rows[0]![0]), "it's a\\b")
    // The Client-facing edit preview follows the mode too.
    const described = await session.facets.catalog!.describe({ namespace: [SCHEMA], name: 'audit' }, new AbortController().signal)
    const plan = await session.facets.edit!.build({
      table: { namespace: [SCHEMA], name: 'audit' }, columns: described.columns, rowIdentity: described.rowIdentity,
      operation: { kind: 'insert', values: { note: { kind: 'text', value: 'a\\b' } } },
    })
    assert.equal(plan.statements[0]?.preview, "INSERT INTO `dc_s4`.`audit` (`note`) VALUES ('a\\b')")
    await exec(session, "SET SESSION sql_mode = REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', '')")
    assert.equal((await session.probe(new AbortController().signal)).facts.stringEscapes, 'backslash')
  } finally { await session.close().catch(() => undefined) }
})

mysqlTest('catalog: triggers in the object list (no sequences on MySQL 8), describe with defaults / comments / bounds / directions / FK actions / checks / triggers, routines with signatures, DDL', async () => {
  const session = await setup()
  try {
    const signal = new AbortController().signal
    const catalog = session.facets.catalog!
    const namespaces = await catalog.namespaces(signal)
    assert.equal(namespaces.find((namespace) => namespace.path[0] === SCHEMA)?.isDefault, true)
    const objects = await catalog.objects([SCHEMA], {}, signal)
    const byName = new Map(objects.map((object) => [object.name, object]))
    assert.equal(byName.get('parent')?.kind, 'table')
    assert.equal(byName.get('parent_audit')?.kind, 'trigger')
    assert.deepEqual(byName.get('parent_audit')?.details, { event: 'INSERT', timing: 'AFTER', table: 'parent' })
    assert.equal(byName.get('child')?.schema, SCHEMA)
    assert.ok(typeof byName.get('parent')?.rowsEstimate === 'number')
    assert.deepEqual((await catalog.objects([SCHEMA], { kinds: ['trigger'] }, signal)).map((object) => object.name), ['parent_audit'])
    assert.deepEqual(await catalog.objects([SCHEMA], { kinds: ['sequence'] }, signal), [], 'MySQL 8 has no information_schema.SEQUENCES: an empty list, not an error')
    assert.deepEqual(await catalog.objects([SCHEMA], { kinds: ['view'] }, signal), [])

    const described = await catalog.describe({ namespace: [SCHEMA], name: 'parent' }, signal)
    const columns = new Map(described.columns.map((column) => [column.name, column]))
    assert.equal(described.kind, 'table')
    assert.deepEqual(columns.get('id'), {
      name: 'id', ordinal: 0, nativeType: 'int', logicalType: 'integer', nullable: false, editable: true, generated: false, identity: false,
    })
    assert.equal(columns.get('name')?.comment, 'the name')
    assert.ok(columns.get('name')?.defaultValue === "'unknown'" || columns.get('name')?.defaultValue === 'unknown', `the default as the server spells it: ${String(columns.get('name')?.defaultValue)}`)
    assert.equal(columns.get('name')?.length, 30)
    assert.equal(columns.get('name')?.nullable, false)
    assert.equal(columns.get('amount')?.comment, 'money')
    assert.equal(columns.get('amount')?.precision, 10)
    assert.equal(columns.get('amount')?.scale, 2)
    assert.equal(columns.get('amount')?.defaultValue, undefined)
    assert.equal(columns.get('doc')?.logicalType, 'json')
    assert.equal(columns.get('created')?.precision, 3, 'DATETIME(3) fractional-seconds digits')
    assert.deepEqual(described.checkConstraints, [{ name: 'chk_parent_amount', expression: 'CHECK (`amount` >= 0)' }])
    assert.deepEqual(described.triggers, [{ name: 'parent_audit', timing: 'AFTER', event: 'INSERT' }])
    assert.deepEqual(described.indexes.map((index) => [index.name, index.kind, index.columns]), [
      ['PRIMARY', 'primary', [{ name: 'id', position: 1, direction: 'asc' }]],
      ['idx_parent_amount', 'nonUnique', [{ name: 'amount', position: 1, direction: 'desc' }]],
      ['uq_parent_name', 'unique', [{ name: 'name', position: 1, direction: 'asc' }]],
    ])
    assert.deepEqual(described.foreignKeys, [], 'parent references nothing')
    assert.deepEqual(described.rowIdentity, { columns: ['id'], kind: 'primary-key' })
    assert.deepEqual(described.rowIdentityCandidates, [{ index: 'uq_parent_name', columns: ['name'] }])

    const child = await catalog.describe({ namespace: [SCHEMA], name: 'child' }, signal)
    assert.deepEqual(child.foreignKeys, [{
      name: 'fk_child_parent', columns: ['pid'], references: { namespace: [SCHEMA], table: 'parent', columns: ['id'] }, onDelete: 'CASCADE', onUpdate: 'SET NULL',
    }])
    assert.deepEqual(child.checkConstraints, [])
    const audit = await catalog.describe({ namespace: [SCHEMA], name: 'audit' }, signal)
    assert.equal(audit.columns.find((column) => column.name === 'id')?.identity, true)
    await assert.rejects(() => catalog.describe({ namespace: [SCHEMA], name: 'ghost' }, signal), (error: unknown) => (error as DriverError).kind === 'not-found')

    const ddl = await catalog.ddl!({ namespace: [SCHEMA], name: 'parent' }, signal)
    assert.match(ddl, /^CREATE TABLE `parent` \(/)
    assert.ok(ddl.includes('UNIQUE KEY `uq_parent_name` (`name`)'))
    assert.ok(ddl.includes('CONSTRAINT `chk_parent_amount` CHECK ((`amount` >= 0))'), ddl)
    await assert.rejects(() => catalog.ddl!({ namespace: [SCHEMA], name: 'ghost' }, signal), (error: unknown) => (error as DriverError).kind === 'not-found')

    // Routines carry identity signatures; routineSource resolves name(signature) and refuses what does not exist.
    const routines = await catalog.routines!([SCHEMA], {}, signal)
    const byRoutine = new Map(routines.map((routine) => [routine.name, routine]))
    assert.equal(byRoutine.get('dc_add')?.kind, 'function')
    assert.equal(byRoutine.get('dc_add')?.signature, '(int, int)')
    assert.equal(byRoutine.get('dc_pick')?.kind, 'procedure')
    assert.equal(byRoutine.get('dc_pick')?.signature, '(int, int, varchar(10))')
    assert.equal(byRoutine.get('dc_multi')?.signature, '(int, int)')
    assert.deepEqual((await catalog.routines!([SCHEMA], { kinds: ['function'] }, signal)).map((routine) => routine.name), ['dc_add'])
    const add = await catalog.routineSource!({ namespace: [SCHEMA], name: 'DC_ADD(int,int)' }, signal)
    assert.equal(add.ref.kind, 'function')
    assert.equal(add.ref.name, 'dc_add(int, int)')
    assert.match(add.source, /FUNCTION `dc_add`\(a INT, b INT\) RETURNS int/, add.source)
    const pick = await catalog.routineSource!({ namespace: [SCHEMA], name: 'dc_pick' }, signal)
    assert.equal(pick.ref.kind, 'procedure')
    assert.match(pick.source, /PROCEDURE `dc_pick`/)
    await assert.rejects(() => catalog.routineSource!({ namespace: [SCHEMA], name: 'dc_add(text)' }, signal), (error: unknown) =>
      (error as DriverError).kind === 'not-found' && /has no signature \(text\); it is dc_add\(int, int\)/.test((error as DriverError).message))
    await assert.rejects(() => catalog.routineSource!({ namespace: [SCHEMA], name: 'ghost' }, signal), (error: unknown) => (error as DriverError).kind === 'not-found')

    const hits = await catalog.search!('dc_', [SCHEMA], 20, {}, signal)
    const fixtureRoutines = new Set(['dc_add', 'dc_multi', 'dc_none', 'dc_pick', 'dc_range'])
    assert.deepEqual(
      hits.filter((hit) => fixtureRoutines.has(hit.name)).map((hit) => [hit.name, hit.kind]).sort(),
      [['dc_add', 'function'], ['dc_multi', 'procedure'], ['dc_none', 'procedure'], ['dc_pick', 'procedure'], ['dc_range', 'procedure']].sort(),
    )
    assert.deepEqual((await catalog.search!('parent', [SCHEMA], 20, {}, signal)).map((hit) => hit.kind).sort(), ['table', 'trigger'])
  } finally { await session.close().catch(() => undefined) }
})

mysqlTest('session administration: self guard, wait events, blockers from the performance schema, cancel and terminate modes', async () => {
  const session = await setup()
  const others: MysqlSession[] = []
  try {
    const signal = new AbortController().signal
    const admin = await connect()
    others.push(admin)
    const sessions = admin.facets.sessions!
    const selfRow = (await sessions.list(signal)).find((row) => row.self === true)
    assert.ok(selfRow !== undefined, 'the workbench session is listed and marked as self')
    await assert.rejects(() => sessions.kill(selfRow!.id, { mode: 'cancel' }, signal), (error: unknown) => (error as DriverError).driverCode === 'DC_SELF_KILL')
    await assert.rejects(() => sessions.kill(selfRow!.id, { mode: 'terminate' }, signal), (error: unknown) => (error as DriverError).driverCode === 'DC_SELF_KILL')

    // cancel: a heavy statement stops with ER_QUERY_INTERRUPTED and the session stays usable.
    const victim = await connect()
    others.push(victim)
    const pending = exec(victim, HEAVY)
    pending.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 600))
    const victimRow = (await sessions.list(signal)).find((row) => row.self !== true && row.statement?.includes('information_schema.COLUMNS b') === true)
    assert.ok(victimRow !== undefined)
    assert.equal(typeof victimRow.waitEvent, 'string', `a running statement has a state: ${String(victimRow.waitEvent)}`)
    assert.equal(victimRow.blockedBy, undefined)
    await sessions.kill(victimRow.id, { mode: 'cancel' }, signal)
    const cancelled = await failure(pending)
    assert.equal(cancelled.kind, 'cancelled')
    assert.equal(cancelled.driverCode, 'ER_QUERY_INTERRUPTED')
    assert.equal(cancelled.retryable, false)
    assert.equal(plain(rowsOf(await exec(victim, 'SELECT 1 AS n')).rows[0]![0]), '1', 'a cancelled statement leaves the session usable')
    // The thread id is gone afterwards: cancel answers not-found.
    await sessions.kill(victimRow.id, { mode: 'terminate' }, signal)

    // Blockers: a locker holds a row lock; the waiter's listing names the locker.
    const locker = await connect()
    const waiter = await connect()
    others.push(locker, waiter)
    await exec(waiter, 'SET SESSION innodb_lock_wait_timeout = 5')
    await locker.facets.transaction!.begin(signal)
    await exec(locker, 'SELECT * FROM dc_s4.parent WHERE id = 1 FOR UPDATE')
    const blocked = exec(waiter, 'UPDATE dc_s4.parent SET amount = amount WHERE id = 1').catch((error: unknown) => error)
    await new Promise((resolve) => setTimeout(resolve, 500))
    const listed = await sessions.list(signal)
    const waitingRow = listed.find((row) => row.statement?.includes('UPDATE dc_s4.parent SET amount = amount WHERE id = 1') === true)
    assert.ok(waitingRow !== undefined, `the waiter is listed: ${JSON.stringify(listed.map((row) => [row.id, row.command, row.statement]))}`)
    assert.equal(typeof waitingRow.waitEvent, 'string', `a lock waiter has a state: ${String(waitingRow.waitEvent)}`)
    const lockerSelf = (await locker.facets.sessions!.list(signal)).find((row) => row.self === true)!
    assert.deepEqual(waitingRow.blockedBy, [lockerSelf.id], 'the blocker comes from performance_schema.data_lock_waits')
    await locker.facets.transaction!.rollback(signal)
    await blocked
    await locker.close().catch(() => undefined)
    await waiter.close().catch(() => undefined)

    // terminate: the victim's statement fails with a disconnect and its session is unusable.
    const victim2 = await connect()
    others.push(victim2)
    const pending2 = exec(victim2, HEAVY)
    pending2.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 600))
    const victim2Row = (await sessions.list(signal)).find((row) => row.self !== true && row.statement?.includes('information_schema.COLUMNS b') === true)
    assert.ok(victim2Row !== undefined)
    await sessions.kill(victim2Row.id, { mode: 'terminate' }, signal)
    const terminated = await failure(pending2)
    assert.equal(terminated.kind, 'disconnect')
    await assert.rejects(() => exec(victim2, 'SELECT 1'))
  } finally {
    for (const other of others) await other.close().catch(() => undefined)
    await session.close().catch(() => undefined)
  }
})

mysqlTest('plans: the estimated plan is JSON with a tree, EXPLAIN ANALYZE carries measured rows and time', async () => {
  const session = await setup()
  try {
    const signal = new AbortController().signal
    const planner = session.facets.planner!
    const estimated = await planner.explain('SELECT * FROM dc_s4.parent WHERE id = 1', { analyze: false, signal })
    assert.equal(estimated.format, 'json')
    assert.equal(estimated.tree?.nodes.some((node) => node.table === 'parent'), true, JSON.stringify(estimated.tree))
    assert.equal(estimated.tree?.tables[0]?.name, 'parent')
    assert.equal(typeof estimated.summary?.totalCost, 'number')
    const analyzed = await planner.explain('SELECT * FROM dc_s4.parent WHERE id = 1', { analyze: true, signal })
    assert.equal(analyzed.format, 'text')
    assert.ok(analyzed.text.trim().length > 0)
    assert.ok(analyzed.tree !== undefined && analyzed.tree.nodes.some((node) => node.actualRows !== undefined), `actual rows on the plan tree: ${analyzed.text.slice(0, 200)}`)
    assert.ok(analyzed.summary?.actualTimeMs !== undefined)
    // A statement that is not a read explains as written, with the server's own refusal.
    const error = await failure(planner.explain('SELEC 1', { analyze: false, signal }))
    assert.equal(error.kind, 'syntax')
  } finally { await session.close().catch(() => undefined) }
})

mysqlTest('TLS: require negotiates TLS without verification, verify-full refuses the container\'s self-signed certificate with a handshake error, disabled may be refused by caching_sha2 without a public key', async () => {
  const rt = await runtime()
  const tls = (mode: string) => connectRequest([SCHEMA], { options: { ...connectRequest([SCHEMA]).options, tls: mode } })
  const required = await rt.connect(tls('require'))
  try {
    assert.equal((await required.probe(new AbortController().signal)).facts.tls, 'tls')
  } finally { await required.close().catch(() => undefined) }
  const verified = await rt.connect(tls('verify-full')).then((session) => session.close().then(() => undefined, () => undefined), (error: unknown) => rt.classifyError(error))
  assert.ok(verified !== undefined, 'verify-full without a trust anchor cannot accept a self-signed certificate')
  assert.equal(verified.kind, 'protocol')
  assert.equal(verified.driverCode, 'HANDSHAKE_SSL_ERROR')
  assert.match(verified.message, /certificate|self-signed|SELF_SIGNED/i)
  // A plaintext dial is only possible once the account's caching_sha2 cache is warm (or the server offers no TLS).
  const plain = await rt.connect(tls('disabled')).then(async (session) => {
    try { return await session.probe(new AbortController().signal) } finally { await session.close().catch(() => undefined) }
  }, (error: unknown) => rt.classifyError(error))
  if ('facts' in plain) assert.equal(plain.facts.tls, 'disabled')
  else assert.equal(plain.kind, 'auth', `without TLS, caching_sha2_password may demand the RSA public key: ${plain.message}`)
})

mysqlTest('regressions: TEXT/maxCellBytes/unsigned DECIMAL, parameterised paging, trailing comments, sql_mode multi-assignment, parameterised EXPLAIN, search kinds, trigger DDL', async () => {
  const session = await setup()
  const signal = new AbortController().signal
  try {
    await exec(session, 'CREATE TEMPORARY TABLE dc_s4.review_text (t TEXT, m MEDIUMTEXT, u DECIMAL(10,2) UNSIGNED)')
    await exec(session, "INSERT INTO dc_s4.review_text VALUES (REPEAT('h\u00e9', 10), REPEAT('x', 1000), 1.25)")
    const values = rowsOf(await exec(session, 'SELECT t, m, u FROM dc_s4.review_text', { maxCellBytes: 5 }))
    assert.deepEqual(values.columns.map((column) => [column.name, column.logicalType]), [['t', 'text'], ['m', 'text'], ['u', 'decimal']])
    assert.equal(values.columns[2]?.precision, 10, 'UNSIGNED DECIMAL(10,2) precision')
    assert.deepEqual(values.rows[0]?.[0], { kind: 'text', value: 'héh' , truncated: true })
    assert.deepEqual(values.rows[0]?.[1], { kind: 'text', value: 'xxxxx', truncated: true })
    assert.deepEqual(values.rows[0]?.[2], { kind: 'decimal', value: '1.25' })

    // Parameterised reads must be capped and continue by offset, re-binding the same values.
    const first = await session.execute({
      sql: 'SELECT id FROM dc_s4.parent WHERE id > ? ORDER BY id', params: [{ kind: 'int64', value: '0' }],
      maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal,
    })
    assert.equal(first.results[0]?.kind, 'rows')
    if (first.results[0]?.kind !== 'rows') return
    assert.equal(first.results[0].rows.length, 2)
    assert.equal(first.results[0].hasMore, true)
    const nextPage = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal })
    assert.equal(nextPage.rows.length, 1)
    assert.equal(nextPage.hasMore, false)
    assert.deepEqual(nextPage.warnings, [])

    for (const sql of [
      'SELECT id FROM dc_s4.parent ORDER BY id; -- trailing note',
      'SELECT id FROM dc_s4.parent ORDER BY id #note',
    ]) {
      const capped = rowsOf(await exec(session, sql, { maxRows: 1, continuable: true }))
      assert.equal(capped.rows.length, 1, sql)
      assert.equal(capped.hasMore, true, sql)
      await session.facets.continuation!.close()
    }

    await exec(session, "SET SESSION time_zone = '+00:00', sql_mode = 'NO_BACKSLASH_ESCAPES'")
    assert.equal(session.dialect.literal({ kind: 'text', value: 'a\\b' }), "'a\\b'", 'multi-assignment sql_mode is tracked')
    await exec(session, "SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION'")
    assert.equal(session.dialect.literal({ kind: 'text', value: 'a\\b' }), "'a\\\\b'")

    const plan = await session.facets.planner!.explain('SELECT id FROM dc_s4.parent WHERE id = ?', {
      analyze: false, params: [{ kind: 'int64', value: '1' }], signal,
    })
    assert.equal(plan.format, 'json')
    assert.ok((plan.tree?.nodes.length ?? 0) > 0)

    const hits = await session.facets.catalog!.search!('a', [SCHEMA], 1, { kinds: ['function'] }, signal)
    assert.deepEqual(hits.map((hit) => [hit.name, hit.kind]), [['dc_add', 'function']], 'kinds are filtered before LIMIT')

    const trigger = await session.facets.catalog!.describe({ namespace: [SCHEMA], name: 'parent_audit', kind: 'trigger' }, signal)
    assert.equal(trigger.kind, 'trigger')
    assert.deepEqual(trigger.triggers, [{ name: 'parent_audit', timing: 'AFTER', event: 'INSERT' }])
    const ddl = await session.facets.catalog!.ddl!({ namespace: [SCHEMA], name: 'parent_audit', kind: 'trigger' }, signal)
    assert.match(ddl, /CREATE .*TRIGGER `parent_audit` AFTER INSERT ON `parent`/)
  } finally { await session.close().catch(() => undefined) }
})

mysqlTest('regressions: deadlock rollback is visible to status(); a parameterised CALL can be cancelled', async () => {
  const session = await setup()
  const other = await connect()
  const signal = new AbortController().signal
  try {
    await session.facets.transaction!.begin(signal)
    await other.facets.transaction!.begin(signal)
    await exec(session, 'SELECT * FROM dc_s4.parent WHERE id = 1 FOR UPDATE')
    await exec(other, 'SELECT * FROM dc_s4.parent WHERE id = 2 FOR UPDATE')
    const settle = (work: Promise<unknown>): Promise<unknown> => work.then(() => undefined, (error: unknown) => error)
    const first = settle(exec(session, 'SELECT * FROM dc_s4.parent WHERE id = 2 FOR UPDATE'))
    await new Promise((resolve) => setTimeout(resolve, 200))
    const second = settle(exec(other, 'SELECT * FROM dc_s4.parent WHERE id = 1 FOR UPDATE'))
    const outcomes = await Promise.all([first, second])
    const victim = (outcomes[0] as { code?: string } | undefined)?.code === 'ER_LOCK_DEADLOCK' ? session : other
    assert.ok(outcomes.some((error) => (error as { code?: string } | undefined)?.code === 'ER_LOCK_DEADLOCK'), 'one session is the deadlock victim')
    assert.deepEqual(await victim.facets.transaction!.status(), { state: 'ended', disposition: 'error-rollback' }, 'InnoDB rolled the victim transaction back')
    await session.facets.transaction!.rollback(signal).catch(() => undefined)
    await other.facets.transaction!.rollback(signal).catch(() => undefined)

    await exec(session, 'DROP PROCEDURE IF EXISTS dc_s4.dc_review_sleep')
    await exec(session, 'CREATE PROCEDURE dc_s4.dc_review_sleep(IN sec INT) BEGIN SELECT SLEEP(sec) AS slept; END')
    const started = Date.now()
    const pending = exec(session, 'CALL dc_s4.dc_review_sleep(?)', { params: [{ kind: 'int64', value: '2' }] })
    pending.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 300))
    await session.cancel('user')
    await pending.catch(() => undefined)
    assert.equal((session as unknown as { lastCancelOutcome?: string }).lastCancelOutcome, 'killed')
    assert.ok(Date.now() - started < 1800, 'cancel stops the sleeping CALL instead of waiting for its full duration')
    assert.deepEqual(rowsOf(await exec(session, 'SELECT 1 AS n')).rows[0]?.map(plain), ['1'])
  } finally {
    await exec(session, 'DROP PROCEDURE IF EXISTS dc_s4.dc_review_sleep').catch(() => undefined)
    await session.facets.transaction!.rollback(signal).catch(() => undefined)
    await other.close().catch(() => undefined)
    await session.close().catch(() => undefined)
  }
})
