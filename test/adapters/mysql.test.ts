/**
 * MySQL adapter against a real server (docker mysql:8.4 at 127.0.0.1:3308, root/root — the S5 target).
 * Skips when the server is not reachable. Facts pinned here come from S5: fidelity flags, binary
 * protocol only, KILL QUERY cancel, sql_mode → stringEscapes, read-only session hardening.
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import mysql from 'mysql2/promise'
import { DomainError, type ResultRow } from '../../src/shared/index.ts'
import { buildTableEditPreview, deriveRowIdentity, editMetadataOf, editParam, rowsAsObjects, summarizePlan } from '../../src/host/domain/index.ts'
import type { ExecuteOutcome, ResolvedConnection } from '../../src/host/ports/index.ts'
import { MySqlAdapter, foldIndexRows, mapDriverError, toCell } from '../../src/host/adapters/mysql/index.ts'
import { TEXT_PROTOCOL } from '../../src/host/adapters/mysql/connection.ts'

const TARGET = process.env.DC_MYSQL_URL ?? 'mysql://root:root@127.0.0.1:3308/'
const parsed = new URL(TARGET)

function reachable(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host })
    const finish = (ok: boolean): void => { socket.destroy(); resolve(ok) }
    socket.setTimeout(1500)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

const PRODUCT = { key: 'mysql+native', engine: 'mysql' as const, flavor: 'native' as const, displayName: 'MySQL', minimumVersion: '8.0' }

function resolved(extra: Partial<ResolvedConnection> = {}): ResolvedConnection {
  return {
    id: 'it', engine: 'mysql', flavor: 'native', product: PRODUCT,
    host: parsed.hostname, port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password),
    tls: 'unverified', readOnly: false, ...extra,
  }
}

const adapter = new MySqlAdapter()
const available = await reachable(Number(parsed.port || 3306), parsed.hostname)
const skip = (reason: string): string => `${reason} (${TARGET})`
const DB = 'dc_m0_probe'
const signal = new AbortController().signal

/** The first cell of a rows outcome, as text. */
function firstCell(outcome: ExecuteOutcome): string {
  return String([...(outcome as unknown as { rows: readonly (readonly unknown[])[] }).rows][0]![0])
}

/**
 * Tables need a schema; the probe database is created and dropped by the test itself over the text
 * protocol, because CREATE DATABASE / CREATE TEMPORARY TABLE are refused by the prepared-statement
 * protocol (ER_UNSUPPORTED_PS) — a fact for M1, since the adapter only speaks `execute()`.
 */
async function withProbeDatabase<T>(work: () => Promise<T>): Promise<T> {
  const setup = await mysql.createConnection({ host: parsed.hostname, port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password), ssl: { rejectUnauthorized: false } })
  try {
    await setup.query(`CREATE DATABASE IF NOT EXISTS ${DB}`)
  } finally {
    await setup.end()
  }
  try {
    return await work()
  } finally {
    const teardown = await mysql.createConnection({ host: parsed.hostname, port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password), ssl: { rejectUnauthorized: false } })
    try {
      await teardown.query(`DROP DATABASE IF EXISTS ${DB}`)
    } finally {
      await teardown.end()
    }
  }
}

test('mysql: serverInfo and capabilities — version floor, sql_mode → backslash escapes, EXPLAIN ANALYZE from 8.0.18', { skip: available ? false : skip('MySQL not reachable') }, async () => {
  const connection = await adapter.connect(resolved())
  try {
    const info = await connection.serverInfo()
    assert.equal(info.product, 'MySQL')
    assert.match(info.version, /^8\./)
    assert.equal(info.supported, true)
    assert.equal(info.stringEscapes, 'backslash')
    const caps = await connection.effectiveCapabilities()
    assert.equal(caps.explainAnalyze, true)
    assert.equal(caps.planner, 'actual')
    assert.equal(caps.readOnly, false)
  } finally {
    await connection.close()
  }
})

test('mysql: planner.explain — FORMAT=JSON estimated plan parses and summarises; ANALYZE returns the iterator tree as text', { skip: available ? false : skip('MySQL not reachable') }, async () => {
  await withProbeDatabase(async () => {
    const setup = await mysql.createConnection({ host: parsed.hostname, port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password), ssl: { rejectUnauthorized: false } })
    try {
      await setup.query(`CREATE TABLE ${DB}.orders (id INT NOT NULL, customer_id INT NOT NULL, note VARCHAR(255), PRIMARY KEY (id), KEY idx_customer (customer_id)) ENGINE=InnoDB`)
    } finally {
      await setup.end()
    }
    const connection = await adapter.connect(resolved({ database: DB }))
    try {
      const estimated = await connection.planner!.explain('SELECT * FROM orders WHERE customer_id = 1', { analyze: false, signal })
      assert.equal(estimated.format, 'json')
      const summary = summarizePlan('mysql', estimated.plan)!
      assert.ok(summary.tables.some((table) => table.name === 'orders'), JSON.stringify(summary))
      assert.equal(summary.tables.find((table) => table.name === 'orders')?.index, 'idx_customer')
      const actual = await connection.planner!.explain('SELECT * FROM orders WHERE customer_id = 1', { analyze: true, signal })
      assert.equal(actual.format, 'text')
      assert.match(actual.plan, /-> /)
      await assert.rejects(connection.planner!.explain('SELECT * FROM nowhere_table', { analyze: false, signal }), { code: 'database/driver' })
    } finally {
      await connection.close()
    }
  })
})

