import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  contribution, featureDeclarations, manifest, productManifest, type DriverPackContext,
} from '../../packages/driver-sqlite/src/index.ts'
import { createSqliteRuntime } from '../../packages/driver-sqlite/src/runtime.ts'
import { sqliteDialect } from '../../packages/driver-sqlite/src/dialect.ts'
import { sqliteValueCodec } from '../../packages/driver-sqlite/src/values.ts'
import { checkOutcome, runContractSuite } from '@dsh-data-center/driver-sdk/contract'
import {
  columnsOf, isDriverError, validateManifest, type ConnectRequest, type DriverSession, type ExecuteRequest, type ProductRuntime,
  type StatementOutcome,
} from '@dsh-data-center/driver-sdk/runtime'
import { driverId, driverManifestSchema, productId, type ResultSet } from '@dsh-data-center/driver-sdk/wire'
import { splitSqlBoundaries } from '@dsh-data-center/driver-sdk/sql'
import type { SqliteSession } from '../../packages/driver-sqlite/src/session.ts'
import { resolveRunnerScript } from '../../packages/driver-sqlite/src/runner-client.ts'

const SIGNAL = new AbortController().signal
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const valueOf = (cell: unknown): unknown => (cell as { value?: unknown } | null | undefined)?.value
type RowsResult = Extract<ResultSet, { kind: 'rows' }>
type StatusResult = Extract<ResultSet, { kind: 'status' }>

/** The one result of a statement, asserted to be a read. */
function rowsOf(outcome: StatementOutcome): RowsResult {
  const set = outcome.results[0]!
  if (set.kind !== 'rows') throw new Error(`expected a rows result, got "${set.kind}"`)
  return set
}

/** The one result of a statement, asserted to be a DML / DDL status. */
function statusOf(outcome: StatementOutcome): StatusResult {
  const set = outcome.results[0]!
  if (set.kind !== 'status') throw new Error(`expected a status result, got "${set.kind}"`)
  return set
}

function tempDatabase(setup: (db: DatabaseSync) => void): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sqlite-test-'))
  const path = join(dir, 'test.db')
  const db = new DatabaseSync(path)
  try { setup(db) } finally { db.close() }
  return { dir, path }
}

function connectRequest(path: string, overrides: Partial<ConnectRequest> = {}): ConnectRequest {
  return {
    connectionId: 'test-connection', revision: 1, driverId: driverId('sqlite'), productId: productId('sqlite'),
    options: { path }, secrets: {}, namespace: ['main'], access: 'read-write',
    timeouts: { connectMs: 5000, statementMs: 20000 }, signal: SIGNAL, ...overrides,
  }
}

async function connect(runtime: ProductRuntime, path: string, overrides: Partial<ConnectRequest> = {}): Promise<SqliteSession> {
  return await runtime.connect(connectRequest(path, overrides)) as SqliteSession
}

function exec(sql: string, overrides: Partial<ExecuteRequest> = {}): ExecuteRequest {
  return { sql, maxRows: 100, fetchSize: 100, offset: 0, continuable: false, signal: SIGNAL, ...overrides }
}

test('manifest, contribution, plugin registration and connection validation', async () => {
  assert.equal(driverManifestSchema.safeParse(manifest).success, true)
  assert.deepEqual(validateManifest(manifest, new Set(Object.keys(featureDeclarations))), [])
  assert.equal(manifest.apiVersion, 3)
  assert.equal(manifest.id, 'sqlite')
  assert.equal(manifest.version, '1.0.0')
  assert.ok(manifest.label && typeof manifest.label === 'object' && manifest.label.zh.length > 0)
  assert.equal(productManifest.id, 'sqlite')
  assert.equal(productManifest.label && typeof productManifest.label === 'object' && productManifest.label.zh, 'SQLite 数据库')

  const product = manifest.products[0]!
  assert.deepEqual(product.namespaces, [{ key: 'database', label: { zh: '数据库', en: 'Database' } }])
  assert.equal(product.fields.length, 1)
  assert.equal(product.fields[0]!.key, 'path')
  assert.equal(product.fields[0]!.kind, 'path')
  assert.equal(product.fields[0]!.required, true)
  assert.equal(product.fields.some((field) => field.key === 'readOnly'), false)
  assert.deepEqual(product.secretSlots, [])
  assert.equal(product.authoring.version, 2)
  assert.equal(product.authoring.identifierQuote, '"')
  assert.equal(product.authoring.stringQuote, "'")
  assert.deepEqual(product.authoring.extraStringQuotes, [])
  assert.equal(product.authoring.stringEscape, 'standard')
  assert.deepEqual(product.authoring.escapeStringPrefixes, [])
  assert.deepEqual(product.authoring.lineComments, ['--'])
  assert.equal(product.authoring.lineCommentRequiresWhitespace, false)
  assert.deepEqual(product.authoring.blockComments, [{ start: '/*', end: '*/', nested: false }])
  assert.deepEqual(product.authoring.executableComments, [])
  assert.equal(product.authoring.supportsDollarQuote, false)
  assert.equal(product.authoring.batchTerminator, '')
  assert.deepEqual(product.authoring.routineObjectKeywords, ['TRIGGER'])
  assert.deepEqual(product.authoring.blockOpeners, ['BEGIN', 'CASE', 'LOOP', 'IF', 'REPEAT'])
  assert.equal(product.authoring.editorLanguageId, 'sqlite')
  assert.equal(product.authoring.statementCategories['SELECT'], 'read')
  assert.equal(product.authoring.statementCategories['WITH'], 'read')
  assert.equal(product.authoring.statementCategories['PRAGMA'], 'maintain')
  assert.equal(product.authoring.statementCategories['REPLACE'], 'insert')
  assert.equal(product.authoring.statementCategories['END'], 'transaction')
  assert.equal(product.authoring.statementCategories['EXPLAIN'], 'explain')
  // No locking reads, no writing reads and no implicit commits: SQLite DDL is transactional.
  assert.deepEqual(product.authoring.lockingReadPatterns, [])
  assert.deepEqual(product.authoring.writingReadPatterns, [])
  assert.deepEqual(product.authoring.implicitCommitKeywords, [])
  assert.deepEqual(product.authoring.literals, {
    booleanLiteral: 'keywords', bytesLiteral: { kind: 'hex-string' }, arrayLiteral: 'json-text',
    timestampLiteral: 'bare', timestamptzLiteral: 'bare', intervalLiteral: 'iso-8601', jsonLiteral: 'text',
  })
  // The v2 facts drive the shared splitter: a trigger body's inner `;` never ends the statement.
  assert.deepEqual(
    splitSqlBoundaries('CREATE TRIGGER t AFTER INSERT ON x BEGIN UPDATE y SET a = 1; SELECT CASE WHEN 1 THEN 2 END; END; SELECT 1;', product.authoring)
      .map((range) => range.sql),
    ['CREATE TRIGGER t AFTER INSERT ON x BEGIN UPDATE y SET a = 1; SELECT CASE WHEN 1 THEN 2 END; END', 'SELECT 1'],
  )

  for (const id of ['query.execute', 'query.cancel', 'result.continue', 'transaction.managed', 'catalog.browse', 'catalog.ddl', 'catalog.search', 'data.edit']) {
    assert.equal(product.features[id]?.available, true, `${id} should be declared available`)
  }
  assert.deepEqual(product.features['query.cancel']?.limits, { mode: 'destroy-session' })
  assert.deepEqual(product.features['result.continue']?.limits, { mode: 'cursor' })
  // SQLite is serializable by nature and the runner issues a plain BEGIN: no savepoints, no read-only begin.
  assert.deepEqual(product.features['transaction.managed']?.limits, { isolations: ['serializable'], savepoints: false, readOnlyBegin: false })
  for (const id of ['query.execute', 'catalog.browse', 'catalog.ddl', 'catalog.search', 'data.edit']) {
    assert.equal(product.features[id]?.limits, undefined, `${id} declares no limits`)
  }
  // An embedded file database gets no execution plans in this pack (neither estimated nor actual).
  for (const id of ['planner.estimated', 'planner.analyze', 'session.list', 'session.kill', 'catalog.routines']) {
    assert.equal(product.features[id], undefined, `${id} must not be declared`)
  }

  let registered: unknown
  let effectUsed = false
  const ctx: DriverPackContext = {
    effect<T>(callback: () => T): T { effectUsed = true; return callback() },
    get(name) {
      assert.equal(name, 'dataCenterDrivers')
      return { async register(value) { registered = value; return async () => undefined } }
    },
  }
  const index = await import('../../packages/driver-sqlite/src/index.ts')
  assert.deepEqual(index.inject, ['dataCenterDrivers'])
  assert.equal(typeof index.name, 'string')
  index.apply(ctx)
  assert.equal(effectUsed, true)
  assert.equal(registered, contribution)
  const runtime = await contribution.load('sqlite') as ProductRuntime
  assert.equal(typeof runtime.connect, 'function')
  assert.equal(typeof runtime.validateConnection, 'function')
  assert.equal(typeof runtime.classifyError, 'function')
  // The dialect is session-bound in apiVersion 3; the runtime no longer carries one.
  assert.equal('dialect' in runtime, false)
  await assert.rejects(contribution.load('other'))

  const missing = join(tmpdir(), `dsh-sqlite-missing-${process.pid}-${Date.now()}.db`)
  assert.equal((await runtime.validateConnection({ driverId: 'sqlite', productId: 'sqlite', options: { path: '   ' }, readOnly: false }))[0]?.path, 'path')
  assert.ok((await runtime.validateConnection({ driverId: 'sqlite', productId: 'sqlite', options: { path: missing }, readOnly: false })).length > 0)
  assert.deepEqual(await runtime.validateConnection({ driverId: 'sqlite', productId: 'sqlite', options: { path: ':memory:' }, readOnly: false }), [])
  await assert.rejects(runtime.connect(connectRequest(missing)))
})

