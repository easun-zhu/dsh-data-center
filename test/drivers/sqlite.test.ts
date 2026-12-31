import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  contribution, featureDeclarations, manifest, productManifest, type DriverPackContext,
} from '../../packages/driver-sqlite/src/index.ts'
import { busyTimeoutFromOptions, createSqliteRuntime, isUriFilename } from '../../packages/driver-sqlite/src/runtime.ts'
import { sqliteDialect } from '../../packages/driver-sqlite/src/dialect.ts'
import { declaredTypeBounds, sqliteValueCodec } from '../../packages/driver-sqlite/src/values.ts'
import { checkErrorSamples, checkLexicalSamples, checkOutcome, runContractSuite } from '@dsh-data-center/driver-sdk/contract'
import {
  isDriverError, validateManifest, type ConnectRequest, type DriverSession, type ProductRuntime,
  type StatementOutcome,
} from '@dsh-data-center/driver-sdk/runtime'
import { driverId, driverManifestSchema, productId, type ResultSet } from '@dsh-data-center/driver-sdk/wire'
import { splitSqlBoundaries } from '@dsh-data-center/driver-sdk/sql'
import type { SqliteExecuteRequest, SqliteSession } from '../../packages/driver-sqlite/src/session.ts'
import { resolveRunnerScript } from '../../packages/driver-sqlite/src/runner-client.ts'
import { errorSamples, lexicalSamples, sqliteError } from './sqlite-samples.ts'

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

function connectRequest(path: string, overrides: Partial<ConnectRequest> = {}, options: Record<string, unknown> = {}): ConnectRequest {
  return {
    connectionId: 'test-connection', revision: 1, driverId: driverId('sqlite'), productId: productId('sqlite'),
    options: { path, ...options }, secrets: {}, namespace: ['main'], access: 'read-write',
    // The runner's default connect budget: spawning a strip-types child can take a while on a loaded machine.
    timeouts: { connectMs: 15000, statementMs: 20000 }, signal: SIGNAL, ...overrides,
  }
}

async function connect(runtime: ProductRuntime, path: string, overrides: Partial<ConnectRequest> = {}, options: Record<string, unknown> = {}): Promise<SqliteSession> {
  return await runtime.connect(connectRequest(path, overrides, options)) as SqliteSession
}

function exec(sql: string, overrides: Partial<SqliteExecuteRequest> = {}): SqliteExecuteRequest {
  return { sql, maxRows: 100, fetchSize: 100, offset: 0, continuable: false, signal: SIGNAL, ...overrides }
}

/** The failure of a statement as the classifier reports it. */
async function failureOf(promise: Promise<unknown>): Promise<ReturnType<ProductRuntime['classifyError']>> {
  const error = await promise.then(() => undefined, (reason: unknown) => reason)
  assert.ok(error instanceof Error, 'the statement should have failed')
  return createSqliteRuntime().classifyError(error)
}

