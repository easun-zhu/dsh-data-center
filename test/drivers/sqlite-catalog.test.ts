/**
 * SQLite catalog: what `objects()` lists (virtual tables but not their shadow tables, triggers,
 * `sqlite_sequence`), what `describe()` reads from the PRAGMA functions and from the DDL text
 * (identity vs. `INTEGER PRIMARY KEY DESC`, nullability, defaults, declared numbers, table-level
 * CHECK constraints, trigger timing / event, foreign-key actions), and `ddl()` for every object.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createSqliteRuntime } from '../../packages/driver-sqlite/src/runtime.ts'
import { isDriverError, type ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import type { ObjectDescription, ObjectInfo } from '@dsh-data-center/driver-sdk/wire'
import type { SqliteSession } from '../../packages/driver-sqlite/src/session.ts'
import { indexKeyTerms, primaryKeyIsDescending, tableCheckConstraints, triggerHeader } from '../../packages/driver-sqlite/src/ddl.ts'

const SIGNAL = new AbortController().signal

const SCHEMA = `
  CREATE TABLE departments (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    dept_id INTEGER REFERENCES departments(id) ON DELETE CASCADE ON UPDATE SET NULL,
    name TEXT COLLATE NOCASE,
    score REAL DEFAULT 0.5,
    active BOOLEAN DEFAULT 1,
    payload BLOB,
    note VARCHAR(50),
    amount DECIMAL(10,2) DEFAULT '0.00',
    doubled INTEGER GENERATED ALWAYS AS (id * 2) STORED,
    CONSTRAINT chk_amount CHECK (amount >= 0),
    CHECK (name IS NULL OR length(name) < 50),
    CHECK(length(note) <> '; -- not a comment, (really)')
  );
  CREATE INDEX idx_users_dept ON users(dept_id);
  CREATE INDEX idx_users_dept_name ON users(dept_id, name);
  CREATE UNIQUE INDEX idx_users_name ON users(name) WHERE name IS NOT NULL;
  CREATE INDEX idx_users_dept_desc ON users(dept_id DESC);
  CREATE INDEX idx_users_expr ON users(lower(email));
  CREATE INDEX idx_users_mixed_expr ON users(dept_id, lower(email), name DESC);
  CREATE VIEW active_users AS SELECT id, email FROM users WHERE active = 1;
  CREATE TABLE no_pk (a TEXT, b INTEGER);
  CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
  CREATE TABLE "rate_100%" (x TEXT);
  CREATE TABLE desc_pk (id INTEGER PRIMARY KEY DESC, v TEXT);
  CREATE TABLE tbl_pk_desc (id INTEGER, v TEXT, PRIMARY KEY(id DESC));
  CREATE TABLE tbl_pk_asc (id INTEGER, v TEXT, PRIMARY KEY(id ASC));
  CREATE TABLE tbl_pk_collate (id INTEGER, v TEXT, PRIMARY KEY(id COLLATE BINARY));
  CREATE TABLE nocase_pk (code TEXT PRIMARY KEY COLLATE NOCASE, v TEXT NOT NULL);
  CREATE TABLE "quoted, name" ("a;b" TEXT CHECK ("a;b" <> ''), c INTEGER, CONSTRAINT "chk, c" CHECK (c IN (1, 2, 3)));
  CREATE VIRTUAL TABLE ft USING fts5(title, body);
  CREATE VIRTUAL TABLE rt USING rtree(id, minX, maxX);
  CREATE TRIGGER trg_users_after AFTER INSERT ON users BEGIN UPDATE departments SET name = name WHERE id = new.dept_id; END;
  CREATE TRIGGER "trg users before" BEFORE UPDATE OF name, email ON users WHEN new.id > 0 BEGIN SELECT 1; END;
  CREATE TRIGGER trg_users_instead INSTEAD OF DELETE ON active_users BEGIN SELECT RAISE(ABORT, 'read only'); END;
  CREATE TRIGGER trg_untimed UPDATE ON no_pk BEGIN SELECT 1; END;
  INSERT INTO departments VALUES (1, 'Engineering');
  INSERT INTO users (email, dept_id, name, payload) VALUES ('a@example.test', 1, 'Ada', X'0102');
`

function tempDatabase(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sqlite-catalog-'))
  const path = join(dir, 'catalog.db')
  const db = new DatabaseSync(path)
  try { db.exec(SCHEMA) } finally { db.close() }
  return { dir, path }
}

async function connect(runtime: ProductRuntime, path: string): Promise<SqliteSession> {
  return await runtime.connect({
    connectionId: 'catalog-connection', revision: 1, driverId: 'sqlite' as never, productId: 'sqlite' as never,
    options: { path }, secrets: {}, namespace: ['main'], access: 'read-write',
    timeouts: { connectMs: 5000, statementMs: 0 }, signal: SIGNAL,
  }) as SqliteSession
}

const column = (description: ObjectDescription, name: string) => {
  const found = description.columns.find((candidate) => candidate.name === name)
  assert.ok(found, `column "${name}"`)
  return found
}

test('objects(): shadow tables of virtual tables stay hidden, triggers and the sequence are listed, kinds filter', async () => {
  const { dir, path } = tempDatabase()
  const runtime = createSqliteRuntime()
  const session = await connect(runtime, path)
  try {
    const namespaces = await session.catalog.namespaces(SIGNAL)
    assert.deepEqual(namespaces, [{ path: ['main'], isDefault: true }])
    const objects = await session.catalog.objects(['main'], {}, SIGNAL)
    const names = objects.map((object) => object.name)
    // The FTS5 and rtree virtual tables are tables of their own; their shadow tables never show.
    assert.deepEqual(names.filter((name) => /^(?:ft_|rt_)/.test(name)), [])
    assert.deepEqual(names.filter((name) => /^sqlite_/.test(name)), ['sqlite_sequence'])
    assert.ok(objects.some((object) => object.name === 'ft' && object.kind === 'table' && object.schema === 'main'))
    assert.ok(objects.some((object) => object.name === 'rt' && object.kind === 'table'))
    assert.ok(objects.some((object) => object.name === 'users' && object.kind === 'table' && object.schema === 'main'))
    assert.ok(objects.some((object) => object.name === 'active_users' && object.kind === 'view'))
    assert.deepEqual(names, [...names].sort(), 'listed in name order')
    // Triggers are objects too, carrying their table; `sqlite_sequence` exists because `users` uses AUTOINCREMENT.
    const triggers = objects.filter((object) => object.kind === 'trigger')
    assert.deepEqual(triggers.map((trigger) => trigger.name), ['trg users before', 'trg_untimed', 'trg_users_after', 'trg_users_instead'])
    assert.deepEqual(triggers.map((trigger) => trigger.details), [
      { table: 'users' }, { table: 'no_pk' }, { table: 'users' }, { table: 'active_users' },
    ])
    assert.deepEqual(objects.filter((object) => object.kind === 'sequence').map((object) => object.name), ['sqlite_sequence'])
    assert.equal(objects.every((object) => object.comment === undefined && object.rowsEstimate === undefined), true)

    // A `kinds` filter admits only the named kinds; an absent filter admits every kind.
    assert.deepEqual((await session.catalog.objects(['main'], { kinds: ['view'] }, SIGNAL)).map((object) => object.name), ['active_users'])
    assert.deepEqual((await session.catalog.objects(['main'], { kinds: ['sequence', 'trigger'] }, SIGNAL)).map((object) => object.kind).sort(),
      ['sequence', 'trigger', 'trigger', 'trigger', 'trigger'])
    assert.deepEqual(await session.catalog.objects(['main'], { kinds: ['materialized-view'] }, SIGNAL), [])

    // Search sees the same listing (triggers, the sequence, no shadow tables) under a bound LIKE.
    const found = await session.catalog.search('trg', ['main'], 10, {}, SIGNAL)
    assert.deepEqual(found.map((object) => object.name), ['trg users before', 'trg_untimed', 'trg_users_after', 'trg_users_instead'])
    assert.ok((await session.catalog.search('seq', ['main'], 10, {}, SIGNAL)).some((object) => object.name === 'sqlite_sequence' && object.kind === 'sequence'))
    assert.ok((await session.catalog.search('user', ['main'], 10, {}, SIGNAL)).some((object) => object.name === 'users'))
    assert.ok((await session.catalog.search('user', ['main'], 10, {}, SIGNAL)).some((object) => object.name === 'active_users'))
    assert.equal((await session.catalog.search('user', ['main'], 10, {}, SIGNAL)).some((object) => object.name === 'departments'), false)
    assert.equal((await session.catalog.search('ft_', ['main'], 10, {}, SIGNAL)).length, 0, 'shadow tables are not searchable')
    const limited = await session.catalog.search('t', undefined, 1, {}, SIGNAL)
    assert.equal(limited.length, 1)
    assert.equal((await session.catalog.search('t', undefined, 0, {}, SIGNAL)).length, 0)
    const literalPercent = await session.catalog.search('100%', ['main'], 10, {}, SIGNAL)
    assert.deepEqual(literalPercent.map((object) => object.name), ['rate_100%'])
    const injection = await session.catalog.search("' OR 1=1 --", ['main'], 10, {}, SIGNAL)
    assert.deepEqual(injection, [])
    assert.deepEqual((await session.catalog.search('user', ['main'], 10, { kinds: ['view'] }, SIGNAL)).map((object) => object.name), ['active_users'])
    // LIMIT applies after the kind filter: a_view sorts before users, but asking only for tables
    // with limit 1 must still return the matching table.
    assert.deepEqual((await session.catalog.search('user', ['main'], 1, { kinds: ['table'] }, SIGNAL)).map((object) => object.name), ['users'])
    assert.deepEqual((await session.catalog.search('user', ['main'], 1, { kinds: ['trigger'] }, SIGNAL)).map((object) => object.kind), ['trigger'])

    // Bound table-valued PRAGMA functions cover attached databases too.
    const attached = join(dir, 'attached.db')
    await session.execute({ sql: 'ATTACH DATABASE ? AS aux', params: [{ kind: 'text', value: attached }], maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: SIGNAL })
    await session.execute({ sql: 'CREATE TABLE aux.extra (id INTEGER PRIMARY KEY)', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: SIGNAL })
    await session.execute({ sql: 'CREATE TRIGGER aux.trg_extra AFTER INSERT ON extra BEGIN SELECT 1; END', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: SIGNAL })
    const allNamespaces = await session.catalog.namespaces(SIGNAL)
    assert.deepEqual(allNamespaces.find((namespace) => namespace.path[0] === 'aux'), { path: ['aux'] })
    assert.deepEqual(allNamespaces.find((namespace) => namespace.isDefault === true), { path: ['main'], isDefault: true })
    const auxObjects = await session.catalog.objects(['aux'], {}, SIGNAL)
    assert.deepEqual(auxObjects.map((object) => [object.name, object.kind]), [['extra', 'table'], ['trg_extra', 'trigger']])
    assert.deepEqual((await session.catalog.objects(['aux'], { kinds: ['sequence'] }, SIGNAL)), [], 'no AUTOINCREMENT table in aux, so no sqlite_sequence')
    assert.deepEqual((await session.catalog.describe({ namespace: ['aux'], name: 'extra' }, SIGNAL)).rowIdentity, { kind: 'primary-key', columns: ['id'] })
  } finally {
    await session.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('describe(): identity, nullability, defaults, declared numbers, CHECK constraints, triggers and foreign-key actions', async () => {
  const { dir, path } = tempDatabase()
  const runtime = createSqliteRuntime()
  const session = await connect(runtime, path)
  try {
    const users = await session.catalog.describe({ namespace: ['main'], name: 'users' }, SIGNAL)
    assert.equal(users.kind, 'table')
    assert.deepEqual(users.ref, { namespace: ['main'], name: 'users', kind: 'table' })
    assert.deepEqual(users.columns.map((candidate) => candidate.name), ['id', 'email', 'dept_id', 'name', 'score', 'active', 'payload', 'note', 'amount', 'doubled'])
    // An INTEGER PRIMARY KEY aliases the rowid: an identity that can never be NULL, with no default.
    assert.deepEqual(column(users, 'id'), {
      name: 'id', ordinal: 1, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: true, generated: false, identity: true,
    })
    // NOT NULL is what `table_xinfo.notnull` says, and nothing else.
    assert.equal(column(users, 'email').nullable, false)
    assert.equal(column(users, 'email').identity, false)
    assert.equal(column(users, 'email').editable, true)
    // A COLLATE NOCASE column is nullable because it is not declared NOT NULL; the collation plays no part.
    assert.equal(column(users, 'name').nativeType, 'TEXT')
    assert.equal(column(users, 'name').nullable, true)
    assert.equal(column(users, 'dept_id').nullable, true)
    // Defaults are the server's own text; declared numbers come from the type name.
    assert.equal(column(users, 'score').defaultValue, '0.5')
    assert.equal(column(users, 'score').logicalType, 'number')
    assert.equal(column(users, 'active').defaultValue, '1')
    assert.equal(column(users, 'active').logicalType, 'bool')
    assert.equal(column(users, 'payload').logicalType, 'bytes')
    assert.equal(column(users, 'note').length, 50)
    assert.equal(column(users, 'note').precision, undefined)
    assert.deepEqual([column(users, 'amount').precision, column(users, 'amount').scale, column(users, 'amount').defaultValue, column(users, 'amount').logicalType], [10, 2, "'0.00'", 'decimal'])
    assert.equal(column(users, 'id').defaultValue, undefined)
    const doubled = column(users, 'doubled')
    assert.equal(doubled.generated, true)
    assert.equal(doubled.editable, false)
    assert.equal(doubled.identity, false)

    // Table-level CHECK constraints as written: named ones keep their name, unnamed ones are numbered.
    assert.deepEqual(users.checkConstraints, [
      { name: 'chk_amount', expression: 'amount >= 0' },
      { name: 'check_2', expression: 'name IS NULL OR length(name) < 50' },
      { name: 'check_3', expression: `length(note) <> '; -- not a comment, (really)'` },
    ])
    // Triggers on the table, timing and event read from the trigger header; a trigger without a
    // timing word is BEFORE (SQLite's default) and `UPDATE OF` names its columns.
    assert.deepEqual(users.triggers, [
      { name: 'trg users before', timing: 'BEFORE', event: 'UPDATE OF name, email' },
      { name: 'trg_users_after', timing: 'AFTER', event: 'INSERT' },
    ])
    assert.deepEqual(users.foreignKeys, [{
      name: 'fk_0', columns: ['dept_id'],
      references: { namespace: ['main'], table: 'departments', columns: ['id'] },
      onDelete: 'CASCADE', onUpdate: 'SET NULL',
    }])

    assert.equal(users.rowIdentity.kind, 'primary-key')
    assert.deepEqual(users.rowIdentity.columns, ['id'])
    const primary = users.indexes.find((index) => index.kind === 'primary')
    assert.ok(primary)
    assert.deepEqual(primary.columns, [{ name: 'id', position: 1 }])
    assert.deepEqual((await import('@dsh-data-center/driver-sdk/runtime')).columnsOf(primary), ['id'])
    const uniqueEmail = users.indexes.find((index) => index.kind === 'unique' && index.name === 'sqlite_autoindex_users_1')
    assert.ok(uniqueEmail, 'the NOT NULL UNIQUE column has its auto-index')
    assert.deepEqual(uniqueEmail.columns, [{ name: 'email', position: 1 }])
    const deptIndex = users.indexes.find((index) => index.name === 'idx_users_dept')
    assert.ok(deptIndex)
    assert.equal(deptIndex.kind, 'nonUnique')
    assert.deepEqual(deptIndex.columns, [{ name: 'dept_id', position: 1 }])
    const composite = users.indexes.find((index) => index.name === 'idx_users_dept_name')
    assert.ok(composite)
    assert.deepEqual(composite.columns, [{ name: 'dept_id', position: 1 }, { name: 'name', position: 2 }])
    const partial = users.indexes.find((index) => index.name === 'idx_users_name')
    assert.ok(partial)
    assert.equal(partial.kind, 'unique')
    assert.equal(partial.partial, true)
    const descendingIndex = users.indexes.find((index) => index.name === 'idx_users_dept_desc')
    assert.deepEqual(descendingIndex?.columns, [{ name: 'dept_id', position: 1, direction: 'desc' }])
    const expressionIndex = users.indexes.find((index) => index.name === 'idx_users_expr')
    assert.deepEqual(expressionIndex?.columns, [{ name: 'lower(email)', position: 1 }])
    const mixedExpressionIndex = users.indexes.find((index) => index.name === 'idx_users_mixed_expr')
    assert.deepEqual(mixedExpressionIndex?.columns, [
      { name: 'dept_id', position: 1 },
      { name: 'lower(email)', position: 2 },
      { name: 'name', position: 3, direction: 'desc' },
    ])

    // Only inline `INTEGER PRIMARY KEY DESC` is a real auto-indexed key rather than a rowid alias.
    // A table-level `PRIMARY KEY(id DESC)` still aliases rowid in SQLite (NULL insert receives rowid).
    const descPk = await session.catalog.describe({ namespace: ['main'], name: 'desc_pk' }, SIGNAL)
    assert.equal(column(descPk, 'id').identity, false)
    assert.equal(column(descPk, 'id').nullable, true, 'a non-alias INTEGER PRIMARY KEY may hold NULL in a rowid table')
    assert.deepEqual(descPk.rowIdentity, { kind: 'primary-key', columns: ['id'] })
    assert.deepEqual(descPk.indexes.map((index) => [index.name, index.kind]), [['sqlite_autoindex_desc_pk_1', 'primary']])
    const tblDesc = await session.catalog.describe({ namespace: ['main'], name: 'tbl_pk_desc' }, SIGNAL)
    assert.deepEqual([column(tblDesc, 'id').identity, column(tblDesc, 'id').nullable], [true, false])
    assert.deepEqual(tblDesc.indexes.map((index) => [index.name, index.kind]), [['PRIMARY', 'primary']])
    assert.deepEqual(tblDesc.rowIdentity, { kind: 'primary-key', columns: ['id'] })
    const tblAsc = await session.catalog.describe({ namespace: ['main'], name: 'tbl_pk_asc' }, SIGNAL)
    assert.deepEqual([column(tblAsc, 'id').identity, column(tblAsc, 'id').nullable], [true, false])
    const tblCollate = await session.catalog.describe({ namespace: ['main'], name: 'tbl_pk_collate' }, SIGNAL)
    assert.deepEqual([column(tblCollate, 'id').identity, column(tblCollate, 'id').nullable], [true, false])

    // A TEXT PRIMARY KEY in a rowid table is nullable unless NOT NULL; in WITHOUT ROWID SQLite itself says NOT NULL.
    const nocase = await session.catalog.describe({ namespace: ['main'], name: 'nocase_pk' }, SIGNAL)
    assert.equal(column(nocase, 'code').identity, false)
    assert.equal(column(nocase, 'code').nullable, true)
    assert.equal(column(nocase, 'v').nullable, false)
    assert.deepEqual(nocase.rowIdentity, { kind: 'primary-key', columns: ['code'] })
    const kv = await session.catalog.describe({ namespace: ['main'], name: 'kv' }, SIGNAL)
    assert.deepEqual(kv.rowIdentity, { kind: 'primary-key', columns: ['k'] })
    assert.equal(column(kv, 'k').identity, false)
    assert.equal(column(kv, 'k').nullable, false)

    // Quoted names with commas and semicolons inside: segments, strings and comments are read as SQLite wrote them.
    const quoted = await session.catalog.describe({ namespace: ['main'], name: 'quoted, name' }, SIGNAL)
    assert.deepEqual(quoted.columns.map((candidate) => candidate.name), ['a;b', 'c', 'rowid'])
    assert.deepEqual(quoted.checkConstraints, [
      { name: 'check_1', expression: `"a;b" <> ''` },
      { name: 'chk, c', expression: 'c IN (1, 2, 3)' },
    ])
    assert.deepEqual(quoted.rowIdentity, { kind: 'rowid', columns: ['rowid'] })

    const noPk = await session.catalog.describe({ namespace: ['main'], name: 'no_pk' }, SIGNAL)
    assert.deepEqual(noPk.rowIdentity, { kind: 'rowid', columns: ['rowid'] })
    assert.deepEqual(noPk.columns.map((candidate) => candidate.name), ['a', 'b', 'rowid'])
    assert.deepEqual(column(noPk, 'rowid'), { name: 'rowid', ordinal: 3, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: true })
    assert.deepEqual(noPk.triggers, [{ name: 'trg_untimed', timing: 'BEFORE', event: 'UPDATE' }])
    assert.deepEqual(noPk.checkConstraints, [])
    const view = await session.catalog.describe({ namespace: ['main'], name: 'active_users' }, SIGNAL)
    assert.equal(view.kind, 'view')
    assert.deepEqual(view.rowIdentity, { kind: 'none', columns: [] })
    assert.equal(view.columns.every((candidate) => candidate.editable === false), true)
    assert.deepEqual(view.indexes, [])
    assert.deepEqual(view.foreignKeys, [])
    assert.deepEqual(view.checkConstraints, [])
    assert.deepEqual(view.triggers, [{ name: 'trg_users_instead', timing: 'INSTEAD OF', event: 'DELETE' }])
    // A virtual table describes like a table (its hidden columns are marked) and has no keys.
    const ft = await session.catalog.describe({ namespace: ['main'], name: 'ft' }, SIGNAL)
    assert.equal(ft.kind, 'table')
    assert.deepEqual(ft.rowIdentity, { kind: 'rowid', columns: ['rowid'] })
    assert.ok(ft.columns.some((candidate) => candidate.name === 'title'))

    // DDL is the stored text of any named object: table, view, trigger, index.
    const ddl = await session.catalog.ddl({ namespace: ['main'], name: 'users' }, SIGNAL)
    assert.match(ddl, /^CREATE TABLE users \(/)
    assert.match(await session.catalog.ddl({ namespace: ['main'], name: 'trg_users_after' }, SIGNAL), /^CREATE TRIGGER trg_users_after AFTER INSERT ON users BEGIN .+ END$/)
    assert.match(await session.catalog.ddl({ namespace: ['main'], name: 'idx_users_dept' }, SIGNAL), /^CREATE INDEX idx_users_dept ON users\(dept_id\)$/)
    assert.match(await session.catalog.ddl({ namespace: ['main'], name: 'active_users' }, SIGNAL), /^CREATE VIEW active_users AS /)
    // A missing object is a data error (not-found), never a session-level unknown that the Host treats as fatal.
    await assert.rejects(session.catalog.describe({ namespace: ['main'], name: 'missing_table' }, SIGNAL),
      (error: unknown) => isDriverError(error) && error.kind === 'not-found' && error.driverCode === 'SQLITE_NOTFOUND')
    await assert.rejects(session.catalog.ddl({ namespace: ['main'], name: 'missing_table' }, SIGNAL),
      (error: unknown) => isDriverError(error) && error.kind === 'not-found')
    await assert.rejects(session.catalog.describe({ namespace: ['main'], name: 'trg_users_after' }, SIGNAL),
      (error: unknown) => isDriverError(error) && error.kind === 'not-found', 'a trigger is listed but not described as a table')
  } finally {
    await session.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DDL readers: CHECK constraints, descending primary keys and trigger headers straight from the text', () => {
  assert.deepEqual(tableCheckConstraints('CREATE TABLE t (a INTEGER, CHECK (a > 0))'), [{ name: 'check_1', expression: 'a > 0' }])
  assert.deepEqual(tableCheckConstraints("CREATE TABLE t (a INTEGER CHECK (a > 0), b TEXT, CONSTRAINT pos CHECK (b <> 'x, y'), CHECK(a < 10))"),
    [{ name: 'check_1', expression: 'a > 0' }, { name: 'pos', expression: "b <> 'x, y'" }, { name: 'check_3', expression: 'a < 10' }])
  assert.deepEqual(tableCheckConstraints("CREATE TABLE t (a TEXT DEFAULT 'CHECK (not one)', CHECK (((a) = 'y')))"), [{ name: 'check_1', expression: "((a) = 'y')" }])
  assert.deepEqual(tableCheckConstraints("CREATE TABLE t (a TEXT, /* CHECK (commented) */ b TEXT CHECK (b <> ''), UNIQUE (a))"),
    [{ name: 'check_1', expression: "b <> ''" }])
  assert.deepEqual(tableCheckConstraints('CREATE TABLE t AS SELECT 1 AS a'), [])
  assert.deepEqual(tableCheckConstraints('CREATE VIRTUAL TABLE t USING fts5(a)'), [])
  assert.deepEqual(tableCheckConstraints("CREATE TABLE t (a TEXT CHECK (a <> '); -- x'))"), [{ name: 'check_1', expression: "a <> '); -- x'" }])
  assert.deepEqual(tableCheckConstraints('CREATE TABLE t (a INTEGER, b INTEGER, CONSTRAINT ck CHECK (a < b), CHECK (b > 0))'),
    [{ name: 'ck', expression: 'a < b' }, { name: 'check_2', expression: 'b > 0' }])

  assert.equal(primaryKeyIsDescending('CREATE TABLE t (id INTEGER PRIMARY KEY DESC)', 'id'), true)
  assert.equal(primaryKeyIsDescending('CREATE TABLE t (id INTEGER PRIMARY KEY DESC AUTOINCREMENT)', 'id'), true)
  assert.equal(primaryKeyIsDescending('CREATE TABLE t (id INTEGER PRIMARY KEY)', 'id'), false)
  assert.equal(primaryKeyIsDescending('CREATE TABLE t (id INTEGER PRIMARY KEY ASC)', 'id'), false)
  assert.equal(primaryKeyIsDescending('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT)', 'id'), false)
  assert.equal(primaryKeyIsDescending('CREATE TABLE t (id INTEGER, PRIMARY KEY(id DESC))', 'id'), false)
  assert.equal(primaryKeyIsDescending('CREATE TABLE t (id INTEGER, PRIMARY KEY("id" DESC))', 'id'), false)
  assert.equal(primaryKeyIsDescending('CREATE TABLE t (id INTEGER, v TEXT, CONSTRAINT pk PRIMARY KEY(id DESC))', 'id'), false)
  assert.equal(primaryKeyIsDescending('CREATE TABLE t (id INTEGER, PRIMARY KEY(id ASC))', 'id'), false)
  assert.equal(primaryKeyIsDescending('CREATE TABLE t (id INTEGER, PRIMARY KEY(id COLLATE BINARY))', 'id'), false)
  assert.equal(primaryKeyIsDescending('CREATE TABLE t (id INTEGER, v TEXT, PRIMARY KEY(v DESC))', 'id'), false)
  assert.equal(primaryKeyIsDescending('CREATE TABLE t (id INTEGER, v TEXT, PRIMARY KEY(v DESC, id))', 'id'), false)

  assert.deepEqual(indexKeyTerms('CREATE INDEX ix ON t(a, lower(a), b DESC)'), ['a', 'lower(a)', 'b DESC'])
  assert.deepEqual(indexKeyTerms('CREATE UNIQUE INDEX main.ix ON t(lower(a), b) WHERE b > 0'), ['lower(a)', 'b'])
  assert.deepEqual(indexKeyTerms('CREATE TABLE t (a)'), [])

  assert.deepEqual(triggerHeader('CREATE TRIGGER a AFTER INSERT ON p BEGIN SELECT 1; END'), { timing: 'AFTER', event: 'INSERT' })
  assert.deepEqual(triggerHeader('CREATE TRIGGER a BEFORE DELETE ON p BEGIN SELECT 1; END'), { timing: 'BEFORE', event: 'DELETE' })
  assert.deepEqual(triggerHeader('CREATE TRIGGER a INSTEAD OF UPDATE ON v BEGIN SELECT 1; END'), { timing: 'INSTEAD OF', event: 'UPDATE' })
  assert.deepEqual(triggerHeader('CREATE TRIGGER a UPDATE OF "x, y", z ON p BEGIN SELECT 1; END'), { timing: 'BEFORE', event: 'UPDATE OF x, y, z' })
  assert.deepEqual(triggerHeader('CREATE TEMP TRIGGER IF NOT EXISTS main.a BEFORE UPDATE OF v ON "p; q" WHEN new.v > 1 BEGIN SELECT 1; END'), { timing: 'BEFORE', event: 'UPDATE OF v' })
  assert.deepEqual(triggerHeader('CREATE TRIGGER "a;b" AFTER DELETE ON p -- why\n BEGIN /* x */ SELECT 1; END'), { timing: 'AFTER', event: 'DELETE' })
  // The name is one word: a trigger may itself be called `before`, and column names may be timing words.
  assert.deepEqual(triggerHeader('CREATE TRIGGER before UPDATE OF x ON p BEGIN SELECT 1; END'), { timing: 'BEFORE', event: 'UPDATE OF x' })
  assert.deepEqual(triggerHeader('CREATE TRIGGER u6 UPDATE OF before, after ON p BEGIN SELECT 1; END'), { timing: 'BEFORE', event: 'UPDATE OF before, after' })
  assert.deepEqual(triggerHeader('CREATE TRIGGER main.u8 AFTER UPDATE OF x ON p BEGIN SELECT 1; END'), { timing: 'AFTER', event: 'UPDATE OF x' })
  assert.deepEqual(triggerHeader('CREATE TRIGGER a AFTER UPDATE OF before ON p BEGIN SELECT 1; END'), { timing: 'AFTER', event: 'UPDATE OF before' })
  assert.equal(triggerHeader('CREATE TABLE p (x)'), undefined)
  assert.equal(triggerHeader('CREATE INDEX a ON p (x)'), undefined)
})

test('object listings validate against the wire schema', async () => {
  const { dir, path } = tempDatabase()
  const runtime = createSqliteRuntime()
  const session = await connect(runtime, path)
  try {
    const { checkShape } = await import('@dsh-data-center/driver-sdk/contract')
    const { objectDescriptionSchema, objectInfoSchema } = await import('@dsh-data-center/driver-sdk/wire')
    const objects: ObjectInfo[] = await session.catalog.objects(['main'], {}, SIGNAL)
    for (const object of objects) assert.deepEqual(checkShape(objectInfoSchema, object, object.name), [])
    for (const object of objects) {
      if (object.kind !== 'table' && object.kind !== 'view') continue
      const description = await session.catalog.describe({ namespace: ['main'], name: object.name }, SIGNAL)
      assert.deepEqual(checkShape(objectDescriptionSchema, description, object.name), [])
    }
  } finally {
    await session.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
