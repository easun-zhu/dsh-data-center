import test from 'node:test'
import assert from 'node:assert/strict'
import { validateManifest, type ContinueRequest, type DriverContribution, type EditBuildRequest, type StatementOutcome } from '@dsh-data-center/driver-sdk/runtime'
import { runContractSuite } from '@dsh-data-center/driver-sdk/contract'
import { cellValueSchema, columnsOf, driverId, productId, scan, type CellValue, type ColumnMetadata, type ObjectDescription, type ProductManifest, type ResultSet } from '@dsh-data-center/driver-sdk/wire'
import { oracleManifest } from '../../packages/driver-oracle/src/manifest.ts'
import { apply, contribution, inject, name } from '../../packages/driver-oracle/src/index.ts'
import { createOracleRuntime } from '../../packages/driver-oracle/src/runtime.ts'
import { classifyOracleError, fault, isDriverError } from '../../packages/driver-oracle/src/errors.ts'
import { oracleComparable, oracleDialect } from '../../packages/driver-oracle/src/dialect.ts'
import { oracleValueCodec, logicalTypeForNativeType } from '../../packages/driver-oracle/src/values.ts'
import { OracleSession, type OracleSessionEnvironment } from '../../packages/driver-oracle/src/session.ts'
import { foldIndexes } from '../../packages/driver-oracle/src/catalog.ts'
import { ORACLE_PROFILES, profileOf } from '../../packages/driver-oracle/src/profile.ts'
import { readOracleConfig } from '../../packages/driver-oracle/src/config.ts'
import { ACTUAL_PLAN_ROW_CAP, actualPlanStatement } from '../../packages/driver-oracle/src/planner.ts'
import { oracle } from '../../packages/driver-oracle/src/oracledb.ts'
import type { OraConnection, OraExecuteOptions, OraResult, OraResultSet } from '../../packages/driver-oracle/src/oracledb-types.ts'

const text = (value: string): CellValue => ({ kind: 'text', value })
const int64 = (value: string): CellValue => ({ kind: 'int64', value })
const dec = (value: string): CellValue => ({ kind: 'decimal', value })

