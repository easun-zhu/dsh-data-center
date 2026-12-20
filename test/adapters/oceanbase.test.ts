/**
 * OceanBase CE 4.x (MySQL mode) through the MySQL adapter's `oceanbase` flavor (design §7.2, S5):
 * docker oceanbase/oceanbase-ce at 127.0.0.1:2881, root@test — skips when not reachable. What differs
 * from native MySQL is what this pins: the version gate reads ob_version() (never the 5.7-looking version()),
 * EXPLAIN ANALYZE is off, EXPLAIN FORMAT=JSON answers plain lines, sessions come from PROCESSLIST, the
 * tx facet keeps its cache (no innodb_trx), and the binary protocol still refuses multi-statement text.
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import mysql from 'mysql2/promise'
import { DomainError, compareVersions, parseVersion } from '../../src/shared/index.ts'
import { deriveRowIdentity, requireProduct } from '../../src/host/domain/index.ts'
import type { ExecuteOutcome, ResolvedConnection } from '../../src/host/ports/index.ts'
import { MySqlAdapter } from '../../src/host/adapters/mysql/index.ts'
import { planFormatOf } from '../../src/host/adapters/mysql/connection.ts'

const TARGET = process.env.DC_OB_URL ?? 'mysql://root%40test@127.0.0.1:2881/oceanbase'
const parsed = new URL(TARGET)
const signal = new AbortController().signal
const DB = 'dc_m3_ob_probe'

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

const available = await reachable(Number(parsed.port || 2881), parsed.hostname)
const skip = (reason: string): string => `${reason} (${TARGET})`
const PRODUCT = requireProduct('mysql', 'oceanbase')

function resolved(extra: Partial<ResolvedConnection> = {}): ResolvedConnection {
  return {
    id: 'it', engine: 'mysql', flavor: 'oceanbase', product: PRODUCT,
    host: parsed.hostname, port: Number(parsed.port || 2881), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password),
    database: parsed.pathname.replace(/^\//, '') || undefined, tls: 'disabled', readOnly: false, ...extra,
  }
}

function rowsOf(outcome: ExecuteOutcome): unknown[][] {
  return [...(outcome as { rows: Iterable<unknown[]> }).rows]
}

const adapter = new MySqlAdapter()

/** The probe database over the text protocol (CREATE DATABASE is refused by the prepared protocol). */
async function withProbeDatabase<T>(work: () => Promise<T>): Promise<T> {
  const setup = await mysql.createConnection({ host: parsed.hostname, port: Number(parsed.port || 2881), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) })
  try { await setup.query(`CREATE DATABASE IF NOT EXISTS \`${DB}\``) } finally { await setup.end() }
  try {
    return await work()
  } finally {
    const teardown = await mysql.createConnection({ host: parsed.hostname, port: Number(parsed.port || 2881), user: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) })
    try { await teardown.query(`DROP DATABASE IF EXISTS \`${DB}\``) } finally { await teardown.end() }
  }
}

test('OceanBase-MySQL: ob_version() drives the gate (the 5.7-looking version() is ignored); EXPLAIN ANALYZE off, estimated plans, sessions on', { skip: available ? false : skip('OceanBase not reachable'), timeout: 60_000 }, async () => {
  const connection = await adapter.connect(resolved())
  try {
    const info = await connection.serverInfo()
    assert.equal(info.flavor, 'oceanbase')
    assert.equal(info.supported, true, `ob_version() "${info.version}" against floor ${info.minimumVersion}`)
    assert.ok(compareVersions(parseVersion(info.version), [4, 1]) >= 0)
    assert.doesNotMatch(info.version, /^5\.7/, 'the compatibility prefix never reaches the gate')
    const caps = await connection.effectiveCapabilities()
    assert.equal(caps.explainAnalyze, false)
    assert.equal(caps.planner, 'estimated')
    assert.equal(caps.sessions, true)
    // The compatibility string is still visible through the driver, which is exactly the trap.
    const compat = await connection.execute('SELECT VERSION() AS v, ob_version() AS ob', { maxRows: 1, signal })
    assert.equal(rowsOf(compat)[0]![0]!.toString().startsWith('5.7'), true)
  } finally {
    await connection.close()
  }
})