test('manifest, contribution, plugin registration and connection validation', async () => {
  assert.equal(driverManifestSchema.safeParse(manifest).success, true)
  assert.deepEqual(validateManifest(manifest, new Set(Object.keys(featureDeclarations))), [])
  assert.equal(manifest.apiVersion, 3)
  assert.equal(manifest.id, 'sqlite')
  assert.equal(manifest.version, '1.0.1')
  assert.ok(manifest.label && typeof manifest.label === 'object' && manifest.label.zh.length > 0)
  assert.equal(productManifest.id, 'sqlite')
  assert.equal(productManifest.label && typeof productManifest.label === 'object' && productManifest.label.zh, 'SQLite 数据库')

  const product = manifest.products[0]!
  // The file path is not a namespace field; main/temp/ATTACH databases are discovered dynamically.
  assert.deepEqual(product.namespaces, [])
  assert.deepEqual(product.fields.map((field) => field.key), ['path', 'busyTimeoutMs'])
  assert.equal(product.fields[0]!.kind, 'path')
  assert.equal(product.fields[0]!.required, true)
  // `busy_timeout` is a connection field: 0 is honoured (fail at once), the default is 5000 ms.
  assert.deepEqual(
    { kind: product.fields[1]!.kind, default: product.fields[1]!.default, min: product.fields[1]!.min, max: product.fields[1]!.max },
    { kind: 'integer', default: 5000, min: 0, max: 600000 },
  )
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
  assert.deepEqual(product.authoring.blockOpeners, ['BEGIN', 'CASE'])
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
  assert.deepEqual(
    splitSqlBoundaries('CREATE TRIGGER t AFTER INSERT ON x BEGIN UPDATE x SET loop = loop + 1, repeat = repeat + 1; END; SELECT 1;', product.authoring)
      .map((range) => range.sql),
    ['CREATE TRIGGER t AFTER INSERT ON x BEGIN UPDATE x SET loop = loop + 1, repeat = repeat + 1; END', 'SELECT 1'],
  )

  for (const id of ['query.execute', 'query.cancel', 'result.continue', 'transaction.managed', 'catalog.browse', 'catalog.ddl', 'catalog.search', 'data.edit']) {
    assert.equal(product.features[id]?.available, true, `${id} should be declared available`)
  }
  assert.deepEqual(product.features['query.cancel']?.limits, { mode: 'destroy-session' })
  assert.deepEqual(product.features['result.continue']?.limits, { mode: 'cursor' })
  // SQLite is serializable by nature: native savepoints are available, no read-only begin.
  assert.deepEqual(product.features['transaction.managed']?.limits, { isolations: ['serializable'], savepoints: true, readOnlyBegin: false })
  assert.deepEqual(product.features['data.edit']?.limits, { batchInsert: true, rowidAliases: ['rowid', '_rowid_', 'oid'] })
  for (const id of ['query.execute', 'catalog.browse', 'catalog.ddl', 'catalog.search']) {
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

  // `busyTimeoutMs`: 0 is a value, anything unusable falls back to the default, the manifest maximum clamps.
  assert.equal(busyTimeoutFromOptions({}), 5000)
  assert.equal(busyTimeoutFromOptions(undefined), 5000)
  assert.equal(busyTimeoutFromOptions({ busyTimeoutMs: 0 }), 0)
  assert.equal(busyTimeoutFromOptions({ busyTimeoutMs: 1234.9 }), 1234)
  assert.equal(busyTimeoutFromOptions({ busyTimeoutMs: '2000' }), 5000)
  assert.equal(busyTimeoutFromOptions({ busyTimeoutMs: -1 }), 5000)
  assert.equal(busyTimeoutFromOptions({ busyTimeoutMs: 9999999 }), 600000)

  const missing = join(tmpdir(), `dsh-sqlite-missing-${process.pid}-${Date.now()}.db`)
  assert.equal((await runtime.validateConnection({ driverId: 'sqlite', productId: 'sqlite', options: { path: '   ' }, readOnly: false }))[0]?.path, 'path')
  assert.ok((await runtime.validateConnection({ driverId: 'sqlite', productId: 'sqlite', options: { path: missing }, readOnly: false })).length > 0)
  assert.deepEqual(await runtime.validateConnection({ driverId: 'sqlite', productId: 'sqlite', options: { path: ':memory:' }, readOnly: false }), [])
  // A `file:` name is a URI filename SQLite interprets itself (`mode=ro`, `cache=shared`): no existence check up front.
  assert.equal(isUriFilename('file:data.db?mode=ro'), true)
  assert.equal(isUriFilename('FILE:data.db'), true)
  assert.equal(isUriFilename('data.db'), false)
  assert.deepEqual(await runtime.validateConnection({ driverId: 'sqlite', productId: 'sqlite', options: { path: 'file:/no/such/dir/x.db' }, readOnly: false }), [])
  // A missing plain file fails the open with SQLite's own code at the open stage: the connection is refused.
  const opened = await runtime.connect(connectRequest(missing)).then(() => undefined, (error: unknown) => runtime.classifyError(error))
  assert.equal(opened?.kind, 'disconnect')
  assert.equal(opened?.driverCode, 'SQLITE_CANTOPEN')
  assert.match(opened?.message ?? '', /does not exist/)
})

test('runner resolution prefers the bundled sqlite-runner.js and never the non-existent runner.js', () => {
  const script = resolveRunnerScript()
  assert.equal(script.url.pathname.endsWith('runner.ts'), true, 'a source checkout resolves the TypeScript runner')
  assert.ok(script.execArgv.includes('--experimental-strip-types'))
})

test('dialect, ValueCodec, declared types and the error sample table', () => {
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
  // A wider-than-INTEGER literal must not silently become a REAL value in exports/previews.
  assert.equal(sqliteDialect.literal({ kind: 'int64', value: '9223372036854775808' }), undefined)
  assert.equal(sqliteDialect.literal({ kind: 'int64', value: '-9223372036854775809' }), undefined)
  assert.equal(sqliteDialect.literal({ kind: 'int64', value: '9223372036854775807' }), '9223372036854775807')

  // Native values and the runner's JSON wire cells (RawCell) both decode to the canonical cell.
  const integer = { nativeType: 'INTEGER', logicalType: 'integer' as const }
  const real = { nativeType: 'REAL', logicalType: 'number' as const }
  assert.deepEqual(sqliteValueCodec.decode(9007199254740993n, integer), { kind: 'int64', value: '9007199254740993' })
  assert.deepEqual(sqliteValueCodec.decode({ $int64: '-5' }, integer), { kind: 'int64', value: '-5' })
  assert.deepEqual(sqliteValueCodec.decode(3.5, real), { kind: 'number', value: 3.5 })
  // IEEE specials are their own kind (by name on the wire); a finite value stays a number.
  assert.deepEqual(sqliteValueCodec.decode(Infinity, real), { kind: 'float-special', value: 'Infinity' })
  assert.deepEqual(sqliteValueCodec.decode(NaN, real), { kind: 'float-special', value: 'NaN' })
  assert.deepEqual(sqliteValueCodec.decode({ $float: '-Infinity' }, real), { kind: 'float-special', value: '-Infinity' })
  assert.deepEqual(sqliteValueCodec.decode('hex:00ff', { nativeType: 'TEXT', logicalType: 'text' }), { kind: 'text', value: 'hex:00ff' })
  // Truncated cells carry `truncated: true` exactly as the runner cut them (text and bytes).
  assert.deepEqual(sqliteValueCodec.decode({ $text: 'ab', truncated: true }, { nativeType: 'TEXT', logicalType: 'text' }), { kind: 'text', value: 'ab', truncated: true })
  assert.deepEqual(sqliteValueCodec.decode({ $bytes: 'AQID', truncated: true }, { nativeType: 'BLOB', logicalType: 'bytes' }), { kind: 'bytes', base64: 'AQID', length: 3, truncated: true })
  assert.deepEqual(sqliteValueCodec.decode({ $opaque: 'x' }, { nativeType: 'WEIRD', logicalType: 'unknown' }), { kind: 'opaque', typeName: 'WEIRD', display: 'x' })
  // SQLite stores JSON as text: a JSON column keeps the server's own text, a TEXT column stays text.
  assert.deepEqual(sqliteValueCodec.decode('{"a": 1}', { nativeType: 'JSON', logicalType: 'json' }), { kind: 'json', raw: '{"a": 1}' })
  assert.deepEqual(sqliteValueCodec.decode(null, { nativeType: 'TEXT', logicalType: 'text' }), { kind: 'null' })
  assert.deepEqual(sqliteValueCodec.decode(new Uint8Array([1, 2, 3]), { nativeType: 'BLOB', logicalType: 'bytes' }), { kind: 'bytes', base64: 'AQID', length: 3 })
  assert.deepEqual(sqliteValueCodec.decode(42n, { nativeType: 'BOOLEAN', logicalType: 'bool' }), { kind: 'int64', value: '42' })

  // Encoding produces the runner's JSON wire parameter: int64 as decimal text, bytes as base64.
  assert.deepEqual(sqliteValueCodec.encode({ kind: 'int64', value: '9007199254740993' }), { $int64: '9007199254740993' })
  assert.deepEqual(sqliteValueCodec.encode({ kind: 'bytes', base64: 'AQID', length: 3 }), { $bytes: 'AQID' })
  // The JSON cell binds its raw text exactly (whitespace and large integers preserved).
  assert.equal(sqliteValueCodec.encode({ kind: 'json', raw: '{"a": 12345678901234567890,  "b": 2}' }), '{"a": 12345678901234567890,  "b": 2}')
  assert.equal(sqliteValueCodec.encode({ kind: 'null' }), null)
  assert.equal(sqliteValueCodec.encode({ kind: 'bool', value: false }), 0)
  assert.equal(sqliteValueCodec.encode({ kind: 'text', value: '"' }), '"')
  assert.equal(sqliteValueCodec.encode({ kind: 'decimal', value: '-12.50' }), '-12.50')
  assert.throws(() => sqliteValueCodec.encode({ kind: 'int64', value: '9223372036854775808' }),
    (error: unknown) => isDriverError(error) && error.kind === 'data' && error.driverCode === 'DC_INT64_RANGE')
  assert.throws(() => sqliteValueCodec.encode({ kind: 'number', value: Number.POSITIVE_INFINITY }),
    (error: unknown) => isDriverError(error) && error.kind === 'protocol')
  assert.throws(() => sqliteValueCodec.encode({ kind: 'opaque', typeName: 'X', display: 'x' }),
    (error: unknown) => isDriverError(error) && error.kind === 'unsupported' && error.driverCode === 'DC_OPAQUE_PARAMETER')

  // Declared types carry their numbers; SQLite ignores them for storage but the Client shows them.
  assert.deepEqual(declaredTypeBounds('DECIMAL(10,2)'), { precision: 10, scale: 2 })
  assert.deepEqual(declaredTypeBounds('NUMERIC(8, 3)'), { precision: 8, scale: 3 })
  assert.deepEqual(declaredTypeBounds('VARCHAR(50)'), { length: 50 })
  assert.deepEqual(declaredTypeBounds('CHAR(5)'), { length: 5 })
  assert.deepEqual(declaredTypeBounds('INT(11)'), { precision: 11 })
  assert.deepEqual(declaredTypeBounds('INTEGER'), {})
  assert.deepEqual(declaredTypeBounds('DECIMAL(10,x)'), {})

  // Errors raised by the real engine classify through the same table as the faked samples.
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
    assert.deepEqual(constraintClass.details, { constraint: 'c.v', table: 'c', column: 'v' })
  } finally { db.close() }

  // The sample table (≥ 12 entries) is the classifier's contract in the suite and here.
  assert.ok(errorSamples.length >= 12, `error samples: ${errorSamples.length}`)
  assert.deepEqual(checkErrorSamples(runtime.classifyError, errorSamples), [])
  assert.ok(lexicalSamples.length >= 30, `lexical samples: ${lexicalSamples.length}`)
  assert.deepEqual(checkLexicalSamples(productManifest.authoring, lexicalSamples), [])

  const busy = runtime.classifyError(sqliteError('database is locked', 5))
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
  // Extended codes keep their own name; the primary code decides the kind.
  assert.equal(runtime.classifyError(sqliteError('UNIQUE constraint failed: t.a', 2067)).driverCode, 'SQLITE_CONSTRAINT_UNIQUE')
  assert.equal(runtime.classifyError(sqliteError('database is locked', 773)).kind, 'transient')
})