test('manifest: first-party Oracle DriverPack with both products', () => {
  assert.equal(oracleManifest.apiVersion, 3)
  assert.equal(oracleManifest.id, 'oracledb')
  assert.equal(oracleManifest.version, '1.0.0')
  assert.deepEqual(oracleManifest.products.map((product) => product.id), ['oracle', 'oceanbase-oracle'])
  const known = new Set(oracleManifest.products.flatMap((product) => Object.keys(product.features)))
  assert.deepEqual(validateManifest(oracleManifest, known), [])
  for (const product of oracleManifest.products) {
    assert.equal(product.features['query.execute']?.available, true)
    assert.deepEqual(product.features['query.cancel']?.limits, { mode: 'protocol' })
    assert.deepEqual(product.features['result.continue']?.limits, { mode: 'cursor' })
    assert.deepEqual(product.features['transaction.managed'], {
      available: true, limits: { isolations: ['read-committed', 'serializable'], savepoints: false, readOnlyBegin: false },
    })
    assert.deepEqual(product.features['session.kill'], { available: true, limits: { modes: ['terminate'] } })
    assert.equal(product.features['catalog.browse']?.available, true)
    assert.equal(product.features['data.edit']?.available, true)
    assert.equal(product.features['planner.analyze']?.available, true)
    // Features without a declared `limits` are unlimited; the three above are the only limited ones.
    for (const id of ['query.execute', 'catalog.browse', 'catalog.ddl', 'catalog.routines', 'catalog.search', 'session.list', 'data.edit', 'planner.estimated', 'planner.analyze']) {
      assert.equal(product.features[id]?.limits, undefined, `${product.id}/${id}`)
    }
    assert.deepEqual(product.namespaces, [{ key: 'schema', label: { zh: '模式', en: '模式' } }])
    assert.deepEqual(product.secretSlots.map((slot) => [slot.key, slot.required]), [['password', false]])
    const fields = Object.fromEntries(product.fields.map((field) => [field.key, field]))
    assert.deepEqual(Object.keys(fields), ['host', 'port', 'user', 'service', 'tls'])
    assert.equal(fields.host?.required, true)
    assert.equal(fields.host?.default, 'localhost')
    assert.equal(fields.port?.min, 1)
    assert.equal(fields.port?.max, 65535)
    assert.equal(fields.port?.default, 1521)
    assert.equal(fields.user?.required, true)
    assert.equal(fields.service?.required, true)
    assert.equal(fields.tls?.default, 'prefer')
    assert.deepEqual(fields.tls?.options?.map((option) => option.value), ['disabled', 'prefer', 'require'])
    const a = product.authoring
    assert.equal(a.version, 2)
    assert.equal(a.identifierQuote, '"')
    assert.equal(a.stringQuote, "'")
    assert.equal(a.stringEscape, 'standard')
    assert.deepEqual(a.extraStringQuotes, [])
    assert.deepEqual(a.escapeStringPrefixes, [], 'Oracle has no E\'\' strings; q\'\' literals are covered by supportsQQuote')
    assert.equal(a.editorLanguageId, 'oracle')
    assert.equal(a.supportsDollarQuote, false)
    assert.equal(a.supportsQQuote, true)
    assert.equal(a.anonymousBlock, true)
    assert.deepEqual(a.routineObjectKeywords, ['PROCEDURE', 'FUNCTION', 'PACKAGE', 'TRIGGER', 'TYPE', 'LIBRARY'])
    assert.equal(a.batchTerminator, '/', 'a lone / line ends a PL/SQL block statement (SQL*Plus convention)')
    assert.deepEqual(a.lineComments, ['--'])
    assert.equal(a.lineCommentRequiresWhitespace, false)
    assert.deepEqual(a.blockComments, [{ start: '/*', end: '*/', nested: true }])
    assert.deepEqual(a.executableComments, [])
    assert.deepEqual(a.blockOpeners, ['BEGIN', 'CASE', 'LOOP', 'IF'])
    assert.deepEqual(a.lockingReadPatterns, ['\\bFOR\\s+UPDATE\\b'])
    assert.deepEqual(a.writingReadPatterns, [])
    assert.deepEqual(a.implicitCommitKeywords, ['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'GRANT', 'REVOKE', 'COMMENT', 'RENAME', 'PURGE', 'AUDIT', 'NOAUDIT', 'ANALYZE'])
    assert.deepEqual(a.literals, {
      booleanLiteral: 'keywords', bytesLiteral: { kind: 'function', name: 'HEXTORAW' }, arrayLiteral: 'json-text',
      timestampLiteral: 'typed', timestamptzLiteral: 'typed', intervalLiteral: 'iso-8601', jsonLiteral: 'text',
    })
    // Every lexical pattern compiles and the keywords are upper-case, as the Client assumes.
    for (const pattern of [...a.lockingReadPatterns, ...a.writingReadPatterns]) assert.doesNotThrow(() => new RegExp(pattern, 'i'))
    for (const keyword of a.keywords) assert.equal(keyword, keyword.toUpperCase())
    assert.equal(a.statementCategories.SELECT, 'read')
    assert.equal(a.statementCategories.EXPLAIN, 'explain')
    assert.equal(a.statementCategories.WITH, 'read')
    assert.equal(a.statementCategories.BEGIN, 'maintain')
    assert.equal(a.statementCategories.DECLARE, 'maintain')
    assert.equal(a.statementCategories.COMMIT, 'transaction')
    assert.equal(a.statementCategories.ROLLBACK, 'transaction')
    assert.equal(a.statementCategories.MERGE, 'update')
    assert.equal(a.statementCategories.TRUNCATE, 'drop')
    assert.equal(a.statementCategories.REVOKE, 'grant')
    assert.equal(a.statementCategories.CALL, 'call')
    assert.ok(!['read', 'insert', 'update', 'delete', 'create', 'alter', 'drop', 'grant', 'call', 'explain', 'transaction'].includes(a.statementCategories.BEGIN!))
  }
  assert.equal(oracleManifest.products[0]?.features['planner.estimated']?.available, true)
  assert.equal(oracleManifest.products[1]?.features['planner.estimated']?.available, true)
  assert.equal(oracleManifest.products[0]?.features['planner.analyze']?.available, true)
  assert.equal(oracleManifest.products[1]?.features['planner.analyze']?.available, true)
})

test('plugin entry registers through dataCenterDrivers and loads lazily', async () => {
  assert.equal(name, 'dc-driver-oracle')
  assert.deepEqual(inject, ['dataCenterDrivers'])
  let registered: DriverContribution | undefined
  let effect: Promise<() => Promise<void>> | undefined
  const ctx = {
    effect(execute: () => Promise<() => Promise<void>>, _label?: string) { effect = execute(); return effect },
    get(service: string) {
      assert.equal(service, 'dataCenterDrivers')
      return { async register(entry: DriverContribution) { registered = entry; return async () => undefined } }
    },
  }
  apply(ctx)
  const dispose = await effect!
  assert.equal(registered, contribution)
  assert.equal(registered?.manifest.id, 'oracledb')
  const runtime = await contribution.load('oracle') as ReturnType<typeof createOracleRuntime>
  assert.equal(typeof runtime.connect, 'function')
  assert.equal(typeof runtime.valueCodec.decode, 'function')
  await assert.rejects(contribution.load('mysql'), /no product/)
  await dispose()
})

test('connection validation rejects protocol injection and accepts defaults', () => {
  assert.deepEqual(readOracleConfig({ host: 'localhost', user: 'scott', service: 'XEPDB1' }).issues, [])
  const good = readOracleConfig({ host: 'db.example.com', port: 1522, user: 'scott', service: 'pdb.example.com', tls: 'require' }, { password: 'secret' })
  assert.deepEqual(good.issues, [])
  assert.deepEqual(good.config, { host: 'db.example.com', port: 1522, user: 'scott', service: 'pdb.example.com', tls: 'require', password: 'secret' })
  assert.ok(readOracleConfig({ host: 'evil.example.com/svc?x=', user: 'scott', service: 'XEPDB1' }).issues.some((issue) => issue.path === 'host'))
  assert.ok(readOracleConfig({ host: 'localhost:1521', user: 'scott', service: 'XEPDB1' }).issues.some((issue) => issue.path === 'host'))
  assert.ok(readOracleConfig({ host: 'localhost', user: 'scott', service: 'XEPDB1/inject' }).issues.some((issue) => issue.path === 'service'))
  assert.ok(readOracleConfig({ host: 'localhost', port: 70000, user: 'scott', service: 'XEPDB1' }).issues.some((issue) => issue.path === 'port'))
  assert.ok(readOracleConfig({ host: 'localhost', user: '', service: 'XEPDB1' }).issues.some((issue) => issue.path === 'user'))
  assert.ok(readOracleConfig({ host: 'localhost', user: 'scott', service: 'XEPDB1', tls: 'bogus' }).issues.some((issue) => issue.path === 'tls'))
  // OceanBase usernames commonly include tenant/cluster suffixes; they are never put in the connect string.
  assert.deepEqual(readOracleConfig({ host: 'obproxy', user: 'scott@tenant#cluster', service: 'XEPDB1' }).issues, [])
})

test('value codec keeps NUMBER precision and typed temporal/binary values', () => {
  const codec = oracleValueCodec
  const big = '123456789012345678901234567890.123456789'
  assert.deepEqual(codec.decode(big, { nativeType: 'NUMBER', logicalType: 'decimal' }), { kind: 'decimal', value: big })
  assert.deepEqual(codec.decode('42', { nativeType: 'NUMBER(10)', logicalType: 'decimal' }), { kind: 'decimal', value: '42', scale: 0 })
  assert.deepEqual(codec.decode('42', { nativeType: 'NUMBER', logicalType: 'integer' }), { kind: 'int64', value: '42' })
  assert.deepEqual(codec.decode(null, { nativeType: 'NUMBER', logicalType: 'decimal' }), { kind: 'null' })
  assert.deepEqual(codec.decode(undefined, { nativeType: 'VARCHAR2', logicalType: 'text' }), { kind: 'null' })
  assert.deepEqual(codec.decode('a text value', { nativeType: 'VARCHAR2(100)', logicalType: 'text' }), { kind: 'text', value: 'a text value' })
  assert.deepEqual(codec.decode('hex:abcd', { nativeType: 'CLOB', logicalType: 'text' }), { kind: 'text', value: 'hex:abcd' })
  assert.deepEqual(codec.decode(Buffer.from([0, 1, 254]), { nativeType: 'BLOB', logicalType: 'bytes' }), { kind: 'bytes', base64: 'AAH+', length: 3 })
  assert.deepEqual(codec.decode('0x1234', { nativeType: 'BLOB', logicalType: 'bytes' }), { kind: 'opaque', typeName: 'BLOB', display: '0x1234' })
  const ts = '2026-12-21 19:52:05.123456'
  assert.deepEqual(codec.decode(ts, { nativeType: 'TIMESTAMP(6)', logicalType: 'timestamp' }), { kind: 'temporal', subtype: 'timestamp', value: ts, precision: 6 })
  const tstz = '2026-12-21 19:52:05.123456 +08:00'
  assert.deepEqual(codec.decode(tstz, { nativeType: 'TIMESTAMP(6) WITH TIME ZONE', logicalType: 'timestamptz' }), { kind: 'temporal', subtype: 'timestamptz', value: tstz, precision: 6 })
  const date = new Date(2026, 11, 21, 19, 52, 5, 123)
  assert.deepEqual(codec.decode(date, { nativeType: 'DATE', logicalType: 'timestamp' }), { kind: 'temporal', subtype: 'timestamp', value: '2026-12-21 19:52:05.123', precision: 3 })
  // A JSON cell carries the server's own text (a large integer stays exact) for the Client to parse lazily.
  const bigJson = '123456789012345678901234567890'
  assert.deepEqual(codec.decode(bigJson, { nativeType: 'JSON', logicalType: 'json' }), { kind: 'json', raw: bigJson })
  assert.deepEqual(codec.decode('{"a":1}', { nativeType: 'JSON', logicalType: 'json' }), { kind: 'json', raw: '{"a":1}' })
  assert.deepEqual(scan(cellValueSchema, codec.decode('{"a":1}', { nativeType: 'JSON', logicalType: 'json' })), { ok: true, value: { kind: 'json', raw: '{"a":1}' } })
  // A value node-oracledb already parsed (no fetchAsString for DB_TYPE_JSON) is re-serialised to text.
  assert.deepEqual(codec.decode({ a: 1, b: [true, null] }, { nativeType: 'JSON', logicalType: 'json' }), { kind: 'json', raw: '{"a":1,"b":[true,null]}' })
  assert.equal(codec.decode('not json', { nativeType: 'JSON', logicalType: 'json' }).kind, 'opaque')
  // The IEEE specials of BINARY_FLOAT / BINARY_DOUBLE are `float-special` cells, never an opaque guess.
  assert.deepEqual(codec.decode(Number.NaN, { nativeType: 'BINARY_DOUBLE', logicalType: 'number' }), { kind: 'float-special', value: 'NaN' })
  assert.deepEqual(codec.decode(Number.POSITIVE_INFINITY, { nativeType: 'BINARY_DOUBLE', logicalType: 'number' }), { kind: 'float-special', value: 'Infinity' })
  assert.deepEqual(codec.decode(-Number.POSITIVE_INFINITY, { nativeType: 'BINARY_DOUBLE', logicalType: 'number' }), { kind: 'float-special', value: '-Infinity' })
  assert.deepEqual(codec.decode(1.5, { nativeType: 'BINARY_DOUBLE', logicalType: 'number' }), { kind: 'number', value: 1.5 })
  assert.equal(codec.decode('abc', { nativeType: 'BINARY_DOUBLE', logicalType: 'number' }).kind, 'opaque')
  assert.equal(codec.decode({ unsupported: true }, { nativeType: 'XMLTYPE', logicalType: 'unknown' }).kind, 'opaque')
  assert.equal(codec.decode('not-a-number', { nativeType: 'NUMBER', logicalType: 'decimal' }).kind, 'opaque')
  assert.equal(logicalTypeForNativeType('NUMBER(10,2)'), 'decimal')
  assert.equal(logicalTypeForNativeType('TIMESTAMP(6) WITH TIME ZONE'), 'timestamptz')
  assert.equal(logicalTypeForNativeType('BLOB'), 'bytes')
  assert.equal(logicalTypeForNativeType('VARCHAR2(100)'), 'text')
  assert.equal(logicalTypeForNativeType('SDO_GEOMETRY'), 'unknown')
})

test('value codec encodes canonical cells for oracledb binds', () => {
  const codec = oracleValueCodec
  assert.equal(codec.encode({ kind: 'null' }), null)
  assert.equal(codec.encode({ kind: 'bool', value: true }), 1)
  assert.equal(codec.encode({ kind: 'bool', value: false }), 0)
  assert.equal(codec.encode({ kind: 'number', value: 1.5 }), 1.5)
  assert.equal(codec.encode(int64('9007199254740993')), '9007199254740993')
  assert.equal(codec.encode(dec('123456789012345678901234567890.123456789')), '123456789012345678901234567890.123456789')
  assert.equal(codec.encode(text('hello')), 'hello')
  assert.deepEqual(codec.encode({ kind: 'bytes', base64: 'AQID', length: 3 }), Buffer.from([1, 2, 3]))
  assert.equal(codec.encode({ kind: 'temporal', subtype: 'timestamp', value: '2026-12-21 19:52:05' }), '2026-12-21 19:52:05')
  assert.equal(codec.encode({ kind: 'json', raw: '{"a":1}' }), '{"a":1}')
  assert.throws(() => codec.encode({ kind: 'array', value: [] }), (error: unknown) => isDriverError(error) && error.kind === 'unsupported')
  assert.throws(() => codec.encode({ kind: 'opaque', typeName: 'XMLTYPE', display: '<x/>' }), (error: unknown) => isDriverError(error))
})

test('dialect: identifiers, placeholders, safe previews and pagination', () => {
  assert.equal(oracleDialect.quoteIdentifier('Mixed"Name'), '"Mixed""Name"')
  assert.equal(oracleDialect.qualify({ namespace: ['APP'], name: 'ITEMS' }), '"APP"."ITEMS"')
  assert.equal(oracleDialect.qualify({ namespace: [], name: 'DUAL' }), '"DUAL"')
  assert.equal(oracleDialect.placeholder(0), ':1')
  assert.equal(oracleDialect.placeholder(4), ':5')
  assert.equal(oracleDialect.literal(text("O'Reilly")), "'O''Reilly'")
  assert.equal(oracleDialect.literal(text("back\\slash")), "'back\\slash'")
  assert.equal(oracleDialect.literal({ kind: 'null' }), 'NULL')
  assert.equal(oracleDialect.literal({ kind: 'bool', value: true }), '1')
  assert.equal(oracleDialect.literal({ kind: 'number', value: 12.5 }), '12.5')
  assert.equal(oracleDialect.literal(dec('-12345678901234567890.5')), '-12345678901234567890.5')
  assert.equal(oracleDialect.literal({ kind: 'bytes', base64: 'AQID', length: 3 }), "HEXTORAW('010203')")
  assert.equal(oracleDialect.literal({ kind: 'temporal', subtype: 'date', value: '2026-12-21' }), "DATE '2026-12-21'")
  assert.equal(oracleDialect.literal({ kind: 'temporal', subtype: 'timestamp', value: '2026-12-21 19:52:05' }), "TIMESTAMP '2026-12-21 19:52:05'")
  assert.equal(oracleDialect.literal({ kind: 'json', raw: '{"note":"it\'s"}' }), "'{\"note\":\"it''s\"}'")
  assert.equal(oracleDialect.literal({ kind: 'float-special', value: 'NaN' }), undefined)
  assert.equal(oracleDialect.literal({ kind: 'opaque', typeName: 'XMLTYPE', display: '<x/>' }), undefined)
  assert.equal(oracleDialect.literal({ kind: 'float-special', value: '-Infinity' }), undefined)
  assert.equal(oracleDialect.paginateRead, undefined, 'Oracle continues with a real cursor and does not re-query by offset')
})

test('error classification maps Oracle numbers to SDK kinds', () => {
  const make = (errorNum: number, message = `ORA-${String(errorNum).padStart(5, '0')}: message`) => ({ errorNum, code: `ORA-${String(errorNum).padStart(5, '0')}`, message })
  assert.equal(classifyOracleError(make(1017)).kind, 'auth')
  assert.equal(classifyOracleError(make(28001)).kind, 'auth')
  assert.equal(classifyOracleError(make(942)).kind, 'permission')
  assert.equal(classifyOracleError(make(1031)).kind, 'permission')
  assert.equal(classifyOracleError(make(1039)).kind, 'permission')
  for (const num of [1, 2290, 2291, 2292, 1400, 12899]) assert.equal(classifyOracleError(make(num)).kind, 'constraint')
  assert.equal(classifyOracleError(make(1013)).kind, 'cancelled')
  for (const num of [3113, 3114, 3135, 12170, 1012, 12541]) assert.equal(classifyOracleError(make(num)).kind, 'disconnect')
  for (const num of [54, 60, 4021]) {
    const classified = classifyOracleError(make(num))
    assert.equal(classified.kind, 'transient')
    assert.equal(classified.retryable, true)
  }
for (const num of [900, 905, 906, 933, 934]) assert.equal(classifyOracleError(make(num)).kind, 'syntax')
for (const num of [904, 2289]) assert.equal(classifyOracleError(make(num)).kind, 'not-found', `ORA-${String(num).padStart(5, '0')} is a missing object, not a dead session`)
  // NJS-123: node-oracledb broke the call because the connection's own call timeout (timeouts.statementMs) expired.
  const callTimeout = classifyOracleError({ code: 'NJS-123', message: 'NJS-123: call timeout of 1000 ms exceeded' })
  assert.equal(callTimeout.kind, 'timeout')
  assert.equal(callTimeout.retryable, true)
  const unknown = classifyOracleError({ message: 'something odd' })
  assert.equal(unknown.kind, 'unknown')
  assert.equal(unknown.retryable, false)
  assert.equal(classifyOracleError(make(1017)).retryable, false)
  const raised = fault('unsupported', 'DC-X', 'not implemented')
  assert.equal(classifyOracleError(raised).driverCode, 'DC-X')
  assert.equal(raised.retryable, false)
  assert.equal(classifyOracleError({ message: "PLS-00201: identifier 'DBMS_METADATA' must be declared" }).kind, 'unsupported')
})

const columns: readonly ColumnMetadata[] = [
  { name: 'ID', ordinal: 0, nativeType: 'NUMBER(10)', logicalType: 'decimal', nullable: false, editable: true, generated: false, identity: false },
  { name: 'NAME', ordinal: 1, nativeType: 'VARCHAR2(100)', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false },
  { name: 'CALC', ordinal: 2, nativeType: 'NUMBER', logicalType: 'decimal', nullable: true, editable: false, generated: true, identity: false },
]
const editBase: EditBuildRequest = {
  table: { namespace: ['APP'], name: 'ITEMS' }, operation: { kind: 'insert', values: {} }, columns,
  rowIdentity: { kind: 'primary-key', columns: ['ID'] },
}

test('edit facet builds parameterised INSERT/UPDATE/DELETE with safe previews', async () => {
  const runtime = createOracleRuntime('oracle')
  const facet = runtime ? (await import('../../packages/driver-oracle/src/dialect.ts')).oracleEditFacet : undefined
  assert.ok(facet !== undefined)
  const insert = await facet.build({ ...editBase, operation: { kind: 'insert', values: { ID: dec('7'), NAME: text("O'Reilly") } } })
  assert.equal(insert.statements.length, 1)
  assert.equal(insert.statements[0]?.sql, 'INSERT INTO "APP"."ITEMS" ("ID", "NAME") VALUES (:1, :2)')
  assert.deepEqual(insert.statements[0]?.params, [dec('7'), text("O'Reilly")])
  assert.equal(insert.statements[0]?.preview, 'INSERT INTO "APP"."ITEMS" ("ID", "NAME") VALUES (7, \'O\'\'Reilly\')')
  assert.match(insert.statements[0]?.summary ?? '', /^INSERT/)
  const update = await facet.build({ ...editBase, operation: { kind: 'update', key: { ID: dec('7') }, values: { NAME: text('new') } } })
  assert.equal(update.statements[0]?.sql, 'UPDATE "APP"."ITEMS" SET "NAME" = :1 WHERE "ID" = :2')
  assert.deepEqual(update.statements[0]?.params, [text('new'), dec('7')])
  assert.equal(update.statements[0]?.preview, 'UPDATE "APP"."ITEMS" SET "NAME" = \'new\' WHERE "ID" = 7')
  const del = await facet.build({ ...editBase, operation: { kind: 'delete', key: { ID: dec('7') } } })
  assert.equal(del.statements[0]?.sql, 'DELETE FROM "APP"."ITEMS" WHERE "ID" = :1')
  assert.deepEqual(del.statements[0]?.params, [dec('7')])
  assert.equal(del.statements[0]?.preview, 'DELETE FROM "APP"."ITEMS" WHERE "ID" = 7')
  // The unified edit rules: no identity → unsupported; generated or unknown columns and key drift → protocol faults.
  await assert.rejects(facet.build({ ...editBase, rowIdentity: { kind: 'none', columns: [] }, operation: { kind: 'delete', key: { ID: dec('7') } } }),
    (error: unknown) => isDriverError(error) && error.kind === 'unsupported')
  await assert.rejects(facet.build({ ...editBase, operation: { kind: 'insert', values: { CALC: dec('1') } } }),
    (error: unknown) => isDriverError(error) && error.kind === 'protocol' && error.driverCode === 'DC_EDIT_READONLY_COLUMN')
  await assert.rejects(facet.build({ ...editBase, operation: { kind: 'insert', values: { ID: dec('7'), NOPE: text('x') } } }), /does not exist/)
  await assert.rejects(facet.build({ ...editBase, operation: { kind: 'delete', key: { ID: dec('7'), NAME: text('x') } } }),
    (error: unknown) => isDriverError(error) && error.driverCode === 'DC_EDIT_KEY_MISMATCH')
  // A NULL key renders IS NULL instead of a comparison that could never match.
  const nullKey = await facet.build({ ...editBase, operation: { kind: 'delete', key: { ID: { kind: 'null' } } } })
  assert.equal(nullKey.statements[0]?.sql, 'DELETE FROM "APP"."ITEMS" WHERE "ID" IS NULL')
  assert.deepEqual(nullKey.statements[0]?.params, [])
})

test('oracle edit facet: optimistic concurrency skips values whose read representation is not round-trip safe', async () => {
  const oracleColumn = (nativeType: string, logicalType: ColumnMetadata['logicalType']): ColumnMetadata => ({
    name: 'COL', ordinal: 1, nativeType, logicalType, nullable: true, editable: true, generated: false, identity: false,
  })
  for (const [nativeType, logicalType] of [
    ['VARCHAR2(100)', 'text'], ['NVARCHAR2(100)', 'text'], ['CHAR(1)', 'text'], ['NCHAR(1)', 'text'], ['BOOLEAN', 'bool'],
  ] as const) assert.equal(oracleComparable(oracleColumn(nativeType, logicalType)), true, nativeType)
  for (const [nativeType, logicalType] of [
    ['NUMBER(10)', 'decimal'], ['NUMBER', 'decimal'], ['FLOAT(126)', 'number'], ['BINARY_FLOAT', 'number'], ['BINARY_DOUBLE', 'number'],
    ['TIMESTAMP(6)', 'timestamp'], ['TIMESTAMP(6) WITH TIME ZONE', 'timestamptz'], ['DATE', 'timestamp'],
    ['INTERVAL DAY(2) TO SECOND(6)', 'interval'], ['RAW(16)', 'bytes'], ['LONG RAW', 'bytes'], ['LONG', 'text'],
    ['CLOB', 'text'], ['NCLOB', 'text'], ['BLOB', 'bytes'], ['BFILE', 'unknown'], ['JSON', 'json'], ['XMLTYPE', 'unknown'],
    ['VARCHAR2(100)', 'unknown'], ['SDO_GEOMETRY', 'unknown'],
  ] as const) assert.equal(oracleComparable(oracleColumn(nativeType, logicalType)), false, nativeType)

  const facet = (await import('../../packages/driver-oracle/src/dialect.ts')).oracleEditFacet
  const expectedColumns: ColumnMetadata[] = [
    { name: 'ID', ordinal: 0, nativeType: 'NUMBER(10)', logicalType: 'decimal', nullable: false, editable: true, generated: false, identity: false },
    { name: 'NAME', ordinal: 1, nativeType: 'VARCHAR2(100)', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false },
    { name: 'FLAG', ordinal: 2, nativeType: 'BOOLEAN', logicalType: 'bool', nullable: true, editable: true, generated: false, identity: false },
    { name: 'TS', ordinal: 3, nativeType: 'TIMESTAMP(6)', logicalType: 'timestamp', nullable: true, editable: true, generated: false, identity: false },
    { name: 'AMT', ordinal: 4, nativeType: 'NUMBER(19,2)', logicalType: 'decimal', nullable: true, editable: true, generated: false, identity: false },
    { name: 'BIN', ordinal: 5, nativeType: 'RAW(16)', logicalType: 'bytes', nullable: true, editable: true, generated: false, identity: false },
    { name: 'NOTE', ordinal: 6, nativeType: 'CLOB', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false },
    { name: 'DOC', ordinal: 7, nativeType: 'JSON', logicalType: 'json', nullable: true, editable: true, generated: false, identity: false },
  ]
  const plan = await facet.build({
    table: { namespace: ['APP'], name: 'ITEMS' }, columns: expectedColumns, rowIdentity: { kind: 'primary-key', columns: ['ID'] },
    operation: {
      kind: 'update', key: { ID: dec('1') }, values: { NAME: text('new') },
      expected: {
        ID: dec('1'), NAME: text('old'), FLAG: { kind: 'bool', value: true },
        TS: { kind: 'temporal', subtype: 'timestamp', value: '2026-12-21 19:52:05.123456' }, AMT: dec('12.34'),
        BIN: { kind: 'bytes', base64: 'AQID', length: 3 }, NOTE: text('long text'), DOC: { kind: 'json', raw: '{"a":1}' },
      },
    },
  })
  assert.equal(
    plan.statements[0]?.sql,
    'UPDATE "APP"."ITEMS" SET "NAME" = :1 WHERE "ID" = :2 AND "NAME" = :3 AND "FLAG" = :4',
    'only text/bool expectations remain in the optimistic WHERE',
  )
  assert.deepEqual(plan.statements[0]?.params.map((cell) => cell.kind), ['text', 'decimal', 'text', 'bool'])
})

class FakeResultSet implements OraResultSet {
  readonly calls: number[] = []
  closeCalls = 0
  closed = false
  readonly #rows: unknown[][]
  constructor(rows: unknown[][]) { this.#rows = rows.map((row) => [...row]) }
  async getRows(numRows: number): Promise<unknown[][]> {
    this.calls.push(numRows)
    if (this.closed) throw new Error('NJS-018: invalid ResultSet')
    return this.#rows.splice(0, numRows)
  }
  async close(): Promise<void> { this.closeCalls += 1; this.closed = true }
}

type Handler = (sql: string, binds: readonly unknown[] | Record<string, unknown> | undefined, options: OraExecuteOptions | undefined) => OraResult | Promise<OraResult>

class FakeConnection implements OraConnection {
  calls: { sql: string; binds: unknown; options: OraExecuteOptions | undefined }[] = []
  handler: Handler = () => ({})
  transactionInProgress = false
  callTimeout?: number
  breaks = 0
  commits = 0
  rolls = 0
  closes = 0
  onBreak?: () => void
  async execute(sql: string, binds?: readonly unknown[] | Record<string, unknown>, options?: OraExecuteOptions): Promise<OraResult> {
    this.calls.push({ sql, binds, options })
    return await this.handler(sql, binds, options)
  }
  async break(): Promise<void> { this.breaks += 1; this.onBreak?.() }
  async commit(): Promise<void> { this.commits += 1; this.transactionInProgress = false }
  async rollback(): Promise<void> { this.rolls += 1; this.transactionInProgress = false }
  async close(): Promise<void> { this.closes += 1 }
}

const baseEnv: OracleSessionEnvironment = {
  profile: ORACLE_PROFILES['oracle'],
  config: { host: 'localhost', port: 1521, user: 'scott', service: 'XEPDB1', tls: 'disabled' },
  defaultSchema: 'SCOTT', readOnly: false, selfSid: 42,
}
const signal = (): AbortSignal => new AbortController().signal
const request = (overrides: Partial<import('@dsh-data-center/driver-sdk/runtime').ExecuteRequest> = {}) => ({
  sql: 'SELECT 1', maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: signal(), ...overrides,
})
type RowsResult = Extract<ResultSet, { kind: 'rows' }>
/** The single `rows` result of a v3 outcome; fails when the outcome is not one read page. */
const rowsOf = (outcome: StatementOutcome): RowsResult => {
  assert.equal(outcome.results.length, 1)
  const set = outcome.results[0]!
  assert.equal(set.kind, 'rows', 'a read yields a rows result')
  return set as RowsResult
}

test('session: non-continuable reads are capped and DML reports affected rows', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql, _binds, options) => {
    if (sql.startsWith('INSERT')) { conn.transactionInProgress = false; return { rowsAffected: 3 } }
    assert.equal(options?.outFormat, oracle.OUT_FORMAT_ARRAY)
    assert.equal(options?.maxRows, 3)
    assert.equal(options?.resultSet, false)
    return { metaData: [{ name: 'ID', dbTypeName: 'NUMBER', nullable: false }, { name: 'NAME', dbTypeName: 'VARCHAR2' }], rows: [['1', 'a'], ['2', 'b'], ['3', 'c']] }
  }
  const session = new OracleSession(conn, baseEnv)
  const result = await session.execute(request({ sql: 'SELECT id, name FROM items', maxRows: 2, fetchSize: 7 }))
  assert.equal(result.results.length, 1)
  assert.equal('continuation' in result, false, 'the v3 outcome has no continuation / affectedRows / hasMore top-level fields')
  const page = rowsOf(result)
  assert.equal(page.rows.length, 2)
  // `hasMore` is a data fact: the page was cut at maxRows and the server still had a third row,
  // even though a non-continuable read leaves no cursor with the continuation facet.
  assert.equal(page.hasMore, true)
  assert.equal(page.commandTag, 'SELECT')
  assert.deepEqual(page.warnings, [])
  assert.deepEqual(page.rows[0], [{ kind: 'decimal', value: '1' }, { kind: 'text', value: 'a' }])
  assert.equal(page.columns[0]?.logicalType, 'decimal')
  assert.equal(page.columns[1]?.logicalType, 'text')
  assert.equal(conn.calls[0]?.options?.fetchArraySize, 7)
  const dml = await session.execute(request({ sql: 'INSERT INTO items VALUES (1)', continuable: true }))
  // A statement without columns is a status result with the synthesised tag and the server counter.
  assert.deepEqual(dml, { results: [{ kind: 'status', commandTag: 'INSERT', affectedRows: 3, warnings: [] }] })
  assert.equal(conn.calls[1]?.options?.resultSet, false)
  assert.equal(conn.calls[1]?.options?.autoCommit, true)
  await session.close()
  await session.close()
  assert.equal(conn.closes, 1)
})

test('session: continuable result uses a real resultSet cursor with one pending row', async () => {
  const conn = new FakeConnection()
  const rs = new FakeResultSet([['1'], ['2'], ['3'], ['4'], ['5']])
  conn.handler = (_sql, _binds, options) => {
    assert.equal(options?.resultSet, true)
    return { metaData: [{ name: 'ID', dbTypeName: 'NUMBER', nullable: false }], resultSet: rs }
  }
  const session = new OracleSession(conn, baseEnv)
  const first = await session.execute(request({ sql: 'SELECT id FROM t', maxRows: 2, fetchSize: 2, continuable: true }))
  const page = rowsOf(first)
  assert.equal(page.columns[0]?.logicalType, 'decimal')
  assert.deepEqual(page.rows, [[dec('1')], [dec('2')]])
  assert.equal(page.hasMore, true)
  assert.deepEqual(rs.calls, [3])
  assert.equal(rs.closed, false)
  const next = await session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: signal() } satisfies ContinueRequest)
  assert.deepEqual(next.rows, [[dec('3')], [dec('4')]])
  assert.equal(next.hasMore, true)
  assert.deepEqual(rs.calls, [3, 2])
  const last = await session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: signal() })
  assert.deepEqual(last, { rows: [[dec('5')]], hasMore: false })
  assert.equal(rs.closed, true)
  assert.equal(rs.closeCalls, 1)
  await session.continuation.close()
  await session.continuation.close()
  assert.equal(rs.closeCalls, 1)
  await assert.rejects(session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: signal() }), /cursor is closed/)
  await session.close()
})

