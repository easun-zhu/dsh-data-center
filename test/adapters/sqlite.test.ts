/**
 * SQLite adapter against the built-in node:sqlite through its runner process — always runs (no server).
 * Facts pinned here come from S5 and the M3 probe: a process per connection, integers as strings, binary as
 * tagged hex, REAL as number; cancel kills the runner and the file DB survives it, an in-memory one does
 * not; PRAGMA metadata with a synthesized PRIMARY for a rowid table; EXPLAIN QUERY PLAN text; the
 * read-only refusal; a missing file refused; the tx truth from the runner.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { DomainError } from '../../src/shared/index.ts'
import { deriveRowIdentity, requireProduct } from '../../src/host/domain/index.ts'
import type { ExecuteOutcome, ResolvedConnection } from '../../src/host/ports/index.ts'
import { SqliteAdapter, mapDriverError } from '../../src/host/adapters/sqlite/index.ts'

const PRODUCT = requireProduct('sqlite', 'native')
const signal = new AbortController().signal

function tempDatabase(): { readonly dir: string; readonly path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'dc-sqlite-'))
  return { dir, path: join(dir, 'probe.sqlite') }
}

/** An empty file is what a user would create first; the runner refuses paths that do not exist at all. */
function createEmpty(path: string): void {
  new DatabaseSync(path).close()
}

function resolved(path: string, extra: Partial<ResolvedConnection> = {}): ResolvedConnection {
  return { id: 'it', engine: 'sqlite', flavor: 'native', product: PRODUCT, host: '', port: 0, user: '', path, tls: 'disabled', readOnly: false, ...extra }
}

async function settle(work: Promise<ExecuteOutcome>): Promise<ExecuteOutcome> {
  return work
}

/** The rows of a rows outcome as a plain array (the port types them as a possibly-async iterable). */
function rowsOf(outcome: ExecuteOutcome): unknown[][] {
  return [...(outcome as { rows: Iterable<unknown[]> }).rows]
}

const adapter = new SqliteAdapter()