test('runner resolution prefers the bundled sqlite-runner.js and never the non-existent runner.js', () => {
  const script = resolveRunnerScript()
  assert.equal(script.url.pathname.endsWith('runner.ts'), true, 'a source checkout resolves the TypeScript runner')
  assert.ok(script.execArgv.includes('--experimental-strip-types'))
})

test('dialect, ValueCodec and error classification', () => {
  const runtime = createSqliteRuntime()
  assert.equal(sqliteDialect.quoteIdentifier('a"b'), '"a""b"')
  assert.equal(sqliteDialect.qualify({ namespace: [], name: 't' }), '"main"."t"')
  assert.equal(sqliteDialect.qualify({ namespace: ['temp'], name: 't' }), '"temp"."t"')
  assert.equal(sqliteDialect.placeholder(1), '?')
  assert.equal(sqliteDialect.placeholder(9), '?')
  assert.equal(sqliteDialect.paginateRead, undefined, 'SQLite continues with a real cursor and does not re-query by offset')

  assert.equal(sqliteDialect.literal({ kind: 'null' }), 'NULL')
  assert.equal(sqliteDialect.literal({ kind: 'bool', value: true }), '1')
  assert.equal(sqliteDialect.literal({ kind: 'number', value: 1.5 }), '1.5')
  assert.equal(sqliteDialect.literal({ kind: 'int64', value: '9007199254740993' }), '9007199254740993')
  assert.equal(sqliteDialect.literal({ kind: 'text', value: "O'Brien" }), "'O''Brien'")
  assert.equal(sqliteDialect.literal({ kind: 'text', value: 'hex:00ff' }), "'hex:00ff'")
  assert.equal(sqliteDialect.literal({ kind: 'text', value: 'back\\slash' }), "'back\\slash'")
  const bytes = Buffer.from([0, 255, 16])
  assert.equal(sqliteDialect.literal({ kind: 'bytes', base64: bytes.toString('base64'), length: bytes.length }), "X'00ff10'")
  assert.equal(sqliteDialect.literal({ kind: 'temporal', subtype: 'date', value: '2026-01-02' }), "'2026-01-02'")
  // A JSON cell renders its server text as a string literal; it is never re-serialised.
  assert.equal(sqliteDialect.literal({ kind: 'json', raw: '{"a": 1, "b": [2]}' }), "'{\"a\": 1, \"b\": [2]}'")
  assert.equal(sqliteDialect.literal({ kind: 'json', raw: '{"a":"O\'Brien"}' }), "'{\"a\":\"O''Brien\"}'")
  assert.equal(sqliteDialect.literal({ kind: 'opaque', typeName: 'X', display: 'x' }), undefined)
  assert.equal(sqliteDialect.literal({ kind: 'float-special', value: 'NaN' }), undefined)

  // Runtime type, never a string prefix, decides the canonical value.
  assert.deepEqual(sqliteValueCodec.decode(9007199254740993n, { nativeType: 'INTEGER', logicalType: 'integer' }), { kind: 'int64', value: '9007199254740993' })
  assert.deepEqual(sqliteValueCodec.decode(3.5, { nativeType: 'REAL', logicalType: 'number' }), { kind: 'number', value: 3.5 })
  // IEEE specials are their own kind; a finite number stays a number.
  assert.deepEqual(sqliteValueCodec.decode(Infinity, { nativeType: 'REAL', logicalType: 'number' }), { kind: 'float-special', value: 'Infinity' })
  assert.deepEqual(sqliteValueCodec.decode(NaN, { nativeType: 'REAL', logicalType: 'number' }), { kind: 'float-special', value: 'NaN' })
  assert.deepEqual(sqliteValueCodec.decode('hex:00ff', { nativeType: 'TEXT', logicalType: 'text' }), { kind: 'text', value: 'hex:00ff' })
  // SQLite stores JSON as text: a JSON column keeps the server's own text, a TEXT column stays text.
  assert.deepEqual(sqliteValueCodec.decode('{"a": 1}', { nativeType: 'JSON', logicalType: 'json' }), { kind: 'json', raw: '{"a": 1}' })
  assert.deepEqual(sqliteValueCodec.decode(null, { nativeType: 'TEXT', logicalType: 'text' }), { kind: 'null' })
  assert.deepEqual(sqliteValueCodec.decode(null, { nativeType: 'JSON', logicalType: 'json' }), { kind: 'null' })
  assert.deepEqual(sqliteValueCodec.decode(new Uint8Array([1, 2, 3]), { nativeType: 'BLOB', logicalType: 'bytes' }), { kind: 'bytes', base64: 'AQID', length: 3 })
  assert.deepEqual(sqliteValueCodec.decode(42n, { nativeType: 'BOOLEAN', logicalType: 'bool' }), { kind: 'int64', value: '42' })

  const intCell = { kind: 'int64' as const, value: '9007199254740993' }
  assert.equal(sqliteValueCodec.encode(intCell), 9007199254740993n)
  // The JSON cell binds its raw text exactly (whitespace and large integers preserved).
  assert.equal(sqliteValueCodec.encode({ kind: 'json', raw: '{"a": 12345678901234567890,  "b": 2}' }), '{"a": 12345678901234567890,  "b": 2}')
  const encodedBytes = sqliteValueCodec.encode({ kind: 'bytes', base64: 'AQID', length: 3 })
  assert.ok(encodedBytes instanceof Uint8Array)
  assert.deepEqual([...encodedBytes], [1, 2, 3])
  assert.equal(sqliteValueCodec.encode({ kind: 'null' }), null)
  assert.equal(sqliteValueCodec.encode({ kind: 'bool', value: false }), 0)
  assert.equal(sqliteValueCodec.encode({ kind: 'text', value: '"' }), '"')

  const db = new DatabaseSync(':memory:')
  try {
    let syntax: unknown
    try { db.prepare('SELEC 1') } catch (error) { syntax = error }
    assert.equal(runtime.classifyError(syntax).kind, 'syntax')
    let missing: unknown
    try { db.prepare('SELECT * FROM no_such_table') } catch (error) { missing = error }
    assert.equal(runtime.classifyError(missing).kind, 'not-found', 'a missing table is a data error, not a dead session')
    db.exec('CREATE TABLE c (v INTEGER UNIQUE)')
    db.exec('INSERT INTO c VALUES (1)')
    let constraint: unknown
    try { db.exec('INSERT INTO c VALUES (1)') } catch (error) { constraint = error }
    const constraintClass = runtime.classifyError(constraint)
    assert.equal(constraintClass.kind, 'constraint')
    assert.equal(constraintClass.retryable, false)
    assert.match(constraintClass.driverCode ?? '', /SQLITE_CONSTRAINT/)
  } finally { db.close() }

  const busy = runtime.classifyError(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }))
  assert.equal(busy.kind, 'transient')
  assert.equal(busy.retryable, true)
  assert.equal(busy.driverCode, 'SQLITE_BUSY')
  const readonly = runtime.classifyError({ message: 'attempt to write a readonly database', errcode: 8 })
  assert.equal(readonly.kind, 'permission')
  assert.equal(readonly.driverCode, 'SQLITE_READONLY')
  assert.equal(runtime.classifyError({ message: 'interrupted', errcode: 9 }).kind, 'cancelled')
  assert.equal(runtime.classifyError({ message: 'unable to open database file', errcode: 14 }).kind, 'disconnect')
  assert.equal(runtime.classifyError({ message: 'near "X": syntax error' }).kind, 'syntax')
  assert.equal(runtime.classifyError(new Error('strange unknown failure')).kind, 'unknown')
  assert.equal(runtime.classifyError(Object.assign(new Error('aborted'), { name: 'AbortError' })).kind, 'cancelled')
  assert.equal(runtime.classifyError(Object.assign(new Error('timed out'), { name: 'TimeoutError' })).kind, 'timeout')
})