test('session: exhausted continuable result closes the resultSet immediately', async () => {
  const conn = new FakeConnection()
  const rs = new FakeResultSet([['1'], ['2']])
  conn.handler = () => ({ metaData: [{ name: 'ID', dbTypeName: 'NUMBER' }], resultSet: rs })
  const session = new OracleSession(conn, baseEnv)
  const result = await session.execute(request({ sql: 'SELECT id FROM t', maxRows: 5, continuable: true }))
  const page = rowsOf(result)
  assert.equal(page.hasMore, false)
  assert.equal(rs.closed, true)
  assert.equal(rs.closeCalls, 1)
  assert.deepEqual(page.rows, [[dec('1')], [dec('2')]])
  await session.close()
})

test('session: cancel calls break, abort settles through ORA-01013 and break failure breaks the session', async () => {
  const conn = new FakeConnection()
  const started = new Map<string, () => void>()
  let rejectSlow: (error: unknown) => void = () => undefined
  conn.handler = (sql) => {
    if (sql.startsWith('SELECT slow')) {
      return new Promise<OraResult>((_resolve, reject) => {
        rejectSlow = reject
        started.get(sql)?.()
      })
    }
    return { rowsAffected: 0 }
  }
  const waitStarted = (key: string): Promise<void> => new Promise((resolve) => { started.set(key, resolve) })
  conn.onBreak = () => rejectSlow(Object.assign(new Error('ORA-01013: user requested cancel of current operation'), { errorNum: 1013, code: 'ORA-01013' }))
  const session = new OracleSession(conn, baseEnv)
  const beginning = waitStarted('SELECT slow 1')
  const running = session.execute(request({ sql: 'SELECT slow 1' }))
  await beginning
  await session.cancel('user')
  await assert.rejects(running, (error: unknown) => classifyOracleError(error).kind === 'cancelled')
  assert.equal(conn.breaks, 1)
  // The connection is still usable after a confirmed break (protocol mode).
  assert.deepEqual(await session.execute(request({ sql: 'UPDATE t SET a = 1' })), { results: [{ kind: 'status', commandTag: 'UPDATE', affectedRows: 0, warnings: [] }] })
  conn.onBreak = () => rejectSlow(Object.assign(new Error('ORA-01013: user requested cancel of current operation'), { errorNum: 1013, code: 'ORA-01013' }))
  const controller = new AbortController()
  const beginningAbort = waitStarted('SELECT slow 2')
  const aborted = session.execute(request({ sql: 'SELECT slow 2', signal: controller.signal }))
  await beginningAbort
  controller.abort()
  await assert.rejects(aborted, (error: unknown) => isDriverError(error) && error.kind === 'cancelled')
  assert.equal(conn.breaks, 2)
  // A break that itself fails marks the session broken and rejects later work.
  conn.onBreak = () => { throw new Error('break unsupported') }
  const beginningFail = waitStarted('SELECT slow 3')
  const failing = session.execute(request({ sql: 'SELECT slow 3' }))
  await beginningFail
  await assert.rejects(session.cancel('user'), /break unsupported/)
  await assert.rejects(session.execute(request({ sql: 'SELECT 1 FROM dual' })), (error: unknown) => isDriverError(error) && error.driverCode === 'DC-SESSION-BROKEN')
  void failing
  await session.close()
  assert.equal(conn.closes, 1)
})