test('mysql: values arrive exact — integers as strings, binary as tagged hex, NULL stays null, columns carry driver types', { skip: available ? false : skip('MySQL not reachable') }, async () => {
  const connection = await adapter.connect(resolved())
  try {
    const outcome = await connection.execute('SELECT 1 AS n, CAST(9007199254740993 AS SIGNED) AS big, UNHEX(\'00FF\') AS bin, NULL AS nil, CAST(1.5 AS DECIMAL(10,2)) AS decv', { maxRows: 10, signal: new AbortController().signal })
    assert.equal(outcome.kind, 'rows')
    if (outcome.kind !== 'rows') return
    const rows = [...(outcome.rows as Iterable<unknown[]>) ]
    assert.deepEqual(rows[0], ['1', '9007199254740993', 'hex:00ff', null, '1.50'])
    assert.deepEqual(outcome.columns.map((column) => column.name), ['n', 'big', 'bin', 'nil', 'decv'])
    assert.equal(outcome.columns[1]?.type, 'LONGLONG')
    assert.equal(outcome.columns[2]?.type, 'VAR_STRING')
  } finally {
    await connection.close()
  }
})

test('mysql: a plain read is capped by the server — LIMIT one past the cap around the slice, truncatedByDriver says "more"; EXPLAIN takes the plain road; a fault in the SQL is the server\'s word', { skip: available ? false : skip('MySQL not reachable') }, async () => {
  await withProbeDatabase(async () => {
  const connection = await adapter.connect(resolved())
  const signal = new AbortController().signal
  try {
    await connection.execute(`CREATE TABLE ${DB}.cap (id INT PRIMARY KEY, v VARCHAR(10))`, { maxRows: 1, signal })
    await connection.execute(`INSERT INTO ${DB}.cap (id, v) VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd'), (5, 'e')`, { maxRows: 1, signal })
    const capped = await connection.execute(`SELECT id, v FROM ${DB}.cap ORDER BY id`, { maxRows: 2, signal, transactionEffect: 'none' })
    assert.equal(capped.kind, 'rows')
    if (capped.kind !== 'rows') return
    // An INT column arrives as a number as before (only BIGINT / DECIMAL are exact strings); the derived table keeps the types.
    assert.deepEqual([...(capped.rows as Iterable<unknown[]>)], [[1, 'a'], [2, 'b']])
    assert.equal(capped.truncatedByDriver, true)
    assert.deepEqual(capped.columns.map((column) => column.name), ['id', 'v'], 'the derived table keeps the column names')
    // 续取 is a re-query by offset on the same connection, in the SQL's own order; the row past the count is kept for the next batch.
    assert.ok(capped.cursor !== undefined, 'a cut read keeps its source')
    assert.equal(capped.cursor.kind, 'offset')
    const batch = await capped.cursor.fetch(2)
    assert.deepEqual([...batch.rows], [[3, 'c'], [4, 'd']])
    assert.equal(batch.hasMore, true)
    const rest = await capped.cursor.fetch(2)
    assert.deepEqual([...rest.rows], [[5, 'e']])
    assert.equal(rest.hasMore, false)
    await capped.cursor.close()
    const fits = await connection.execute(`SELECT id, v FROM ${DB}.cap ORDER BY id`, { maxRows: 5, signal, transactionEffect: 'none' })
    assert.equal(fits.kind === 'rows' && (fits.rows as unknown[]).length, 5)
    assert.equal(fits.kind === 'rows' && fits.truncatedByDriver, false, 'the cap is inclusive')
    // EXPLAIN cannot be a derived table: the parser's refusal takes the plain road and still answers.
    const plan = await connection.execute(`EXPLAIN SELECT * FROM ${DB}.cap`, { maxRows: 2, signal, transactionEffect: 'none' })
    assert.equal(plan.kind, 'rows')
    assert.equal(plan.kind === 'rows' && plan.truncatedByDriver, false)
    // A real fault is reported as before: the wrapped run fails the same way and is not retried.
    await assert.rejects(
      connection.execute(`SELECT nope FROM ${DB}.missing_table`, { maxRows: 2, signal, transactionEffect: 'none' }),
      (error: DomainError) => error.code === 'database/driver' && error.details.code === 'ER_NO_SUCH_TABLE',
    )
    // A read inside a transaction the user opened stays in it.
    await connection.execute('START TRANSACTION', { maxRows: 1, signal, transactionEffect: 'begin' })
    const inside = await connection.execute(`SELECT id FROM ${DB}.cap ORDER BY id`, { maxRows: 1, signal, transactionEffect: 'none' })
    assert.equal(inside.kind === 'rows' && inside.truncatedByDriver, true)
    await connection.execute('ROLLBACK', { maxRows: 1, signal, transactionEffect: 'end' })
  } finally {
    await connection.execute(`DROP TABLE IF EXISTS ${DB}.cap`, { maxRows: 1, signal }).catch(() => undefined)
    await connection.close()
  }
  })
})