test('execute streams canonical cells, binds bytes/int64, and reports per-statement command counts', async () => {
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
    // Plain column references say where they come from; the declared type's numbers ride along.
    assert.deepEqual(selected.columns[0]!.source, { namespace: 'main', table: 'items', column: 'id' })
    assert.equal(selected.columns[7]!.precision, 10)
    assert.equal(selected.columns[7]!.scale, 2)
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
    // An expression column has no source and no declared numbers; a plain column beside it keeps both.
    const computed = rowsOf(await session.execute(exec('SELECT id + 1 AS nxt, amount FROM items')))
    assert.equal(computed.columns[0]!.source, undefined)
    assert.equal(computed.columns[0]!.precision, undefined)
    assert.deepEqual(computed.columns[1]!.source, { namespace: 'main', table: 'items', column: 'amount' })
    assert.equal(computed.columns[1]!.precision, 10)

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
    // A JSON parameter round-trips as its raw text, whitespace and all.
    const raw = '{ "k": 12345678901234567890,  "list": [1, 2.5, "x"] }'
    const jsonStatus = statusOf(await session.execute(exec('UPDATE items SET doc = ? WHERE id = ?', { params: [{ kind: 'json', raw }, { kind: 'int64', value: '2' }] })))
    assert.equal(jsonStatus.commandTag, 'UPDATE')
    assert.equal(jsonStatus.affectedRows, 1)
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT doc FROM items WHERE id = 2'))).rows[0], [{ kind: 'json', raw }])
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT json_extract(doc, \'$.list[1]\') AS n FROM items WHERE id = 2'))).rows[0], [{ kind: 'number', value: 2.5 }])
    const updated = statusOf(await session.execute(exec('UPDATE items SET txt = ? WHERE id = ?', { params: [{ kind: 'text', value: 'changed' }, { kind: 'int64', value: '2' }] })))
    assert.equal(updated.commandTag, 'UPDATE')
    assert.equal(updated.affectedRows, 1)
    // A statement that matches nothing reports zero rows, never the previous statement's count.
    const untouched = statusOf(await session.execute(exec("UPDATE items SET txt = 'x' WHERE id = 999")))
    assert.equal(untouched.affectedRows, 0)
    const replaced = statusOf(await session.execute(exec('REPLACE INTO items (id, txt) VALUES (?, ?)', { params: [{ kind: 'int64', value: '2' }, { kind: 'text', value: 'replaced' }] })))
    assert.equal(replaced.commandTag, 'REPLACE')
    assert.equal(replaced.affectedRows, 1)
    const deleted = statusOf(await session.execute(exec('DELETE FROM items WHERE id = ?', { params: [{ kind: 'int64', value: '2' }] })))
    assert.equal(deleted.commandTag, 'DELETE')
    assert.equal(deleted.affectedRows, 1)
    assert.equal(deleted.insertId, undefined)
    // DDL is a status too, with the leading keyword as its tag. `changes()` would echo the previous
    // DML after a DDL statement; the status is this statement's own count (0) and no insert id.
    const created = statusOf(await session.execute(exec('CREATE TABLE spare (id INTEGER PRIMARY KEY)')))
    assert.equal(created.commandTag, 'CREATE')
    assert.equal(created.affectedRows, 0)
    assert.equal(created.insertId, undefined)
    const pragma = statusOf(await session.execute(exec('PRAGMA foreign_keys = ON')))
    assert.deepEqual({ tag: pragma.commandTag, rows: pragma.affectedRows }, { tag: 'PRAGMA', rows: 0 })
    // A leading comment is trivia: the tag is the first keyword after it.
    assert.equal(rowsOf(await session.execute(exec('/* lead */ -- note\n  SELECT 1 AS one'))).commandTag, 'SELECT')

    // DML with RETURNING yields its rows plus a companion status carrying the direct row count.
    const returningOutcome = await session.execute(exec("INSERT INTO items (txt) VALUES ('r1') RETURNING id, txt"))
    assert.equal(returningOutcome.results.length, 2)
    const returning = rowsOf(returningOutcome)
    assert.equal(returning.commandTag, 'INSERT')
    assert.deepEqual(returning.columns.map((column) => column.name), ['id', 'txt'])
    assert.deepEqual(returning.rows, [[{ kind: 'int64', value: '3' }, { kind: 'text', value: 'r1' }]])
    const returningStatus = returningOutcome.results[1]
    assert.equal(returningStatus?.kind, 'status')
    if (returningStatus?.kind !== 'status') throw new Error('RETURNING must carry a companion status')
    assert.deepEqual([returningStatus.commandTag, returningStatus.affectedRows, returningStatus.insertId], ['INSERT', 1, '3'])
    const withOutcome = await session.execute(exec("WITH c(v) AS (SELECT 'w1') INSERT INTO items (txt) SELECT v FROM c RETURNING id"))
    const withReturning = rowsOf(withOutcome)
    assert.deepEqual(withReturning.rows, [[{ kind: 'int64', value: '4' }]])
    assert.equal(withReturning.hasMore, false)
    assert.equal(withReturning.commandTag, 'INSERT')
    assert.equal(withOutcome.results[1]?.kind, 'status')
    if (withOutcome.results[1]?.kind !== 'status') throw new Error('WITH … RETURNING must carry a companion status')
    assert.deepEqual([withOutcome.results[1].commandTag, withOutcome.results[1].affectedRows, withOutcome.results[1].insertId], ['INSERT', 1, '4'])
    // `replace` is a legal unquoted CTE name: it must not be mistaken for REPLACE DML.
    const cteNamedReplace = await session.execute(exec('WITH replace AS (SELECT 7 AS n) SELECT n FROM replace'))
    assert.equal(rowsOf(cteNamedReplace).commandTag, 'SELECT')
    assert.equal(cteNamedReplace.results.length, 1)
    assert.deepEqual(rowsOf(cteNamedReplace).rows, [[{ kind: 'int64', value: '7' }]])
    const withUpdate = statusOf(await session.execute(exec("WITH c(v) AS (SELECT 'r1') UPDATE items SET txt = v FROM c WHERE txt = 'r1'")))
    assert.deepEqual([withUpdate.commandTag, withUpdate.affectedRows], ['UPDATE', 1])
    const withDelete = statusOf(await session.execute(exec("WITH c(v) AS (SELECT 'never') DELETE FROM items WHERE txt = (SELECT v FROM c)")))
    assert.deepEqual([withDelete.commandTag, withDelete.affectedRows], ['DELETE', 0])
    // A PRAGMA that returns rows is a read; EXPLAIN too.
    assert.deepEqual(rowsOf(await session.execute(exec('PRAGMA table_info(items)'))).columns.map((column) => column.name), ['cid', 'name', 'type', 'notnull', 'dflt_value', 'pk'])
    assert.ok(rowsOf(await session.execute(exec('EXPLAIN QUERY PLAN SELECT * FROM items'))).rows.length >= 1)

    await assert.rejects(session.continuation.fetch({ maxRows: 1, fetchSize: 1, signal: SIGNAL }), (error: unknown) => runtime.classifyError(error).kind === 'unsupported')
    await session.continuation.close()
    await session.continuation.close()
  } finally {
    await session?.close()
    rmSync(dir, { recursive: true, force: true })
  }
  await assert.rejects(session!.execute(exec('SELECT 1')), (error: unknown) => runtime.classifyError(error).kind === 'disconnect')
})