test('session: managed transactions report status, commit with a tag, take Oracle isolation levels and let DDL commit implicitly', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql, _binds, options) => {
    if (sql.startsWith('SET TRANSACTION')) {
      assert.equal(options?.autoCommit, false)
      conn.transactionInProgress = true
      return {}
    }
    if (sql.startsWith('CREATE')) { conn.transactionInProgress = false; return { rowsAffected: 0 } }
    if (sql.startsWith('INSERT')) { assert.equal(options?.autoCommit, false); conn.transactionInProgress = true; return { rowsAffected: 1 } }
    return { rowsAffected: 0 }
  }
  const session = new OracleSession(conn, baseEnv)
  assert.equal('inTransaction' in session.transaction, false, 'the v3 transaction facet reports status(), not inTransaction()')
  assert.deepEqual(await session.transaction.status(), { open: false, aborted: false })
  await session.transaction.begin(signal())
  assert.deepEqual(await session.transaction.status(), { open: true, aborted: false })
  assert.equal(conn.calls[0]?.sql, 'SET TRANSACTION READ WRITE')
  assert.equal(conn.calls[0]?.options?.autoCommit, false)
  await session.execute(request({ sql: 'INSERT INTO t VALUES (1)' }))
  assert.equal((await session.transaction.status()).open, true)
  assert.equal(conn.calls[1]?.options?.autoCommit, false)
  await session.execute(request({ sql: 'CREATE TABLE x (id NUMBER)' }))
  // DDL commits before and after itself: the transaction is closed, the managed mode stays armed.
  assert.deepEqual(await session.transaction.status(), { open: false, aborted: false })
  await session.transaction.begin(signal())
  await assert.rejects(session.transaction.begin(signal()), (error: unknown) => isDriverError(error) && error.driverCode === 'DC-TX-ACTIVE')
  await session.transaction.rollback(signal())
  assert.equal((await session.transaction.status()).open, false)
  assert.equal(conn.rolls, 1)
  await session.transaction.begin(signal())
  assert.deepEqual(await session.transaction.commit(signal()), { commandTag: 'COMMIT' })
  assert.equal((await session.transaction.status()).open, false)
  assert.equal(conn.commits, 1)
  await session.execute(request({ sql: 'UPDATE t SET a = 2' }))
  assert.equal(conn.calls[conn.calls.length - 1]?.options?.autoCommit, true)
  assert.equal((await session.transaction.status()).open, false)

  // The two isolation levels Oracle has are spelled as SET TRANSACTION ISOLATION LEVEL, which is
  // itself the transaction's first statement; the three it lacks are refused as unsupported.
  await session.transaction.begin(signal(), { isolation: 'serializable' })
  assert.equal(conn.calls[conn.calls.length - 1]?.sql, 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')
  assert.equal((await session.transaction.status()).open, true)
  await session.transaction.rollback(signal())
  await session.transaction.begin(signal(), { isolation: 'read-committed' })
  assert.equal(conn.calls[conn.calls.length - 1]?.sql, 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
  await session.transaction.rollback(signal())
  for (const isolation of ['read-uncommitted', 'repeatable-read', 'snapshot'] as const) {
    await assert.rejects(session.transaction.begin(signal(), { isolation }),
      (error: unknown) => isDriverError(error) && error.kind === 'unsupported' && error.featureId === 'transaction.managed' && error.driverCode === 'DC-ISOLATION-UNSUPPORTED', isolation)
    assert.deepEqual(await session.transaction.status(), { open: false, aborted: false }, `${isolation}: a refused begin leaves no managed transaction`)
  }
  // The `readOnly` option of begin is honoured on a read-write connection.
  await session.transaction.begin(signal(), { readOnly: true })
  assert.equal(conn.calls[conn.calls.length - 1]?.sql, 'SET TRANSACTION READ ONLY')
  await session.transaction.rollback(signal())
  await session.close()

  // A read-only connection begins with READ ONLY whatever isolation is asked: a read-only Oracle
  // transaction is serializable by definition, and the access mode wins.
  const roConn = new FakeConnection()
  roConn.handler = (sql) => { if (sql.startsWith('SET TRANSACTION')) { roConn.transactionInProgress = true } return {} }
  const roSession = new OracleSession(roConn, { ...baseEnv, readOnly: true })
  await roSession.transaction.begin(signal())
  assert.equal(roConn.calls[0]?.sql, 'SET TRANSACTION READ ONLY')
  await roSession.transaction.rollback(signal())
  await roSession.transaction.begin(signal(), { isolation: 'serializable' })
  assert.equal(roConn.calls[roConn.calls.length - 1]?.sql, 'SET TRANSACTION READ ONLY')
  await roSession.transaction.commit(signal())
  assert.equal((await roSession.transaction.status()).open, false)
  await roSession.close()
})