test('mysql: status outcomes report affected rows; a transaction opened natively is visible to the tx facet', { skip: available ? false : skip('MySQL not reachable') }, async () => {
  await withProbeDatabase(async () => {
  const connection = await adapter.connect(resolved())
  const signal = new AbortController().signal
  try {
    const created = await connection.execute(`CREATE TABLE ${DB}.t (id INT PRIMARY KEY, v VARCHAR(10))`, { maxRows: 10, signal, transactionEffect: 'none' })
    assert.equal(created.kind, 'status')
    const inserted = await connection.execute(`INSERT INTO ${DB}.t (id, v) VALUES (1, 'a'), (2, 'b')`, { maxRows: 10, signal, transactionEffect: 'unknown' })
    if (inserted.kind !== 'status') throw new Error('expected status')
    assert.equal(inserted.affectedRows, 2)
    // A non-read effect leaves the flag "unknown" until the driver truth is read (the runner does this before release).
    const tx = connection.tx!
    assert.equal(tx.inTransaction(), false, 'unknown reads as false until refreshed')
    await tx.refresh()
    assert.equal(tx.inTransaction(), false, 'autocommit: INSERT with no BEGIN leaves no open transaction')
    // BEGIN goes over the text protocol (the prepared protocol refuses it); the Domain's `begin` effect marks it.
    await connection.execute('START TRANSACTION', { maxRows: 10, signal, transactionEffect: 'begin' })
    assert.equal(tx.inTransaction(), true)
    await tx.refresh()
    assert.equal(tx.inTransaction(), true, 'an empty innodb_trx never unmarks a BEGIN the Domain saw')
    await connection.execute('ROLLBACK', { maxRows: 10, signal, transactionEffect: 'end' })
    assert.equal(tx.inTransaction(), false)
  } finally {
    await connection.execute('DROP TABLE IF EXISTS dc_m0_probe.t', { maxRows: 10, signal, transactionEffect: 'none' }).catch(() => undefined)
    await connection.close()
  }
  })
})

test('mysql: a read-only session refuses writes at the server', { skip: available ? false : skip('MySQL not reachable') }, async () => {
  await withProbeDatabase(async () => {
  const connection = await adapter.connect(resolved({ readOnly: true }))
  try {
    assert.equal((await connection.effectiveCapabilities()).readOnly, true)
    await assert.rejects(
      connection.execute(`CREATE TABLE ${DB}.ro (id INT)`, { maxRows: 10, signal: new AbortController().signal }),
      (error: DomainError) => error.code === 'database/driver' && /read only/i.test(error.message),
    )
  } finally {
    await connection.close()
  }
  })
})

test('mysql: aborting the signal kills the running statement promptly and reports database/cancelled', { skip: available ? false : skip('MySQL not reachable'), timeout: 20_000 }, async () => {
  const connection = await adapter.connect(resolved())
  const controller = new AbortController()
  const started = Date.now()
  const running = connection.execute("SELECT BENCHMARK(50000000, MD5('x')) AS z", { maxRows: 10, signal: controller.signal })
  await new Promise((resolve) => setTimeout(resolve, 300))
  controller.abort()
  await assert.rejects(running, (error: DomainError) => error.code === 'database/cancelled')
  assert.ok(Date.now() - started < 5000, `statement was not stopped (${Date.now() - started}ms)`)
  const again = await connection.execute('SELECT 41 + 1 AS n', { maxRows: 10, signal: new AbortController().signal })
  assert.equal(again.kind, 'rows')
  await connection.close()
})

test('mysql: connection refused and auth failures map to stable codes', { skip: available ? false : skip('MySQL not reachable') }, async () => {
  await assert.rejects(adapter.connect(resolved({ port: 3399, tls: 'disabled' })), (error: DomainError) => error.code === 'database/connection-refused')
  await assert.rejects(adapter.connect(resolved({ password: 'wrong-password' })), (error: DomainError) => error.code === 'database/auth-failed')
})