test('multi-statement texts are refused whole, empty texts are data errors, trigger bodies are one statement', async () => {
  const { dir, path } = tempDatabase((db) => { db.exec('CREATE TABLE m (x INTEGER); CREATE TABLE log (n INTEGER); INSERT INTO log VALUES (0)') })
  const runtime = createSqliteRuntime()
  const session = await connect(runtime, path)
  try {
    // Two statements: nothing runs (SQLite itself would silently run only the first).
    const multi = await failureOf(session.execute(exec('INSERT INTO m VALUES (1); INSERT INTO m VALUES (2);')))
    assert.equal(multi.kind, 'unsupported')
    assert.equal(multi.driverCode, 'DC_MULTI_STATEMENT')
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT count(*) AS n FROM m'))).rows[0]![0], { kind: 'int64', value: '0' })
    const ddlDml = await failureOf(session.execute(exec('CREATE TABLE half (x); INSERT INTO half VALUES (1);')))
    assert.equal(ddlDml.driverCode, 'DC_MULTI_STATEMENT')
    assert.deepEqual(rowsOf(await session.execute(exec("SELECT count(*) AS n FROM sqlite_master WHERE name = 'half'"))).rows[0]![0], { kind: 'int64', value: '0' })
    // A lexical error after a valid first statement must not fall back to "let SQLite report it":
    // SQLite would compile the prefix and silently ignore the malformed tail.
    for (const sql of ["INSERT INTO m VALUES (1); SELECT 'unterminated", 'INSERT INTO m VALUES (1); /* unclosed']) {
      const malformedTail = await failureOf(session.execute(exec(sql)))
      assert.equal(malformedTail.kind, 'syntax', JSON.stringify(sql))
      assert.equal(malformedTail.driverCode, 'SQLITE_ERROR', JSON.stringify(sql))
    }
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT count(*) AS n FROM m'))).rows[0]![0], { kind: 'int64', value: '0' })
    // `loop` / `repeat` are valid SQLite identifiers, not PL/SQL block openers. Their trigger body
    // remains one statement, and trailing SQL is still refused instead of being swallowed.
    await session.execute(exec('CREATE TABLE lexnames (loop INTEGER, repeat INTEGER)'))
    const loopTrigger = 'CREATE TRIGGER trg_lex AFTER INSERT ON lexnames BEGIN UPDATE lexnames SET loop=loop+1, repeat=repeat+1 WHERE rowid=new.rowid; END'
    const splitLoop = await failureOf(session.execute(exec(`${loopTrigger}; INSERT INTO lexnames VALUES (5, 6);`)))
    assert.equal(splitLoop.driverCode, 'DC_MULTI_STATEMENT')
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT count(*) AS n FROM lexnames'))).rows[0]![0], { kind: 'int64', value: '0' })
    statusOf(await session.execute(exec(loopTrigger)))
    statusOf(await session.execute(exec('INSERT INTO lexnames VALUES (5, 6)')))
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT loop, repeat FROM lexnames'))).rows,
      [[{ kind: 'int64', value: '6' }, { kind: 'int64', value: '7' }]])
    // Empty comment-only separators before a single real statement are harmless; once the one
    // executable statement starts, any SQLite tail beyond it is refused by the native sourceSQL check.
    assert.deepEqual(rowsOf(await session.execute(exec('/* ; */ ; SELECT 1 AS one'))).rows[0], [{ kind: 'int64', value: '1' }])
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT 1 AS a; -- trailing comment\n/* and a block */'))).rows[0]![0], { kind: 'int64', value: '1' })
    // SQLite also accepts bracket and backtick identifiers. A semicolon inside those identifiers is
    // data, not a boundary; the runner must not mis-split them with a double-quote-only lexer.
    assert.equal(rowsOf(await session.execute(exec('SELECT 1 AS [a;b]'))).columns[0]?.name, 'a;b')
    assert.equal(rowsOf(await session.execute(exec('SELECT 2 AS `a;b`'))).columns[0]?.name, 'a;b')
    // Empty texts: no statement to run.
    for (const sql of ['', '   ', '-- nothing', '/* ; */']) {
      const empty = await failureOf(session.execute(exec(sql)))
      assert.equal(empty.kind, 'data', JSON.stringify(sql))
      assert.equal(empty.driverCode, 'DC_EMPTY_STATEMENT', JSON.stringify(sql))
    }
    // The session stays usable after every refusal above.
    // A trigger body's inner `;` belong to one statement (the splitter's routine rule).
    const trigger = statusOf(await session.execute(exec('CREATE TRIGGER trg AFTER INSERT ON m BEGIN UPDATE log SET n = n + 1; INSERT INTO m VALUES (new.x * 10); END;')))
    assert.equal(trigger.commandTag, 'CREATE')
    assert.equal(trigger.affectedRows, 0)
    const triggeredInsert = statusOf(await session.execute(exec('INSERT INTO m VALUES (1)')))
    assert.equal(triggeredInsert.affectedRows, 1, 'trigger writes must not inflate the direct row count')
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT x FROM m ORDER BY x'))).rows, [[{ kind: 'int64', value: '1' }], [{ kind: 'int64', value: '10' }]])
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT n FROM log'))).rows, [[{ kind: 'int64', value: '1' }]])
    // The whole trigger text is the stored DDL.
    assert.match(await session.catalog.ddl({ namespace: ['main'], name: 'trg' }, SIGNAL), /^CREATE TRIGGER trg AFTER INSERT ON m BEGIN .+ END;?$/)
    // An unterminated literal is rejected at the boundary before SQLite can prepare a prefix.
    const unterminated = await failureOf(session.execute(exec("SELECT 'abc")))
    assert.equal(unterminated.kind, 'syntax')
    assert.equal(unterminated.driverCode, 'SQLITE_ERROR')
  } finally {
    await session.close()
    rmSync(dir, { recursive: true, force: true })
  }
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
    // `offset` skips rows on the server side before the first batch.
    const offsetPage = rowsOf(await session.execute(exec('SELECT id FROM series ORDER BY id', { maxRows: 2, fetchSize: 2, offset: 2 })))
    assert.deepEqual(offsetPage.rows.map((row) => valueOf(row[0])), ['3', '4'])
    // hasMore means "continuation.fetch can take more now": a non-continuable read cut at maxRows
    // owns no cursor, so it reports false rather than advertising an impossible continuation.
    const notContinuable = rowsOf(await session.execute(exec('SELECT id FROM series ORDER BY id', { maxRows: 3, fetchSize: 3, continuable: false })))
    assert.equal(notContinuable.rows.length, 3)
    assert.equal(notContinuable.hasMore, false)
    await assert.rejects(session.continuation.fetch({ maxRows: 1, fetchSize: 1, signal: SIGNAL }), (error: unknown) => runtime.classifyError(error).kind === 'unsupported')
    const stillUsable = rowsOf(await session.execute(exec('SELECT count(*) AS n FROM series')))
    assert.deepEqual(stillUsable.rows[0]![0], { kind: 'int64', value: '7' })
  } finally {
    await session.close()
  }
})