test('session: OceanBase begin falls back when SET TRANSACTION (with or without an isolation level) is not parsed', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.startsWith('SET TRANSACTION')) throw Object.assign(new Error('ORA-00900: invalid SQL statement'), { errorNum: 900, code: 'ORA-00900' })
    return { rowsAffected: 0 }
  }
  const session = new OracleSession(conn, { ...baseEnv, profile: ORACLE_PROFILES['oceanbase-oracle'] })
  await session.transaction.begin(signal())
  assert.equal(conn.calls[1]?.sql, 'SELECT 1 FROM DUAL')
  assert.deepEqual(await session.transaction.status(), { open: true, aborted: false })
  await session.transaction.rollback(signal())
  await session.transaction.begin(signal(), { isolation: 'serializable' })
  assert.equal(conn.calls[2]?.sql, 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')
  assert.equal(conn.calls[3]?.sql, 'SELECT 1 FROM DUAL')
  assert.equal((await session.transaction.status()).open, true)
  await session.transaction.rollback(signal())
  await session.close()
})

test('session: probe reports policy-only read-only and degrades optional privileges', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.includes('product_component_version')) return { rows: [{ V: '19.3.0.0.0' }] }
    if (sql.includes('plan_table') || sql.includes('v$session')) {
      throw Object.assign(new Error('ORA-00942: table or view does not exist'), { errorNum: 942, code: 'ORA-00942' })
    }
    return { rows: [{ OK: 1 }] }
  }
  const session = new OracleSession(conn, baseEnv)
  const probe = await session.probe(signal())
  assert.equal(probe.serverVersion, '19.3.0.0.0')
      assert.equal(probe.facts.readOnlyEnforcement, 'policy-only')
      assert.equal(probe.facts.stringEscapes, 'standard')
      assert.equal(probe.features['query.execute']?.state, 'supported')
      assert.deepEqual(probe.features['query.cancel'], { state: 'supported', limits: { mode: 'protocol' } })
      assert.deepEqual(probe.features['result.continue'], { state: 'supported', limits: { mode: 'cursor' } })
      assert.equal(probe.features['planner.estimated']?.state, 'unavailable')
      assert.equal(probe.features['planner.estimated']?.state === 'unavailable' ? probe.features['planner.estimated']?.reason : '', 'privilege')
      // The unreadable catalog also denies the V$SESSION lookup behind DBMS_XPLAN.DISPLAY_CURSOR:
      // the actual plan degrades to privilege here instead of failing at first use.
      assert.equal(probe.features['planner.analyze']?.state, 'unavailable')
      assert.equal(probe.features['planner.analyze']?.state === 'unavailable' ? probe.features['planner.analyze']?.reason : '', 'privilege')
      assert.equal(probe.features['session.list']?.state, 'unavailable')
      await session.close()

  const okConn = new FakeConnection()
  okConn.handler = (sql) => {
    if (sql.includes('product_component_version')) return { rows: [{ V: '11.2.0.4.0' }] }
    if (sql.includes('prev_sql_id')) return { rows: [{ SQL_ID: 'abcdefgh1', CHILD_NUMBER: 0 }] }
    if (sql.includes('DISPLAY_CURSOR')) return { rows: [{ P: ACTUAL_PLAN_TEXT }] }
    return { rows: [{ OK: 1 }] }
  }
  const oldSession = new OracleSession(okConn, baseEnv)
  const oldProbe = await oldSession.probe(signal())
  assert.equal(oldProbe.serverVersion, '11.2.0.4.0')
  assert.deepEqual(oldProbe.features['query.execute']?.state === 'unavailable' ? oldProbe.features['query.execute']?.reason : '', 'version')
  assert.equal(oldProbe.features['planner.estimated']?.state, 'supported')
  assert.equal(oldProbe.features['planner.analyze']?.state, 'supported')
  assert.equal(oldProbe.features['session.list']?.state, 'supported')
  // The probe ran the wrapped read, found its cursor and read it back.
  assert.deepEqual(okConn.calls.filter((call) => call.sql === PROBE_STATEMENT || call.sql === PREV_CURSOR_SQL || call.sql === DISPLAY_ACTUAL).map((call) => call.sql), [PROBE_STATEMENT, PREV_CURSOR_SQL, DISPLAY_ACTUAL])
  await oldSession.close()
})

test('catalog: describe folds columns, primary key, unique indexes and foreign keys', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.includes('object_type FROM all_objects')) return { rows: [{ OBJECT_TYPE: 'TABLE' }] }
    if (sql.includes('all_tab_columns')) {
      return { rows: [
        { COLUMN_NAME: 'ID', COLUMN_ID: 1, DATA_TYPE: 'NUMBER', DATA_PRECISION: 10, DATA_SCALE: 0, NULLABLE: 'N', VIRTUAL_COLUMN: 'NO', IDENTITY_COLUMN: 'NO', HIDDEN_COLUMN: 'NO' },
        { COLUMN_NAME: 'NAME', COLUMN_ID: 2, DATA_TYPE: 'VARCHAR2', CHAR_LENGTH: 100, NULLABLE: 'Y', VIRTUAL_COLUMN: 'NO', IDENTITY_COLUMN: 'NO', HIDDEN_COLUMN: 'NO' },
        { COLUMN_NAME: 'FULL_NAME', COLUMN_ID: 3, DATA_TYPE: 'VARCHAR2', CHAR_LENGTH: 200, NULLABLE: 'Y', VIRTUAL_COLUMN: 'YES', IDENTITY_COLUMN: 'NO', HIDDEN_COLUMN: 'NO' },
      ] }
    }
    if (sql.includes("constraint_type = 'P'")) return { rows: [{ COLUMN_NAME: 'ID', POSITION: 1 }] }
    if (sql.includes('all_indexes')) return { rows: [
      { INDEX_NAME: 'PK_ITEMS', UNIQUENESS: 'UNIQUE', INDEX_TYPE: 'NORMAL', COLUMN_NAME: 'ID', COLUMN_POSITION: 1, DESCEND: 'ASC' },
      { INDEX_NAME: 'UX_NAME', UNIQUENESS: 'UNIQUE', INDEX_TYPE: 'NORMAL', COLUMN_NAME: 'NAME', COLUMN_POSITION: 1, DESCEND: 'DESC' },
    ] }
    if (sql.includes("constraint_type = 'R'")) return { rows: [{ CONSTRAINT_NAME: 'FK_OWNER', COLUMN_NAME: 'OWNER_ID', REF_OWNER: 'APP', REF_TABLE: 'OWNERS', REF_COLUMN: 'ID' }] }
    if (sql.includes('all_tab_comments')) return { rows: [{ COMMENTS: 'items table' }] }
    return { rows: [] }
  }
  const session = new OracleSession(conn, baseEnv)
  const description: ObjectDescription = await session.catalog.describe({ namespace: ['APP'], name: 'ITEMS' }, signal())
  assert.equal(description.kind, 'table')
  assert.deepEqual(description.ref, { namespace: ['APP'], name: 'ITEMS', kind: 'table' })
  assert.equal(description.columns.length, 3)
  assert.equal(description.columns[0]?.nativeType, 'NUMBER(10)')
  assert.equal(description.columns[0]?.logicalType, 'decimal')
  assert.equal(description.columns[0]?.nullable, false)
  assert.equal(description.columns[1]?.nativeType, 'VARCHAR2(100)')
  assert.equal(description.columns[2]?.generated, true)
  assert.equal(description.columns[2]?.editable, false)
  assert.deepEqual(description.rowIdentity, { kind: 'primary-key', columns: ['ID'] })
  // v3 index columns are ordered `{ name, position, direction? }` entries; ALL_IND_COLUMNS.DESCEND maps the direction.
  assert.deepEqual(description.indexes, [
    { name: 'PK_ITEMS', kind: 'primary', columns: [{ name: 'ID', position: 1, direction: 'asc' }], method: 'NORMAL' },
    { name: 'UX_NAME', kind: 'unique', columns: [{ name: 'NAME', position: 1, direction: 'desc' }], method: 'NORMAL' },
  ])
  assert.deepEqual(description.indexes.map((index) => columnsOf(index)), [['ID'], ['NAME']])
  assert.deepEqual(description.foreignKeys, [{ name: 'FK_OWNER', columns: ['OWNER_ID'], references: { namespace: ['APP'], table: 'OWNERS', columns: ['ID'] } }])
  assert.deepEqual(description.checkConstraints, [], 'table-level CHECK constraints are a later step')
  assert.deepEqual(description.triggers, [], 'triggers are a later step')
  assert.equal(description.comment, 'items table')
  assert.match(conn.calls.find((call) => call.sql.includes('all_indexes'))?.sql ?? '', /ic\.descend/, 'the dictionary is asked for the sort direction')
  await session.close()
})