test('mysql: metadata lists databases and tables from information_schema; root sees every session through performance_schema.threads', { skip: available ? false : skip('MySQL not reachable') }, async () => {
  const connection = await adapter.connect(resolved())
  try {
    assert.ok(connection.metadata !== undefined && connection.sessions !== undefined)
    const databases = await connection.metadata.listDatabases()
    const names = databases.map((database) => database.name)
    assert.ok(names.includes('information_schema') && names.includes('mysql'), names.join(','))
    assert.ok(databases.every((database) => database.defaultCharacterSet !== ''))
    assert.deepEqual([...names].sort(), names, 'ordered by name')
    const tables = await connection.metadata.listTables('mysql')
    const user = tables.find((table) => table.name === 'user')
    assert.ok(user !== undefined && user.kind === 'table', 'mysql.user is a base table')
    assert.equal(user.engine, 'InnoDB')
    assert.equal(typeof user.dataBytes, 'number')
    assert.equal(typeof user.collation, 'string')
    assert.ok(tables.every((table) => table.kind === 'table' || table.kind === 'view'))
    assert.deepEqual(await connection.metadata.listTables('dc_m0_probe'), [], 'unknown database → no tables')
    const sessions = await connection.sessions.list()
    const mine = sessions.find((session) => session.statement !== null && session.statement.includes('PROCESSLIST'))
    assert.ok(mine !== undefined, 'this connection\'s own thread is listed')
    assert.equal(mine.user, 'root')
    assert.ok(sessions.every((session) => Number.isInteger(session.id) && session.timeSeconds >= 0 && session.user !== ''), 'no system daemon threads')
  } finally {
    await connection.close()
  }
})

test('mysql: killing another session ends it (KILL); the own session and a gone id are refused by name, and the listing marks itself', { skip: available ? false : skip('MySQL not reachable') }, async () => {
  const victim = await adapter.connect(resolved())
  const connection = await adapter.connect(resolved())
  try {
    const probe = await victim.execute('SELECT CONNECTION_ID() AS id', { maxRows: 1, signal })
    assert.equal(probe.kind, 'rows')
    const id = Number(firstCell(probe))
    const sessions = await connection.sessions!.list()
    const mine = sessions.filter((session) => session.self === true)
    assert.equal(mine.length, 1, 'exactly the listing connection is marked as itself')
    assert.equal(sessions.find((session) => session.id === id)?.self, undefined, 'the victim is somebody else')
    await assert.rejects(connection.sessions!.kill(mine[0]!.id), (error: unknown) => (error as DomainError).code === 'database/invalid-request')
    await assert.rejects(connection.sessions!.kill(1.5), (error: unknown) => (error as DomainError).code === 'database/invalid-request')
    await assert.rejects(connection.sessions!.kill(9_999_999), (error: unknown) => (error as DomainError).code === 'database/object-not-found')
    await connection.sessions!.kill(id)
    await assert.rejects(
      victim.execute('SELECT 1', { maxRows: 1, signal }),
      (error: unknown) => error instanceof DomainError && /connection-refused|connection-lost|driver|closed/.test(error.code),
    )
    // MySQL drops a killed thread from the listing a moment after KILL returns: give it up to 3 s.
    const gone = async (): Promise<boolean> => {
      for (let attempt = 0; attempt < 30; attempt += 1) {
        if (!(await connection.sessions!.list()).some((session) => session.id === id)) return true
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      return false
    }
    assert.equal(await gone(), true, 'the listing no longer shows it')
  } finally {
    await connection.close()
    await victim.close().catch(() => undefined)
  }
})

test('mysql: routines list procedures and functions of a database with comments and return types; the source is SHOW CREATE', { skip: available ? false : skip('MySQL not reachable') }, async () => {
  await withProbeDatabase(async () => {
    const setup = await mysql.createConnection({ host: parsed.hostname, port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password), ssl: { rejectUnauthorized: false } })
    try {
      await setup.query(`CREATE PROCEDURE ${DB}.touch_orders() BEGIN UPDATE orders SET note = 'touched'; END`)
      await setup.query(`CREATE FUNCTION ${DB}.line_total(q INT, p INT) RETURNS INT DETERMINISTIC RETURN q * p`)
    } finally {
      await setup.end()
    }
    const connection = await adapter.connect(resolved())
    try {
      // Routine DDL is refused by the prepared protocol (ER_UNSUPPORTED_PS): the adapter sends it as text.
      await connection.execute(`DROP PROCEDURE ${DB}.touch_orders`, { maxRows: 1, signal })
      await connection.execute(`CREATE PROCEDURE ${DB}.touch_orders() BEGIN UPDATE orders SET note = 'touched'; END`, { maxRows: 1, signal })
      assert.equal(TEXT_PROTOCOL.test('CREATE PROCEDURE p() BEGIN SELECT 1; END'), true)
      assert.equal(TEXT_PROTOCOL.test('create temporary table t (id int)'), true)
      assert.equal(TEXT_PROTOCOL.test('USE app'), true)
      assert.equal(TEXT_PROTOCOL.test('CREATE TABLE t (id int)'), false, 'plain DDL stays on the binary protocol (S5)')
      assert.equal(TEXT_PROTOCOL.test('SELECT 1'), false)
      const routines = await connection.metadata!.listProcedures!(DB)
      assert.deepEqual(routines.map((routine) => `${routine.kind}:${routine.name}`), ['function:line_total', 'procedure:touch_orders'])
      assert.equal(routines[0]!.returns, 'int')
      const source = await connection.metadata!.getRoutineSource!({ database: DB, name: 'touch_orders', kind: 'procedure' })
      assert.match(source.source, /CREATE DEFINER=.*PROCEDURE `touch_orders`/)
      assert.match(source.source, /UPDATE orders/)
      assert.equal(source.language, 'SQL')
      await assert.rejects(
        connection.metadata!.getRoutineSource!({ database: DB, name: 'nope', kind: 'function' }),
        (error: unknown) => /object-not-found|permission-denied|driver/.test((error as DomainError).code),
      )
      assert.deepEqual(await connection.metadata!.listProcedures!('dc_m0_missing'), [], 'a database without routines is an empty list')
    } finally {
      await connection.close()
    }
  })
})