test('execute streams canonical cells, binds bytes/int64 and returns command counts', async () => {
  const { dir, path } = tempDatabase((db) => {
    db.exec(`CREATE TABLE items (
      id INTEGER PRIMARY KEY AUTOINCREMENT, big INTEGER, realv REAL, txt TEXT, blob BLOB,
      nil TEXT, flag BOOLEAN, amount DECIMAL(10,2), doc JSON
    )`)
    db.exec("INSERT INTO items (big, realv, txt, blob, nil, flag, amount, doc) VALUES (9007199254740993, 1.5, 'hex:deadbeef', X'00ff10', NULL, 1, '12.34', '{\"k\": 12345678901234567890}')")
  })
  const runtime = createSqliteRuntime()
  let session: SqliteSession | undefined
  try {
    session = await connect(runtime, path)
    assert.equal(session.dialect, sqliteDialect, 'the session carries the dialect the runtime was created with')
    const outcome = await session.execute(exec('SELECT id, big, realv, txt, blob, nil, flag, amount, doc FROM items'))
    assert.deepEqual(checkOutcome(outcome), [])
    assert.equal(outcome.results.length, 1)
    const selected = rowsOf(outcome)
    assert.equal(selected.kind, 'rows')
    assert.equal(selected.commandTag, 'SELECT')
    assert.deepEqual(selected.warnings, [])
    assert.deepEqual(selected.columns.map((column) => column.name), ['id', 'big', 'realv', 'txt', 'blob', 'nil', 'flag', 'amount', 'doc'])
    assert.deepEqual(selected.columns.map((column) => column.logicalType), ['integer', 'integer', 'number', 'text', 'bytes', 'text', 'bool', 'decimal', 'json'])
    assert.deepEqual(selected.columns.map((column) => column.ordinal), [1, 2, 3, 4, 5, 6, 7, 8, 9])
    assert.equal(selected.columns.every((column) => column.editable === false && column.generated === false && column.identity === false), true)
    assert.equal(selected.rows.length, 1)
    assert.deepEqual(selected.rows[0], [
      { kind: 'int64', value: '1' },
      { kind: 'int64', value: '9007199254740993' },
      { kind: 'number', value: 1.5 },
      { kind: 'text', value: 'hex:deadbeef' },
      { kind: 'bytes', base64: Buffer.from([0, 255, 16]).toString('base64'), length: 3 },
      { kind: 'null' },
      { kind: 'int64', value: '1' },
      { kind: 'number', value: 12.34 },
      // The JSON text is the server's own: the large integer is never rounded through a JS number.
      { kind: 'json', raw: '{"k": 12345678901234567890}' },
    ])
    assert.equal(selected.hasMore, false)

    const inserted = await session.execute(exec('INSERT INTO items (big, realv, txt, blob, flag) VALUES (?, ?, ?, ?, ?)', {
      params: [
        { kind: 'int64', value: '9007199254740995' }, { kind: 'number', value: 2.5 },
        { kind: 'text', value: 'bound' }, { kind: 'bytes', base64: 'AQID', length: 3 }, { kind: 'bool', value: true },
      ],
    }))
    assert.deepEqual(checkOutcome(inserted), [])
    assert.equal(inserted.results.length, 1)
    const insertStatus = statusOf(inserted)
    assert.equal(insertStatus.commandTag, 'INSERT')
    assert.equal(insertStatus.affectedRows, 1)
    assert.equal(insertStatus.insertId, '2')
    assert.deepEqual(insertStatus.warnings, [])
    const bound = rowsOf(await session.execute(exec('SELECT big, realv, txt, blob, flag FROM items WHERE id = ?', { params: [{ kind: 'int64', value: '2' }] })))
    assert.deepEqual(bound.rows[0], [
      { kind: 'int64', value: '9007199254740995' }, { kind: 'number', value: 2.5 }, { kind: 'text', value: 'bound' },
      { kind: 'bytes', base64: 'AQID', length: 3 }, { kind: 'int64', value: '1' },
    ])
    // A JSON parameter is bound as its raw text.
    const jsonStatus = statusOf(await session.execute(exec('UPDATE items SET doc = ? WHERE id = ?', { params: [{ kind: 'json', raw: '{"k": 2}' }, { kind: 'int64', value: '2' }] })))
    assert.equal(jsonStatus.commandTag, 'UPDATE')
    assert.equal(jsonStatus.affectedRows, 1)
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT doc FROM items WHERE id = 2'))).rows[0], [{ kind: 'json', raw: '{"k": 2}' }])
    const updated = statusOf(await session.execute(exec('UPDATE items SET txt = ? WHERE id = ?', { params: [{ kind: 'text', value: 'changed' }, { kind: 'int64', value: '2' }] })))
    assert.equal(updated.commandTag, 'UPDATE')
    assert.equal(updated.affectedRows, 1)
    const deleted = statusOf(await session.execute(exec('DELETE FROM items WHERE id = ?', { params: [{ kind: 'int64', value: '2' }] })))
    assert.equal(deleted.commandTag, 'DELETE')
    assert.equal(deleted.affectedRows, 1)
    // DDL is a status too, with the leading keyword as its tag. SQLite's changes() counter is only
    // advanced by row-changing statements, so a DDL status repeats the previous DML's count.
    const created = statusOf(await session.execute(exec('CREATE TABLE spare (id INTEGER PRIMARY KEY)')))
    assert.equal(created.commandTag, 'CREATE')
    assert.equal(created.affectedRows, 1)
    // A leading comment is trivia: the tag is the first keyword after it.
    assert.equal(rowsOf(await session.execute(exec('/* lead */ -- note\n  SELECT 1 AS one'))).commandTag, 'SELECT')

    await assert.rejects(session.continuation.fetch({ maxRows: 1, fetchSize: 1, signal: SIGNAL }), (error: unknown) => runtime.classifyError(error).kind === 'unsupported')
    await session.continuation.close()
    await session.continuation.close()
  } finally {
    await session?.close()
    rmSync(dir, { recursive: true, force: true })
  }
  await assert.rejects(session!.execute(exec('SELECT 1')), (error: unknown) => runtime.classifyError(error).kind === 'disconnect')
})