test('catalog: index columns without DESCEND carry no direction; a dictionary without the column is read without it', async () => {
  assert.deepEqual(
    foldIndexes([
      { INDEX_NAME: 'I_MULTI', UNIQUENESS: 'NONUNIQUE', INDEX_TYPE: 'NORMAL', COLUMN_NAME: 'B', COLUMN_POSITION: 2 },
      { INDEX_NAME: 'I_MULTI', UNIQUENESS: 'NONUNIQUE', INDEX_TYPE: 'NORMAL', COLUMN_NAME: 'A', COLUMN_POSITION: 1, DESCEND: 'NONE' },
    ], []),
    [{ name: 'I_MULTI', kind: 'nonUnique', columns: [{ name: 'B', position: 2 }, { name: 'A', position: 1, direction: 'none' }], method: 'NORMAL' }],
  )
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.includes('object_type FROM all_objects')) return { rows: [{ OBJECT_TYPE: 'TABLE' }] }
    if (sql.includes('ic.descend')) throw Object.assign(new Error('ORA-00904: "DESCEND": invalid identifier'), { errorNum: 904, code: 'ORA-00904' })
    if (sql.includes('all_indexes')) return { rows: [{ INDEX_NAME: 'PK_ITEMS', UNIQUENESS: 'UNIQUE', INDEX_TYPE: 'NORMAL', COLUMN_NAME: 'ID', COLUMN_POSITION: 1 }] }
    if (sql.includes("constraint_type = 'P'")) return { rows: [{ COLUMN_NAME: 'ID', POSITION: 1 }] }
    return { rows: [] }
  }
  const session = new OracleSession(conn, baseEnv)
  const description = await session.catalog.describe({ namespace: ['APP'], name: 'ITEMS' }, signal())
  assert.deepEqual(description.indexes, [{ name: 'PK_ITEMS', kind: 'primary', columns: [{ name: 'ID', position: 1 }], method: 'NORMAL' }])
  const indexQueries = conn.calls.filter((call) => call.sql.includes('all_indexes')).map((call) => call.sql)
  assert.equal(indexQueries.length, 2, 'the query is retried once without the DESCEND column')
  assert.doesNotMatch(indexQueries[1]!, /descend/)
  await session.close()
})

test('catalog: namespaces are one-level paths, and objects / routines / search honour the kinds filter', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.includes('all_users')) return { rows: [{ NAME: 'APP' }, { NAME: 'OTHER' }] }
    if (sql.includes('num_rows')) {
      return { rows: [
        { NAME: 'ITEMS', OBJECT_TYPE: 'TABLE', NUM_ROWS: '120', COMMENTS: 'items' },
        { NAME: 'ITEMS_V', OBJECT_TYPE: 'VIEW', COMMENTS: null },
        { NAME: 'ITEMS_MV', OBJECT_TYPE: 'MATERIALIZED VIEW' },
      ] }
    }
    if (sql.includes('object_type AS object_type FROM all_objects')) return { rows: [{ NAME: 'DO_IT', OBJECT_TYPE: 'PROCEDURE' }, { NAME: 'FN', OBJECT_TYPE: 'FUNCTION' }, { NAME: 'PKG', OBJECT_TYPE: 'PACKAGE' }] }
    if (sql.includes('END AS kind')) return { rows: [{ SCHEMA_NAME: 'APP', NAME: 'ITEMS', KIND: 'table' }, { SCHEMA_NAME: 'APP', NAME: 'FN', KIND: 'function' }] }
    return { rows: [] }
  }
  const session = new OracleSession(conn, baseEnv)
  assert.deepEqual(await session.catalog.namespaces(signal()), [{ path: ['APP'] }, { path: ['OTHER'] }, { path: ['SCOTT'], isDefault: true }])
  const all = await session.catalog.objects(['APP'], {}, signal())
  assert.deepEqual(all.map((object) => [object.name, object.kind, object.rowsEstimate, object.comment]), [['ITEMS', 'table', 120, 'items'], ['ITEMS_V', 'view', undefined, undefined], ['ITEMS_MV', 'materialized-view', undefined, undefined]])
  assert.deepEqual((await session.catalog.objects(['APP'], { kinds: ['view'] }, signal())).map((object) => object.name), ['ITEMS_V'])
  assert.deepEqual((await session.catalog.objects(['APP'], { kinds: ['sequence'] }, signal())), [], 'Oracle lists no sequences as objects')
  const routines = await session.catalog.routines!(['APP'], {}, signal())
  assert.deepEqual(routines.map((routine) => [routine.name, routine.kind]), [['DO_IT', 'procedure'], ['FN', 'function'], ['PKG', 'procedure']])
  assert.deepEqual((await session.catalog.routines!(['APP'], { kinds: ['function'] }, signal())).map((routine) => routine.name), ['FN'])
  const search = await session.catalog.search!('it', ['APP'], 25, {}, signal())
  assert.deepEqual(search.map((object) => [object.schema, object.name, object.kind]), [['APP', 'ITEMS', 'table'], ['APP', 'FN', 'function']])
  assert.deepEqual((await session.catalog.search!('it', ['APP'], 25, { kinds: ['table'] }, signal())).map((object) => object.name), ['ITEMS'])
  assert.equal((conn.calls.find((call) => call.sql.includes('END AS kind'))?.binds as readonly unknown[])[2], 25, 'search binds its limit')
  await session.close()
})

test('sessions: terminate kills through ALTER SYSTEM KILL SESSION and the cancel mode is refused as unsupported', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.includes('v$session s')) return { rows: [{ SID: 7, SERIAL: 99, USERNAME: 'SCOTT', MACHINE: 'ws', STATUS: 'ACTIVE', LAST_CALL_ET: 3 }] }
    return { rowsAffected: 0 }
  }
  const session = new OracleSession(conn, baseEnv)
  const sessions = await session.sessions.list(signal())
  assert.equal(sessions.length, 1)
  assert.equal(sessions[0]?.id, 7)
  assert.equal(sessions[0]?.elapsedSeconds, 3)
  await assert.rejects(session.sessions.kill(7, { mode: 'cancel' }, signal()),
    (error: unknown) => isDriverError(error) && error.kind === 'unsupported' && error.featureId === 'session.kill' && error.driverCode === 'DC-SESSION-KILL-MODE')
  assert.equal(conn.calls.some((call) => call.sql.startsWith('ALTER SYSTEM KILL SESSION')), false, 'a refused mode sends nothing')
  await session.sessions.kill('7', { mode: 'terminate' }, signal())
  assert.equal(conn.calls[conn.calls.length - 1]?.sql, "ALTER SYSTEM KILL SESSION '7,99' IMMEDIATE")
  // The listing is required first, and the workbench's own session is never killed from here.
  await assert.rejects(session.sessions.kill(7, { mode: 'terminate' }, signal()), (error: unknown) => isDriverError(error) && error.kind === 'not-found')
  await assert.rejects(session.sessions.kill(42, { mode: 'terminate' }, signal()), (error: unknown) => isDriverError(error) && error.driverCode === 'DC-SESSION-SELF')
  await session.close()
})

test('product differences live in one profile table; no product boolean is left to branch on', () => {
  for (const profile of Object.values(ORACLE_PROFILES)) {
    assert.equal('oceanbase' in profile, false)
    assert.ok(profile.versionProbes.length > 0)
    assert.ok(profile.nlsSetup.length > 0)
    assert.equal(typeof profile.beginFallback, 'boolean')
    assert.equal(typeof profile.ddlFallback, 'boolean')
    assert.ok(['server', 'static'].includes(profile.maintainedSchemas))
  }
  assert.equal(profileOf('oracle')?.maintainedSchemas, 'server')
  assert.equal(profileOf('oceanbase-oracle')?.maintainedSchemas, 'static')
  assert.equal(profileOf('oceanbase-oracle')?.ddlFallback, true)
  assert.equal(profileOf('oceanbase-oracle')?.beginFallback, true)
  assert.equal(profileOf('nope'), undefined)
})

const PLAN_TEXT = [
  '--------------------------------------------------------------------',
  '| Id  | Operation         | Name | Rows  | Cost (%CPU)|',
  '--------------------------------------------------------------------',
  '|   0 | SELECT STATEMENT  |      |     1|     2   (0)|',
  '|   1 |  TABLE ACCESS FULL| T    |     1|     2   (0)|',
  '--------------------------------------------------------------------',
].join('\n')

/** What DBMS_XPLAN.DISPLAY_CURSOR answers for the probe's `SELECT 1 AS ok FROM dual` (shape from Oracle 23ai). */
const ACTUAL_PLAN_TEXT = [
  'SQL_ID  241k3u7hh7yfq, child number 0',
  '-------------------------------------',
  'SELECT 1 AS OK FROM DUAL',
  '',
  'Plan hash value: 1388734953',
  '',
  '---------------------------------------------------------------------------',
  '| Id  | Operation        | Name | Starts | E-Rows | Cost (%CPU)| A-Rows | A-Time |',
  '---------------------------------------------------------------------------',
  '|   0 | SELECT STATEMENT |      |      1 |      1 |     2   (0)|      1 |00:00:0|',
  '|   1 |  FAST DUAL       |      |      1 |      1 |     2   (0)|      1 |00:00:0|',
  '---------------------------------------------------------------------------',
].join('\n')