test('mysql: searchObjects finds tables, views and routines of every database by substring, sorted by name; _ and % are literal; limit caps the hits', { skip: available ? false : skip('MySQL not reachable') }, async () => {
  await withProbeDatabase(async () => {
    const tag = Math.random().toString(36).slice(2, 8)
    const setup = await mysql.createConnection({ host: parsed.hostname, port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password), ssl: { rejectUnauthorized: false } })
    try {
      await setup.query(`CREATE TABLE ${DB}.dc_m4_${tag}_a_b (id INT PRIMARY KEY)`)
      await setup.query(`CREATE TABLE ${DB}.dc_m4_${tag}_axb (id INT PRIMARY KEY)`)
      await setup.query(`CREATE VIEW ${DB}.dc_m4_${tag}_v AS SELECT 1 AS n`)
      await setup.query(`CREATE PROCEDURE ${DB}.dc_m4_${tag}_p() BEGIN SELECT 1; END`)
    } finally {
      await setup.end()
    }
    const connection = await adapter.connect(resolved())
    try {
      const search = connection.metadata!.searchObjects!
      const ours = async (text: string, limit = 200) => (await search(text, { limit })).filter((hit) => hit.name.includes(tag))
      const hits = await ours(`${tag}_`)
      assert.deepEqual(hits.map((hit) => `${hit.database}:${hit.kind}:${hit.name}`), [
        `${DB}:table:dc_m4_${tag}_a_b`, `${DB}:table:dc_m4_${tag}_axb`, `${DB}:procedure:dc_m4_${tag}_p`, `${DB}:view:dc_m4_${tag}_v`,
      ], 'tables, routines and views across databases, in name order, with the database and no schema level')
      assert.ok(hits.every((hit) => Object.isFrozen(hit) && hit.schema === undefined))
      assert.deepEqual((await ours(`${tag}_a_b`)).map((hit) => hit.name), [`dc_m4_${tag}_a_b`], 'the underscore is literal: axb does not match a_b')
      assert.deepEqual(await ours(`${tag}_%`), [], 'the percent sign is literal: nothing is named with one')
      assert.deepEqual(await ours(`${tag}_a!b`), [], 'the escape character is literal too')
      assert.equal((await ours(`${tag}_`, 2)).length, 2, 'capped by the limit')
      assert.deepEqual(await ours('dc_m4_no_such_object_anywhere'), [], 'no hit is an empty list')
      // System databases stay out: nothing of information_schema / mysql / performance_schema / sys is ever a hit.
      const everything = await search('a', { limit: 200 })
      assert.equal(everything.some((hit) => ['information_schema', 'mysql', 'performance_schema', 'sys'].includes(hit.database)), false)
    } finally {
      await connection.close()
    }
  })
})