test('execute limits, exact hasMore peek, cursor continuation and close idempotence', async () => {
  const runtime = createSqliteRuntime()
  const session = await connect(runtime, ':memory:')
  try {
    await session.execute(exec('CREATE TABLE series (id INTEGER PRIMARY KEY, label TEXT)'))
    for (let id = 1; id <= 7; id += 1) {
      await session.execute(exec('INSERT INTO series (id, label) VALUES (?, ?)', { params: [{ kind: 'int64', value: String(id) }, { kind: 'text', value: `row-${id}` }] }))
    }
    const first = await session.execute(exec('SELECT id, label FROM series ORDER BY id', { maxRows: 3, fetchSize: 10, continuable: true }))
    assert.deepEqual(checkOutcome(first), [])
    const firstPage = rowsOf(first)
    assert.deepEqual(firstPage.rows.map((row) => valueOf(row[0])), ['1', '2', '3'])
    // `hasMore` is the server's data fact (rows left on the server); a continuable run also owns the cursor.
    assert.equal(firstPage.hasMore, true)

    const second = await session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL })
    assert.deepEqual(second.rows.map((row) => valueOf(row[0])), ['4', '5'])
    assert.equal(second.hasMore, true)
    const third = await session.continuation.fetch({ maxRows: 10, fetchSize: 10, signal: SIGNAL })
    assert.deepEqual(third.rows.map((row) => valueOf(row[0])), ['6', '7'])
    assert.equal(third.hasMore, false)
    await session.continuation.close()
    await session.continuation.close()
    await assert.rejects(session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL }), (error: unknown) => runtime.classifyError(error).kind === 'unsupported')

    // Exact multiple: the last batch must peek one row and report hasMore=false.
    const exactFirst = await session.execute(exec('SELECT id FROM series WHERE id <= 4 ORDER BY id', { maxRows: 2, fetchSize: 2, continuable: true }))
    assert.equal(rowsOf(exactFirst).hasMore, true)
    const exactLast = await session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: SIGNAL })
    assert.deepEqual(exactLast.rows.map((row) => valueOf(row[0])), ['3', '4'])
    assert.equal(exactLast.hasMore, false)

    // fetchSize is a preferred batch size; maxRows is the hard cap for one call.
    const smallBatch = await session.execute(exec('SELECT id FROM series ORDER BY id', { maxRows: 5, fetchSize: 2, continuable: true }))
    const smallPage = rowsOf(smallBatch)
    assert.equal(smallPage.rows.length, 2)
    assert.equal(smallPage.hasMore, true)
    await session.continuation.close()
    // A new execute invalidates the previous unpinned cursor; a non-continuable read cut at maxRows
    // still reports the data fact (rows left on the server) but owns no cursor, so there is nothing to fetch.
    const notContinuable = rowsOf(await session.execute(exec('SELECT id FROM series ORDER BY id', { maxRows: 3, fetchSize: 3, continuable: false })))
    assert.equal(notContinuable.rows.length, 3)
    assert.equal(notContinuable.hasMore, true)
    await assert.rejects(session.continuation.fetch({ maxRows: 1, fetchSize: 1, signal: SIGNAL }), (error: unknown) => runtime.classifyError(error).kind === 'unsupported')
    const stillUsable = rowsOf(await session.execute(exec('SELECT count(*) AS n FROM series')))
    assert.deepEqual(stillUsable.rows[0]![0], { kind: 'int64', value: '7' })
  } finally {
    await session.close()
  }
})