/** A FakeConnection answering everything the contract suite asks for one product. */
function contractConnection(version: string): FakeConnection {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.includes('product_component_version') || sql.includes('ob_version')) return { rows: [{ V: version }] }
    if (sql.includes('object_type FROM all_objects')) return { rows: [{ OBJECT_TYPE: 'TABLE' }] }
    if (sql.includes('dbms_metadata.get_ddl')) return { rows: [{ DDL: 'CREATE TABLE "APP"."ITEMS" ("ID" NUMBER(10) NOT NULL ENABLE)' }] }
    if (sql.includes('all_tab_columns')) {
      return { rows: [
        { COLUMN_NAME: 'ID', COLUMN_ID: 1, DATA_TYPE: 'NUMBER', DATA_PRECISION: 10, DATA_SCALE: 0, NULLABLE: 'N', VIRTUAL_COLUMN: 'NO', IDENTITY_COLUMN: 'NO', HIDDEN_COLUMN: 'NO' },
        { COLUMN_NAME: 'NAME', COLUMN_ID: 2, DATA_TYPE: 'VARCHAR2', CHAR_LENGTH: 100, NULLABLE: 'Y', VIRTUAL_COLUMN: 'NO', IDENTITY_COLUMN: 'NO', HIDDEN_COLUMN: 'NO' },
      ] }
    }
    if (sql.includes("constraint_type = 'P'")) return { rows: [{ COLUMN_NAME: 'ID', POSITION: 1 }] }
    if (sql.includes('prev_sql_id')) return { rows: [{ SQL_ID: 'abcdefgh1', CHILD_NUMBER: 0 }] }
    if (sql.includes('DISPLAY_CURSOR')) return { rows: [{ P: ACTUAL_PLAN_TEXT }] }
    if (sql.includes('DBMS_XPLAN')) return { rows: [{ P: PLAN_TEXT }] }
    if (sql.includes('all_users') || sql.includes('all_indexes') || sql.includes("constraint_type = 'R'") || sql.includes('all_source') || sql.includes('v$session')) return { rows: [] }
    if (sql.includes('all_tab_comments')) return { rows: [{ COMMENTS: 'items' }] }
    return { rows: [{ OK: 1 }] }
  }
  return conn
}

test('oracle runtime connect: the target schema becomes CURRENT_SCHEMA of the session', async () => {
  const conns: FakeConnection[] = []
  const runtime = createOracleRuntime('oracle', {
    getConnection: async () => { const conn = new FakeConnection(); conn.handler = (sql) => sql.includes('CURRENT_SCHEMA') ? { rows: [{ SCHEMA_NAME: 'SCOTT', SID: 7 }] } : {}; conns.push(conn); return conn },
  })
  const request = (namespace: string[]): Parameters<typeof runtime.connect>[0] => ({
    connectionId: 'c1', revision: 1, driverId: driverId('oracledb'), productId: productId('oracle'), namespace, access: 'read-write', signal: new AbortController().signal,
    options: { host: 'localhost', port: 1521, user: 'scott', service: 'XEPDB1', tls: 'disabled' }, secrets: { password: 'tiger' },
    timeouts: { connectMs: 1000, statementMs: 1000 },
  })
  const narrowed = await runtime.connect(request(['app "q"']))
  assert.ok(conns[0]!.calls.some((call) => call.sql === 'ALTER SESSION SET CURRENT_SCHEMA = "app ""q"""'), conns[0]!.calls.map((call) => call.sql).join(' | '))
  // node-oracledb's callTimeout bounds every round trip on the connection itself: timeouts.statementMs in milliseconds.
  assert.equal(conns[0]!.callTimeout, 1000)
  assert.equal((await narrowed.probe(new AbortController().signal)).facts.statementTimeout, 'server')
  await narrowed.close()
  const plain = await runtime.connect(request([]))
  assert.equal(conns[1]!.calls.some((call) => call.sql.includes('CURRENT_SCHEMA') && call.sql.startsWith('ALTER')), false, 'no namespace: the login default schema applies')
  await plain.close()

  // 0 leaves the Host's timer as the only bound; a connection without the attribute connects all the same.
  const unbounded = await runtime.connect({ ...request([]), timeouts: { connectMs: 1000, statementMs: 0 } })
  assert.equal(conns[2]!.callTimeout, undefined)
  assert.equal((await unbounded.probe(new AbortController().signal)).facts.statementTimeout, 'host')
  await unbounded.close()
  const legacyConn = new FakeConnection()
  Object.defineProperty(legacyConn, 'callTimeout', {
    get: () => undefined,
    set: () => { throw new Error('call timeouts are not supported on this connection') },
  })
  const legacy = createOracleRuntime('oracle', { getConnection: async () => legacyConn })
  const legacySession = await legacy.connect(request([]))
  try { assert.equal((await legacySession.probe(new AbortController().signal)).facts.statementTimeout, 'host') } finally { await legacySession.close() }
})

test('driver contract suite: both products honour their manifest and exercise the shared Oracle plan path', async () => {
  const sessions: OracleSession[] = []
  const report = await runContractSuite(contribution, {
    connect: async (product: ProductManifest) => {
      const profile = profileOf(product.id)
      assert.ok(profile)
      const session = new OracleSession(contractConnection(product.id === 'oracle' ? '19.3.0.0.0' : '4.2.1.0'), { ...baseEnv, profile })
      sessions.push(session)
      return session
    },
    samples: {
      execute: { sql: 'SELECT 1 FROM dual' },
      namespace: ['APP'],
      describe: { namespace: ['APP'], name: 'ITEMS' },
      ddl: { namespace: ['APP'], name: 'ITEMS' },
      edit: { ...editBase, operation: { kind: 'insert', values: { ID: dec('7'), NAME: text('x') } } },
    },
    // The v2 authoring facts drive the shared splitter: a lone `/` ends a PL/SQL block statement
    // (and is no statement itself), the inner `;` of a block never splits, q-quotes hide `;`.
    lexicalSamples: [
      { sql: 'SELECT 1 FROM dual;\nSELECT 2 FROM dual;', statements: ['SELECT 1 FROM dual', 'SELECT 2 FROM dual'] },
      { sql: 'BEGIN\n  NULL;\nEND;\n/\nSELECT 1 FROM dual;', statements: ['BEGIN\n  NULL;\nEND', 'SELECT 1 FROM dual'] },
      { sql: 'CREATE PROCEDURE p AS\nBEGIN\n  NULL;\nEND;\n/\nSELECT 1 FROM dual', statements: ['CREATE PROCEDURE p AS\nBEGIN\n  NULL;\nEND', 'SELECT 1 FROM dual'] },
      { sql: "SELECT q'[a;b]' AS q, 1 FROM dual; -- trailing comment", statements: ["SELECT q'[a;b]' AS q, 1 FROM dual"] },
      { sql: 'SELECT 1 / 2 FROM dual', statements: ['SELECT 1 / 2 FROM dual'] },
    ],
  })
  assert.deepEqual(report.map((entry) => entry.productId), ['oracle', 'oceanbase-oracle'])
  const oracle = report[0]!.features
  const oceanbase = report[1]!.features
  assert.equal(oracle.find((feature) => feature.id === 'planner.analyze')?.probeState, 'supported')
  assert.equal(oracle.find((feature) => feature.id === 'planner.estimated')?.probeState, 'supported')
  assert.equal(oracle.find((feature) => feature.id === 'planner.estimated')?.exercised, true)
  assert.equal(oceanbase.find((feature) => feature.id === 'planner.estimated')?.probeState, 'supported')
  assert.equal(oceanbase.find((feature) => feature.id === 'planner.estimated')?.exercised, true)
  assert.equal(oceanbase.find((feature) => feature.id === 'planner.analyze')?.probeState, 'supported')
  // The contract suite never executes an actual plan itself; the probe already ran the path once.
  assert.equal(oracle.find((feature) => feature.id === 'planner.analyze')?.exercised, false)
  for (const product of report) {
    assert.equal(product.features.length, 13, product.productId)
    for (const feature of product.features) {
      assert.equal(feature.facet, 'present', `${product.productId}/${feature.id}`)
      assert.notEqual(feature.probeState, 'unknown', `${product.productId}/${feature.id}`)
    }
    for (const id of ['query.execute', 'transaction.managed', 'catalog.browse', 'catalog.ddl', 'catalog.routines', 'catalog.search', 'planner.estimated', 'session.list', 'data.edit']) {
      assert.equal(product.features.find((feature) => feature.id === id)?.exercised, true, `${product.productId}/${id}`)
    }
  }
  for (const session of sessions) await session.close()
})

test('planner: both products run the same EXPLAIN PLAN + DBMS_XPLAN path and clean their own PLAN_TABLE row', async () => {
  for (const profile of Object.values(ORACLE_PROFILES)) {
    const conn = contractConnection(profile.id === 'oracle' ? '19.3.0.0.0' : '4.2.1.0')
    const session = new OracleSession(conn, { ...baseEnv, profile })
    try {
      const probe = await session.probe(signal())
      assert.equal(probe.features['planner.estimated']?.state, 'supported', profile.id)
      const plan = await session.planner!.explain('SELECT 1 FROM dual', { analyze: false, signal: signal() })
      assert.equal(plan.format, 'text')
      assert.match(plan.text, /TABLE ACCESS FULL/)
      assert.ok(plan.tree?.tables.some((table) => table.name === 'T'), `${profile.id}: normalized tree`)
      const explainCall = conn.calls.find((call) => call.sql.startsWith('EXPLAIN PLAN SET STATEMENT_ID'))
      assert.ok(explainCall, `${profile.id}: EXPLAIN PLAN executed`)
      assert.match(explainCall.sql, /FOR SELECT 1 FROM dual$/)
      const statementId = /STATEMENT_ID = '([^']+)'/.exec(explainCall.sql)?.[1]
      assert.ok(statementId, `${profile.id}: statement id`)
      assert.ok(conn.calls.some((call) => call.sql.includes('DBMS_XPLAN.DISPLAY') && call.sql.includes(`'${statementId}'`)), `${profile.id}: DBMS_XPLAN reads the same statement id`)
      assert.deepEqual(conn.calls.find((call) => call.sql.startsWith('DELETE FROM plan_table'))?.binds, [statementId], `${profile.id}: cleanup binds the statement id`)
    } finally {
      await session.close()
    }
  }
})