test('maxCellBytes truncates text and blobs on the wire; the row-byte budget stops a batch early', async () => {
  const runtime = createSqliteRuntime()
  const session = await connect(runtime, ':memory:')
  try {
    await session.execute(exec('CREATE TABLE texts (id INTEGER PRIMARY KEY, v TEXT, b BLOB)'))
    await session.execute(exec("INSERT INTO texts (v, b) VALUES ('abcdef', X'0001020304'), ('日本語です', NULL), ('k', NULL)"))
    for (let id = 1; id <= 10; id += 1) {
      await session.execute(exec('INSERT INTO texts (v) VALUES (?)', { params: [{ kind: 'text', value: `row-${String(id).padStart(2, '0')}-${'x'.repeat(14)}` }] }))
    }
    // 4 bytes: ASCII cuts at 4, a multi-byte character is never split (3 of its 18 bytes survive), a blob cuts raw.
    const cut = rowsOf(await session.execute(exec('SELECT v, b FROM texts WHERE id <= 2 ORDER BY id', { maxCellBytes: 4 })))
    assert.deepEqual(cut.rows, [
      [{ kind: 'text', value: 'abcd', truncated: true }, { kind: 'bytes', base64: Buffer.from([0, 1, 2, 3]).toString('base64'), length: 4, truncated: true }],
      [{ kind: 'text', value: '日', truncated: true }, { kind: 'null' }],
    ])
    assert.deepEqual(checkOutcome({ results: [cut] }), [])
    // Without the limit the full values arrive (the wire shows the Japanese text uncut).
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT v FROM texts WHERE id = 2'))).rows[0]![0], { kind: 'text', value: '日本語です' })
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT b FROM texts WHERE id = 1'))).rows[0]![0], { kind: 'bytes', base64: Buffer.from([0, 1, 2, 3, 4]).toString('base64'), length: 5 })
    // A value exactly at the limit is not truncated.
    assert.deepEqual(rowsOf(await session.execute(exec("SELECT '日本' AS v", { maxCellBytes: 6 }))).rows[0]![0], { kind: 'text', value: '日本' })

    // The byte budget: each row's JSON wire form is 26 bytes here (`["row-01-xxxxxxxxxxxxxx"]`);
    // 60 bytes admit two rows, the third stays pending for the continuation, and a first row
    // that alone exceeds the budget is still delivered (so the caller sees one row and hasMore).
    const budgeted = rowsOf(await session.execute(exec('SELECT v FROM texts WHERE id > 3 ORDER BY id', { maxRows: 10, fetchSize: 10, continuable: true, maxBytes: 60 })))
    assert.equal(budgeted.rows.length, 2)
    assert.equal(budgeted.hasMore, true)
    // Every continuation carries the same budget, so the set drains two rows per call.
    const drained: unknown[] = [...budgeted.rows.map((row) => valueOf(row[0]))]
    let rounds = 0
    for (let chunk = await session.continuation.fetch({ maxRows: 10, fetchSize: 10, signal: SIGNAL, maxBytes: 60 }); ; chunk = await session.continuation.fetch({ maxRows: 10, fetchSize: 10, signal: SIGNAL, maxBytes: 60 })) {
      rounds += 1
      assert.ok(chunk.rows.length <= 2, 'a chunk never crosses the byte budget')
      drained.push(...chunk.rows.map((row) => valueOf(row[0])))
      if (!chunk.hasMore) break
      assert.ok(rounds < 10, 'the cursor never exhausted')
    }
    assert.equal(rounds, 4)
    assert.deepEqual(drained, Array.from({ length: 10 }, (_, index) => `row-${String(index + 1).padStart(2, '0')}-${'x'.repeat(14)}`))
    const oversized = rowsOf(await session.execute(exec('SELECT v FROM texts WHERE id > 3 ORDER BY id', { maxRows: 10, fetchSize: 10, continuable: true, maxBytes: 1 })))
    assert.equal(oversized.rows.length, 1)
    assert.equal(oversized.hasMore, true)
    await session.continuation.close()
  } finally {
    await session.close()
  }
})

test('request timeoutMs is effective and one deadline spans execute plus every continuation fetch', async () => {
  const runtime = createSqliteRuntime()
  const heavy = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 1000000000) SELECT count(*) FROM c'
  let session: SqliteSession | undefined
  try {
    // Request override wins over the session's (zero) default.
    session = await connect(runtime, ':memory:', { timeouts: { connectMs: 15000, statementMs: 0 } })
    const started = Date.now()
    const timedOut = await failureOf(session.execute(exec(heavy, { maxRows: 1, fetchSize: 1, timeoutMs: 120 })))
    assert.equal(timedOut.kind, 'timeout')
    assert.equal(timedOut.driverCode, 'SQLITE_INTERRUPT')
    assert.equal(timedOut.retryable, true)
    assert.ok(Date.now() - started < 3000)
    assert.equal(session.closed, true)
    await session.close()
    session = undefined

    // With no request override, the session's statementMs remains the default bound.
    session = await connect(runtime, ':memory:', { timeouts: { connectMs: 15000, statementMs: 150 } })
    assert.equal((await failureOf(session.execute(exec(heavy, { maxRows: 1, fetchSize: 1 })))).kind, 'timeout')
    await session.close()
    session = undefined

    // The deadline is stored on execute and not restarted by fetch. Let it expire between chunks.
    session = await connect(runtime, ':memory:', { timeouts: { connectMs: 15000, statementMs: 0 } })
    await session.execute(exec('CREATE TABLE payload (v BLOB)'))
    await session.execute(exec('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x < 80) INSERT INTO payload SELECT zeroblob(2000) FROM c'))
    const first = rowsOf(await session.execute(exec('SELECT v FROM payload', {
      maxRows: 1, fetchSize: 1, continuable: true, timeoutMs: 1500,
    })))
    assert.equal(first.rows.length, 1)
    assert.equal(first.hasMore, true)
    await delay(1600)
    const expired = await failureOf(session.continuation.fetch({ maxRows: 10, fetchSize: 10, signal: SIGNAL }))
    assert.equal(expired.kind, 'timeout')
    assert.equal(session.closed, true)
  } finally {
    await session?.close().catch(() => undefined)
  }
})