test('mysql: a limited account sees only its own databases and its own session (PROCESSLIST fallback)', { skip: available ? false : skip('MySQL not reachable') }, async () => {
  const LIMITED = { user: 'dc_limited', password: 'limited-pw' }
  const admin = () => mysql.createConnection({ host: parsed.hostname, port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password), ssl: { rejectUnauthorized: false } })
  const setup = await admin()
  try {
    await setup.query('CREATE DATABASE IF NOT EXISTS dc_m0_probe')
    await setup.query('CREATE TABLE IF NOT EXISTS dc_m0_probe.visible (id INT PRIMARY KEY)')
    await setup.query("CREATE USER IF NOT EXISTS 'dc_limited'@'%' IDENTIFIED BY 'limited-pw'")
    await setup.query("GRANT SELECT ON dc_m0_probe.* TO 'dc_limited'@'%'")
    await setup.query('FLUSH PRIVILEGES')
  } finally {
    await setup.end()
  }
  try {
    const connection = await adapter.connect(resolved(LIMITED))
    try {
      const names = (await connection.metadata!.listDatabases()).map((database) => database.name)
      assert.ok(names.includes('dc_m0_probe') && names.includes('information_schema'), names.join(','))
      assert.equal(names.includes('mysql'), false, 'no privilege on mysql')
      const sessions = await connection.sessions!.list()
      assert.equal(sessions.length, 1, 'only its own thread without PROCESS')
      assert.equal(sessions[0]?.user, 'dc_limited')
      assert.equal((await connection.metadata!.describeTable!({ database: 'dc_m0_probe', table: 'visible' })).columns[0]?.name, 'id')
      await assert.rejects(
        connection.metadata!.describeTable!({ database: 'mysql', table: 'user' }),
        (error: DomainError) => error.code === 'database/object-not-found',
        'a table the account cannot read is "not found" in information_schema',
      )
    } finally {
      await connection.close()
    }
  } finally {
    const teardown = await admin()
    try {
      await teardown.query("DROP USER IF EXISTS 'dc_limited'@'%'")
      await teardown.query('DROP DATABASE IF EXISTS dc_m0_probe')
    } finally {
      await teardown.end()
    }
  }
})

test('mysql: describeTable reads columns, indexes and foreign keys; getDdl is SHOW CREATE TABLE; a hidden table is object-not-found', { skip: available ? false : skip('MySQL not reachable') }, async () => {
  await withProbeDatabase(async () => {
    const setup = await mysql.createConnection({ host: parsed.hostname, port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password), ssl: { rejectUnauthorized: false } })
    try {
      await setup.query(`CREATE TABLE ${DB}.customers (
        id INT NOT NULL AUTO_INCREMENT COMMENT 'Customer id',
        code VARCHAR(20) NOT NULL,
        email VARCHAR(64) NULL,
        created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY ux_code (code) COMMENT 'Human code',
        UNIQUE KEY ux_email (email),
        UNIQUE KEY ux_fn ((COALESCE(email, _utf8mb4'')))
      ) ENGINE=InnoDB COMMENT='Customers'`)
      await setup.query(`CREATE TABLE ${DB}.orders (
        id INT NOT NULL,
        line INT NOT NULL,
        customer_id INT NOT NULL,
        note VARCHAR(255) DEFAULT 'none',
        upper_note VARCHAR(255) GENERATED ALWAYS AS (UPPER(note)) STORED,
        PRIMARY KEY (id, line),
        KEY idx_customer (customer_id),
        CONSTRAINT fk_orders_customer FOREIGN KEY (customer_id) REFERENCES ${DB}.customers (id)
      ) ENGINE=InnoDB`)
      await setup.query(`CREATE VIEW ${DB}.v_orders AS SELECT id, line FROM ${DB}.orders`)
    } finally {
      await setup.end()
    }
    const connection = await adapter.connect(resolved())
    try {
      const metadata = connection.metadata!
      const customers = await metadata.describeTable!({ database: DB, table: 'customers' })
      assert.equal(customers.kind, 'table')
      assert.equal(customers.engine, 'InnoDB')
      assert.equal(customers.comment, 'Customers')
      assert.deepEqual(customers.columns.map((column) => column.name), ['id', 'code', 'email', 'created_at'])
      const [id, code, email, createdAt] = customers.columns
      assert.deepEqual(id, { name: 'id', ordinal: 1, type: 'int', nullable: false, defaultValue: null, extra: 'auto_increment', comment: 'Customer id', primaryKeyPosition: 1 })
      assert.equal(code?.nullable, false)
      assert.equal(email?.nullable, true)
      assert.equal(email?.defaultValue, null)
      assert.equal(createdAt?.extra, 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP')
      const byName = new Map(customers.indexes.map((index) => [index.name, index]))
      assert.deepEqual(byName.get('PRIMARY'), { name: 'PRIMARY', kind: 'primary', method: 'BTREE', columns: ['id'], comment: '' })
      assert.deepEqual(byName.get('ux_code'), { name: 'ux_code', kind: 'unique', method: 'BTREE', columns: ['code'], comment: 'Human code' })
      assert.equal(byName.get('ux_email')?.kind, 'unique')
      const functional = byName.get('ux_fn')
      assert.ok(functional !== undefined && functional.columns.length === 1 && /coalesce/i.test(functional.columns[0]!), 'a functional key part shows its expression')
      assert.deepEqual(customers.foreignKeys, [])
      assert.equal(deriveRowIdentity(customers), 'primary-key')
      // A nullable unique key alone is no identity (the Domain rule, pinned through the real server's facts).
      assert.equal(deriveRowIdentity({ ...customers, indexes: [byName.get('ux_email')!] }), 'none')

      const orders = await metadata.describeTable!({ database: DB, table: 'orders' })
      assert.deepEqual(orders.indexes.find((index) => index.name === 'PRIMARY')?.columns, ['id', 'line'])
      assert.equal(orders.columns.find((column) => column.name === 'line')?.primaryKeyPosition, 2)
      assert.equal(orders.columns.find((column) => column.name === 'upper_note')?.extra, 'STORED GENERATED')
      assert.equal(orders.columns.find((column) => column.name === 'note')?.defaultValue, 'none')
      assert.deepEqual(orders.foreignKeys, [{
        name: 'fk_orders_customer', columns: ['customer_id'], referencesDatabase: DB, referencesTable: 'customers', referencedColumns: ['id'],
      }])
      assert.equal(deriveRowIdentity(orders), 'primary-key')

      const view = await metadata.describeTable!({ database: DB, table: 'v_orders' })
      assert.equal(view.kind, 'view')
      assert.deepEqual(view.columns.map((column) => column.name), ['id', 'line'])
      assert.deepEqual(view.indexes, [])
      assert.equal(deriveRowIdentity(view), 'none')

      const ddl = await metadata.getDdl!({ database: DB, table: 'customers' })
      assert.match(ddl, /^CREATE TABLE `customers`/)
      assert.match(ddl, /UNIQUE KEY `ux_code`/)
      assert.match(await metadata.getDdl!({ database: DB, table: 'v_orders' }), /VIEW `dc_m0_probe`\.`v_orders`/)
      await assert.rejects(
        metadata.describeTable!({ database: DB, table: 'nope' }),
        (error: DomainError) => error.code === 'database/object-not-found' && error.details.table === 'nope',
      )
      await assert.rejects(
        metadata.getDdl!({ database: DB, table: 'nope' }),
        (error: DomainError) => error.code === 'database/driver' && /doesn't exist/i.test(error.message),
      )
    } finally {
      await connection.close()
    }
  })
})