test('cancel kills the running statement, reports cancelled, and makes the session unusable', async () => {
  const { dir, path } = tempDatabase((db) => { db.exec("CREATE TABLE keep (v TEXT); INSERT INTO keep VALUES ('alive')") })
  const runtime = createSqliteRuntime()
  let session: SqliteSession | undefined
  try {
    session = await connect(runtime, path)
    const heavy = session.execute(exec(
      'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000000) SELECT count(*) AS n FROM c',
    ))
    let settled = false
    void heavy.then(() => { settled = true }, () => { settled = true })
    await delay(60)
    assert.equal(settled, false)
    const started = Date.now()
    await session.cancel('user')
    const failure = await heavy.then(() => undefined, (error: unknown) => error)
    assert.ok(failure instanceof Error)
    assert.equal(runtime.classifyError(failure).kind, 'cancelled')
    assert.equal(runtime.classifyError(failure).retryable, false)
    assert.ok(Date.now() - started < 3000)
    assert.equal(session.closed, true)
    await session.cancel('user')

    // Naive caller style (attach rejection handling only after cancel) must not crash on unhandled rejection.
    const other = await connect(runtime, path)
    const pending = other.execute(exec(
      'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000000) SELECT count(*) AS n FROM c',
    ))
    await delay(60)
    await other.cancel('user')
    await assert.rejects(pending, (error: unknown) => runtime.classifyError(error).kind === 'cancelled')
    assert.equal(other.closed, true)
    await other.close()

    await assert.rejects(session.execute(exec('SELECT 1')), (error: unknown) => runtime.classifyError(error).kind === 'cancelled')
    await assert.rejects(session.probe(SIGNAL), (error: unknown) => runtime.classifyError(error).kind === 'cancelled')
    await session.close()
    await session.close()

    const fresh = await connect(runtime, path)
    try {
      const result = await fresh.execute(exec('SELECT v FROM keep'))
      assert.deepEqual(rowsOf(result).rows[0]![0], { kind: 'text', value: 'alive' })
    } finally { await fresh.close() }
  } finally {
    await session?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('managed transactions and ordinary SQL transaction statements', async () => {
  const { dir, path } = tempDatabase((db) => {
    db.exec('CREATE TABLE accounts (id INTEGER PRIMARY KEY, balance INTEGER NOT NULL)')
    db.exec('INSERT INTO accounts VALUES (1, 100), (2, 50)')
  })
  const runtime = createSqliteRuntime()
  let session: SqliteSession | undefined
  try {
    session = await connect(runtime, path)
    const tx = session.transaction
    assert.ok(tx)
    assert.deepEqual(await tx.status(), { open: false, aborted: false })
    await tx.begin(SIGNAL)
    assert.deepEqual(await tx.status(), { open: true, aborted: false })
    await session.execute(exec('UPDATE accounts SET balance = balance - ? WHERE id = ?', { params: [{ kind: 'int64', value: '30' }, { kind: 'int64', value: '1' }] }))
    await session.execute(exec('INSERT INTO accounts (id, balance) VALUES (?, ?)', { params: [{ kind: 'int64', value: '3' }, { kind: 'int64', value: '10' }] }))
    await tx.rollback(SIGNAL)
    assert.equal((await tx.status()).open, false)

    await tx.begin(SIGNAL)
    await session.execute(exec('UPDATE accounts SET balance = balance + ? WHERE id = ?', { params: [{ kind: 'int64', value: '25' }, { kind: 'int64', value: '2' }] }))
    assert.equal((await tx.status()).open, true)
    assert.deepEqual(await tx.commit(SIGNAL), { commandTag: 'COMMIT' })
    assert.equal((await tx.status()).open, false)
    await assert.rejects(tx.commit(SIGNAL))

    // The runner issues a plain BEGIN. SQLite's own level (`serializable`) and an explicit
    // `readOnly: false` are the no-ops they describe; any other option is refused as an unsupported
    // feature path and leaves no transaction open.
    for (const options of [{ isolation: 'read-committed' as const }, { readOnly: true }, { immediate: true }]) {
      await assert.rejects(tx.begin(SIGNAL, options), (error: unknown) =>
        isDriverError(error) && error.kind === 'unsupported' && error.featureId === 'transaction.managed' && error.retryable === false)
      assert.equal((await tx.status()).open, false)
    }
    for (const options of [{ isolation: 'serializable' as const }, { readOnly: false }]) {
      await tx.begin(SIGNAL, options)
      assert.equal((await tx.status()).open, true)
      await tx.rollback(SIGNAL)
    }

    const rows = rowsOf(await session.execute(exec('SELECT id, balance FROM accounts ORDER BY id')))
    assert.deepEqual(rows.rows, [
      [{ kind: 'int64', value: '1' }, { kind: 'int64', value: '100' }],
      [{ kind: 'int64', value: '2' }, { kind: 'int64', value: '75' }],
    ])

    // BEGIN/COMMIT are ordinary SQL too, and status() reflects db.isTransaction after them.
    await session.execute(exec('BEGIN'))
    assert.equal((await tx.status()).open, true)
    await session.execute(exec('INSERT INTO accounts (id, balance) VALUES (9, 9)'))
    await session.execute(exec('ROLLBACK'))
    assert.equal((await tx.status()).open, false)
    const count = rowsOf(await session.execute(exec('SELECT count(*) FROM accounts')))
    assert.deepEqual(count.rows[0]![0], { kind: 'int64', value: '2' })

    // A cancel inside a transaction kills the runner: the session is unusable and the write is not visible.
    await tx.begin(SIGNAL)
    await session.execute(exec('UPDATE accounts SET balance = 999 WHERE id = 1'))
    await session.cancel('timeout')
    assert.equal(session.closed, true)
    await assert.rejects(tx.status(), (error: unknown) => runtime.classifyError(error).kind === 'timeout')
    const fresh = await connect(runtime, path)
    try {
      const persisted = rowsOf(await fresh.execute(exec('SELECT balance FROM accounts WHERE id = 1')))
      assert.deepEqual(persisted.rows[0]![0], { kind: 'int64', value: '100' })
    } finally { await fresh.close() }
  } finally {
    await session?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('catalog browse, describe indexes/foreign keys/generated columns, ddl and bound search', async () => {
  const { dir, path } = tempDatabase((db) => {
    db.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL UNIQUE,
        dept_id INTEGER REFERENCES departments(id),
        name TEXT,
        score REAL,
        active BOOLEAN DEFAULT 1,
        payload BLOB,
        doubled INTEGER GENERATED ALWAYS AS (id * 2) STORED
      );
      CREATE INDEX idx_users_dept ON users(dept_id);
      CREATE INDEX idx_users_dept_name ON users(dept_id, name);
      CREATE UNIQUE INDEX idx_users_name ON users(name) WHERE name IS NOT NULL;
      CREATE VIEW active_users AS SELECT id, email FROM users WHERE active = 1;
      CREATE TABLE no_pk (a TEXT, b INTEGER);
      CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
      CREATE TABLE "rate_100%" (x TEXT);
      INSERT INTO departments VALUES (1, 'Engineering');
      INSERT INTO users (email, dept_id, name, score, payload) VALUES ('a@example.test', 1, 'Ada', 9.5, X'0102');
    `)
  })
  const runtime = createSqliteRuntime()
  const session = await connect(runtime, path)
  try {
    const namespaces = await session.catalog.namespaces(SIGNAL)
    assert.deepEqual(namespaces, [{ path: ['main'], isDefault: true }])
    const objects = await session.catalog.objects(['main'], {}, SIGNAL)
    assert.ok(objects.some((object) => object.name === 'users' && object.kind === 'table' && object.schema === 'main'))
    assert.ok(objects.some((object) => object.name === 'active_users' && object.kind === 'view'))
    assert.ok(objects.some((object) => object.name === 'departments'))
    assert.equal(objects.some((object) => object.name.startsWith('sqlite_')), false)
    // A `kinds` filter admits only the named kinds; an absent filter admits every kind.
    assert.deepEqual((await session.catalog.objects(['main'], { kinds: ['view'] }, SIGNAL)).map((object) => object.name), ['active_users'])
    assert.deepEqual(await session.catalog.objects(['main'], { kinds: ['trigger'] }, SIGNAL), [])

    const users = await session.catalog.describe({ namespace: ['main'], name: 'users' }, SIGNAL)
    assert.equal(users.kind, 'table')
    assert.deepEqual(users.ref, { namespace: ['main'], name: 'users', kind: 'table' })
    // Table-level CHECK constraints and triggers are not read yet.
    assert.deepEqual(users.checkConstraints, [])
    assert.deepEqual(users.triggers, [])
    assert.deepEqual(users.columns.map((column) => column.name), ['id', 'email', 'dept_id', 'name', 'score', 'active', 'payload', 'doubled'])
    const idColumn = users.columns[0]!
    assert.deepEqual(idColumn, { name: 'id', ordinal: 1, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: true, generated: false, identity: true })
    const emailColumn = users.columns[1]!
    assert.equal(emailColumn.nativeType, 'TEXT')
    assert.equal(emailColumn.logicalType, 'text')
    assert.equal(emailColumn.nullable, false)
    assert.equal(emailColumn.editable, true)
    assert.equal(emailColumn.identity, false)
    assert.equal(users.columns[2]!.nullable, true)
    assert.equal(users.columns[4]!.logicalType, 'number')
    assert.equal(users.columns[5]!.logicalType, 'bool')
    assert.equal(users.columns[6]!.logicalType, 'bytes')
    const doubled = users.columns[7]!
    assert.equal(doubled.generated, true)
    assert.equal(doubled.editable, false)
    assert.equal(doubled.identity, false)

    assert.equal(users.rowIdentity.kind, 'primary-key')
    assert.deepEqual(users.rowIdentity.columns, ['id'])
    const primary = users.indexes.find((index) => index.kind === 'primary')
    assert.ok(primary)
    assert.deepEqual(primary.columns, [{ name: 'id', position: 1 }])
    assert.deepEqual(columnsOf(primary), ['id'])
    const uniqueEmail = users.indexes.find((index) => index.kind === 'unique' && columnsOf(index).includes('email'))
    assert.ok(uniqueEmail)
    assert.deepEqual(uniqueEmail.columns, [{ name: 'email', position: 1 }])
    const deptIndex = users.indexes.find((index) => index.name === 'idx_users_dept')
    assert.ok(deptIndex)
    assert.equal(deptIndex.kind, 'nonUnique')
    assert.deepEqual(deptIndex.columns, [{ name: 'dept_id', position: 1 }])
    // Key columns carry their 1-based position in the index, in key order.
    const composite = users.indexes.find((index) => index.name === 'idx_users_dept_name')
    assert.ok(composite)
    assert.deepEqual(composite.columns, [{ name: 'dept_id', position: 1 }, { name: 'name', position: 2 }])
    assert.deepEqual(columnsOf(composite), ['dept_id', 'name'])
    const partial = users.indexes.find((index) => index.name === 'idx_users_name')
    assert.ok(partial)
    assert.equal(partial.kind, 'unique')
    assert.equal(partial.partial, true)
    assert.deepEqual(users.foreignKeys, [{
      name: 'fk_0', columns: ['dept_id'], references: { namespace: ['main'], table: 'departments', columns: ['id'] },
    }])

    const noPk = await session.catalog.describe({ namespace: ['main'], name: 'no_pk' }, SIGNAL)
    assert.deepEqual(noPk.rowIdentity, { kind: 'rowid', columns: ['rowid'] })
    assert.deepEqual(noPk.columns.map((column) => column.name), ['a', 'b', 'rowid'])
    assert.deepEqual(noPk.columns[2], { name: 'rowid', ordinal: 3, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: true })
    const kv = await session.catalog.describe({ namespace: ['main'], name: 'kv' }, SIGNAL)
    assert.deepEqual(kv.rowIdentity, { kind: 'primary-key', columns: ['k'] })
    assert.equal(kv.columns[0]!.identity, false)
    assert.equal(kv.columns[0]!.nullable, false)
    const view = await session.catalog.describe({ namespace: ['main'], name: 'active_users' }, SIGNAL)
    assert.equal(view.kind, 'view')
    assert.deepEqual(view.rowIdentity, { kind: 'none', columns: [] })
    assert.equal(view.columns.every((column) => column.editable === false), true)
    assert.deepEqual(view.indexes, [])
    assert.deepEqual(view.foreignKeys, [])
    assert.deepEqual(view.checkConstraints, [])
    assert.deepEqual(view.triggers, [])

    const ddl = await session.catalog.ddl({ namespace: ['main'], name: 'users' }, SIGNAL)
    assert.match(ddl, /^CREATE TABLE users/)
    // A missing object is a data error (not-found), never a session-level unknown that the Host treats as fatal.
    await assert.rejects(session.catalog.describe({ namespace: ['main'], name: 'missing_table' }, SIGNAL),
      (error: unknown) => isDriverError(error) && error.kind === 'not-found' && error.driverCode === 'SQLITE_NOTFOUND')
    await assert.rejects(session.catalog.ddl({ namespace: ['main'], name: 'missing_table' }, SIGNAL),
      (error: unknown) => isDriverError(error) && error.kind === 'not-found')

    const found = await session.catalog.search('user', ['main'], 10, {}, SIGNAL)
    assert.ok(found.some((object) => object.name === 'users'))
    assert.ok(found.some((object) => object.name === 'active_users'))
    assert.equal(found.some((object) => object.name === 'departments'), false)
    const limited = await session.catalog.search('user', undefined, 1, {}, SIGNAL)
    assert.equal(limited.length, 1)
    const literalPercent = await session.catalog.search('100%', ['main'], 10, {}, SIGNAL)
    assert.deepEqual(literalPercent.map((object) => object.name), ['rate_100%'])
    const injection = await session.catalog.search("' OR 1=1 --", ['main'], 10, {}, SIGNAL)
    assert.deepEqual(injection, [])
    // The `kinds` filter applies to search too.
    assert.deepEqual((await session.catalog.search('user', ['main'], 10, { kinds: ['view'] }, SIGNAL)).map((object) => object.name), ['active_users'])
    assert.deepEqual(await session.catalog.search('user', ['main'], 10, { kinds: ['sequence'] }, SIGNAL), [])

    // Bound table-valued PRAGMA functions cover attached databases too.
    const attached = join(dir, 'attached.db')
    await session.execute(exec('ATTACH DATABASE ? AS aux', { params: [{ kind: 'text', value: attached }] }))
    await session.execute(exec('CREATE TABLE aux.extra (id INTEGER PRIMARY KEY)'))
    const allNamespaces = await session.catalog.namespaces(SIGNAL)
    assert.deepEqual(allNamespaces.find((namespace) => namespace.path[0] === 'aux'), { path: ['aux'] })
    assert.deepEqual(allNamespaces.find((namespace) => namespace.isDefault === true), { path: ['main'], isDefault: true })
    const auxObjects = await session.catalog.objects(['aux'], {}, SIGNAL)
    assert.deepEqual(auxObjects.map((object) => object.name), ['extra'])
  } finally {
    await session.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('data.edit builds parameterised insert/update/delete, safe previews and rowid keys', async () => {
  const { dir, path } = tempDatabase((db) => {
    db.exec('CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL, score REAL, avatar BLOB)')
    db.exec("INSERT INTO people (id, name, score) VALUES (1, 'Ada', 9.5)")
    db.exec('CREATE TABLE notes (body TEXT)')
    db.exec("INSERT INTO notes (body) VALUES ('first'), ('second')")
  })
  const runtime = createSqliteRuntime()
  const session = await connect(runtime, path)
  try {
    const people = await session.catalog.describe({ namespace: ['main'], name: 'people' }, SIGNAL)
    const insert = await session.edit.build({
      table: { namespace: ['main'], name: 'people' }, columns: people.columns, rowIdentity: people.rowIdentity,
      operation: { kind: 'insert', values: {
        name: { kind: 'text', value: "O'Brien'); DROP TABLE people; --" },
        score: { kind: 'number', value: 1.5 },
        avatar: { kind: 'bytes', base64: 'AQID', length: 3 },
      } },
    })
    assert.equal(insert.statements.length, 1)
    const insertStatement = insert.statements[0]!
    assert.equal(insertStatement.sql, 'INSERT INTO "main"."people" ("name", "score", "avatar") VALUES (?, ?, ?)')
    assert.deepEqual(insertStatement.params, [
      { kind: 'text', value: "O'Brien'); DROP TABLE people; --" }, { kind: 'number', value: 1.5 }, { kind: 'bytes', base64: 'AQID', length: 3 },
    ])
    assert.equal(insertStatement.preview.includes('?'), false)
    assert.ok(insertStatement.preview.includes("'O''Brien''); DROP TABLE people; --'"))
    assert.ok(insertStatement.preview.includes("X'010203'"))
    assert.match(insertStatement.summary, /插入/)
    assert.ok(insertStatement.summary.includes('people'))

    const appliedInsert = statusOf(await session.execute(exec(insertStatement.sql, { params: insertStatement.params })))
    assert.equal(appliedInsert.affectedRows, 1)
    assert.equal(appliedInsert.insertId, '2')
    const afterInsert = rowsOf(await session.execute(exec('SELECT name, score, avatar FROM people WHERE id = 2')))
    assert.deepEqual(afterInsert.rows[0]![0], { kind: 'text', value: "O'Brien'); DROP TABLE people; --" })
    assert.deepEqual(afterInsert.rows[0]![2], { kind: 'bytes', base64: 'AQID', length: 3 })

    const update = await session.edit.build({
      table: { namespace: ['main'], name: 'people' }, columns: people.columns, rowIdentity: people.rowIdentity,
      operation: { kind: 'update', key: { id: { kind: 'int64', value: '2' } }, values: { name: { kind: 'text', value: "Ada's" }, score: { kind: 'number', value: 10.25 } } },
    })
    const updateStatement = update.statements[0]!
    assert.equal(updateStatement.sql, 'UPDATE "main"."people" SET "name" = ?, "score" = ? WHERE "id" = ?')
    assert.deepEqual(updateStatement.params, [
      { kind: 'text', value: "Ada's" }, { kind: 'number', value: 10.25 }, { kind: 'int64', value: '2' },
    ])
    assert.equal(updateStatement.preview, `UPDATE "main"."people" SET "name" = 'Ada''s', "score" = 10.25 WHERE "id" = 2`)
    assert.match(updateStatement.summary, /更新/)
    assert.equal(statusOf(await session.execute(exec(updateStatement.sql, { params: updateStatement.params }))).affectedRows, 1)
    const afterUpdate = rowsOf(await session.execute(exec('SELECT name, score FROM people WHERE id = 2')))
    assert.deepEqual(afterUpdate.rows[0], [{ kind: 'text', value: "Ada's" }, { kind: 'number', value: 10.25 }])

    const del = await session.edit.build({
      table: { namespace: ['main'], name: 'people' }, columns: people.columns, rowIdentity: people.rowIdentity,
      operation: { kind: 'delete', key: { id: { kind: 'int64', value: '2' } } },
    })
    const deleteStatement = del.statements[0]!
    assert.equal(deleteStatement.sql, 'DELETE FROM "main"."people" WHERE "id" = ?')
    assert.deepEqual(deleteStatement.params, [{ kind: 'int64', value: '2' }])
    assert.equal(deleteStatement.preview, 'DELETE FROM "main"."people" WHERE "id" = 2')
    assert.match(deleteStatement.summary, /删除/)
    assert.equal(statusOf(await session.execute(exec(deleteStatement.sql, { params: deleteStatement.params }))).affectedRows, 1)
    assert.equal(valueOf(rowsOf(await session.execute(exec('SELECT count(*) FROM people'))).rows[0]![0]), '1')

    const notes = await session.catalog.describe({ namespace: ['main'], name: 'notes' }, SIGNAL)
    assert.deepEqual(notes.rowIdentity, { kind: 'rowid', columns: ['rowid'] })
    const rowidUpdate = await session.edit.build({
      table: { namespace: ['main'], name: 'notes' }, columns: notes.columns, rowIdentity: notes.rowIdentity,
      operation: { kind: 'update', key: { rowid: { kind: 'int64', value: '2' } }, values: { body: { kind: 'text', value: 'changed' } } },
    })
    assert.equal(rowidUpdate.statements[0]!.sql, 'UPDATE "main"."notes" SET "body" = ? WHERE "rowid" = ?')
    assert.deepEqual(rowidUpdate.statements[0]!.params, [{ kind: 'text', value: 'changed' }, { kind: 'int64', value: '2' }])
    assert.equal(statusOf(await session.execute(exec(rowidUpdate.statements[0]!.sql, { params: rowidUpdate.statements[0]!.params }))).affectedRows, 1)
    const noteRows = rowsOf(await session.execute(exec('SELECT body FROM notes ORDER BY rowid')))
    assert.deepEqual(noteRows.rows.map((row) => valueOf(row[0])), ['first', 'changed'])

    await assert.rejects(session.edit.build({
      table: { namespace: ['main'], name: 'notes' }, columns: notes.columns, rowIdentity: { kind: 'none', columns: [] },
      operation: { kind: 'delete', key: { rowid: { kind: 'int64', value: '1' } } },
    }), (error: unknown) => runtime.classifyError(error).kind === 'unsupported')
  } finally {
    await session.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('probe reflects access mode, read-only is enforced by SQLite, and :memory: is per-session', async () => {
  const { dir, path } = tempDatabase((db) => { db.exec("CREATE TABLE items (v TEXT); INSERT INTO items VALUES ('one')") })
  const runtime = createSqliteRuntime()
  let rw: SqliteSession | undefined
  let ro: SqliteSession | undefined
  try {
    rw = await connect(runtime, path, { access: 'read-write' })
    const probe = await rw.probe(SIGNAL)
    assert.match(probe.serverVersion, /^\d+\.\d+/)
    assert.equal(probe.facts.readOnlyEnforcement, 'policy-only')
    assert.equal(probe.facts.stringEscapes, 'standard')
    assert.deepEqual(Object.keys(probe.features).sort(), Object.keys(featureDeclarations).sort())
    for (const [id, state] of Object.entries(probe.features)) {
      assert.equal(state.state, 'supported', `${id} probe state`)
      const declared = featureDeclarations[id]!
      assert.equal(declared.available, true)
      if (declared.limits !== undefined) assert.deepEqual((state as { limits?: unknown }).limits, declared.limits)
    }
    assert.equal((rw as DriverSession).facets.planner, undefined)
    assert.equal((rw as DriverSession).facets.sessions, undefined)
    assert.equal(rw.catalog.routines, undefined)
    assert.equal(rw.catalog.routineSource, undefined)

    ro = await connect(runtime, path, { access: 'read-only' })
    const roProbe = await ro.probe(SIGNAL)
    assert.equal(roProbe.facts.readOnlyEnforcement, 'server')
    assert.equal(roProbe.facts.stringEscapes, 'standard')
    const read = rowsOf(await ro.execute(exec('SELECT v FROM items')))
    assert.deepEqual(read.rows[0]![0], { kind: 'text', value: 'one' })
    await assert.rejects(ro.execute(exec("INSERT INTO items VALUES ('two')")), (error: unknown) => {
      const classified = runtime.classifyError(error)
      return classified.kind === 'permission' && classified.driverCode === 'SQLITE_READONLY'
    })
    await assert.rejects(ro.execute(exec('CREATE TABLE nope (a TEXT)')), (error: unknown) => runtime.classifyError(error).kind === 'permission')

    const memoryA = await connect(runtime, ':memory:')
    const memoryB = await connect(runtime, ':memory:')
    try {
      await memoryA.execute(exec('CREATE TABLE only_a (v TEXT)'))
      await memoryA.execute(exec("INSERT INTO only_a VALUES ('a')"))
      assert.equal(valueOf(rowsOf(await memoryA.execute(exec('SELECT count(*) FROM only_a'))).rows[0]![0]), '1')
      await assert.rejects(memoryB.execute(exec('SELECT * FROM only_a')))
      const count = rowsOf(await memoryB.execute(exec('SELECT count(*) FROM sqlite_master')))
      assert.deepEqual(count.rows[0]![0], { kind: 'int64', value: '0' })
    } finally { await memoryA.close(); await memoryB.close() }
  } finally {
    await rw?.close()
    await ro?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('driver contract suite: manifest, probe and facets agree on a real file database', async () => {
  const { dir, path } = tempDatabase((db) => {
    db.exec("CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT INTO people VALUES (1, 'Ada'), (2, 'Bo'), (3, 'Cy'), (4, 'Di')")
    db.exec('CREATE VIEW adults AS SELECT id FROM people')
  })
  const runtime = createSqliteRuntime()
  const sessions: SqliteSession[] = []
  try {
    const report = await runContractSuite(contribution, {
      connect: async () => { const session = await connect(runtime, path); sessions.push(session); return session },
      samples: {
        execute: { sql: 'SELECT id, name FROM people' },
        namespace: ['main'],
        describe: { namespace: ['main'], name: 'people' },
        ddl: { namespace: ['main'], name: 'people' },
        search: { text: 'peo', namespace: ['main'], limit: 5 },
        // More rows than the suite's 2-row pages, so the cursor continuation is exercised to exhaustion.
        longRead: 'SELECT id, name FROM people ORDER BY id',
        edit: {
          table: { namespace: ['main'], name: 'people' },
          columns: [{ name: 'id', ordinal: 1, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: true, generated: false, identity: false }],
          rowIdentity: { columns: ['id'], kind: 'primary-key' },
          operation: { kind: 'update', key: { id: { kind: 'int64', value: '1' } }, values: { id: { kind: 'int64', value: '2' } } },
        },
      },
    })
    assert.equal(report.length, 1)
    assert.equal(report[0]!.productId, 'sqlite')
    assert.match(report[0]!.serverVersion, /^\d+\.\d+/)
    assert.deepEqual(report[0]!.features.map((feature) => feature.id).sort(), Object.keys(featureDeclarations).sort())
    for (const feature of report[0]!.features) {
      assert.equal(feature.facet, 'present', feature.id)
      assert.equal(feature.probeState, 'supported', feature.id)
    }
    for (const id of ['query.execute', 'result.continue', 'transaction.managed', 'catalog.browse', 'catalog.ddl', 'catalog.search', 'data.edit']) {
      assert.equal(report[0]!.features.find((feature) => feature.id === id)?.exercised, true, `${id} should be exercised`)
    }
    // Declared-absent facets stay absent; the suite never invents them.
    assert.equal((sessions[0] as DriverSession).facets.planner, undefined)
    assert.equal((sessions[0] as DriverSession).facets.sessions, undefined)
  } finally {
    for (const session of sessions) await session.close().catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})