test('DML … RETURNING reports its direct count (triggers excluded) while its continuation pages normally', async () => {
  const runtime = createSqliteRuntime()
  const session = await connect(runtime, ':memory:')
  try {
    await session.execute(exec('CREATE TABLE parent (id INTEGER PRIMARY KEY, v TEXT)'))
    await session.execute(exec('CREATE TABLE audit (n INTEGER)'))
    await session.execute(exec('CREATE TRIGGER tr_audit AFTER INSERT ON parent BEGIN INSERT INTO audit VALUES (new.id); END'))
    const outcome = await session.execute(exec("INSERT INTO parent(v) VALUES ('a'), ('b'), ('c') RETURNING id", {
      maxRows: 1, fetchSize: 1, continuable: true,
    }))
    const rows = rowsOf(outcome)
    assert.equal(rows.commandTag, 'INSERT')
    assert.deepEqual(rows.rows, [[{ kind: 'int64', value: '1' }]])
    assert.equal(rows.hasMore, true)
    assert.equal(outcome.results.length, 2)
    const count = outcome.results[1]
    assert.equal(count?.kind, 'status')
    if (count?.kind !== 'status') throw new Error('RETURNING must have a direct-row-count companion')
    assert.deepEqual([count.commandTag, count.affectedRows, count.insertId], ['INSERT', 3, '3'])
    const rest = await session.continuation.fetch({ maxRows: 10, fetchSize: 10, signal: SIGNAL })
    assert.deepEqual(rest.rows, [
      [{ kind: 'int64', value: '2' }], [{ kind: 'int64', value: '3' }],
    ])
    assert.equal(rest.hasMore, false)
    assert.deepEqual(rest.warnings, [])
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT count(*) AS n FROM audit'))).rows[0], [{ kind: 'int64', value: '3' }])

    // Non-continuable RETURNING still finalizes the DML and reports all direct rows changed.
    const limited = await session.execute(exec("UPDATE parent SET v = v || '!' RETURNING id", {
      maxRows: 1, fetchSize: 1, continuable: false,
    }))
    const limitedRows = rowsOf(limited)
    assert.equal(limitedRows.rows.length, 1)
    assert.equal(limitedRows.hasMore, false)
    assert.equal(limitedRows.commandTag, 'UPDATE')
    const limitedCount = limited.results[1]
    assert.equal(limitedCount?.kind, 'status')
    if (limitedCount?.kind !== 'status') throw new Error('RETURNING must have a direct-row-count companion')
    assert.deepEqual([limitedCount.commandTag, limitedCount.affectedRows], ['UPDATE', 3])
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT count(*) AS n FROM parent WHERE v LIKE ?', { params: [{ kind: 'text', value: '%!' }] }))).rows[0],
      [{ kind: 'int64', value: '3' }])
  } finally {
    await session.close()
  }
})

test('IEEE specials and JSON survive the wire; a bind out of int64 range is a data error', async () => {
  const runtime = createSqliteRuntime()
  const session = await connect(runtime, ':memory:')
  try {
    const specials = rowsOf(await session.execute(exec('SELECT 9e307 * 10.0 AS inf, -9e307 * 10.0 AS ninf, 1.5 AS finite')))
    assert.deepEqual(specials.rows[0], [
      { kind: 'float-special', value: 'Infinity' }, { kind: 'float-special', value: '-Infinity' }, { kind: 'number', value: 1.5 },
    ])
    assert.deepEqual(checkOutcome({ results: [specials] }), [])
    const overflow = await failureOf(session.execute(exec('SELECT ? AS v', { params: [{ kind: 'int64', value: '9223372036854775808' }] })))
    assert.equal(overflow.kind, 'data')
    assert.equal(overflow.driverCode, 'DC_INT64_RANGE')
    // The session stays usable; the int64 extremes themselves bind exactly.
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT ? AS lo, ? AS hi', { params: [{ kind: 'int64', value: '-9223372036854775808' }, { kind: 'int64', value: '9223372036854775807' }] }))).rows[0],
      [{ kind: 'int64', value: '-9223372036854775808' }, { kind: 'int64', value: '9223372036854775807' }])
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

test('WAL commits survive an abrupt runner kill while uncommitted writes disappear on reconnect', async () => {
  const { dir, path } = tempDatabase(() => { /* valid empty database file */ })
  const runtime = createSqliteRuntime()
  let session: SqliteSession | undefined
  try {
    session = await connect(runtime, path)
    const mode = await session.execute(exec('PRAGMA journal_mode=WAL'))
    assert.deepEqual(rowsOf(mode).rows[0], [{ kind: 'text', value: 'wal' }])
    await session.execute(exec('CREATE TABLE durable (v TEXT UNIQUE)'))
    await session.execute(exec("INSERT INTO durable VALUES ('committed')"))
    await session.transaction.begin(SIGNAL)
    await session.execute(exec("INSERT INTO durable VALUES ('uncommitted')"))
    // No COMMIT: kill the runner and open a fresh process over the same WAL database.
    await session.cancel('user')
    session = undefined
    const fresh = await connect(runtime, path)
    try {
      assert.deepEqual(rowsOf(await fresh.execute(exec('PRAGMA journal_mode'))).rows[0], [{ kind: 'text', value: 'wal' }])
      assert.deepEqual(rowsOf(await fresh.execute(exec('SELECT v FROM durable ORDER BY v'))).rows,
        [[{ kind: 'text', value: 'committed' }]])
    } finally {
      await fresh.close()
    }
  } finally {
    await session?.close().catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('managed transactions: status(), serializable only, no read-only begin, BEGIN IMMEDIATE takes the write lock', async () => {
  const { dir, path } = tempDatabase((db) => {
    db.exec('CREATE TABLE accounts (id INTEGER PRIMARY KEY, balance INTEGER NOT NULL)')
    db.exec('INSERT INTO accounts VALUES (1, 100), (2, 50)')
  })
  const runtime = createSqliteRuntime()
  let session: SqliteSession | undefined
  let other: SqliteSession | undefined
  try {
    session = await connect(runtime, path)
    const tx = session.transaction
    assert.ok(tx)
    assert.deepEqual(await tx.status(), { state: 'none' })
    await tx.begin(SIGNAL)
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: 'serializable' })
    await session.execute(exec('UPDATE accounts SET balance = balance - ? WHERE id = ?', { params: [{ kind: 'int64', value: '30' }, { kind: 'int64', value: '1' }] }))
    await session.execute(exec('INSERT INTO accounts (id, balance) VALUES (?, ?)', { params: [{ kind: 'int64', value: '3' }, { kind: 'int64', value: '10' }] }))
    await tx.rollback(SIGNAL)
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'rolled-back' })

    await tx.begin(SIGNAL)
    await session.execute(exec('UPDATE accounts SET balance = balance + ? WHERE id = ?', { params: [{ kind: 'int64', value: '25' }, { kind: 'int64', value: '2' }] }))
    assert.equal((await tx.status()).state, 'open')
    assert.deepEqual(await tx.commit(SIGNAL), { commandTag: 'COMMIT' })
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'committed' })
    await assert.rejects(tx.commit(SIGNAL))

    // `isolation: 'serializable'` is the no-op it describes and `readOnly: false` is accepted; any
    // other isolation or a read-only begin is an unsupported option (the feature itself stays
    // available, so no featureId) and leaves no transaction open.
    for (const [options, driverCode] of [
      [{ isolation: 'read-committed' as const }, 'DC_TX_ISOLATION'],
      [{ isolation: 'snapshot' as const }, 'DC_TX_ISOLATION'],
      [{ readOnly: true }, 'DC_TX_READ_ONLY'],
    ] as const) {
      await assert.rejects(tx.begin(SIGNAL, options), (error: unknown) =>
        isDriverError(error) && error.kind === 'unsupported' && error.driverCode === driverCode && error.featureId === undefined && error.retryable === false)
      assert.notEqual((await tx.status()).state, 'open')
    }
    for (const options of [{ isolation: 'serializable' as const }, { readOnly: false }, { immediate: true }, { isolation: 'serializable' as const, immediate: true }]) {
      await tx.begin(SIGNAL, options)
      assert.equal((await tx.status()).state, 'open')
      await tx.rollback(SIGNAL)
      assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'rolled-back' })
    }

    // BEGIN IMMEDIATE holds the write lock from the start: a second connection with
    // `busyTimeoutMs: 0` fails at once with SQLITE_BUSY (transient), and succeeds after the rollback.
    other = await connect(runtime, path, {}, { busyTimeoutMs: 0 })
    await tx.begin(SIGNAL, { immediate: true })
    const busy = await failureOf(other.execute(exec("INSERT INTO accounts VALUES (3, 1)")))
    assert.equal(busy.kind, 'transient')
    assert.equal(busy.retryable, true)
    assert.equal(busy.driverCode, 'SQLITE_BUSY')
    assert.notEqual((await other.transaction.status()).state, 'open')
    // A read from the second connection is fine while the first holds the write lock.
    assert.deepEqual(rowsOf(await other.execute(exec('SELECT count(*) AS n FROM accounts'))).rows[0]![0], { kind: 'int64', value: '2' })
    await tx.rollback(SIGNAL)
    statusOf(await other.execute(exec("INSERT INTO accounts VALUES (3, 1)")))
    await other.execute(exec('DELETE FROM accounts WHERE id = 3'))
    await other.close()
    other = undefined

    const rows = rowsOf(await session.execute(exec('SELECT id, balance FROM accounts ORDER BY id')))
    assert.deepEqual(rows.rows, [
      [{ kind: 'int64', value: '1' }, { kind: 'int64', value: '100' }],
      [{ kind: 'int64', value: '2' }, { kind: 'int64', value: '75' }],
    ])

    // BEGIN / COMMIT are ordinary SQL too, and status() reflects the runner's isTransaction after them.
    await session.execute(exec('BEGIN'))
    assert.equal((await tx.status()).state, 'open')
    await session.execute(exec('INSERT INTO accounts (id, balance) VALUES (9, 9)'))
    await session.execute(exec('ROLLBACK'))
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'rolled-back' })
    await session.execute(exec('BEGIN IMMEDIATE'))
    assert.equal((await tx.status()).state, 'open')
    await session.execute(exec('COMMIT'))
    const count = rowsOf(await session.execute(exec('SELECT count(*) FROM accounts')))
    assert.deepEqual(count.rows[0]![0], { kind: 'int64', value: '2' })
    // A failed statement never aborts a SQLite transaction: only ROLLBACK remains sensible, and commit keeps its tag.
    await tx.begin(SIGNAL)
    const failed = await failureOf(session.execute(exec('INSERT INTO accounts VALUES (1, 1)')))
    assert.equal(failed.kind, 'constraint')
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: 'serializable' })
    assert.deepEqual(await tx.rollback(SIGNAL), undefined)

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
    await other?.close().catch(() => undefined)
    await session?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ON CONFLICT ROLLBACK and RAISE(ROLLBACK) surface a rollback terminal state, not a false commit', async () => {
  const runtime = createSqliteRuntime()
  const session = await connect(runtime, ':memory:')
  const tx = session.transaction
  try {
    await session.execute(exec('CREATE TABLE uniq (v TEXT UNIQUE)'))
    await session.execute(exec("INSERT INTO uniq VALUES ('a')"))
    await tx.begin(SIGNAL)
    await session.execute(exec("INSERT INTO uniq VALUES ('b')"))
    const conflict = await failureOf(session.execute(exec("INSERT OR ROLLBACK INTO uniq VALUES ('a')")))
    assert.equal(conflict.kind, 'constraint')
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'error-rollback' })
    // `b`, inserted earlier in the transaction, was rolled back with it.
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT v FROM uniq ORDER BY v'))).rows,
      [[{ kind: 'text', value: 'a' }]])

    // A new transaction clears the terminal rollback flag; an explicit rollback is not an error rollback.
    await tx.begin(SIGNAL)
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: 'serializable' })
    await tx.rollback(SIGNAL)
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'rolled-back' })

    await session.execute(exec('CREATE TABLE guarded (x INTEGER)'))
    await session.execute(exec("CREATE TRIGGER no_negative BEFORE INSERT ON guarded WHEN new.x < 0 BEGIN SELECT RAISE(ROLLBACK, 'negative'); END"))
    await tx.begin(SIGNAL)
    await session.execute(exec('INSERT INTO guarded VALUES (1)'))
    const raised = await failureOf(session.execute(exec('INSERT INTO guarded VALUES (-1)')))
    assert.equal(raised.kind, 'constraint')
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'error-rollback' })
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT count(*) AS n FROM guarded'))).rows[0], [{ kind: 'int64', value: '0' }])
  } finally {
    await session.close()
  }
})