test('sqlite: serverInfo and capabilities — version floor, standard escapes, estimated plans only, no sessions', async () => {
  const { dir, path } = tempDatabase()
  createEmpty(path)
  const connection = await adapter.connect(resolved(path))
  try {
    const info = await connection.serverInfo()
    assert.equal(info.product, 'SQLite')
    assert.equal(info.stringEscapes, 'standard')
    assert.equal(info.supported, true)
    assert.equal(Number(info.version.split('.')[0]) >= 3 && Number(info.version.split('.')[1]) >= 45, true, `sqlite_version()=${info.version}`)
    const caps = await connection.effectiveCapabilities()
    assert.equal(caps.explainAnalyze, false)
    assert.equal(caps.planner, 'estimated')
    assert.equal(caps.sessions, false)
    assert.equal(caps.readOnly, false)
  } finally {
    await connection.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sqlite: values arrive exact — integers as strings (also beyond 2^53), binary as tagged hex, REAL as number; status outcomes carry changes', { timeout: 30_000 }, async () => {
  const { dir, path } = tempDatabase()
  createEmpty(path)
  const connection = await adapter.connect(resolved(path))
  try {
    const created = await connection.execute('CREATE TABLE t (id INTEGER PRIMARY KEY, big BIGINT, name TEXT, blob BLOB, price REAL, flag BOOLEAN)', { maxRows: 10, signal })
    assert.equal(created.kind, 'status')
    assert.equal(created.kind === 'status' && created.affectedRows, 0)
    const inserted = await connection.execute('INSERT INTO t (big, name, blob, price, flag) VALUES (?, ?, ?, ?, ?)', {
      maxRows: 10, signal, params: ['9007199254740993', 'x', Buffer.from([0, 255]), 1.5, 1],
    })
    assert.equal(inserted.kind, 'status')
    assert.equal(inserted.kind === 'status' && inserted.affectedRows, 1)
    assert.equal(inserted.kind === 'status' && inserted.insertId, '1')
    const outcome = await settle(connection.execute('SELECT id, big, name, blob, price, flag FROM t', { maxRows: 10, signal }))
    assert.equal(outcome.kind, 'rows')
    if (outcome.kind !== 'rows') return
    assert.deepEqual(outcome.columns.map((column) => `${column.name}:${column.type}`), ['id:INTEGER', 'big:BIGINT', 'name:TEXT', 'blob:BLOB', 'price:REAL', 'flag:BOOLEAN'])
    assert.deepEqual(rowsOf(outcome)[0], ['1', '9007199254740993', 'x', 'hex:00ff', 1.5, '1'])
    // An expression column carries no declared type; NULL stays null.
    const expr = await settle(connection.execute('SELECT 1 + 1 AS n, NULL AS empty_value, LENGTH(?) AS len', { maxRows: 10, signal, params: ['abc'] }))
    assert.equal(expr.kind, 'rows')
    if (expr.kind === 'rows') assert.deepEqual(rowsOf(expr)[0], ['2', null, '3'])
  } finally {
    await connection.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sqlite: a capped read steps the statement lazily and stops one row past the cap — truncatedByDriver says "more", a read that fits is not marked, the next statement is unaffected', async () => {
  const { dir, path } = tempDatabase()
  createEmpty(path)
  const connection = await adapter.connect(resolved(path))
  try {
    await connection.execute('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)', { maxRows: 1, signal })
    await connection.execute("INSERT INTO t (v) VALUES ('a'), ('b'), ('c'), ('d'), ('e')", { maxRows: 1, signal })
    // `transactionEffect: 'none'` is the classifier's verdict for a plain read — what the runner passes; it is what routes the read through a kept cursor.
    const capped = await settle(connection.execute('SELECT id, v FROM t ORDER BY id', { maxRows: 2, signal, transactionEffect: 'none' }))
    assert.equal(capped.kind, 'rows')
    if (capped.kind !== 'rows') return
    assert.deepEqual(rowsOf(capped), [['1', 'a'], ['2', 'b']])
    assert.equal(capped.truncatedByDriver, true, 'five rows exist, two were asked for')
    // 续取 (M4 round 14): the statement stays mid-iteration in the runner; batches come from the same iterator,
    // the row past the count is kept for the next batch, and the end closes the cursor by itself.
    assert.ok(capped.cursor !== undefined, 'a cut read keeps its cursor')
    assert.equal(capped.cursor.kind, 'cursor')
    const batch = await capped.cursor.fetch(2)
    assert.deepEqual([...batch.rows], [['3', 'c'], ['4', 'd']])
    assert.equal(batch.hasMore, true)
    const rest = await capped.cursor.fetch(2)
    assert.deepEqual([...rest.rows], [['5', 'e']])
    assert.equal(rest.hasMore, false)
    await capped.cursor.close()
    const fits = await settle(connection.execute('SELECT id, v FROM t ORDER BY id', { maxRows: 5, signal, transactionEffect: 'none' }))
    assert.equal(fits.kind === 'rows' && rowsOf(fits).length, 5)
    assert.equal(fits.kind === 'rows' && fits.truncatedByDriver, false, 'the cap is inclusive')
    assert.equal(fits.kind === 'rows' && fits.cursor, undefined, 'a read that fits has nothing to continue')
    // The statement left mid-iteration was reset: the connection answers the next statement as before.
    const again = await settle(connection.execute('SELECT COUNT(*) AS n FROM t', { maxRows: 1, signal }))
    assert.deepEqual(rowsOf(again), [['5']])
    // Another statement on the same connection resets a kept cursor (SQLite locks a table with an open read against a write on the same connection).
    const kept = await settle(connection.execute('SELECT id FROM t ORDER BY id', { maxRows: 1, signal, transactionEffect: 'none' }))
    if (kept.kind !== 'rows' || kept.cursor === undefined) throw new Error('expected a kept cursor')
    await settle(connection.execute('SELECT 1 AS x', { maxRows: 1, signal }))
    await assert.rejects(kept.cursor.fetch(1), (error: DomainError) => error.code === 'database/result-source-closed')
  } finally {
    await connection.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sqlite: aborting the signal kills the runner promptly; a file database survives, an in-memory one is lost', { timeout: 30_000 }, async () => {
  const { dir, path } = tempDatabase()
  createEmpty(path)
  const connection = await adapter.connect(resolved(path))
  try {
    await connection.execute('CREATE TABLE keep (id INTEGER PRIMARY KEY, v TEXT)', { maxRows: 1, signal })
    await connection.execute("INSERT INTO keep (v) VALUES ('survives')", { maxRows: 1, signal })
    const controller = new AbortController()
    const started = Date.now()
    const running = connection.execute('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 500000000) SELECT count(*) AS n FROM c', { maxRows: 1, signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 300))
    controller.abort()
    await assert.rejects(running, (error: unknown) => error instanceof DomainError && error.code === 'database/cancelled' && error.details.memory === undefined)
    assert.ok(Date.now() - started < 5000, 'the kill is immediate')
    const again = await settle(connection.execute('SELECT v FROM keep', { maxRows: 1, signal }))
    assert.equal(again.kind, 'rows')
    if (again.kind === 'rows') assert.equal(rowsOf(again)[0]![0], 'survives', 'a fresh runner reopened the same file')
  } finally {
    await connection.close()
    rmSync(dir, { recursive: true, force: true })
  }
  const memory = await adapter.connect(resolved(':memory:'))
  try {
    await memory.execute('CREATE TABLE ephemeral (id INTEGER PRIMARY KEY)', { maxRows: 1, signal })
    const controller = new AbortController()
    const running = memory.execute('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 500000000) SELECT count(*) AS n FROM c', { maxRows: 1, signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 300))
    controller.abort()
    await assert.rejects(running, (error: unknown) => error instanceof DomainError && error.code === 'database/cancelled' && error.details.lostInMemoryDatabase === true)
    await assert.rejects(settle(memory.execute('SELECT * FROM ephemeral', { maxRows: 1, signal })), (error: unknown) => (error as DomainError).code === 'database/driver', 'the replacement opened an empty in-memory database')
  } finally {
    await memory.close()
  }
})

test('sqlite: a read-only connection refuses writes at the server; a missing file is refused before anything is created', async () => {
  const { dir, path } = tempDatabase()
  createEmpty(path)
  const readOnly = await adapter.connect(resolved(path, { readOnly: true }))
  try {
    await assert.rejects(settle(readOnly.execute('CREATE TABLE t (id INTEGER)', { maxRows: 1, signal })), (error: unknown) => (error as DomainError).code === 'database/permission-denied')
    assert.equal((await readOnly.effectiveCapabilities()).readOnly, true)
  } finally {
    await readOnly.close()
  }
  const missing = join(dir, 'nope.sqlite')
  await assert.rejects(adapter.connect(resolved(missing)), (error: unknown) => error instanceof DomainError && error.code === 'database/connection-refused' && error.details.path === missing)
  assert.equal(existsSync(missing), false, 'nothing was created')
  rmSync(dir, { recursive: true, force: true })
})

test('sqlite: metadata lists the main database, tables, columns / indexes / foreign keys from PRAGMA, DDL from sqlite_master; a hidden table is object-not-found', async () => {
  const { dir, path } = tempDatabase()
  const setup = new DatabaseSync(path)
  setup.exec(`
    CREATE TABLE customers (id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, email TEXT, note TEXT DEFAULT 'none');
    CREATE TABLE orders (id INTEGER NOT NULL, line INTEGER NOT NULL, customer_id INTEGER NOT NULL REFERENCES customers (id), amount REAL,
      PRIMARY KEY (id, line));
    CREATE INDEX idx_orders_customer ON orders (customer_id);
    CREATE UNIQUE INDEX ux_orders_amount ON orders (amount) WHERE amount > 0;
    CREATE VIEW v_orders AS SELECT id FROM orders;
  `)
  setup.close()
  const connection = await adapter.connect(resolved(path))
  try {
    assert.deepEqual(await connection.metadata!.listDatabases(), [{ name: 'main', defaultCharacterSet: 'UTF-8' }])
    assert.deepEqual(await connection.metadata!.listTables('other'), [])
    const tables = await connection.metadata!.listTables('main')
    assert.deepEqual(tables.map((table) => `${table.kind}:${table.name}`), ['table:customers', 'table:orders', 'view:v_orders'])
    assert.equal(tables[0]!.engine, 'sqlite')
    const customers = await connection.metadata!.describeTable!({ database: 'main', table: 'customers' })
    // A rowid table's INTEGER PRIMARY KEY is the rowid: listed as PRIMARY although no index names it.
    assert.deepEqual(customers.indexes.map((index) => `${index.kind}:${index.name}:${index.columns.join(',')}`), ['primary:PRIMARY:id', 'unique:sqlite_autoindex_customers_1:code'])
    assert.deepEqual(customers.foreignKeys, [])
    assert.equal(customers.columns[0]!.nullable, false, 'the INTEGER PRIMARY KEY is not null by construction')
    assert.equal(customers.columns[2]!.nullable, true)
    assert.equal(customers.columns[3]!.defaultValue, "'none'")
    assert.equal(deriveRowIdentity(customers), 'primary-key')
    const orders = await connection.metadata!.describeTable!({ database: 'main', table: 'orders' })
    assert.deepEqual(orders.indexes.filter((index) => index.partial).map((index) => index.name), ['ux_orders_amount'], 'a partial index is flagged, no row identity')
    assert.deepEqual(orders.indexes.filter((index) => index.kind === 'primary').map((index) => index.columns), [['id', 'line']], 'a composite primary key is a real index (origin pk)')
    assert.deepEqual(orders.foreignKeys, [{ name: 'fk_0', columns: ['customer_id'], referencesDatabase: 'main', referencesTable: 'customers', referencedColumns: ['id'] }])
    assert.equal(deriveRowIdentity(orders), 'primary-key')
    const ddl = await connection.metadata!.getDdl!({ database: 'main', table: 'customers' })
    assert.match(ddl, /^CREATE TABLE customers \(/)
    assert.ok(ddl.endsWith(';'))
    assert.match(await connection.metadata!.getDdl!({ database: 'main', table: 'v_orders' }), /^CREATE VIEW v_orders AS SELECT id FROM orders;$/)
    await assert.rejects(connection.metadata!.describeTable!({ database: 'main', table: 'nope' }), (error: unknown) => (error as DomainError).code === 'database/object-not-found')
  } finally {
    await connection.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sqlite: searchObjects finds tables and views of the main database by substring, sorted by name; _ and % are literal; internal tables stay out', async () => {
  const { dir, path } = tempDatabase()
  const tag = Math.random().toString(36).slice(2, 8)
  const setup = new DatabaseSync(path)
  setup.exec(`
    CREATE TABLE dc_m4_${tag}_a_b (id INTEGER PRIMARY KEY, v TEXT);
    CREATE TABLE dc_m4_${tag}_axb (id INTEGER);
    CREATE VIEW dc_m4_${tag}_v AS SELECT 1 AS n;
    INSERT INTO dc_m4_${tag}_a_b (v) VALUES ('%');
  `)
  setup.close()
  const connection = await adapter.connect(resolved(path))
  try {
    const search = connection.metadata!.searchObjects!
    const ours = async (text: string, limit = 200) => (await search(text, { limit })).filter((hit) => hit.name.includes(tag))
    assert.deepEqual((await ours(`${tag}_`)).map((hit) => `${hit.database}:${hit.kind}:${hit.name}`), [
      'main:table:dc_m4_' + tag + '_a_b', 'main:table:dc_m4_' + tag + '_axb', 'main:view:dc_m4_' + tag + '_v',
    ], 'the database is `main`, as listDatabases reports it; name order')
    assert.ok((await ours(`${tag}_`)).every((hit) => Object.isFrozen(hit) && hit.schema === undefined))
    assert.deepEqual((await ours(`${tag}_a_b`)).map((hit) => hit.name), [`dc_m4_${tag}_a_b`], 'the underscore is literal: axb does not match a_b')
    assert.deepEqual(await ours(`${tag}_%`), [], 'the percent sign is literal (the value with one is data, not a name)')
    assert.equal((await ours(`${tag}_`, 2)).length, 2, 'capped by the limit')
    assert.deepEqual(await ours('dc_m4_no_such_object_anywhere'), [], 'no hit is an empty list')
    assert.deepEqual(await search('sqlite_', { limit: 200 }), [], 'the internal sqlite_* tables are never hits')
  } finally {
    await connection.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sqlite: the planner is EXPLAIN QUERY PLAN text; ANALYZE is version-unsupported', async () => {
  const { dir, path } = tempDatabase()
  const setup = new DatabaseSync(path)
  setup.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
  setup.close()
  const connection = await adapter.connect(resolved(path))
  try {
    const plan = await connection.planner!.explain('SELECT * FROM t WHERE id = 1', { analyze: false, signal })
    assert.equal(plan.format, 'text')
    assert.match(plan.plan, /SEARCH t USING INTEGER PRIMARY KEY/)
    await assert.rejects(connection.planner!.explain('SELECT 1', { analyze: true, signal }), (error: unknown) => (error as DomainError).code === 'database/version-unsupported')
  } finally {
    await connection.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sqlite: the tx facet reads BEGIN / COMMIT back from the runner; a read-only session and a lock-free engine', async () => {
  const { dir, path } = tempDatabase()
  createEmpty(path)
  const connection = await adapter.connect(resolved(path))
  const tx = connection.tx!
  try {
    assert.equal(tx.inTransaction(), false)
    await tx.begin()
    assert.equal(tx.inTransaction(), true)
    await connection.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)", { maxRows: 1, signal })
    await tx.commit()
    assert.equal(tx.inTransaction(), false)
    await tx.begin()
    await connection.execute("INSERT INTO t (v) VALUES ('rolled back')", { maxRows: 1, signal })
    await tx.rollback()
    await tx.refresh()
    assert.equal(tx.inTransaction(), false)
    const after = await settle(connection.execute('SELECT COUNT(*) AS n FROM t', { maxRows: 1, signal }))
    assert.equal(after.kind === 'rows' && rowsOf(after)[0]![0], '0')
  } finally {
    await connection.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sqlite: driver error mapping by SQLite result code (no server needed)', () => {
  const at = { path: 'p.sqlite' }
  assert.equal(mapDriverError({ errcode: 14, message: 'unable to open' }, at).code, 'database/connection-refused')
  assert.equal(mapDriverError({ errcode: 14 | (3 << 8), message: 'x' }, at).code, 'database/connection-refused', 'extended codes keep the primary in the low byte')
  assert.equal(mapDriverError({ errcode: 8, message: 'readonly' }, at).code, 'database/permission-denied')
  assert.equal(mapDriverError({ errcode: 5, message: 'locked' }, at).code, 'database/timeout')
  assert.equal(mapDriverError({ errcode: 12, message: 'not found' }, at).code, 'database/object-not-found')
  assert.equal(mapDriverError({ errcode: 1, message: 'no such table: t' }, at).code, 'database/driver')
  assert.equal(mapDriverError(new DomainError('database/x', 'kept', {}), at).code, 'database/x')
  assert.equal(mapDriverError(new Error('boom'), at).code, 'database/driver')
})