test('mysql: parameterized edit statements round-trip — values bind, binary as bytes, JSON as text; a prefix unique key is partial (no identity)', { skip: available ? false : skip('MySQL not reachable') }, async () => {
  await withProbeDatabase(async () => {
    const setup = await mysql.createConnection({ host: parsed.hostname, port: Number(parsed.port || 3306), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password), ssl: { rejectUnauthorized: false } })
    try {
      await setup.query(`CREATE TABLE ${DB}.items (
        id INT NOT NULL AUTO_INCREMENT,
        code VARCHAR(40) NOT NULL,
        blob_col VARBINARY(64) NULL,
        doc JSON NULL,
        amount DECIMAL(10,2) NULL,
        PRIMARY KEY (id),
        UNIQUE KEY ux_code_prefix (code(5))
      ) ENGINE=InnoDB`)
      await setup.query(`INSERT INTO ${DB}.items (code, blob_col, doc, amount) VALUES ('abcdef', X'0AFF', '{"k": 1}', 12.50)`)
    } finally {
      await setup.end()
    }
    const connection = await adapter.connect(resolved())
    try {
      const facts = await connection.metadata!.describeTable!({ database: DB, table: 'items' })
      const prefix = facts.indexes.find((index) => index.name === 'ux_code_prefix')
      assert.equal(prefix?.kind, 'unique')
      assert.equal(prefix?.partial, true, 'SUB_PART marks a prefix key part')
      assert.equal(deriveRowIdentity({ ...facts, indexes: facts.indexes.filter((index) => index.kind !== 'primary') }), 'none', 'a prefix unique key alone locates no row')

      const read = await connection.execute(`SELECT * FROM \`${DB}\`.\`items\``, { maxRows: 10, signal })
      assert.equal(read.kind, 'rows')
      if (read.kind !== 'rows') return
      const [row] = [...read.rows as ResultRow[]]
      assert.deepEqual(row, [1, 'abcdef', 'hex:0aff', '{"k":1}', '12.50'], 'binary as tagged hex, JSON as text, DECIMAL exact')
      const original = rowsAsObjects(read.columns, [row!])[0]!
      const preview = buildTableEditPreview({ connectionId: 'it', engine: 'mysql' }, editMetadataOf({ ...facts, rowIdentity: 'primary-key' }), [
        { kind: 'update', original, changes: { amount: '13.50' } },
        { kind: 'insert', values: { code: "zz'; DROP TABLE items; --", amount: '1.00', doc: '{"k": 2}' } },
      ])
      await connection.tx!.begin()
      for (const statement of preview.statements) {
        const outcome = await connection.execute(statement.sql, { maxRows: 1, signal, params: statement.params.map(editParam) })
        assert.equal(outcome.kind, 'status')
        if (outcome.kind === 'status') assert.equal(outcome.affectedRows, 1, statement.sql)
      }
      await connection.tx!.commit()
      assert.equal(connection.tx!.inTransaction(), false)

      const after = await connection.execute(`SELECT id, code, amount FROM \`${DB}\`.\`items\` ORDER BY id`, { maxRows: 10, signal })
      assert.equal(after.kind, 'rows')
      if (after.kind === 'rows') assert.deepEqual([...after.rows as ResultRow[]], [[1, 'abcdef', '13.50'], [2, "zz'; DROP TABLE items; --", '1.00']], 'the hostile-looking value is data')

      // The optimistic WHERE over the old row no longer matches after the update: 0 rows, nothing written.
      await connection.tx!.begin()
      const stale = await connection.execute(preview.statements[0]!.sql, { maxRows: 1, signal, params: preview.statements[0]!.params.map(editParam) })
      assert.equal(stale.kind === 'status' ? stale.affectedRows : -1, 0)
      await connection.tx!.rollback()
    } finally {
      await connection.close()
    }
  })
})