test('savepoint, rollbackTo and release use SQLite savepoints and preserve the open transaction on failure', async () => {
  const runtime = createSqliteRuntime()
  const session = await connect(runtime, ':memory:')
  const tx = session.transaction
  try {
    await session.execute(exec('CREATE TABLE notes (body TEXT)'))
    await tx.savepoint('outer', SIGNAL)
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: 'serializable' })
    await session.execute(exec("INSERT INTO notes VALUES ('one')"))
    await tx.savepoint('inner', SIGNAL)
    await session.execute(exec("INSERT INTO notes VALUES ('two')"))
    await tx.rollbackTo('outer', SIGNAL)
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT body FROM notes'))).rows, [])
    assert.equal((await tx.status()).state, 'open', 'ROLLBACK TO keeps the transaction and the named savepoint alive')

    const badName = await tx.savepoint('bad name', SIGNAL).then(() => undefined, (error: unknown) => runtime.classifyError(error))
    assert.equal(badName?.kind, 'unsupported')
    assert.equal(badName?.driverCode, 'DC_SAVEPOINT_NAME')
    const missing = await tx.rollbackTo('missing', SIGNAL).then(() => undefined, (error: unknown) => runtime.classifyError(error))
    assert.equal(missing?.kind, 'data')
    assert.equal((await tx.status()).state, 'open', 'a failed ROLLBACK TO leaves SQLite’s transaction open')

    await session.execute(exec("INSERT INTO notes VALUES ('three')"))
    await tx.release('outer', SIGNAL)
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'committed' })
    assert.deepEqual(rowsOf(await session.execute(exec('SELECT body FROM notes'))).rows, [[{ kind: 'text', value: 'three' }]])
  } finally {
    await session.close()
  }
})