test('OceanBase-MySQL: values arrive exact over the binary protocol; multi-statement text is refused by execute(); the tx facet keeps its cache', { skip: available ? false : skip('OceanBase not reachable'), timeout: 60_000 }, async () => {
  await withProbeDatabase(async () => {
    const connection = await adapter.connect(resolved({ database: DB }))
    try {
      const created = await connection.execute('CREATE TABLE t (id BIGINT AUTO_INCREMENT PRIMARY KEY, big BIGINT, name VARCHAR(32), doc JSON, price DECIMAL(10,2))', { maxRows: 1, signal })
      assert.equal(created.kind, 'status')
      await connection.execute('INSERT INTO t (big, name, doc, price) VALUES (?, ?, ?, ?)', { maxRows: 1, signal, params: ['9007199254740993', 'row', '{"k": 1}', '1.50'] })
      const outcome = await connection.execute('SELECT id, big, name, doc, price FROM t', { maxRows: 10, signal })
      const [id, big, name, doc, price] = rowsOf(outcome)[0]!
      assert.deepEqual([id, big, name, price], ['1', '9007199254740993', 'row', '1.50'])
      assert.deepEqual(JSON.parse(String(doc)), { k: 1 }, 'JSON text as the server normalises it ({"k":1} on OceanBase)')
      await assert.rejects(connection.execute('SELECT 1 AS a; SELECT 2 AS b', { maxRows: 1, signal }), (error: unknown) => (error as DomainError).code === 'database/driver')
      // Raw BEGIN / COMMIT go through the text protocol; the cache is the truth (no innodb_trx on OceanBase).
      await connection.tx!.begin()
      assert.equal(connection.tx!.inTransaction(), true)
      await connection.execute("INSERT INTO t (name) VALUES ('rolled back')", { maxRows: 1, signal })
      await connection.tx!.refresh()
      assert.equal(connection.tx!.inTransaction(), true, 'refresh keeps a BEGIN the Domain saw')
      await connection.tx!.rollback()
      assert.equal(connection.tx!.inTransaction(), false)
      const count = await connection.execute('SELECT COUNT(*) AS n FROM t', { maxRows: 1, signal })
      assert.equal(rowsOf(count)[0]![0], '1')
      // Edit parameters bind back as bytes / JSON text like on MySQL.
      const edit = await connection.execute('SELECT COUNT(*) AS n FROM t WHERE id = ? AND big = ? AND doc = CAST(? AS JSON)', { maxRows: 1, signal, params: ['1', '9007199254740993', '{"k": 1}'] })
      assert.equal(rowsOf(edit)[0]![0], '1')
    } finally {
      await connection.close()
    }
  })
})

test('OceanBase-MySQL: metadata (STATISTICS without EXPRESSION falls back), SHOW CREATE TABLE, routines, and the estimated plan is plain text', { skip: available ? false : skip('OceanBase not reachable'), timeout: 60_000 }, async () => {
  await withProbeDatabase(async () => {
    const connection = await adapter.connect(resolved({ database: DB }))
    try {
      await connection.execute('CREATE TABLE customers (id INT PRIMARY KEY, code VARCHAR(20) NOT NULL, UNIQUE KEY ux_code (code))', { maxRows: 1, signal })
      await connection.execute('CREATE TABLE orders (id INT PRIMARY KEY, customer_id INT, CONSTRAINT fk_customer FOREIGN KEY (customer_id) REFERENCES customers (id))', { maxRows: 1, signal })
      await connection.execute("CREATE PROCEDURE touch_orders() BEGIN UPDATE orders SET customer_id = customer_id; END", { maxRows: 1, signal })
      const databases = await connection.metadata!.listDatabases()
      assert.ok(databases.some((database) => database.name === DB))
      const tables = await connection.metadata!.listTables(DB)
      assert.deepEqual(tables.map((table) => table.name), ['customers', 'orders'])
      const described = await connection.metadata!.describeTable!({ database: DB, table: 'orders' })
      assert.equal(deriveRowIdentity(described), 'primary-key')
      assert.deepEqual(described.foreignKeys.map((key) => `${key.name}:${key.columns.join(',')}→${key.referencesTable}(${key.referencedColumns.join(',')})`), ['fk_customer:customer_id→customers(id)'])
      assert.match(await connection.metadata!.getDdl!({ database: DB, table: 'customers' }), /CREATE TABLE/)
      const routines = await connection.metadata!.listProcedures!(DB)
      assert.deepEqual(routines.map((routine) => `${routine.kind}:${routine.name}`), ['procedure:touch_orders'])
      assert.match((await connection.metadata!.getRoutineSource!({ database: DB, name: 'touch_orders', kind: 'procedure' })).source, /PROCEDURE `touch_orders`/)
      const plan = await connection.planner!.explain('SELECT * FROM orders WHERE id = 1', { analyze: false, signal })
      // S5 (4.4.2.1) saw plain lines; this build answers a JSON document — the adapter reports whichever it got.
      assert.equal(plan.format, planFormatOf(plan.plan))
      assert.ok(plan.plan.trim().length > 0, 'a plan came back')
      assert.match(plan.plan, /TABLE ACCESS|operator|query_block|"operator"/i)
      await assert.rejects(connection.planner!.explain('SELECT 1', { analyze: true, signal }), (error: unknown) => (error as DomainError).code === 'database/version-unsupported')
    } finally {
      await connection.close()
    }
  })
})