test('mysql: index rows fold one IndexObject per name, with functional parts and kinds (no server needed)', () => {
  const rows = [
    { idxName: 'PRIMARY', nonUnique: 0, seq: 1, colName: 'id', idxType: 'BTREE', idxComment: '', expression: null },
    { idxName: 'PRIMARY', nonUnique: 0, seq: 2, colName: 'line', idxType: 'BTREE', idxComment: '', expression: null },
    { idxName: 'ux_fn', nonUnique: 0, seq: 1, colName: null, idxType: 'BTREE', idxComment: '', expression: "coalesce(`email`,_utf8mb4'')" },
    { idxName: 'ft', nonUnique: 1, seq: 1, colName: 'body', idxType: 'FULLTEXT', idxComment: '', expression: null },
    { idxName: 'sp', nonUnique: 1, seq: 1, colName: 'geom', idxType: 'SPATIAL', idxComment: '', expression: null },
    { idxName: 'ix', nonUnique: 1, seq: 1, colName: 'a', idxType: 'BTREE', idxComment: 'plain', expression: null },
    // Without EXPRESSION (pre-8.0.13 shape) a functional part is simply absent.
    { idxName: 'old', nonUnique: 0, seq: 1, colName: null, idxType: 'BTREE', idxComment: '' },
  ]
  const folded = foldIndexRows(rows as never)
  assert.deepEqual(folded.map((index) => [index.name, index.kind, index.columns]), [
    ['PRIMARY', 'primary', ['id', 'line']],
    ['ux_fn', 'unique', ["coalesce(`email`,_utf8mb4'')"]],
    ['ft', 'fulltext', ['body']],
    ['sp', 'spatial', ['geom']],
    ['ix', 'nonUnique', ['a']],
    ['old', 'unique', []],
  ])
  assert.equal(folded[4]?.comment, 'plain')
  assert.ok(folded.every((index) => Object.isFrozen(index) && Object.isFrozen(index.columns)))
})

test('mysql: driver error mapping and cell normalisation (no server needed)', () => {
  assert.equal(mapDriverError(Object.assign(new Error('x'), { code: 'ER_DUP_ENTRY', sqlState: '23000' })).code, 'database/driver')
  assert.equal(mapDriverError(Object.assign(new Error('x'), { code: 'ER_QUERY_INTERRUPTED' })).code, 'database/cancelled')
  assert.equal(mapDriverError(Object.assign(new Error('x'), { code: 'ER_ACCESS_DENIED_ERROR' })).code, 'database/auth-failed')
  // auth_socket accounts refuse any password with 1698 (the WSL MySQL on 3306 answered exactly this in M0 UI round 2).
  assert.equal(mapDriverError(Object.assign(new Error('x'), { code: 'ER_ACCESS_DENIED_NO_PASSWORD_ERROR', errno: 1698 })).code, 'database/auth-failed')
  assert.equal(mapDriverError(Object.assign(new Error('x'), { code: 'HANDSHAKE_NO_SSL_SUPPORT' })).code, 'database/tls')
  assert.equal(toCell(Buffer.from([0, 255])), 'hex:00ff')
  assert.equal(toCell(null), null)
  assert.equal(toCell(undefined), null)
  assert.equal(toCell(1.5), 1.5)
})