test('busy_timeout is configurable per connection and bounds how long a locked database waits', async () => {
  const { dir, path } = tempDatabase((db) => { db.exec('CREATE TABLE t (x)') })
  const runtime = createSqliteRuntime()
  const sessions: SqliteSession[] = []
  const pragmaTimeout = async (session: SqliteSession): Promise<string> =>
    String(valueOf(rowsOf(await session.execute(exec('PRAGMA busy_timeout'))).rows[0]![0]))
  try {
    const writer = await connect(runtime, path)
    sessions.push(writer)
    assert.equal(await pragmaTimeout(writer), '5000', 'the default is 5000 ms')
    for (const [configured, expected] of [[{ busyTimeoutMs: 0 }, '0'], [{ busyTimeoutMs: 1234 }, '1234'], [{ busyTimeoutMs: 700000 }, '600000']] as const) {
      const session = await connect(runtime, path, {}, configured)
      sessions.push(session)
      assert.equal(await pragmaTimeout(session), expected)
    }
    await writer.transaction.begin(SIGNAL, { immediate: true })
    const impatient = await connect(runtime, path, {}, { busyTimeoutMs: 0 })
    sessions.push(impatient)
    const started = Date.now()
    const busy = await failureOf(impatient.execute(exec("INSERT INTO t VALUES ('blocked')")))
    assert.equal(busy.kind, 'transient')
    assert.equal(busy.driverCode, 'SQLITE_BUSY')
    assert.ok(Date.now() - started < 500, 'busyTimeoutMs 0 does not wait')
    const patient = await connect(runtime, path, {}, { busyTimeoutMs: 400 })
    sessions.push(patient)
    const waited = Date.now()
    assert.equal((await failureOf(patient.execute(exec("INSERT INTO t VALUES ('blocked')")))).kind, 'transient')
    assert.ok(Date.now() - waited >= 300, 'busyTimeoutMs 400 waits for the lock')
    // The waiting connection is still usable once the lock is gone.
    await writer.transaction.rollback(SIGNAL)
    statusOf(await patient.execute(exec("INSERT INTO t VALUES ('after')")))
    assert.deepEqual(rowsOf(await patient.execute(exec('SELECT x FROM t'))).rows[0]![0], { kind: 'text', value: 'after' })
  } finally {
    for (const session of sessions) await session.close().catch(() => undefined)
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

    // Multi-row insert: one parameterised statement, columns in table order, cols × rows binds.
    const batch = await session.edit.buildBatch!([
      { table: { namespace: ['main'], name: 'people' }, columns: people.columns, rowIdentity: people.rowIdentity,
        operation: { kind: 'insert', values: { name: { kind: 'text', value: 'Grace' }, score: { kind: 'number', value: 9.25 } } } },
      { table: { namespace: ['main'], name: 'people' }, columns: people.columns, rowIdentity: people.rowIdentity,
        operation: { kind: 'insert', values: { score: { kind: 'number', value: 8.5 }, name: { kind: 'text', value: 'Linus' } } } },
    ])
    assert.equal(batch.statements.length, 1)
    const batchStatement = batch.statements[0]!
    assert.equal(batchStatement.sql, 'INSERT INTO "main"."people" ("name", "score") VALUES (?, ?), (?, ?)')
    assert.deepEqual(batchStatement.params, [
      { kind: 'text', value: 'Grace' }, { kind: 'number', value: 9.25 },
      { kind: 'text', value: 'Linus' }, { kind: 'number', value: 8.5 },
    ])
    assert.equal((batchStatement.sql.match(/\?/g) ?? []).length, batchStatement.params.length)
    const appliedBatch = statusOf(await session.execute(exec(batchStatement.sql, { params: batchStatement.params })))
    assert.equal(appliedBatch.affectedRows, 2)
    assert.deepEqual(rowsOf(await session.execute(exec("SELECT name, score FROM people WHERE name IN ('Grace', 'Linus') ORDER BY name"))).rows, [
      [{ kind: 'text', value: 'Grace' }, { kind: 'number', value: 9.25 }],
      [{ kind: 'text', value: 'Linus' }, { kind: 'number', value: 8.5 }],
    ])

    await assert.rejects(session.edit.build({
      table: { namespace: ['main'], name: 'notes' }, columns: notes.columns, rowIdentity: { kind: 'none', columns: [] },
      operation: { kind: 'delete', key: { rowid: { kind: 'int64', value: '1' } } },
    }), (error: unknown) => runtime.classifyError(error).kind === 'unsupported')
  } finally {
    await session.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('probe reflects access mode, read-only is enforced by SQLite, :memory: is per-session, and file: URIs open as named', async () => {
  const { dir, path } = tempDatabase((db) => { db.exec("CREATE TABLE items (v TEXT); INSERT INTO items VALUES ('one')") })
  const runtime = createSqliteRuntime()
  let rw: SqliteSession | undefined
  let ro: SqliteSession | undefined
  let uri: SqliteSession | undefined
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

    // A URI filename is SQLite's to interpret: `mode=ro` makes the file read-only whatever the access policy says.
    uri = await connect(runtime, `file:${path.replaceAll('\\', '/')}?mode=ro`, { access: 'read-write' })
    assert.equal((await uri.probe(SIGNAL)).facts.readOnlyEnforcement, 'policy-only', 'the policy did not ask for read-only')
    assert.deepEqual(rowsOf(await uri.execute(exec('SELECT v FROM items'))).rows[0]![0], { kind: 'text', value: 'one' })
    await assert.rejects(uri.execute(exec("INSERT INTO items VALUES ('three')")), (error: unknown) => {
      const classified = runtime.classifyError(error)
      return classified.kind === 'permission' && classified.driverCode === 'SQLITE_READONLY'
    })
    // A URI naming a file SQLite cannot open fails at the open stage with SQLite's own code.
    const badUri = await runtime.connect(connectRequest('file:/no/such/dir/x.db?mode=ro')).then(() => undefined, (error: unknown) => runtime.classifyError(error))
    assert.equal(badUri?.kind, 'disconnect')
    assert.equal(badUri?.driverCode, 'SQLITE_CANTOPEN')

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
    await uri?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('driver contract suite: manifest, probe and facets agree, with the error and lexical sample tables', async () => {
  const { dir, path } = tempDatabase((db) => {
    db.exec("CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT INTO people VALUES (1, 'Ada'), (2, 'Bo'), (3, 'Cy'), (4, 'Di')")
    db.exec('CREATE VIEW adults AS SELECT id FROM people')
  })
  const runtime = createSqliteRuntime()
  const sessions: SqliteSession[] = []
  try {
    const report = await runContractSuite(contribution, {
      connect: async () => { const session = await connect(runtime, path); sessions.push(session); return session },
      strict: true,
      samples: {
        execute: { sql: 'SELECT id, name FROM people' },
        warning: false,
        namespace: ['main'],
        describe: { namespace: ['main'], name: 'people' },
        ddl: { namespace: ['main'], name: 'people' },
        search: { text: 'peo', namespace: ['main'], limit: 5 },
        // More rows than the suite's 2-row pages, so the cursor continuation is exercised to exhaustion.
        longRead: 'SELECT id, name FROM people ORDER BY id',
        // A statement the engine rejects; a SQLite transaction stays open after it.
        failingStatement: "INSERT INTO people VALUES (1, 'dup')",
        failingStatementAborts: false,
        cancel: {
          sql: 'WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 100000000) SELECT sum(x) AS total FROM cnt',
          waitUntilRunning: async () => { await new Promise<void>((resolve) => setTimeout(resolve, 100)) },
        },
        edit: {
          table: { namespace: ['main'], name: 'people' },
          columns: [
            { name: 'id', ordinal: 1, nativeType: 'INTEGER', logicalType: 'integer', nullable: false, editable: true, generated: false, identity: false },
            { name: 'name', ordinal: 2, nativeType: 'TEXT', logicalType: 'text', nullable: false, editable: true, generated: false, identity: false },
          ],
          rowIdentity: { columns: ['id'], kind: 'primary-key' },
          operation: { kind: 'insert', values: { name: { kind: 'text', value: 'New' } } },
        },
      },
      errorSamples,
      lexicalSamples,
    })
    assert.equal(report.length, 1)
    assert.equal(report[0]!.productId, 'sqlite')
    assert.match(report[0]!.serverVersion, /^\d+\.\d+/)
    assert.deepEqual(report[0]!.features.map((feature) => feature.id).sort(), Object.keys(featureDeclarations).sort())
    for (const feature of report[0]!.features) {
      assert.equal(feature.facet, 'present', feature.id)
      assert.equal(feature.probeState, 'supported', feature.id)
    }
    for (const id of ['query.execute', 'query.cancel', 'result.continue', 'transaction.managed', 'catalog.browse', 'catalog.ddl', 'catalog.search', 'data.edit']) {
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