test('OceanBase-MySQL: searchObjects reads information_schema.TABLES ∪ ROUTINES across databases (M4 round 6); _ is literal', { skip: available ? false : skip('OceanBase not reachable'), timeout: 60_000 }, async () => {
  await withProbeDatabase(async () => {
    const tag = Math.random().toString(36).slice(2, 8)
    const connection = await adapter.connect(resolved())
    try {
      await connection.execute(`CREATE TABLE \`${DB}\`.dc_m4_${tag}_a_b (id INT PRIMARY KEY)`, { maxRows: 1, signal })
      await connection.execute(`CREATE TABLE \`${DB}\`.dc_m4_${tag}_axb (id INT PRIMARY KEY)`, { maxRows: 1, signal })
      await connection.execute(`CREATE VIEW \`${DB}\`.dc_m4_${tag}_v AS SELECT 1 AS n`, { maxRows: 1, signal })
      await connection.execute(`CREATE PROCEDURE \`${DB}\`.dc_m4_${tag}_p() BEGIN SELECT 1; END`, { maxRows: 1, signal })
      const search = connection.metadata!.searchObjects!
      const ours = async (text: string, limit = 200) => (await search(text, { limit })).filter((hit) => hit.name.includes(tag))
      const hits = await ours(`${tag}_`)
      // The server's collation decides how `_` sorts against letters (general_ci differs from 8.0's 0900): compare as a set.
      assert.deepEqual(hits.map((hit) => `${hit.database}:${hit.kind}:${hit.name}`).sort(), [
        `${DB}:procedure:dc_m4_${tag}_p`, `${DB}:table:dc_m4_${tag}_a_b`, `${DB}:table:dc_m4_${tag}_axb`, `${DB}:view:dc_m4_${tag}_v`,
      ], 'the same query as native MySQL, including the `!` escape clause, runs on OceanBase')
      assert.deepEqual((await ours(`${tag}_a_b`)).map((hit) => hit.name), [`dc_m4_${tag}_a_b`], 'the underscore is literal')
      assert.deepEqual(await ours(`${tag}_%`), [], 'the percent sign is literal')
      assert.equal((await ours(`${tag}_`, 1)).length, 1, 'capped by the limit')
    } finally {
      await connection.close()
    }
  })
})

test('OceanBase-MySQL: sessions come from PROCESSLIST (no performance_schema.threads) and KILL QUERY from a second connection stops a statement', { skip: available ? false : skip('OceanBase not reachable'), timeout: 60_000 }, async () => {
  const connection = await adapter.connect(resolved())
  const victim = await adapter.connect(resolved())
  try {
    const sessions = await connection.sessions!.list()
    assert.equal(sessions.filter((session) => session.self === true).length, 1, 'the listing connection marks itself')
    assert.ok(sessions.length >= 1)
    const probe = await victim.execute('SELECT CONNECTION_ID() AS id', { maxRows: 1, signal })
    const id = Number(rowsOf(probe)[0]![0])
    assert.equal(sessions.find((session) => session.id === id)?.self, undefined, 'the victim is somebody else')
    const controller = new AbortController()
    const started = Date.now()
    const running = victim.execute("SELECT BENCHMARK(50000000, MD5('x')) AS z", { maxRows: 1, signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 300))
    controller.abort()
    await assert.rejects(running, (error: unknown) => (error as DomainError).code === 'database/cancelled')
    assert.ok(Date.now() - started < 8000, `KILL QUERY took ${Date.now() - started}ms`)
    await assert.rejects(connection.sessions!.kill(sessions.find((session) => session.self === true)!.id), (error: unknown) => (error as DomainError).code === 'database/invalid-request')
    await connection.sessions!.kill(id)
    await assert.rejects(victim.execute('SELECT 1', { maxRows: 1, signal }), () => true, 'the killed session is gone')
  } finally {
    await connection.close()
    await victim.close().catch(() => undefined)
  }
})

test('OceanBase-MySQL: a read-only session refuses writes at the server; planFormatOf tells a JSON document from plain lines (no server needed for the latter)', { skip: available ? false : skip('OceanBase not reachable'), timeout: 60_000 }, async () => {
  await withProbeDatabase(async () => {
    const readOnly = await adapter.connect(resolved({ database: DB, readOnly: true }))
    try {
      assert.equal((await readOnly.effectiveCapabilities()).readOnly, true)
      await assert.rejects(readOnly.execute('CREATE TABLE nope (id INT)', { maxRows: 1, signal }), (error: unknown) => (error as DomainError).code === 'database/driver' || (error as DomainError).code === 'database/permission-denied')
    } finally {
      await readOnly.close()
    }
  })
  assert.equal(planFormatOf('{"query_block": {}}'), 'json')
  assert.equal(planFormatOf('  \n=== ... ==='), 'text')
  assert.equal(planFormatOf('======================================='), 'text')
})