test('planner: an unreadable PLAN_TABLE degrades estimated plans to privilege on both products instead of advertising them', async () => {
  for (const profile of Object.values(ORACLE_PROFILES)) {
    const conn = new FakeConnection()
    conn.handler = (sql) => {
      if (sql.includes('ob_version') || sql.includes('product_component_version') || sql.includes('v$version')) return { rows: [{ V: '19.3.0.0.0' }] }
      if (sql.includes('plan_table') || sql.includes('prev_sql_id')) throw Object.assign(new Error('ORA-00942: table or view does not exist'), { errorNum: 942, code: 'ORA-00942' })
      return { rows: [{ OK: 1 }] }
    }
    const session = new OracleSession(conn, { ...baseEnv, profile })
    try {
      const probe = await session.probe(signal())
      assert.equal(probe.features['planner.estimated']?.state, 'unavailable', profile.id)
      assert.equal(probe.features['planner.estimated']?.state === 'unavailable' ? probe.features['planner.estimated']?.reason : '', 'privilege', profile.id)
      // The same missing catalog denies DBMS_XPLAN.DISPLAY_CURSOR (its plan_table_output column), so the actual plan degrades too.
      assert.equal(probe.features['planner.analyze']?.state === 'unavailable' ? probe.features['planner.analyze']?.reason : '', 'privilege', profile.id)
    } finally {
      await session.close()
    }
  }
})

const DISPLAY_ACTUAL = "SELECT t.plan_table_output AS p FROM TABLE(DBMS_XPLAN.DISPLAY_CURSOR(:1, :2, 'ALLSTATS LAST +COST')) t"
const PREV_CURSOR_SQL = "SELECT prev_sql_id AS sql_id, prev_child_number AS child_number FROM v$session WHERE audsid = SYS_CONTEXT('USERENV', 'SESSIONID')"
const PROBE_STATEMENT = `SELECT /*+ GATHER_PLAN_STATISTICS */ * FROM (SELECT 1 AS ok FROM dual\n) FETCH FIRST ${ACTUAL_PLAN_ROW_CAP} ROWS ONLY`
const CURSOR = { SQL_ID: 'abcdefgh1', CHILD_NUMBER: 0 }
const ora942 = (): Error => Object.assign(new Error('ORA-00942: table or view does not exist'), { errorNum: 942, code: 'ORA-00942' })
const planCalls = (conn: FakeConnection): string[] => conn.calls.map((call) => (call.sql === PREV_CURSOR_SQL ? 'PREV' : call.sql === DISPLAY_ACTUAL ? 'DISPLAY' : call.sql))

test('planner.analyze: both products run the wrapped read, identify the session cursor and read the statistics back', async () => {
  for (const profile of Object.values(ORACLE_PROFILES)) {
    const conn = contractConnection('19.3.0.0.0')
    const session = new OracleSession(conn, { ...baseEnv, profile })
    try {
      const probe = await session.probe(signal())
      assert.equal(probe.features['planner.analyze']?.state, 'supported', profile.id)
      assert.deepEqual(planCalls(conn).filter((sql) => sql === PROBE_STATEMENT || sql === 'PREV' || sql === 'DISPLAY'), [PROBE_STATEMENT, 'PREV', 'DISPLAY'], `${profile.id}: the probe runs the whole actual-plan path`)
      conn.calls.length = 0
      const plan = await session.planner!.explain('SELECT 1 AS ok FROM dual', { analyze: true, signal: signal() })
      assert.equal(plan.format, 'text')
      assert.match(plan.text, /A-Rows/)
      assert.deepEqual(plan.tree?.nodes.map((node) => [node.depth, node.operation, node.estimatedRows, node.actualRows, node.cost]), [
        [0, 'SELECT STATEMENT', 1, 1, 2],
        [1, 'FAST DUAL', 1, 1, 2],
      ])
      assert.deepEqual(plan.summary, { totalCost: 2, estimatedRows: 1, actualRows: 1, actualTimeMs: 0, text: plan.summary?.text })
      assert.match(plan.summary?.text ?? '', /FETCH FIRST 1000 ROWS ONLY/)
      assert.deepEqual(planCalls(conn), [PROBE_STATEMENT, 'PREV', 'DISPLAY'], profile.id)
      assert.equal(conn.calls[0]?.options?.maxRows, ACTUAL_PLAN_ROW_CAP + 1, `${profile.id}: one row above the server-side limit, so the cursor ends naturally`)
      assert.deepEqual(conn.calls[1]?.binds, [], `${profile.id}: the cursor comes from the session, never from a text match`)
      assert.deepEqual(conn.calls[2]?.binds, [CURSOR.SQL_ID, CURSOR.CHILD_NUMBER], `${profile.id}: DISPLAY_CURSOR names the sql_id and child`)
      assert.equal(conn.calls.some((call) => call.sql.includes('STATISTICS_LEVEL')), false, `${profile.id}: the session statistics level is never touched`)
    } finally {
      await session.close()
    }
  }
})

test('planner.analyze: a failing statement propagates, a missing cursor and a plan without runtime statistics are refused', async () => {
  const conn = contractConnection('19.3.0.0.0')
  const inner = conn.handler
  let lookup: 'cursor' | 'none' = 'cursor'
  conn.handler = (sql, binds, options) => {
    if (sql.includes('FROM (SELECT * FROM missing')) throw ora942()
    if (sql === PREV_CURSOR_SQL) return lookup === 'cursor' ? inner(sql, binds, options) : { rows: [] }
    if (sql === DISPLAY_ACTUAL) return { rows: [{ P: PLAN_TEXT }] }
    return inner(sql, binds, options)
  }
  const session = new OracleSession(conn, baseEnv)
  try {
    await assert.rejects(session.planner!.explain('SELECT * FROM missing', { analyze: true, signal: signal() }),
      (error: unknown) => classifyOracleError(error).kind === 'permission')
    assert.equal(conn.calls.length, 1, 'nothing is looked up after a failed statement')
    lookup = 'none'
    await assert.rejects(session.planner!.explain('SELECT 1 FROM dual', { analyze: true, signal: signal() }),
      (error: unknown) => isDriverError(error) && error.driverCode === 'DC-PLAN-EMPTY')
    // A server that ignored the hint reports an estimated plan: that is not an actual plan, so it is refused by name.
    lookup = 'cursor'
    await assert.rejects(session.planner!.explain('SELECT 1 FROM dual', { analyze: true, signal: signal() }),
      (error: unknown) => isDriverError(error) && error.driverCode === 'DC-PLAN-NO-STATS')
    // The refusal survives classification and a serialisation round trip.
    assert.equal(classifyOracleError(fault('unsupported', 'DC-FEATURE', 'nope')).kind, 'unsupported')
  } finally {
    await session.close()
  }
})

test('planner.analyze: a tenant without the V$ catalog degrades to privilege while estimated plans stay supported', async () => {
  for (const failing of [PREV_CURSOR_SQL, DISPLAY_ACTUAL]) {
    for (const profile of Object.values(ORACLE_PROFILES)) {
      const conn = contractConnection('19.3.0.0.0')
      const inner = conn.handler
      conn.handler = (sql, binds, options) => {
        if (sql === failing) throw ora942()
        return inner(sql, binds, options)
      }
      const session = new OracleSession(conn, { ...baseEnv, profile })
      try {
        const probe = await session.probe(signal())
        assert.equal(probe.features['planner.estimated']?.state, 'supported', profile.id)
        const analyze = probe.features['planner.analyze']
        assert.equal(analyze?.state, 'unavailable', `${profile.id}: ${failing}`)
        assert.equal(analyze?.reason, 'privilege', `${profile.id}: ${failing}`)
      assert.match(String(analyze?.message ?? ''), /DBMS_XPLAN\.DISPLAY_CURSOR/, profile.id)
      } finally {
        await session.close()
      }
    }
  }
})

test('planner.analyze: the wrapper limits rows on the server, keeps the user text and hints inside and survives a trailing line comment', () => {
  assert.equal(ACTUAL_PLAN_ROW_CAP, 1000)
  assert.equal(actualPlanStatement('SELECT 1 FROM dual'), 'SELECT /*+ GATHER_PLAN_STATISTICS */ * FROM (SELECT 1 FROM dual\n) FETCH FIRST 1000 ROWS ONLY')
  assert.equal(actualPlanStatement('SELECT /*+ INDEX(t i) */ * FROM t -- trailing note'), 'SELECT /*+ GATHER_PLAN_STATISTICS */ * FROM (SELECT /*+ INDEX(t i) */ * FROM t -- trailing note\n) FETCH FIRST 1000 ROWS ONLY')
  assert.equal(actualPlanStatement('WITH x AS (SELECT 1 FROM dual) SELECT * FROM x'), 'SELECT /*+ GATHER_PLAN_STATISTICS */ * FROM (WITH x AS (SELECT 1 FROM dual) SELECT * FROM x\n) FETCH FIRST 1000 ROWS ONLY')
})

test('planner.analyze: a cancelled statement is reported as cancelled and nothing is read back afterwards', async () => {
  const conn = contractConnection('19.3.0.0.0')
  const inner = conn.handler
  let started: (() => void) | undefined
  const began = new Promise<void>((resolve) => { started = resolve })
  conn.handler = (sql, binds, options) => (sql.includes('FROM (SELECT slow FROM dual')
    ? new Promise<OraResult>((_resolve, reject) => {
      conn.onBreak = () => reject(Object.assign(new Error('ORA-01013: user requested cancel of current operation'), { errorNum: 1013, code: 'ORA-01013' }))
      started?.()
    })
    : inner(sql, binds, options))
  const session = new OracleSession(conn, baseEnv)
  try {
    const controller = new AbortController()
    const pending = session.planner!.explain('SELECT slow FROM dual', { analyze: true, signal: controller.signal })
    await began
    controller.abort()
    await assert.rejects(pending, (error: unknown) => classifyOracleError(error).kind === 'cancelled')
    assert.equal(conn.breaks, 1)
    assert.deepEqual(planCalls(conn), ['SELECT /*+ GATHER_PLAN_STATISTICS */ * FROM (SELECT slow FROM dual\n) FETCH FIRST 1000 ROWS ONLY'])
  } finally {
    await session.close()
  }
})
