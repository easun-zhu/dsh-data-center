import test from 'node:test'
import assert from 'node:assert/strict'
import { validateManifest, type ContinueRequest, type DriverContribution, type EditBuildRequest, type StatementOutcome } from '@dsh-data-center/driver-sdk/runtime'
import { checkErrorSamples, checkLexicalSamples, runContractSuite } from '@dsh-data-center/driver-sdk/contract'
import { cellValueSchema, driverId, productId, scan, type CellValue, type ColumnMetadata, type ObjectDescription, type ProductManifest, type ResultSet } from '@dsh-data-center/driver-sdk/wire'
import { splitSqlBoundaries } from '@dsh-data-center/driver-sdk/sql'
import { oracleManifest } from '../../packages/driver-oracle/src/manifest.ts'
import { apply, contribution, inject, name } from '../../packages/driver-oracle/src/index.ts'
import { createOracleRuntime } from '../../packages/driver-oracle/src/runtime.ts'
import { applyCurrentSchema } from '../../packages/driver-oracle/src/runtime.ts'
import { classifyOracleError, constraintTable, fault, isDriverError, isUnknownIdentifierError, isUnknownStatementError, kindForOracleNumber, rememberConstraintTable } from '../../packages/driver-oracle/src/errors.ts'
import { oracleComparable, oracleDialect, oracleEditFacet, oracleIntervalSqlLiteral, oracleTimestampLiteral } from '../../packages/driver-oracle/src/dialect.ts'
import { columnMetadataFromOracleMeta, intervalText, oracleIntervalLiteral, oracleValueCodec, logicalTypeForNativeType, temporalFromDate } from '../../packages/driver-oracle/src/values.ts'
import { OracleSession, isolationOfSetTransaction, type OracleSessionEnvironment } from '../../packages/driver-oracle/src/session.ts'
import { compileTargetOf, compileDiagnostics, compileErrorsSql, wireSqlOf } from '../../packages/driver-oracle/src/compile.ts'
import { currentSchemaStatement, upperCasedSchema } from '../../packages/driver-oracle/src/schema.ts'
import {
  createCatalogFacet, createSessionsFacet, foldChecks, foldForeignKeys, foldIndexes, foldPartition, foldSignatures, foldTriggers, kindOfObjectType,
  parseRoutineName, resolveSynonym, ROWID_COLUMN, type OracleQueryContext,
} from '../../packages/driver-oracle/src/catalog.ts'
import { ambiguousPlanObjects, normalizeOceanBaseOraclePlan, normalizeOraclePlan, planTimeMs } from '../../packages/driver-oracle/src/planner.ts'
import { ORACLE_PROFILES, profileOf } from '../../packages/driver-oracle/src/profile.ts'
import { readOracleConfig } from '../../packages/driver-oracle/src/config.ts'
import { ACTUAL_PLAN_ROW_CAP, actualPlanStatement, oceanBaseActualPlanStatement } from '../../packages/driver-oracle/src/planner.ts'
import { oracle } from '../../packages/driver-oracle/src/oracledb.ts'
import { isOraLob, type OraConnection, type OraExecuteOptions, type OraLob, type OraResult, type OraResultSet } from '../../packages/driver-oracle/src/oracledb-types.ts'
import { errorSamples, lexicalSamples, njsError, oraError } from './oracle-samples.ts'

const text = (value: string): CellValue => ({ kind: 'text', value })
const int64 = (value: string): CellValue => ({ kind: 'int64', value })
const dec = (value: string): CellValue => ({ kind: 'decimal', value })

test('manifest: first-party Oracle DriverPack owns only the native Oracle product', () => {
  assert.equal(oracleManifest.apiVersion, 3)
  assert.equal(oracleManifest.id, 'oracledb')
  assert.equal(oracleManifest.version, '2.0.2')
  assert.deepEqual(oracleManifest.products.map((product) => product.id), ['oracle'])
  const known = new Set(oracleManifest.products.flatMap((product) => Object.keys(product.features)))
  assert.deepEqual(validateManifest(oracleManifest, known), [])
  for (const product of oracleManifest.products) {
    assert.equal(product.features['query.execute']?.available, true)
    assert.deepEqual(product.features['query.cancel']?.limits, { mode: 'protocol' })
    assert.deepEqual(product.features['result.continue']?.limits, { mode: 'cursor' })
    assert.deepEqual(product.features['transaction.managed'], {
      available: true, limits: { isolations: ['read-committed', 'serializable'], savepoints: true, readOnlyBegin: true },
    })
    assert.deepEqual(product.features['session.kill'], { available: true, limits: { modes: ['terminate'] } })
    assert.deepEqual(product.features['catalog.routines'], { available: true, limits: { kinds: ['procedure', 'function', 'package', 'package-body'] } })
    assert.deepEqual(product.features['data.edit'], { available: true, limits: { rowidAliases: ['ROWID'], batchInsert: true } })
    assert.equal(product.features['catalog.browse']?.available, true)
    assert.equal(product.features['planner.analyze']?.available, true)
    // Features without a declared `limits` are unlimited.
    for (const id of ['query.execute', 'catalog.browse', 'catalog.ddl', 'catalog.search', 'session.list', 'planner.estimated', 'planner.analyze']) {
      assert.equal(product.features[id]?.limits, undefined, `${product.id}/${id}`)
    }
    assert.deepEqual(product.namespaces, [{ key: 'schema', label: { zh: '模式', en: '模式' } }])
    assert.deepEqual(product.secretSlots.map((slot) => [slot.key, slot.required]), [['password', false]])
    const fields = Object.fromEntries(product.fields.map((field) => [field.key, field]))
    assert.deepEqual(Object.keys(fields), ['host', 'port', 'user', 'service', 'schema', 'tls'])
    assert.equal(fields.host?.required, true)
    assert.equal(fields.host?.default, 'localhost')
    assert.equal(fields.port?.min, 1)
    assert.equal(fields.port?.max, 65535)
    assert.equal(fields.port?.default, 1521)
    assert.equal(fields.user?.required, true)
    assert.equal(fields.service?.required, true)
    assert.equal(fields.schema?.role, 'database')
    assert.equal(fields.schema?.required, false)
    assert.equal(fields.tls?.default, 'disabled')
    assert.deepEqual(fields.tls?.options?.map((option) => option.value), ['disabled', 'prefer', 'require'])
    const disabledTls = fields.tls?.options?.find((option) => option.value === 'disabled')?.label
    assert.match(String(typeof disabledTls === 'object' && disabledTls !== null ? disabledTls.zh : disabledTls), /明文|不安全/)
    const a = product.authoring
    assert.equal(a.version, 2)
    assert.equal(a.identifierQuote, '"')
    assert.equal(a.stringQuote, "'")
    assert.equal(a.stringEscape, 'standard')
    assert.deepEqual(a.extraStringQuotes, [])
    assert.deepEqual(a.escapeStringPrefixes, [], "Oracle has no E'' strings; q'' literals are covered by supportsQQuote")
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
      timestampLiteral: 'typed', timestamptzLiteral: 'typed', intervalLiteral: 'unit-text', jsonLiteral: 'text',
    })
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
  assert.equal(oracleManifest.products[0]?.features['planner.analyze']?.available, true)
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
  assert.equal(readOracleConfig({ host: 'localhost', user: 'scott', service: 'XEPDB1' }).config?.tls, 'disabled')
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

test('module fetch settings: exact NUMBER text and JSON text; no STRING fetch for timestamps (Date#toString() loses microseconds)', () => {
  // DATE / TIMESTAMP are deliberately absent: node-oracledb Thin turns them into `Date#toString()` text.
  const names = oracle.fetchAsString.map((entry) => (typeof entry === 'object' && entry !== null ? String((entry as { name?: unknown }).name) : String(entry)))
  assert.ok(names.includes('DB_TYPE_NUMBER'), names.join(','))
  assert.ok(names.includes('DB_TYPE_JSON'), names.join(','))
  assert.ok(!names.some((entry) => /TIMESTAMP|DATE/.test(entry)), names.join(','))
  assert.deepEqual(oracle.fetchAsBuffer, [], 'BLOBs are decided per execute (buffer, or a Lob under a cell limit)')
})

test('value codec keeps NUMBER precision, IEEE specials from Oracle text, typed temporal / binary / JSON values and intervals', () => {
  const codec = oracleValueCodec
  const big = '123456789012345678901234567890.123456789'
  assert.deepEqual(codec.decode(big, { nativeType: 'NUMBER', logicalType: 'decimal' }), { kind: 'decimal', value: big })
  assert.deepEqual(codec.decode('42', { nativeType: 'NUMBER(10)', logicalType: 'decimal' }), { kind: 'decimal', value: '42', scale: 0 })
  assert.deepEqual(codec.decode('.5', { nativeType: 'NUMBER', logicalType: 'decimal' }), { kind: 'decimal', value: '.5' }, 'the server text `.5` passes the decimal grammar')
  assert.deepEqual(codec.decode('-.5', { nativeType: 'NUMBER', logicalType: 'decimal' }), { kind: 'decimal', value: '-.5' })
  assert.deepEqual(codec.decode('42', { nativeType: 'NUMBER', logicalType: 'integer' }), { kind: 'int64', value: '42' })
  assert.deepEqual(codec.decode(null, { nativeType: 'NUMBER', logicalType: 'decimal' }), { kind: 'null' })
  assert.deepEqual(codec.decode(undefined, { nativeType: 'VARCHAR2', logicalType: 'text' }), { kind: 'null' })
  assert.deepEqual(codec.decode('a text value', { nativeType: 'VARCHAR2(100)', logicalType: 'text' }), { kind: 'text', value: 'a text value' })
  assert.deepEqual(codec.decode('hex:abcd', { nativeType: 'CLOB', logicalType: 'text' }), { kind: 'text', value: 'hex:abcd' })
  assert.deepEqual(codec.decode(Buffer.from([0, 1, 254]), { nativeType: 'BLOB', logicalType: 'bytes' }), { kind: 'bytes', base64: 'AAH+', length: 3 })
  assert.deepEqual(codec.decode('0x1234', { nativeType: 'BLOB', logicalType: 'bytes' }), { kind: 'opaque', typeName: 'BLOB', display: '0x1234' })
  // Text paths (when a server hands timestamps as text): ISO-like text keeps the server's digits.
  const ts = '2026-12-21 19:52:05.123456'
  assert.deepEqual(codec.decode(ts, { nativeType: 'TIMESTAMP(6)', logicalType: 'timestamp' }), { kind: 'temporal', subtype: 'timestamp', value: ts, precision: 6 })
  const tstz = '2026-12-21 19:52:05.123456 +08:00'
  assert.deepEqual(codec.decode(tstz, { nativeType: 'TIMESTAMP(6) WITH TIME ZONE', logicalType: 'timestamptz' }), { kind: 'temporal', subtype: 'timestamptz', value: tstz, precision: 6 })
  assert.deepEqual(codec.decode('2026-12-21', { nativeType: 'DATE', logicalType: 'date' }), { kind: 'temporal', subtype: 'date', value: '2026-12-21' })
  assert.deepEqual(codec.decode('gibberish', { nativeType: 'TIMESTAMP(6)', logicalType: 'timestamp' }), { kind: 'opaque', typeName: 'TIMESTAMP(6)', display: 'gibberish' })
  // The JS Date path: milliseconds, wall clock for DATE / TIMESTAMP, local offset for TIMESTAMP WITH TIME ZONE.
  const date = new Date(2026, 11, 21, 19, 52, 5, 123)
  assert.deepEqual(codec.decode(date, { nativeType: 'DATE', logicalType: 'timestamp' }), { kind: 'temporal', subtype: 'timestamp', value: '2026-12-21 19:52:05.123', precision: 3 })
  assert.deepEqual(codec.decode(new Date(2024, 0, 1, 12, 34, 56, 789), { nativeType: 'TIMESTAMP(6)', logicalType: 'timestamp' }), { kind: 'temporal', subtype: 'timestamp', value: '2024-01-01 12:34:56.789', precision: 3 })
  const offset = `${date.getTimezoneOffset() <= 0 ? '+' : '-'}${String(Math.floor(Math.abs(date.getTimezoneOffset()) / 60)).padStart(2, '0')}:${String(Math.abs(date.getTimezoneOffset()) % 60).padStart(2, '0')}`
  assert.deepEqual(codec.decode(date, { nativeType: 'TIMESTAMP(6) WITH TIME ZONE', logicalType: 'timestamptz' }), { kind: 'temporal', subtype: 'timestamptz', value: `2026-12-21 19:52:05.123 ${offset}`, precision: 3 })
  assert.deepEqual(codec.decode(new Date(2024, 0, 1, 0, 0, 0, 0), { nativeType: 'DATE', logicalType: 'timestamp' }), { kind: 'temporal', subtype: 'timestamp', value: '2024-01-01 00:00:00' })
  // Intervals: node-oracledb's IntervalDS / IntervalYM objects become PostgreSQL text.
  assert.deepEqual(codec.decode({ days: 1, hours: 2, minutes: 3, seconds: 4, fseconds: 500000000 }, { nativeType: 'INTERVAL DAY TO SECOND', logicalType: 'interval' }), { kind: 'temporal', subtype: 'interval', value: '1 day 02:03:04.5' })
  assert.deepEqual(codec.decode({ years: 1, months: 6 }, { nativeType: 'INTERVAL YEAR TO MONTH', logicalType: 'interval' }), { kind: 'temporal', subtype: 'interval', value: '1 year 6 mons' })
  assert.deepEqual(codec.decode('1 day 02:03:04', { nativeType: 'INTERVAL DAY TO SECOND', logicalType: 'interval' }), { kind: 'temporal', subtype: 'interval', value: '1 day 02:03:04' })
  // A JSON cell carries the server's own text (a large integer stays exact) for the Client to parse lazily.
  const bigJson = '123456789012345678901234567890'
  assert.deepEqual(codec.decode(bigJson, { nativeType: 'JSON', logicalType: 'json' }), { kind: 'json', raw: bigJson })
  assert.deepEqual(codec.decode('{"a":1}', { nativeType: 'JSON', logicalType: 'json' }), { kind: 'json', raw: '{"a":1}' })
  assert.deepEqual(scan(cellValueSchema, codec.decode('{"a":1}', { nativeType: 'JSON', logicalType: 'json' })), { ok: true, value: { kind: 'json', raw: '{"a":1}' } })
  assert.deepEqual(codec.decode({ a: 1, b: [true, null] }, { nativeType: 'JSON', logicalType: 'json' }), { kind: 'json', raw: '{"a":1,"b":[true,null]}' })
  assert.equal(codec.decode('not json', { nativeType: 'JSON', logicalType: 'json' }).kind, 'opaque')
  // IEEE specials of BINARY_FLOAT / BINARY_DOUBLE: JS numbers, or Oracle's text under the STRING fetch.
  assert.deepEqual(codec.decode(Number.NaN, { nativeType: 'BINARY_DOUBLE', logicalType: 'number' }), { kind: 'float-special', value: 'NaN' })
  assert.deepEqual(codec.decode(Number.POSITIVE_INFINITY, { nativeType: 'BINARY_DOUBLE', logicalType: 'number' }), { kind: 'float-special', value: 'Infinity' })
  assert.deepEqual(codec.decode(-Number.POSITIVE_INFINITY, { nativeType: 'BINARY_DOUBLE', logicalType: 'number' }), { kind: 'float-special', value: '-Infinity' })
  assert.deepEqual(codec.decode(1.5, { nativeType: 'BINARY_DOUBLE', logicalType: 'number' }), { kind: 'number', value: 1.5 })
  assert.deepEqual(codec.decode('NaN', { nativeType: 'BINARY_DOUBLE', logicalType: 'number' }), { kind: 'float-special', value: 'NaN' })
  assert.deepEqual(codec.decode('Infinity', { nativeType: 'BINARY_FLOAT', logicalType: 'number' }), { kind: 'float-special', value: 'Infinity' })
  assert.deepEqual(codec.decode('-Infinity', { nativeType: 'BINARY_DOUBLE', logicalType: 'number' }), { kind: 'float-special', value: '-Infinity' })
  assert.deepEqual(codec.decode('1.5', { nativeType: 'BINARY_DOUBLE', logicalType: 'number' }), { kind: 'number', value: 1.5 })
  assert.equal(codec.decode('abc', { nativeType: 'BINARY_DOUBLE', logicalType: 'number' }).kind, 'opaque')
  // 23ai BOOLEAN: node-oracledb returns JS booleans; 1 / 0 and 'true' / 'false' text are accepted too.
  assert.deepEqual(codec.decode(true, { nativeType: 'BOOLEAN', logicalType: 'bool' }), { kind: 'bool', value: true })
  assert.deepEqual(codec.decode(0, { nativeType: 'BOOLEAN', logicalType: 'bool' }), { kind: 'bool', value: false })
  assert.equal(codec.decode({ unsupported: true }, { nativeType: 'XMLTYPE', logicalType: 'unknown' }).kind, 'opaque')
  assert.equal((codec.decode({ unsupported: true }, { nativeType: 'XMLTYPE', logicalType: 'unknown' }) as { reason?: string }).reason, 'unsupported-type')
  assert.equal(codec.decode('not-a-number', { nativeType: 'NUMBER', logicalType: 'decimal' }).kind, 'opaque')
  assert.equal(logicalTypeForNativeType('NUMBER(10,2)'), 'decimal')
  assert.equal(logicalTypeForNativeType('FLOAT(50)'), 'decimal', 'Oracle FLOAT is NUMBER-based and arrives as exact text')
  assert.equal(logicalTypeForNativeType('BINARY_DOUBLE'), 'number')
  assert.equal(logicalTypeForNativeType('TIMESTAMP(6) WITH TIME ZONE'), 'timestamptz')
  assert.equal(logicalTypeForNativeType('TIMESTAMP(6) WITH LOCAL TIME ZONE'), 'timestamptz')
  assert.equal(logicalTypeForNativeType('INTERVAL YEAR TO MONTH'), 'interval')
  assert.equal(logicalTypeForNativeType('BLOB'), 'bytes')
  assert.equal(logicalTypeForNativeType('VARCHAR2(100)'), 'text')
  assert.equal(logicalTypeForNativeType('BOOLEAN'), 'bool')
  assert.equal(logicalTypeForNativeType('SDO_GEOMETRY'), 'unknown')
})

test('interval text: PostgreSQL spellings from IntervalDS / IntervalYM, including negatives and fractions', () => {
  assert.equal(intervalText({ days: 0, hours: 0, minutes: 1, seconds: 0, fseconds: 0 }), '00:01:00')
  assert.equal(intervalText({ days: 0, hours: -3, minutes: 0, seconds: 0, fseconds: 0 }), '-03:00:00')
  assert.equal(intervalText({ days: -1, hours: -2, minutes: -3, seconds: -4, fseconds: 0 }), '-1 day 02:03:04')
  assert.equal(intervalText({ days: 0, hours: 0, minutes: 0, seconds: 59, fseconds: 999999000 }), '00:00:59.999999')
  assert.equal(intervalText({ days: 2, hours: 0, minutes: 0, seconds: 0, fseconds: 0 }), '2 days 00:00:00')
  assert.equal(intervalText({ years: 1, months: 0 }), '1 year')
  assert.equal(intervalText({ years: 0, months: 6 }), '6 mons')
  assert.equal(intervalText({ years: -1, months: -6 }), '-1 year 6 mons')
  assert.equal(intervalText({ years: 0, months: 0 }), '0 years')
  assert.equal(intervalText('1 day'), undefined)
  assert.equal(oracleIntervalLiteral('1 day 02:03:04'), '1 02:03:04')
  assert.equal(oracleIntervalLiteral('-03:00:00'), '-0 03:00:00')
  assert.equal(oracleIntervalLiteral('1 year 6 mons'), '1-6')
  assert.equal(oracleIntervalLiteral('00:00:59.5'), '0 00:00:59.5')
  assert.equal(oracleIntervalLiteral('garbage'), undefined)
})

test('value codec truncates cells at maxCellBytes and encodes canonical cells for oracledb binds', () => {
  const codec = oracleValueCodec
  const limits = { maxCellBytes: 5 }
  assert.deepEqual(codec.decode('abcdefghij', { nativeType: 'VARCHAR2(100)', logicalType: 'text' }, limits), { kind: 'text', value: 'abcde', truncated: true })
  assert.deepEqual(codec.decode('hello', { nativeType: 'VARCHAR2(100)', logicalType: 'text' }, limits), { kind: 'text', value: 'hello' })
  // A multi-byte character is never split: 'ééé' is 6 bytes; a 5-byte bound keeps two of them.
  assert.deepEqual(codec.decode('ééé', { nativeType: 'VARCHAR2(100)', logicalType: 'text' }, limits), { kind: 'text', value: 'éé', truncated: true })
  assert.deepEqual(codec.decode(Buffer.from([1, 2, 3, 4, 5, 6]), { nativeType: 'BLOB', logicalType: 'bytes' }, limits), { kind: 'bytes', base64: 'AQIDBAU=', length: 5, truncated: true })
  // A cell the driver cut while reading a Lob is marked without cutting twice.
  assert.deepEqual(codec.decode('abc', { nativeType: 'CLOB', logicalType: 'text' }, { maxCellBytes: 10, truncated: true }), { kind: 'text', value: 'abc', truncated: true })
  assert.deepEqual(codec.decode(Buffer.from([1, 2]), { nativeType: 'BLOB', logicalType: 'bytes' }, { truncated: true }), { kind: 'bytes', base64: 'AQI=', length: 2, truncated: true })

  assert.equal(codec.encode({ kind: 'null' }), null)
  assert.equal(codec.encode({ kind: 'bool', value: true }), 1)
  assert.equal(codec.encode({ kind: 'bool', value: false }), 0)
  assert.equal(codec.encode({ kind: 'number', value: 1.5 }), 1.5)
  assert.equal(codec.encode({ kind: 'float-special', value: 'NaN' }), 'NaN', 'Oracle reads the float8 spellings as text input')
  assert.equal(codec.encode(int64('9007199254740993')), '9007199254740993')
  assert.equal(codec.encode(dec('123456789012345678901234567890.123456789')), '123456789012345678901234567890.123456789')
  assert.equal(codec.encode(dec('.5')), '.5')
  assert.equal(codec.encode(text('hello')), 'hello')
  assert.deepEqual(codec.encode({ kind: 'bytes', base64: 'AQID', length: 3 }), Buffer.from([1, 2, 3]))
  assert.equal(codec.encode({ kind: 'temporal', subtype: 'timestamp', value: '2026-12-21 19:52:05' }), '2026-12-21 19:52:05')
  assert.equal(codec.encode({ kind: 'temporal', subtype: 'timestamptz', value: '2026-12-21 19:52:05 +08:00' }), '2026-12-21 19:52:05 +08:00', 'matches NLS_TIMESTAMP_TZ_FORMAT')
  assert.equal(codec.encode({ kind: 'temporal', subtype: 'interval', value: '1 day 02:03:04' }), '1 02:03:04', "INTERVAL '1 02:03:04' DAY TO SECOND text")
  assert.equal(codec.encode({ kind: 'temporal', subtype: 'interval', value: '1 year 6 mons' }), '1-6', "INTERVAL '1-6' YEAR TO MONTH text")
  assert.equal(codec.encode({ kind: 'json', raw: '{"a":1}' }), '{"a":1}')
  assert.throws(() => codec.encode({ kind: 'array', value: [] }), (error: unknown) => isDriverError(error) && error.kind === 'unsupported')
  assert.throws(() => codec.encode({ kind: 'opaque', typeName: 'XMLTYPE', display: '<x/>' }), (error: unknown) => isDriverError(error))
})

test('column metadata: unscaled NUMBER never gets a precision; VARCHAR2 / RAW lengths and TIMESTAMP precision come from the driver metadata', async () => {
  const { columnMetadataFromOracleMeta } = await import('../../packages/driver-oracle/src/values.ts')
  // node-oracledb reports an unscaled NUMBER as precision 0 / scale -127 and FLOAT as NUMBER(p,-127).
  const plain = columnMetadataFromOracleMeta({ name: 'N', dbTypeName: 'NUMBER', precision: 0, scale: -127, nullable: true }, 0)
  assert.equal(plain.nativeType, 'NUMBER')
  assert.equal(plain.precision, undefined)
  assert.equal(plain.scale, undefined)
  const scaled = columnMetadataFromOracleMeta({ name: 'N2', dbTypeName: 'NUMBER', precision: 10, scale: 2, nullable: true }, 1)
  assert.deepEqual([scaled.nativeType, scaled.precision, scaled.scale, scaled.logicalType], ['NUMBER(10,2)', 10, 2, 'decimal'])
  const integer = columnMetadataFromOracleMeta({ name: 'NI', dbTypeName: 'NUMBER', precision: 10, scale: 0, nullable: false }, 2)
  assert.deepEqual([integer.nativeType, integer.scale, integer.nullable], ['NUMBER(10)', 0, false])
  const varchar = columnMetadataFromOracleMeta({ name: 'V', dbTypeName: 'VARCHAR2', byteSize: 4000, nullable: true }, 3)
  assert.deepEqual([varchar.nativeType, varchar.length, varchar.logicalType], ['VARCHAR2', 4000, 'text'])
  const raw = columnMetadataFromOracleMeta({ name: 'R', dbTypeName: 'RAW', byteSize: 16 }, 4)
  assert.equal(raw.length, 16)
  const ts = columnMetadataFromOracleMeta({ name: 'TS', dbTypeName: 'TIMESTAMP', precision: 6 }, 5)
  assert.deepEqual([ts.nativeType, ts.precision, ts.logicalType], ['TIMESTAMP', 6, 'timestamp'])
  const tstz = columnMetadataFromOracleMeta({ name: 'TSTZ', dbTypeName: 'TIMESTAMP WITH TIME ZONE', precision: 6 }, 6)
  assert.equal(tstz.logicalType, 'timestamptz')
  const bool = columnMetadataFromOracleMeta({ name: 'B', dbTypeName: 'BOOLEAN' }, 7)
  assert.equal(bool.logicalType, 'bool')
  const unknown = columnMetadataFromOracleMeta({ name: 'X', dbTypeName: 'DB_TYPE_XMLTYPE' }, 8)
  assert.equal(unknown.nativeType, 'XMLTYPE')
})

test('dialect: identifiers, placeholders, typed timestamp / interval literals and pagination', () => {
  assert.equal(oracleDialect.quoteIdentifier('Mixed"Name'), '"Mixed""Name"')
  assert.equal(oracleDialect.qualify({ namespace: ['APP'], name: 'ITEMS' }), '"APP"."ITEMS"')
  assert.equal(oracleDialect.qualify({ namespace: [], name: 'DUAL' }), '"DUAL"')
  assert.equal(oracleDialect.placeholder(1), ':1')
  assert.equal(oracleDialect.placeholder(5), ':5')
  assert.throws(() => oracleDialect.placeholder(0), (error: unknown) => isDriverError(error) && error.driverCode === 'DC-BIND-INDEX')
  assert.equal(oracleDialect.literal(text("O'Reilly")), "'O''Reilly'")
  assert.equal(oracleDialect.literal(text("back\\slash")), "'back\\slash'")
  assert.equal(oracleDialect.literal({ kind: 'null' }), 'NULL')
  assert.equal(oracleDialect.literal({ kind: 'bool', value: true }), '1')
  assert.equal(oracleDialect.literal({ kind: 'number', value: 12.5 }), '12.5')
  assert.equal(oracleDialect.literal({ kind: 'float-special', value: 'NaN' }), 'BINARY_DOUBLE_NAN')
  assert.equal(oracleDialect.literal({ kind: 'float-special', value: 'Infinity' }), 'BINARY_DOUBLE_INFINITY')
  assert.equal(oracleDialect.literal({ kind: 'float-special', value: '-Infinity' }), '-BINARY_DOUBLE_INFINITY')
  const floatColumn = { name: 'F', ordinal: 0, nativeType: 'BINARY_FLOAT', logicalType: 'number' as const, nullable: true, editable: true, generated: false, identity: false }
  assert.equal(oracleDialect.literal({ kind: 'float-special', value: 'NaN' }, floatColumn), 'BINARY_FLOAT_NAN')
  assert.equal(oracleDialect.literal({ kind: 'float-special', value: '-Infinity' }, floatColumn), '-BINARY_FLOAT_INFINITY')
  assert.equal(oracleDialect.literal(dec('-12345678901234567890.5')), '-12345678901234567890.5')
  assert.equal(oracleDialect.literal({ kind: 'bytes', base64: 'AQID', length: 3 }), "HEXTORAW('010203')")
  assert.equal(oracleDialect.literal({ kind: 'bytes', base64: 'AQID', length: 3, truncated: true }), undefined, 'a cut value has no faithful literal')
  assert.equal(oracleDialect.literal({ kind: 'text', value: 'abc', truncated: true }), undefined)
  assert.equal(oracleDialect.literal({ kind: 'temporal', subtype: 'date', value: '2026-12-21' }), "DATE '2026-12-21'")
  assert.equal(oracleDialect.literal({ kind: 'temporal', subtype: 'timestamp', value: '2026-12-21 19:52:05' }), "TIMESTAMP '2026-12-21 19:52:05'")
  assert.equal(oracleDialect.literal({ kind: 'temporal', subtype: 'timestamp', value: '2026-12-21T19:52:05.123456' }), "TIMESTAMP '2026-12-21 19:52:05.123456'", "ISO `T` is spelled as Oracle's literal grammar reads it")
  assert.equal(oracleDialect.literal({ kind: 'temporal', subtype: 'timestamptz', value: '2026-12-21 19:52:05 +08:00' }), "TIMESTAMP '2026-12-21 19:52:05 +08:00'")
  assert.equal(oracleDialect.literal({ kind: 'temporal', subtype: 'timestamptz', value: '2026-12-21 11:52:05Z' }), "TIMESTAMP '2026-12-21 11:52:05 +00:00'")
  assert.equal(oracleDialect.literal({ kind: 'temporal', subtype: 'timestamptz', value: '2026-12-21 19:52:05' }), "TIMESTAMP '2026-12-21 19:52:05'", 'no offset: the bare timestamp literal')
  assert.equal(oracleDialect.literal({ kind: 'temporal', subtype: 'time', value: '12:34:56' }), "TIMESTAMP '1970-01-01 12:34:56'")
  assert.equal(oracleDialect.literal({ kind: 'temporal', subtype: 'interval', value: '1 day 02:03:04' }), "INTERVAL '1 02:03:04' DAY TO SECOND")
  assert.equal(oracleDialect.literal({ kind: 'temporal', subtype: 'interval', value: '-03:00:00' }), "INTERVAL '-0 03:00:00' DAY TO SECOND")
  assert.equal(oracleDialect.literal({ kind: 'temporal', subtype: 'interval', value: '1 year 6 mons' }), "INTERVAL '1-6' YEAR TO MONTH")
  assert.equal(oracleDialect.literal({ kind: 'temporal', subtype: 'interval', value: 'not an interval' }), undefined)
  assert.equal(oracleDialect.literal({ kind: 'json', raw: '{"note":"it\'s"}' }), "'{\"note\":\"it''s\"}'")
  assert.equal(oracleDialect.literal({ kind: 'opaque', typeName: 'XMLTYPE', display: '<x/>' }), undefined)
  assert.equal(oracleDialect.paginateRead, undefined, 'Oracle continues with a real cursor and does not re-query by offset')
  assert.equal(oracleTimestampLiteral('2024-01-01 12:00:00 +0800', true), "TIMESTAMP '2024-01-01 12:00:00 +08:00'")
  assert.equal(oracleIntervalSqlLiteral('garbage'), undefined)
})

test('error classification maps Oracle numbers and NJS codes to SDK kinds (sample table)', () => {
  assert.ok(errorSamples.length >= 25, `error samples: ${errorSamples.length}`)
  assert.deepEqual(checkErrorSamples(classifyOracleError, errorSamples), [])
  // Every coded failure has a class; the ranges fall back to the statement-level bucket.
  for (const num of [900, 1722, 1858, 1861, 6550, 201, 4063, 4098, 1453, 1086, 25001]) assert.notEqual(kindForOracleNumber(num), 'unknown', `ORA-${num}`)
  assert.equal(kindForOracleNumber(1013), 'cancelled')
  assert.equal(kindForOracleNumber(60), 'transient')
  assert.equal(kindForOracleNumber(54), 'transient')
  assert.equal(kindForOracleNumber(942), 'not-found')
  assert.equal(kindForOracleNumber(3113), 'disconnect')
  assert.equal(classifyOracleError(njsError('NJS-123', 'NJS-123: call timeout of 1000 ms exceeded')).retryable, true)
  const unknown = classifyOracleError({ message: 'something odd' })
  assert.equal(unknown.kind, 'unknown')
  assert.equal(unknown.retryable, false)
  assert.equal(classifyOracleError(oraError(1017, 'ORA-01017')).retryable, false)
  const raised = fault('unsupported', 'DC-X', 'not implemented')
  assert.equal(classifyOracleError(raised).driverCode, 'DC-X')
  assert.equal(raised.retryable, false)
  // The table the constraint belongs to is remembered while describing it; 23ai also names it for ORA-00001.
  const classic = oraError(1, 'ORA-00001: unique constraint (DC.S5_PK) violated')
  assert.equal(classifyOracleError(classic).details?.table, undefined)
  rememberConstraintTable('S5_PK', 'S5_T')
  rememberConstraintTable('S5_FK', 'S5_T')
  assert.equal(constraintTable('s5_pk'), 'S5_T')
  assert.equal(classifyOracleError(classic).details?.table, 'S5_T')
  assert.equal(classifyOracleError(oraError(2291, 'ORA-02291: integrity constraint (DC.S5_FK) violated - parent key not found')).details?.table, 'S5_T')
  assert.equal(classifyOracleError({ message: "PLS-00201: identifier 'DBMS_METADATA' must be declared" }).kind, 'data', 'a unit naming an unknown identifier is a compile error of the statement')
  assert.equal(classifyOracleError(oraError(201, "PLS-00201: identifier 'X' must be declared", undefined, 'PLS-00201')).kind, 'data')
  assert.equal(classifyOracleError(oraError(6550, 'ORA-06550: line 1, column 31:\nPLS-00201: identifier \'X\' must be declared', 70)).kind, 'data')
  // The driver's own catalog / handshake fallbacks still recognise the missing identifier.
  assert.equal(isUnknownIdentifierError(oraError(201, "PLS-00201: identifier 'DBMS_METADATA' must be declared", undefined, 'PLS-00201')), true)
  assert.equal(isUnknownStatementError({ message: "PLS-00201: identifier 'DBMS_METADATA' must be declared" }), true)
})

const columns: readonly ColumnMetadata[] = [
  { name: 'ID', ordinal: 0, nativeType: 'NUMBER(10)', logicalType: 'decimal', nullable: false, editable: true, generated: false, identity: false },
  { name: 'NAME', ordinal: 1, nativeType: 'VARCHAR2(100)', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false },
  { name: 'CALC', ordinal: 2, nativeType: 'NUMBER', logicalType: 'decimal', nullable: false, editable: false, generated: true, identity: false },
]
const editBase: EditBuildRequest = {
  table: { namespace: ['APP'], name: 'ITEMS' }, operation: { kind: 'insert', values: {} }, columns,
  rowIdentity: { kind: 'primary-key', columns: ['ID'] },
}

test('edit facet builds parameterised INSERT/UPDATE/DELETE with safe previews; ROWID keys bind as text', async () => {
  const facet = oracleEditFacet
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
  // A heap table located by ROWID: the key is the pseudo-column and binds its text.
  const heapColumns: ColumnMetadata[] = [
    { name: 'NAME', ordinal: 0, nativeType: 'VARCHAR2(100)', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false },
    { name: ROWID_COLUMN, ordinal: 1, nativeType: 'ROWID', logicalType: 'text', nullable: false, editable: false, generated: true, identity: false },
  ]
  const byRowid = await facet.build({
    table: { namespace: ['APP'], name: 'HEAP' }, columns: heapColumns, rowIdentity: { kind: 'rowid', columns: [ROWID_COLUMN] },
    operation: { kind: 'update', key: { ROWID: text('AAASRyAAYAAAACeAAA') }, values: { NAME: text('moved') } },
  })
  assert.equal(byRowid.statements[0]?.sql, 'UPDATE "APP"."HEAP" SET "NAME" = :1 WHERE "ROWID" = :2')
  assert.deepEqual(byRowid.statements[0]?.params, [text('moved'), text('AAASRyAAYAAAACeAAA')])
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

test('oracle edit facet: optimistic concurrency compares text, bool, exact numbers and RAW, never millisecond timestamps or LOBs', async () => {
  const oracleColumn = (nativeType: string, logicalType: ColumnMetadata['logicalType']): ColumnMetadata => ({
    name: 'COL', ordinal: 1, nativeType, logicalType, nullable: true, editable: true, generated: false, identity: false,
  })
  for (const [nativeType, logicalType] of [
    ['VARCHAR2(100)', 'text'], ['NVARCHAR2(100)', 'text'], ['CHAR(1)', 'text'], ['NCHAR(1)', 'text'], ['BOOLEAN', 'bool'],
    ['NUMBER(10)', 'decimal'], ['NUMBER', 'decimal'], ['FLOAT(126)', 'decimal'], ['BINARY_FLOAT', 'number'], ['BINARY_DOUBLE', 'number'], ['RAW(16)', 'bytes'],
  ] as const) assert.equal(oracleComparable(oracleColumn(nativeType, logicalType)), true, nativeType)
  for (const [nativeType, logicalType] of [
    ['TIMESTAMP(6)', 'timestamp'], ['TIMESTAMP(6) WITH TIME ZONE', 'timestamptz'], ['DATE', 'timestamp'],
    ['INTERVAL DAY(2) TO SECOND(6)', 'interval'], ['LONG RAW', 'bytes'], ['LONG', 'text'], ['BLOB', 'bytes'],
    ['CLOB', 'text'], ['NCLOB', 'text'], ['BFILE', 'unknown'], ['JSON', 'json'], ['XMLTYPE', 'unknown'],
    ['VARCHAR2(100)', 'unknown'], ['SDO_GEOMETRY', 'unknown'],
  ] as const) assert.equal(oracleComparable(oracleColumn(nativeType, logicalType)), false, nativeType)

  const facet = oracleEditFacet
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
    'UPDATE "APP"."ITEMS" SET "NAME" = :1 WHERE "ID" = :2 AND "NAME" = :3 AND "FLAG" = :4 AND "AMT" = :5 AND "BIN" = :6',
    'text, bool, exact NUMBER text and RAW bytes compare; the millisecond timestamp, the CLOB and the JSON cell never widen the WHERE',
  )
  assert.deepEqual(plan.statements[0]?.params.map((cell) => cell.kind), ['text', 'decimal', 'text', 'bool', 'decimal', 'bytes'])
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

/** A node-oracledb Lob locator: `getData(offset, amount)` slices, `length` is known up front. */
class FakeLob implements OraLob {
  readonly pieces: [number | undefined, number | undefined][] = []
  closed = false
  readonly data: string | Buffer
  constructor(data: string | Buffer) { this.data = data }
  get length(): number { return this.data.length }
  async getData(offset?: number, amount?: number): Promise<string | Buffer> {
    this.pieces.push([offset, amount])
    if (this.closed) throw new Error('NJS-023: concurrent operations on a Lob are not allowed')
    const start = (offset ?? 1) - 1
    const slice = this.data.slice(start, amount === undefined ? undefined : start + amount)
    return typeof this.data === 'string' ? slice : Buffer.from(slice as Buffer)
  }
  close(): void { this.closed = true }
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
    assert.equal(typeof options?.fetchTypeHandler, 'function', 'every execute decides LOB representation per request')
    return { metaData: [{ name: 'ID', dbTypeName: 'NUMBER', nullable: false }, { name: 'NAME', dbTypeName: 'VARCHAR2' }], rows: [['1', 'a'], ['2', 'b'], ['3', 'c']] }
  }
  const session = new OracleSession(conn, baseEnv)
  const result = await session.execute(request({ sql: 'SELECT id, name FROM items', maxRows: 2, fetchSize: 7 }))
  assert.equal(result.results.length, 1)
  assert.equal('continuation' in result, false, 'the v3 outcome has no continuation / affectedRows / hasMore top-level fields')
  const page = rowsOf(result)
  assert.equal(page.rows.length, 2)
  assert.equal(page.hasMore, true, 'the page was cut at maxRows and the server still had a third row')
  assert.equal(page.commandTag, 'SELECT')
  assert.deepEqual(page.warnings, [])
  assert.deepEqual(page.rows[0], [{ kind: 'decimal', value: '1' }, { kind: 'text', value: 'a' }])
  assert.equal(page.columns[0]?.logicalType, 'decimal')
  assert.equal(page.columns[1]?.logicalType, 'text')
  assert.equal(conn.calls[0]?.options?.fetchArraySize, 7)
  const dml = await session.execute(request({ sql: 'INSERT INTO items VALUES (1)', continuable: true }))
  assert.deepEqual(dml, { results: [{ kind: 'status', commandTag: 'INSERT', affectedRows: 3, warnings: [] }] })
  assert.equal(conn.calls[1]?.options?.resultSet, false)
  assert.equal(conn.calls[1]?.options?.autoCommit, true)
  await session.close()
  await session.close()
  assert.equal(conn.closes, 1)
})

test('session: LOBs arrive as strings / buffers without a limit and are read from Lob locators up to maxCellBytes with a limit', async () => {
  const conn = new FakeConnection()
  const meta = [{ name: 'C', dbTypeName: 'CLOB' }, { name: 'B', dbTypeName: 'BLOB' }]
  // Without a limit the fetch handler asks for text / buffer: nothing is a Lob.
  conn.handler = (_sql, _binds, options) => {
    const handler = options?.fetchTypeHandler!
    assert.equal(handler({ name: 'C', dbTypeName: 'CLOB', dbType: oracle.DB_TYPE_CLOB })?.type, oracle.STRING)
    assert.equal(handler({ name: 'B', dbTypeName: 'BLOB', dbType: oracle.DB_TYPE_BLOB })?.type, oracle.BUFFER)
    return { metaData: meta, rows: [['clob text', Buffer.from([1, 2, 3])]] }
  }
  const session = new OracleSession(conn, baseEnv)
  const page = rowsOf(await session.execute(request({ sql: 'SELECT c, b FROM t' })))
  assert.deepEqual(page.rows[0], [{ kind: 'text', value: 'clob text' }, { kind: 'bytes', base64: 'AQID', length: 3 }])
  // With a limit the handler keeps the Lob so only `maxCellBytes` of it are read.
  conn.handler = (_sql, _binds, options) => {
    const handler = options?.fetchTypeHandler!
    assert.equal(handler({ name: 'C', dbTypeName: 'CLOB', dbType: oracle.DB_TYPE_CLOB }), undefined)
    assert.equal(handler({ name: 'B', dbTypeName: 'BLOB', dbType: oracle.DB_TYPE_BLOB }), undefined)
    return { metaData: meta, rows: [[new FakeLob('abcdefghij'), new FakeLob(Buffer.from([1, 2, 3, 4, 5, 6, 7]))], [new FakeLob('ok'), new FakeLob(Buffer.from([9]))]] }
  }
  const limited = rowsOf(await session.execute(request({ sql: 'SELECT c, b FROM t', maxCellBytes: 5 })))
  assert.deepEqual(limited.rows[0], [{ kind: 'text', value: 'abcde', truncated: true }, { kind: 'bytes', base64: 'AQIDBAU=', length: 5, truncated: true }])
  assert.deepEqual(limited.rows[1], [{ kind: 'text', value: 'ok' }, { kind: 'bytes', base64: 'CQ==', length: 1 }])
  assert.equal(isOraLob(limited.rows[0]![0]), false)
  await session.close()
})

test('session: LOB locators of a cursor page are read once, when the page arrives', async () => {
  const conn = new FakeConnection()
  const lobs = [new FakeLob('abcdefghij'), new FakeLob('0123456789'), new FakeLob('ABCDEFGHIJ')]
  const rs = new FakeResultSet(lobs.map((lob, index) => [String(index + 1), lob]))
  conn.handler = (_sql, _binds, options) => {
    assert.equal(options?.resultSet, true)
    return { metaData: [{ name: 'ID', dbTypeName: 'NUMBER' }, { name: 'C', dbTypeName: 'CLOB' }], resultSet: rs }
  }
  const session = new OracleSession(conn, baseEnv)
  // Page 1 reads rows 1 and 2 (row 2 is the look-ahead kept pending); its locator is read now, not again with page 2.
  const first = rowsOf(await session.execute(request({ sql: 'SELECT id, c FROM t', maxRows: 1, fetchSize: 1, continuable: true, maxCellBytes: 4 })))
  assert.deepEqual(first.rows, [[dec('1'), { kind: 'text', value: 'abcd', truncated: true }]])
  assert.equal(first.hasMore, true)
  assert.deepEqual(lobs.map((lob) => lob.pieces), [[[1, 4]], [[1, 4]], []])
  const next = await session.continuation.fetch({ maxRows: 1, fetchSize: 1, signal: signal() })
  assert.deepEqual(next.rows, [[dec('2'), { kind: 'text', value: '0123', truncated: true }]], 'the pending row 2 (already materialized) plus nothing more')
  assert.deepEqual(lobs.map((lob) => lob.pieces), [[[1, 4]], [[1, 4]], [[1, 4]]], 'the pending row was not read twice')
  const last = await session.continuation.fetch({ maxRows: 1, fetchSize: 1, signal: signal() })
  assert.deepEqual(last, { rows: [[dec('3'), { kind: 'text', value: 'ABCD', truncated: true }]], hasMore: false, warnings: [] })
  await session.close()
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
  assert.deepEqual(last, { rows: [[dec('5')]], hasMore: false, warnings: [] })
  assert.equal(rs.closed, true)
  assert.equal(rs.closeCalls, 1)
  await session.continuation.close()
  await session.continuation.close()
  assert.equal(rs.closeCalls, 1)
  await assert.rejects(session.continuation.fetch({ maxRows: 2, fetchSize: 2, signal: signal() }), /cursor is closed/)
  await session.close()
})

test('session: maxBytes caps the first Oracle cursor page and every continuation without losing rows', async () => {
  const conn = new FakeConnection()
  const rs = new FakeResultSet([['1'], ['2'], ['3'], ['4'], ['5']])
  conn.handler = () => ({ metaData: [{ name: 'ID', dbTypeName: 'NUMBER', nullable: false }], resultSet: rs })
  const session = new OracleSession(conn, baseEnv)
  const first = rowsOf(await session.execute(request({ sql: 'SELECT id FROM t', maxRows: 5, continuable: true, maxBytes: 50 })))
  assert.equal(first.rows.length, 1)
  assert.equal(first.hasMore, true)
  const values = [...first.rows.map((row) => row[0])]
  let more: boolean = first.hasMore
  while (more) {
    const page = await session.continuation.fetch({ maxRows: 5, fetchSize: 5, maxBytes: 50, signal: signal() })
    assert.ok(page.rows.length <= 1)
    values.push(...page.rows.map((row) => row[0]))
    more = page.hasMore
  }
  assert.deepEqual(values, ['1', '2', '3', '4', '5'].map(dec))
  assert.equal(rs.closed, true)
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

test('session: cancel breaks only a statement in flight; a break the statement outran is absorbed before the next statement', async () => {
  const conn = new FakeConnection()
  let settle: { reject: (error: unknown) => void; resolve: (result: OraResult) => void } | undefined
  let notify: () => void = () => undefined
  conn.handler = (sql) => (sql === 'SELECT slow' ? new Promise<OraResult>((resolve, reject) => { settle = { reject, resolve }; notify() }) : { rowsAffected: 0 })
  const waitForStart = (): Promise<void> => new Promise((resolve) => { notify = resolve })
  const probes = (): number => conn.calls.filter((call) => call.sql === 'SELECT 1 AS ok FROM dual').length
  const session = new OracleSession(conn, baseEnv)
  // Nothing in flight: cancel is a no-op and never breaks an idle connection (Oracle would fail the next statement with ORA-01013).
  await session.cancel('user')
  assert.equal(conn.breaks, 0)
  // 1. break → the statement settles with ORA-01013 (cancelled); the break was consumed, nothing is probed.
  let started = waitForStart()
  let running = session.execute(request({ sql: 'SELECT slow' }))
  await started
  conn.onBreak = () => settle!.reject(oraError(1013, 'ORA-01013: user requested cancel of current operation'))
  await session.cancel('user')
  await assert.rejects(running, (error: unknown) => classifyOracleError(error).kind === 'cancelled')
  assert.equal(conn.breaks, 1)
  assert.equal(probes(), 0)
  assert.deepEqual(await session.execute(request({ sql: 'UPDATE t SET a = 1' })), { results: [{ kind: 'status', commandTag: 'UPDATE', affectedRows: 0, warnings: [] }] }, 'the connection is still usable after a confirmed break')
  // 2. The abort signal drives the same break.
  const controller = new AbortController()
  started = waitForStart()
  running = session.execute(request({ sql: 'SELECT slow', signal: controller.signal }))
  await started
  controller.abort()
  await assert.rejects(running, (error: unknown) => isDriverError(error) && error.kind === 'cancelled')
  assert.equal(conn.breaks, 2)
  assert.equal(probes(), 0)
  // 3. The statement outran the break (it finished normally): the stray break is absorbed by a probe before anything else runs.
  conn.onBreak = () => undefined
  started = waitForStart()
  running = session.execute(request({ sql: 'SELECT slow' }))
  await started
  await session.cancel('user')
  settle!.resolve({ rowsAffected: 1 })
  assert.deepEqual((await running).results[0], { kind: 'status', commandTag: 'SELECT', affectedRows: 1, warnings: [] })
  assert.equal(conn.breaks, 3)
  assert.equal(probes(), 1, 'the stray break was absorbed by a trivial statement')
  assert.equal(conn.calls.at(-1)?.sql, 'SELECT 1 AS ok FROM dual')
  // 4. A break that itself fails marks the session broken and rejects later work.
  conn.onBreak = () => { throw new Error('break unsupported') }
  started = waitForStart()
  running = session.execute(request({ sql: 'SELECT slow' }))
  await started
  await assert.rejects(session.cancel('user'), /break unsupported/)
  settle!.resolve({ rowsAffected: 0 })
  await running
  await assert.rejects(session.execute(request({ sql: 'SELECT 1 FROM dual' })), (error: unknown) => isDriverError(error) && error.driverCode === 'DC-SESSION-BROKEN')
  await session.close()
  assert.equal(conn.closes, 1)
})

test('session: managed transactions report status and isolation, take Oracle isolation levels, let DDL commit implicitly and expose savepoints', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql, _binds, options) => {
    if (sql.startsWith('SET TRANSACTION')) { conn.transactionInProgress = true; return {} }
    if (sql.startsWith('CREATE')) { conn.transactionInProgress = false; return { rowsAffected: 0 } }
    if (sql.startsWith('INSERT') || sql.startsWith('SAVEPOINT') || sql.startsWith('ROLLBACK TO')) { assert.equal(options?.autoCommit, false); conn.transactionInProgress = true; return { rowsAffected: 0 } }
    if (sql === 'ROLLBACK') { conn.transactionInProgress = false; return {} }
    return { rowsAffected: 0 }
  }
  const session = new OracleSession(conn, baseEnv)
  assert.equal('inTransaction' in session.transaction, false, 'the v3 transaction facet reports status(), not inTransaction()')
  assert.deepEqual(await session.transaction.status(), { state: 'none' })
  assert.equal(typeof session.transaction.savepoint, 'function')
  await session.transaction.begin(signal())
  assert.deepEqual(await session.transaction.status(), { state: 'open', aborted: false })
  assert.equal(conn.calls[0]?.sql, 'SET TRANSACTION READ WRITE')
  assert.equal(conn.calls[0]?.options?.autoCommit, false)
  await session.execute(request({ sql: 'INSERT INTO t VALUES (1)' }))
  assert.equal((await session.transaction.status()).state, 'open')
  assert.equal(conn.calls[1]?.options?.autoCommit, false)
  await session.execute(request({ sql: 'CREATE TABLE x (id NUMBER)' }))
  // DDL commits before and after itself: the transaction is closed, the managed mode stays armed.
  assert.deepEqual(await session.transaction.status(), { state: 'ended', disposition: 'implicit-commit' })
  await session.transaction.begin(signal())
  await assert.rejects(session.transaction.begin(signal()), (error: unknown) => isDriverError(error) && error.driverCode === 'DC-TX-ACTIVE')
  // Savepoints: `SAVEPOINT "x"` / `ROLLBACK TO SAVEPOINT "x"`, quoted, validated like the Host's rule.
  await session.transaction.savepoint!('sp 1', signal()).catch((error: unknown) => assert.ok(isDriverError(error) && error.driverCode === 'DC_SAVEPOINT_NAME' && error.kind === 'unsupported' && error.featureId === 'transaction.managed'))
  await session.transaction.savepoint!('sp1', signal())
  assert.equal(conn.calls[conn.calls.length - 1]?.sql, 'SAVEPOINT "sp1"')
  await session.transaction.rollbackTo!('sp1', signal())
  assert.equal(conn.calls[conn.calls.length - 1]?.sql, 'ROLLBACK TO SAVEPOINT "sp1"')
  assert.equal((await session.transaction.status()).state, 'open')
  await session.transaction.rollback(signal())
  assert.deepEqual(await session.transaction.status(), { state: 'ended', disposition: 'rolled-back' })
  assert.equal(conn.rolls, 1)
  await session.transaction.begin(signal())
  assert.deepEqual(await session.transaction.commit(signal()), { commandTag: 'COMMIT' })
  assert.deepEqual(await session.transaction.status(), { state: 'ended', disposition: 'committed' })
  assert.equal(conn.commits, 1)
  await session.execute(request({ sql: 'UPDATE t SET a = 2' }))
  assert.equal(conn.calls[conn.calls.length - 1]?.options?.autoCommit, true)
  assert.notEqual((await session.transaction.status()).state, 'open')

  // The two isolation levels Oracle has are spelled as SET TRANSACTION ISOLATION LEVEL, which is
  // itself the transaction's first statement; the three it lacks are refused as unsupported.
  await session.transaction.begin(signal(), { isolation: 'serializable' })
  assert.equal(conn.calls[conn.calls.length - 1]?.sql, 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')
  assert.deepEqual(await session.transaction.status(), { state: 'open', aborted: false, isolation: 'serializable' })
  await session.transaction.rollback(signal())
  assert.deepEqual(await session.transaction.status(), { state: 'ended', disposition: 'rolled-back' }, 'the isolation leaves with the transaction')
  await session.transaction.begin(signal(), { isolation: 'read-committed' })
  assert.deepEqual(await session.transaction.status(), { state: 'open', aborted: false, isolation: 'read-committed' })
  await session.transaction.rollback(signal())
  for (const isolation of ['read-uncommitted', 'repeatable-read', 'snapshot'] as const) {
    await assert.rejects(session.transaction.begin(signal(), { isolation }),
      (error: unknown) => isDriverError(error) && error.kind === 'unsupported' && error.featureId === 'transaction.managed' && error.driverCode === 'DC-ISOLATION-UNSUPPORTED', isolation)
    assert.deepEqual(await session.transaction.status(), { state: 'ended', disposition: 'rolled-back' }, `${isolation}: a refused begin leaves the session as the last real rollback`)
  }
  // The `readOnly` option of begin is honoured on a read-write connection.
  await session.transaction.begin(signal(), { readOnly: true })
  assert.equal(conn.calls[conn.calls.length - 1]?.sql, 'SET TRANSACTION READ ONLY')
  assert.deepEqual(await session.transaction.status(), { state: 'open', aborted: false, isolation: 'serializable' }, 'a read-only transaction is serializable by definition')
  await session.transaction.rollback(signal())
  // A hand-written SET TRANSACTION drives the same mirror.
  await session.execute(request({ sql: 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE' }))
  assert.deepEqual(await session.transaction.status(), { state: 'open', aborted: false, isolation: 'serializable' })
  await session.execute(request({ sql: 'ROLLBACK' }))
  assert.deepEqual(await session.transaction.status(), { state: 'ended', disposition: 'rolled-back' })
  assert.equal(isolationOfSetTransaction('SET TRANSACTION READ WRITE'), undefined)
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
  assert.deepEqual(await roSession.transaction.status(), { state: 'ended', disposition: 'committed' })
  await roSession.close()
})

test('session: the server flag is the truth — a transaction the server rolled back after a failed statement reports closed', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.startsWith('SET TRANSACTION')) { conn.transactionInProgress = true; return {} }
    if (sql.startsWith('ROLLBACK TO')) { conn.transactionInProgress = false; throw oraError(1086, "ORA-01086: savepoint 'NEVER_WAS' never established in this session or is invalid") }
    return { rowsAffected: 0 }
  }
  const session = new OracleSession(conn, baseEnv)
  await session.transaction.begin(signal())
  assert.equal((await session.transaction.status()).state, 'open')
  await assert.rejects(session.transaction.rollbackTo!('never_was', signal()), (error: unknown) => classifyOracleError(error).kind === 'data')
  assert.deepEqual(await session.transaction.status(), { state: 'ended', disposition: 'error-rollback' }, 'a failed savepoint rollback that closes the transaction is an error rollback')
  await session.close()
})

test('session: OceanBase begin falls back when SET TRANSACTION (with or without an isolation level) is not parsed', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.startsWith('SET TRANSACTION')) throw oraError(900, 'ORA-00900: invalid SQL statement')
    return { rowsAffected: 0 }
  }
  const session = new OracleSession(conn, { ...baseEnv, profile: ORACLE_PROFILES['oceanbase-oracle'] })
  await session.transaction.begin(signal())
  assert.equal(conn.calls[1]?.sql, 'SELECT 1 FROM DUAL')
  assert.deepEqual(await session.transaction.status(), { state: 'open', aborted: false })
  await session.transaction.rollback(signal())
  await session.transaction.begin(signal(), { isolation: 'serializable' })
  assert.equal(conn.calls[2]?.sql, 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')
  assert.equal(conn.calls[3]?.sql, 'SELECT 1 FROM DUAL')
  assert.equal((await session.transaction.status()).state, 'open')
  await session.transaction.rollback(signal())
  await session.close()
})

test('session: a PL/SQL unit that compiles with errors fails the CREATE as a data error carrying the compiler text; warnings ride along', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.startsWith('CREATE OR REPLACE PROCEDURE s5_bad')) {
      return { rowsAffected: 0, warning: { code: 'NJS-700', message: 'NJS-700: creation succeeded with compilation errors', isRecoverable: false } }
    }
    if (sql.startsWith('CREATE OR REPLACE PROCEDURE s5_warn')) return { rowsAffected: 0 }
    if (sql.startsWith('CREATE TABLE')) return { rowsAffected: 0 }
    if (sql.includes('FROM sys.all_errors')) {
      const binds = conn.calls.at(-1)?.binds as readonly unknown[]
      assert.deepEqual(binds, ['SCOTT', binds[1], 'PROCEDURE'])
      if (binds[1] === 'S5_BAD') return { rows: [
        { NAME: 'S5_BAD', TYPE: 'PROCEDURE', SEQUENCE: 1, LINE: 1, POSITION: 31, TEXT: "PLS-00201: identifier 'NOPE' must be declared", ATTRIBUTE: 'ERROR', MESSAGE_NUMBER: 201 },
        { NAME: 'S5_BAD', TYPE: 'PROCEDURE', SEQUENCE: 2, LINE: 1, POSITION: 31, TEXT: 'PL/SQL: Statement ignored', ATTRIBUTE: 'ERROR', MESSAGE_NUMBER: 0 },
      ] }
      return { rows: [{ NAME: 'S5_WARN', TYPE: 'PROCEDURE', SEQUENCE: 1, LINE: 1, POSITION: 1, TEXT: 'PLW-05018: unit S5_WARN omitted optional AUTHID clause; default value DEFINER used', ATTRIBUTE: 'WARNING', MESSAGE_NUMBER: 5018 }] }
    }
    return { rowsAffected: 0 }
  }
  const session = new OracleSession(conn, baseEnv)
  await assert.rejects(session.execute(request({ sql: 'CREATE OR REPLACE PROCEDURE s5_bad IS BEGIN nope; END;' })), (error: unknown) => {
    assert.ok(isDriverError(error))
    assert.equal(error.kind, 'data')
    assert.equal(error.driverCode, 'NJS-700')
    assert.match(error.message, /SCOTT\.S5_BAD \[procedure\] was created with compilation errors \(ORA-24344\): PLS-00201: identifier 'NOPE' must be declared \(line 1, col 31\)/)
    assert.equal(error.retryable, false)
    assert.match(error.details?.hint ?? '', /INVALID/)
    return true
  })
  const warned = await session.execute(request({ sql: 'CREATE OR REPLACE PROCEDURE s5_warn IS BEGIN NULL; END;' }))
  assert.deepEqual(warned.results[0]?.warnings, [{ level: 'warning', code: 'PLW-05018', message: 'SCOTT.S5_WARN [procedure]: PLW-05018: unit S5_WARN omitted optional AUTHID clause; default value DEFINER used (line 1, col 1)' }])
  // A table is not a compilable unit: no ALL_ERRORS lookup.
  await session.execute(request({ sql: 'CREATE TABLE s5_t (id NUMBER)' }))
  assert.equal(conn.calls.filter((call) => call.sql.includes('FROM sys.all_errors')).length, 2)
  await session.close()
})

test('compile diagnostics: which statements are compilable units and how their ALL_ERRORS rows are read', () => {
  assert.deepEqual(compileTargetOf('CREATE OR REPLACE PROCEDURE p IS BEGIN NULL; END;'), { name: 'P', types: ['PROCEDURE'] })
  assert.deepEqual(compileTargetOf('create or replace package body app.pkg as begin null; end;'), { owner: 'APP', name: 'PKG', types: ['PACKAGE BODY'] })
  assert.deepEqual(compileTargetOf('CREATE OR REPLACE TYPE BODY "My Type" AS MEMBER FUNCTION get RETURN NUMBER IS BEGIN RETURN x; END; END;'), { name: 'My Type', types: ['TYPE BODY'] }, 'a quoted name keeps its case')
  assert.deepEqual(compileTargetOf('CREATE OR REPLACE FORCE VIEW v AS SELECT nope FROM dual'), { name: 'V', types: ['VIEW'] })
  assert.deepEqual(compileTargetOf('CREATE OR REPLACE EDITIONABLE PROCEDURE p IS BEGIN NULL; END;'), { name: 'P', types: ['PROCEDURE'] })
  assert.deepEqual(compileTargetOf('-- a comment\nCREATE OR REPLACE TRIGGER trg BEFORE INSERT ON t BEGIN NULL; END;'), { name: 'TRG', types: ['TRIGGER'] })
  assert.deepEqual(compileTargetOf('ALTER PROCEDURE p COMPILE'), { name: 'P', types: ['PROCEDURE'] })
  assert.deepEqual(compileTargetOf('ALTER PACKAGE pkg COMPILE BODY'), { name: 'PKG', types: ['PACKAGE BODY'] })
  assert.deepEqual(compileTargetOf('ALTER PACKAGE pkg COMPILE'), { name: 'PKG', types: ['PACKAGE', 'PACKAGE BODY'] })
  assert.deepEqual(compileTargetOf('ALTER TYPE t COMPILE SPECIFICATION'), { name: 'T', types: ['TYPE'] })
  assert.equal(compileTargetOf('ALTER TRIGGER trg DISABLE'), undefined)
  assert.equal(compileTargetOf('CREATE TABLE t (id NUMBER)'), undefined)
  assert.equal(compileTargetOf('CREATE OR REPLACE SYNONYM s FOR t'), undefined)
  assert.equal(compileTargetOf('CREATE UNIQUE INDEX i ON t (a)'), undefined)
  assert.equal(compileTargetOf('SELECT 1 FROM dual'), undefined)
  assert.match(compileErrorsSql(2), /type IN \(:3, :4\)/)
  assert.throws(() => compileDiagnostics([{ NAME: 'P', TYPE: 'PROCEDURE', SEQUENCE: 1, LINE: 1, POSITION: 3, TEXT: 'PLS-00103: Encountered the symbol "END"', ATTRIBUTE: 'ERROR' }], { name: 'P', types: ['PROCEDURE'] }),
    (error: unknown) => isDriverError(error) && error.kind === 'data' && error.driverCode === 'NJS-700' && /P \[procedure\] was created with compilation errors \(ORA-24344\): PLS-00103: Encountered the symbol "END" \(line 1, col 3\)/.test(error.message))
  assert.throws(() => compileDiagnostics([{ NAME: 'V', TYPE: 'VIEW', SEQUENCE: 1, LINE: 0, POSITION: 0, TEXT: 'ORA-00904: "NOPE": invalid identifier\n', ATTRIBUTE: 'ERROR' }], { owner: 'DC', name: 'V', types: ['VIEW'] }),
    (error: unknown) => isDriverError(error) && /DC\.V \[view\] was created with compilation errors \(ORA-24344\): ORA-00904: "NOPE": invalid identifier/.test(error.message), 'a CREATE FORCE VIEW with errors fails the same way, without a line / column')
  assert.deepEqual(compileDiagnostics([
    { NAME: 'P', TYPE: 'PROCEDURE', SEQUENCE: 1, LINE: 1, POSITION: 1, TEXT: 'PLW-05018: unit P omitted optional AUTHID clause', ATTRIBUTE: 'WARNING' },
    { NAME: 'P', TYPE: 'PROCEDURE', SEQUENCE: 2, LINE: 2, POSITION: 3, TEXT: 'PLW-06002: Unreachable code', ATTRIBUTE: 'WARNING' },
  ], { name: 'P', types: ['PROCEDURE'] }).warnings, [
    { level: 'warning', code: 'PLW-05018', message: 'P [procedure]: PLW-05018: unit P omitted optional AUTHID clause (line 1, col 1)' },
    { level: 'warning', code: 'PLW-06002', message: 'P [procedure]: PLW-06002: Unreachable code (line 2, col 3)' },
  ])
  assert.deepEqual(compileDiagnostics([], { name: 'P', types: ['PROCEDURE'] }).warnings, [])
})

test('session: probe reports policy-only read-only and degrades optional privileges', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.includes('product_component_version')) return { rows: [{ V: '19.3.0.0.0' }] }
    if (sql.includes('plan_table') || sql.includes('v$session') || sql.includes('v$sql_plan')) {
      throw oraError(942, 'ORA-00942: table or view does not exist')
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
  assert.deepEqual(probe.features['transaction.managed'], { state: 'supported', limits: { isolations: ['read-committed', 'serializable'], savepoints: true, readOnlyBegin: true } })
  assert.equal(probe.features['planner.estimated']?.state, 'unavailable')
  assert.equal(probe.features['planner.estimated']?.state === 'unavailable' ? probe.features['planner.estimated']?.reason : '', 'privilege')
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

/** A fake dictionary for one table with every feature `describe` reads. */
function describeConnection(): FakeConnection {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.includes('object_type FROM sys.all_objects')) return { rows: [{ OBJECT_TYPE: 'TABLE' }] }
    if (sql.includes('all_tab_cols c')) {
      return { rows: [
        { COLUMN_NAME: 'ID', COLUMN_ID: 1, DATA_TYPE: 'NUMBER', DATA_PRECISION: 10, DATA_SCALE: 0, NULLABLE: 'N', VIRTUAL_COLUMN: 'NO', IDENTITY_COLUMN: 'YES', HIDDEN_COLUMN: 'NO', DATA_DEFAULT: '"DC"."ISEQ$$_74886".nextval' },
        { COLUMN_NAME: 'NAME', COLUMN_ID: 2, DATA_TYPE: 'VARCHAR2', CHAR_LENGTH: 100, DATA_LENGTH: 100, NULLABLE: 'Y', VIRTUAL_COLUMN: 'NO', IDENTITY_COLUMN: 'NO', HIDDEN_COLUMN: 'NO', COMMENTS: 'full name' },
        { COLUMN_NAME: 'FULL_NAME', COLUMN_ID: 3, DATA_TYPE: 'VARCHAR2', CHAR_LENGTH: 200, NULLABLE: 'Y', VIRTUAL_COLUMN: 'YES', IDENTITY_COLUMN: 'NO', HIDDEN_COLUMN: 'NO', DATA_DEFAULT: '"NAME" || \' \' || "NAME\'' },
        { COLUMN_NAME: 'BALANCE', COLUMN_ID: 4, DATA_TYPE: 'NUMBER', DATA_PRECISION: 10, DATA_SCALE: 2, NULLABLE: 'N', VIRTUAL_COLUMN: 'NO', IDENTITY_COLUMN: 'NO', HIDDEN_COLUMN: 'NO', DATA_DEFAULT: '0  ' },
        { COLUMN_NAME: 'CREATED', COLUMN_ID: 5, DATA_TYPE: 'TIMESTAMP(6)', DATA_SCALE: 6, NULLABLE: 'Y', VIRTUAL_COLUMN: 'NO', IDENTITY_COLUMN: 'NO', HIDDEN_COLUMN: 'NO' },
        { COLUMN_NAME: 'SYS_IME_OSON_X', COLUMN_ID: 6, DATA_TYPE: 'RAW', DATA_LENGTH: 32767, NULLABLE: 'Y', VIRTUAL_COLUMN: 'YES', IDENTITY_COLUMN: 'NO', HIDDEN_COLUMN: 'YES' },
      ] }
    }
    if (sql.includes("constraint_type = 'P'")) return { rows: [{ CONSTRAINT_NAME: 'S5_PK', COLUMN_NAME: 'ID', POSITION: 1 }] }
    if (sql.includes('SELECT constraint_name, constraint_type FROM sys.all_constraints')) return { rows: [{ CONSTRAINT_NAME: 'S5_PK', CONSTRAINT_TYPE: 'P' }, { CONSTRAINT_NAME: 'S5_CHK', CONSTRAINT_TYPE: 'C' }, { CONSTRAINT_NAME: 'S5_FK', CONSTRAINT_TYPE: 'R' }] }
    if (sql.includes('all_indexes')) return { rows: [
      { INDEX_NAME: 'S5_PK', UNIQUENESS: 'UNIQUE', INDEX_TYPE: 'NORMAL', COLUMN_NAME: 'ID', COLUMN_POSITION: 1, DESCEND: 'ASC', BACKING: 'P' },
      { INDEX_NAME: 'UX_NAME', UNIQUENESS: 'UNIQUE', INDEX_TYPE: 'NORMAL', COLUMN_NAME: 'NAME', COLUMN_POSITION: 1, DESCEND: 'DESC', BACKING: 'U' },
      { INDEX_NAME: 'IX_LOWER', UNIQUENESS: 'NONUNIQUE', INDEX_TYPE: 'FUNCTION-BASED NORMAL', COLUMN_NAME: 'SYS_NC00003$', COLUMN_POSITION: 1, DESCEND: 'ASC', BACKING: null },
    ] }
    if (sql.includes("constraint_type = 'R'")) return { rows: [{ CONSTRAINT_NAME: 'S5_FK', COLUMN_NAME: 'OWNER_ID', POSITION: 1, DELETE_RULE: 'CASCADE', REF_OWNER: 'APP', REF_TABLE: 'OWNERS', REF_COLUMN: 'ID' }] }
    if (sql.includes("constraint_type = 'C'")) return { rows: [
      { CONSTRAINT_NAME: 'SYS_C009126', SEARCH_CONDITION_VC: '"BALANCE" IS NOT NULL', SEARCH_CONDITION: '"BALANCE" IS NOT NULL' },
      { CONSTRAINT_NAME: 'S5_CHK', SEARCH_CONDITION_VC: 'BALANCE >= 0', SEARCH_CONDITION: 'BALANCE >= 0' },
      { CONSTRAINT_NAME: 'S5_LONG_CHK', SEARCH_CONDITION_VC: null, SEARCH_CONDITION: 'LENGTH("NAME") > 1' },
    ] }
    if (sql.includes('all_triggers')) return { rows: [{ TRIGGER_NAME: 'S5_LOG', TRIGGER_TYPE: 'BEFORE EACH ROW', TRIGGERING_EVENT: 'INSERT OR UPDATE' }, { TRIGGER_NAME: 'S5_AUD', TRIGGER_TYPE: 'AFTER STATEMENT', TRIGGERING_EVENT: 'DELETE' }] }
    if (sql.includes('all_part_tables')) return { rows: [{ PARTITIONING_TYPE: 'RANGE', SUBPARTITIONING_TYPE: 'HASH' }] }
    if (sql.includes('all_part_key_columns')) return { rows: [{ COLUMN_NAME: 'CREATED', COLUMN_POSITION: 1 }, { COLUMN_NAME: 'ID', COLUMN_POSITION: 2 }] }
    if (sql.includes('all_tab_comments')) return { rows: [{ COMMENTS: 'people table' }] }
    return { rows: [] }
  }
  return conn
}

test('catalog: describe folds all_tab_cols (identity, virtual, hidden), comments, defaults, indexes, FK rules, checks, triggers and partitions', async () => {
  const conn = describeConnection()
  const session = new OracleSession(conn, baseEnv)
  const description: ObjectDescription = await session.catalog.describe({ namespace: ['APP'], name: 'PEOPLE' }, signal())
  assert.equal(description.kind, 'table')
  assert.deepEqual(description.ref, { namespace: ['APP'], name: 'PEOPLE', kind: 'table' })
  assert.equal(description.columns.length, 5, 'the hidden JSON search column is not listed')
  assert.deepEqual(description.columns[0], {
    name: 'ID', ordinal: 0, nativeType: 'NUMBER(10)', logicalType: 'decimal', nullable: false, editable: false, generated: false, identity: true, precision: 10, scale: 0,
  }, 'an identity column has no DEFAULT text (its sequence is internal) and is not editable')
  assert.equal(description.columns[1]?.nativeType, 'VARCHAR2(100)')
  assert.equal(description.columns[1]?.length, 100)
  assert.equal(description.columns[1]?.comment, 'full name')
  assert.equal(description.columns[1]?.editable, true)
  assert.equal(description.columns[2]?.generated, true)
  assert.equal(description.columns[2]?.editable, false)
  assert.equal(description.columns[2]?.defaultValue, '"NAME" || \' \' || "NAME\'', 'the virtual expression is the default text')
  assert.deepEqual([description.columns[3]?.defaultValue, description.columns[3]?.precision, description.columns[3]?.scale, description.columns[3]?.nullable], ['0', 10, 2, false], 'trailing spaces are trimmed')
  assert.deepEqual([description.columns[4]?.nativeType, description.columns[4]?.precision, description.columns[4]?.logicalType], ['TIMESTAMP(6)', 6, 'timestamp'])
  assert.deepEqual(description.rowIdentity, { kind: 'primary-key', columns: ['ID'] })
  // A P / U constraint's index is classified by ALL_CONSTRAINTS.INDEX_NAME (BACKING); a function-based index is partial.
  assert.deepEqual(description.indexes, [
    { name: 'S5_PK', kind: 'primary', columns: [{ name: 'ID', position: 1, direction: 'asc' }], method: 'NORMAL' },
    { name: 'UX_NAME', kind: 'unique', columns: [{ name: 'NAME', position: 1, direction: 'desc' }], method: 'NORMAL' },
    { name: 'IX_LOWER', kind: 'nonUnique', columns: [{ name: 'SYS_NC00003$', position: 1, direction: 'asc' }], method: 'FUNCTION-BASED NORMAL', partial: true },
  ])
  assert.deepEqual(description.rowIdentityCandidates, undefined, 'a unique index over a nullable column is no locator candidate')
  assert.deepEqual(description.foreignKeys, [{ name: 'S5_FK', columns: ['OWNER_ID'], references: { namespace: ['APP'], table: 'OWNERS', columns: ['ID'] }, onDelete: 'CASCADE' }])
  assert.deepEqual(description.checkConstraints, [
    { name: 'S5_CHK', expression: 'BALANCE >= 0' },
    { name: 'S5_LONG_CHK', expression: 'LENGTH("NAME") > 1' },
  ], 'NOT NULL conditions are already in nullable; the LONG SEARCH_CONDITION is read when the VARCHAR2 form is absent')
  assert.deepEqual(description.triggers, [{ name: 'S5_LOG', timing: 'BEFORE', event: 'INSERT, UPDATE' }, { name: 'S5_AUD', timing: 'AFTER', event: 'DELETE' }])
  assert.deepEqual(description.partition, { strategy: 'RANGE/HASH', key: 'CREATED, ID' })
  assert.equal(description.comment, 'people table')
  assert.ok(conn.calls.some((call) => call.sql.includes('all_tab_cols c')), 'ALL_TAB_COLS knows virtual / identity / hidden columns')
  assert.ok(!conn.calls.some((call) => call.sql.includes('FROM sys.all_tab_columns')), 'the basic view is only the fallback')
  assert.equal(constraintTable('S5_FK', 'APP'), 'PEOPLE', 'constraint names are remembered for the error classifier')
  await session.close()
})

test('catalog: a heap table without a primary key exposes ROWID as its row identity; a dictionary without ALL_TAB_COLS extras falls back', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.includes('object_type FROM sys.all_objects')) return { rows: [{ OBJECT_TYPE: 'TABLE' }] }
    if (sql.includes('all_tab_cols c')) throw oraError(904, 'ORA-00904: "VIRTUAL_COLUMN": invalid identifier')
    if (sql.includes('all_tab_columns')) return { rows: [
      { COLUMN_NAME: 'A', COLUMN_ID: 1, DATA_TYPE: 'NUMBER', NULLABLE: 'Y' },
      { COLUMN_NAME: 'B', COLUMN_ID: 2, DATA_TYPE: 'VARCHAR2', CHAR_LENGTH: 10, NULLABLE: 'Y' },
    ] }
    if (sql.includes('BACKING')) throw oraError(904, 'ORA-00904: "BACKING": invalid identifier')
    if (sql.includes('all_indexes')) return { rows: [] }
    if (sql.includes("constraint_type = 'P'") || sql.includes("constraint_type = 'R'") || sql.includes("constraint_type = 'C'") || sql.includes('all_constraints')) return { rows: [] }
    return { rows: [] }
  }
  const session = new OracleSession(conn, baseEnv)
  const description = await session.catalog.describe({ namespace: ['APP'], name: 'HEAP' }, signal())
  // The basic column view has no HIDDEN_COLUMN: every column is ordinary; the BACKING subquery is dropped on retry.
  assert.deepEqual(description.columns.map((column) => [column.name, column.nativeType, column.nullable]), [['A', 'NUMBER', true], ['B', 'VARCHAR2(10)', true], [ROWID_COLUMN, 'ROWID', false]])
  assert.deepEqual(description.rowIdentity, { kind: 'rowid', columns: [ROWID_COLUMN] }, 'no primary key in the basic dictionary either: ROWID locates the rows')
  assert.equal(conn.calls.filter((call) => call.sql.includes('all_tab_columns')).length, 1)
  assert.equal(conn.calls.filter((call) => call.sql.includes('all_indexes') && call.sql.includes('backing')).length, 1)
  await session.close()

  const heap = new FakeConnection()
  heap.handler = (sql) => {
    if (sql.includes('object_type FROM sys.all_objects')) return { rows: [{ OBJECT_TYPE: 'MATERIALIZED VIEW' }] }
    if (sql.includes('all_tab_cols c')) return { rows: [{ COLUMN_NAME: 'A', COLUMN_ID: 1, DATA_TYPE: 'NUMBER', NULLABLE: 'Y', VIRTUAL_COLUMN: 'NO', IDENTITY_COLUMN: 'NO', HIDDEN_COLUMN: 'NO' }] }
    return { rows: [] }
  }
  const heapSession = new OracleSession(heap, baseEnv)
  const mv = await heapSession.catalog.describe({ namespace: ['APP'], name: 'S5_MV' }, signal())
  assert.equal(mv.kind, 'materialized-view')
  assert.deepEqual(mv.columns.map((column) => [column.name, column.editable, column.generated]), [['A', true, false], [ROWID_COLUMN, false, true]])
  assert.deepEqual(mv.rowIdentity, { kind: 'rowid', columns: [ROWID_COLUMN] })
  assert.deepEqual(mv.indexes, [])
  assert.deepEqual(mv.checkConstraints, [])
  await heapSession.close()
})

test('catalog: views never get a ROWID identity; sequences / triggers / synonyms describe as empty', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql, binds) => {
    if (sql.includes('object_type FROM sys.all_objects')) return { rows: [{ OBJECT_TYPE: (binds as readonly unknown[])[1] === 'V1' ? 'VIEW' : 'SEQUENCE' }] }
    return { rows: [] }
  }
  const session = new OracleSession(conn, baseEnv)
  const view = await session.catalog.describe({ namespace: ['APP'], name: 'V1' }, signal())
  assert.equal(view.kind, 'view')
  assert.deepEqual(view.rowIdentity, { kind: 'none', columns: [] })
  const sequence = await session.catalog.describe({ namespace: ['APP'], name: 'S5_SEQ' }, signal())
  assert.deepEqual(sequence, { ref: { namespace: ['APP'], name: 'S5_SEQ', kind: 'sequence' }, kind: 'sequence', columns: [], indexes: [], foreignKeys: [], rowIdentity: { columns: [], kind: 'none' }, checkConstraints: [], triggers: [] })
  await session.close()
})

test('catalog: a synonym describes its base object through the chain; a database link is refused by name', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql, binds) => {
    const name = String((binds as readonly unknown[])[1] ?? '')
    if (sql.includes('object_type FROM sys.all_objects')) return { rows: name === 'S5_SYN' || name === 'S5_REMOTE' ? [{ OBJECT_TYPE: 'SYNONYM' }] : name === 'S5_SYN2' ? [{ OBJECT_TYPE: sql.includes('ORDER BY CASE') ? 'SYNONYM' : 'SYNONYM' }] : name === 'S5_BASE' ? [{ OBJECT_TYPE: 'TABLE' }] : [] }
    if (sql.includes('all_synonyms')) return { rows: [{ TABLE_OWNER: 'OTHER', TABLE_NAME: name === 'S5_SYN' ? 'S5_SYN2' : name === 'S5_SYN2' ? 'S5_BASE' : name === 'S5_REMOTE' ? 'REMOTE_T' : 'NOT_REACHED', DB_LINK: name === 'S5_REMOTE' ? 'PROD.DBLINK' : null }] }
    if (sql.includes('all_tab_cols c')) return { rows: [{ COLUMN_NAME: 'ID', COLUMN_ID: 1, DATA_TYPE: 'NUMBER', NULLABLE: 'N', VIRTUAL_COLUMN: 'NO', IDENTITY_COLUMN: 'NO', HIDDEN_COLUMN: 'NO' }] }
    return { rows: [] }
  }
  const session = new OracleSession(conn, baseEnv)
  const base = await session.catalog.describe({ namespace: ['APP'], name: 'S5_SYN' }, signal())
  assert.deepEqual(base.ref, { namespace: ['OTHER'], name: 'S5_BASE', kind: 'table' }, 'synonym → synonym → table: the ref is the base object')
  assert.equal(base.columns[0]?.name, 'ID')
  assert.deepEqual(base.rowIdentity, { kind: 'rowid', columns: [ROWID_COLUMN] })
  await assert.rejects(session.catalog.describe({ namespace: ['APP'], name: 'S5_REMOTE' }, signal()),
    (error: unknown) => isDriverError(error) && error.kind === 'unsupported' && error.featureId === 'catalog.browse' && /PROD\.DBLINK/.test(error.message))
  await assert.rejects(session.catalog.describe({ namespace: ['APP'], name: 'NOPE' }, signal()), (error: unknown) => isDriverError(error) && error.kind === 'not-found')
  await session.close()
})

test('catalog: resolveSynonym follows at most SYNONYM_CHAIN_LIMIT links', async () => {
  const ctx: OracleQueryContext = {
    profile: ORACLE_PROFILES['oracle'], defaultSchema: 'DC',
    async query(sql, binds) {
      const name = String(binds?.[1] ?? '')
      if (sql.includes('all_synonyms')) return [{ TABLE_OWNER: 'DC', TABLE_NAME: `S${Number(name.slice(1)) + 1}`, DB_LINK: null }]
      return [{ OBJECT_TYPE: 'SYNONYM' }]
    },
  }
  assert.equal(await resolveSynonym(ctx, 'DC', 'S1'), undefined, 'a synonym cycle is not followed past the limit')
  const ctx2: OracleQueryContext = {
    ...ctx,
    async query(sql, binds) {
      const name = String(binds?.[1] ?? '')
      if (sql.includes('all_synonyms')) return [{ TABLE_OWNER: 'DC', TABLE_NAME: name === 'S5' ? 'T' : `S${Number(name.slice(1)) + 1}`, DB_LINK: null }]
      return [{ OBJECT_TYPE: name === 'T' ? 'TABLE' : 'SYNONYM' }]
    },
  }
  assert.deepEqual(await resolveSynonym(ctx2, 'DC', 'S1'), { owner: 'DC', name: 'T' })
})

test('catalog: index columns without DESCEND carry no direction; a dictionary without the column is read without it', async () => {
  assert.deepEqual(
    foldIndexes([
      { INDEX_NAME: 'I_MULTI', UNIQUENESS: 'NONUNIQUE', INDEX_TYPE: 'NORMAL', COLUMN_NAME: 'B', COLUMN_POSITION: 2 },
      { INDEX_NAME: 'I_MULTI', UNIQUENESS: 'NONUNIQUE', INDEX_TYPE: 'NORMAL', COLUMN_NAME: 'A', COLUMN_POSITION: 1, DESCEND: 'NONE' },
    ], []),
    [{ name: 'I_MULTI', kind: 'nonUnique', columns: [{ name: 'B', position: 2 }, { name: 'A', position: 1, direction: 'none' }], method: 'NORMAL' }],
  )
  // Without BACKING, the primary key is the unique index on exactly the primary-key columns.
  assert.equal(foldIndexes([{ INDEX_NAME: 'PK_T', UNIQUENESS: 'UNIQUE', INDEX_TYPE: 'NORMAL', COLUMN_NAME: 'ID', COLUMN_POSITION: 1 }], ['ID'])[0]?.kind, 'primary')
  assert.equal(foldIndexes([{ INDEX_NAME: 'PK_T', UNIQUENESS: 'UNIQUE', INDEX_TYPE: 'NORMAL', COLUMN_NAME: 'ID', COLUMN_POSITION: 1 }], ['ID', 'X'])[0]?.kind, 'unique')
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.includes('object_type FROM sys.all_objects')) return { rows: [{ OBJECT_TYPE: 'TABLE' }] }
    if (sql.includes('ic.descend')) throw oraError(904, 'ORA-00904: "DESCEND": invalid identifier')
    if (sql.includes('all_indexes')) return { rows: [{ INDEX_NAME: 'PK_ITEMS', UNIQUENESS: 'UNIQUE', INDEX_TYPE: 'NORMAL', COLUMN_NAME: 'ID', COLUMN_POSITION: 1 }] }
    if (sql.includes("constraint_type = 'P'")) return { rows: [{ CONSTRAINT_NAME: 'PK_ITEMS', COLUMN_NAME: 'ID', POSITION: 1 }] }
    return { rows: [] }
  }
  const session = new OracleSession(conn, baseEnv)
  const description = await session.catalog.describe({ namespace: ['APP'], name: 'ITEMS' }, signal())
  assert.deepEqual(description.indexes, [{ name: 'PK_ITEMS', kind: 'primary', columns: [{ name: 'ID', position: 1 }], method: 'NORMAL' }])
  const indexQueries = conn.calls.filter((call) => call.sql.includes('all_indexes')).map((call) => call.sql)
  assert.equal(indexQueries.length, 2, 'the query is retried once without the DESCEND column')
  assert.doesNotMatch(indexQueries[1]!, /descend/i)
  await session.close()
})

test('catalog: namespaces are one-level paths; objects list sequences / triggers / synonyms / types with details, materialized views once; kinds filter applies', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.includes('all_users')) return { rows: [{ NAME: 'APP' }, { NAME: 'OTHER' }] }
    if (sql.includes('num_rows')) {
      return { rows: [
        { NAME: 'ITEMS', OBJECT_TYPE: 'TABLE', NUM_ROWS: '120', COMMENTS: 'items' },
        { NAME: 'ITEMS_V', OBJECT_TYPE: 'VIEW', COMMENTS: null },
        { NAME: 'ITEMS_MV', OBJECT_TYPE: 'TABLE' },
        { NAME: 'ITEMS_MV', OBJECT_TYPE: 'MATERIALIZED VIEW' },
        { NAME: 'S5_SEQ', OBJECT_TYPE: 'SEQUENCE' },
        { NAME: 'S5_TRG', OBJECT_TYPE: 'TRIGGER' },
        { NAME: 'S5_SYN', OBJECT_TYPE: 'SYNONYM' },
        { NAME: 'S5_TYPE', OBJECT_TYPE: 'TYPE' },
      ] }
    }
    if (sql.includes('all_sequences')) return { rows: [{ SEQUENCE_NAME: 'S5_SEQ', MIN_VALUE: '1', MAX_VALUE: '999', INCREMENT_BY: '2', CYCLE_FLAG: 'N', ORDER_FLAG: 'Y', CACHE_SIZE: '5', LAST_NUMBER: '11' }] }
    if (sql.includes('all_triggers')) return { rows: [{ TRIGGER_NAME: 'S5_TRG', TRIGGER_TYPE: 'BEFORE EACH ROW', TRIGGERING_EVENT: 'INSERT OR UPDATE', TABLE_NAME: 'ITEMS', STATUS: 'ENABLED' }] }
    if (sql.includes('all_synonyms')) return { rows: [{ SYNONYM_NAME: 'S5_SYN' }] }
    if (sql.includes("object_type = 'TYPE BODY'")) return { rows: [{ OBJECT_NAME: 'S5_TYPE' }] }
    if (sql.includes('object_type FROM sys.all_objects')) return { rows: [{ OBJECT_TYPE: 'TABLE' }] }
    if (sql.includes('o.object_type AS object_type')) return { rows: [{ NAME: 'DO_IT', OBJECT_TYPE: 'PROCEDURE', BODY_COUNT: 0 }, { NAME: 'FN', OBJECT_TYPE: 'FUNCTION', BODY_COUNT: 0 }, { NAME: 'PKG', OBJECT_TYPE: 'PACKAGE', BODY_COUNT: 1 }, { NAME: 'PKG', OBJECT_TYPE: 'PACKAGE BODY', BODY_COUNT: 1 }] }
    if (sql.includes('all_arguments')) return { rows: [
      { OBJECT_NAME: 'DO_IT', OVERLOAD: null, POSITION: 1, DATA_TYPE: 'NUMBER' },
      { OBJECT_NAME: 'FN', OVERLOAD: 1, POSITION: 1, DATA_TYPE: 'NUMBER' }, { OBJECT_NAME: 'FN', OVERLOAD: 1, POSITION: 2, DATA_TYPE: 'VARCHAR2' },
      { OBJECT_NAME: 'FN', OVERLOAD: 2, POSITION: 1, DATA_TYPE: 'DATE' },
    ] }
    if (sql.includes('all_source')) return { rows: [{ TEXT: 'CREATE OR REPLACE PROCEDURE do_it IS BEGIN NULL; END;' }] }
    if (sql.includes('END AS kind')) return { rows: [{ SCHEMA_NAME: 'APP', NAME: 'ITEMS', KIND: 'table' }, { SCHEMA_NAME: 'APP', NAME: 'FN', KIND: 'function' }, { SCHEMA_NAME: 'APP', NAME: 'S5_SYN', KIND: 'synonym' }] }
    return { rows: [] }
  }
  const session = new OracleSession(conn, baseEnv)
  assert.deepEqual(await session.catalog.namespaces(signal()), [{ path: ['APP'] }, { path: ['OTHER'] }, { path: ['SCOTT'], isDefault: true }])
  const all = await session.catalog.objects(['APP'], {}, signal())
  assert.deepEqual(all.map((object) => [object.name, object.kind, object.rowsEstimate, object.comment]), [
    ['ITEMS', 'table', 120, 'items'], ['ITEMS_V', 'view', undefined, undefined], ['ITEMS_MV', 'materialized-view', undefined, undefined],
    ['S5_SEQ', 'sequence', undefined, undefined], ['S5_TRG', 'trigger', undefined, undefined], ['S5_SYN', 'synonym', undefined, undefined], ['S5_TYPE', 'type', undefined, undefined],
  ], 'the materialized view is listed once, never again as the TABLE ALL_OBJECTS also carries for it')
  const byName = new Map(all.map((object) => [object.name, object.details]))
  assert.deepEqual(byName.get('S5_SEQ'), { minValue: '1', maxValue: '999', incrementBy: '2', cycle: false, order: true, cacheSize: 5, lastNumber: '11' })
  assert.deepEqual(byName.get('S5_TRG'), { table: 'ITEMS', timing: 'BEFORE', event: 'INSERT, UPDATE', status: 'ENABLED' })
  assert.deepEqual(byName.get('S5_TYPE'), { hasBody: true })
  const objectsSql = conn.calls.find((call) => call.sql.includes('num_rows'))?.sql ?? ''
  assert.doesNotMatch(objectsSql, /all_mviews/i, 'materialized views are deduplicated from ALL_OBJECTS without requiring ALL_MVIEWS')
  assert.deepEqual((await session.catalog.objects(['APP'], { kinds: ['table'] }, signal())).map((object) => object.name), ['ITEMS'], 'the TABLE row of a materialized view is hidden even when only tables are requested')
  assert.deepEqual((await session.catalog.objects(['APP'], { kinds: ['view'] }, signal())).map((object) => object.name), ['ITEMS_V'])
  assert.deepEqual((await session.catalog.objects(['APP'], { kinds: ['sequence', 'trigger'] }, signal())).map((object) => object.name), ['S5_SEQ', 'S5_TRG'])
  assert.deepEqual(await session.catalog.objects(['APP'], { kinds: ['package'] }, signal()), [], 'packages are routines, listed by routines()')
  const routines = await session.catalog.routines!(['APP'], {}, signal())
  assert.deepEqual(routines.map((routine) => [routine.name, routine.kind, routine.signature, routine.hasBody]), [
    ['DO_IT', 'procedure', '(number)', undefined],
    ['FN', 'function', '(number, varchar2)', undefined], ['FN', 'function', '(date)', undefined],
    ['PKG', 'package', undefined, true], ['PKG', 'package-body', undefined, undefined],
  ], 'overloads are one entry each with their argument types; the package knows whether its body exists')
  assert.deepEqual((await session.catalog.routines!(['APP'], { kinds: ['package-body'] }, signal())).map((routine) => routine.name), ['PKG'])
  assert.deepEqual((await session.catalog.routines!(['APP'], { kinds: ['function'] }, signal())).map((routine) => routine.signature), ['(number, varchar2)', '(date)'])
  const search = await session.catalog.search!('it', ['APP'], 25, {}, signal())
  assert.deepEqual(search.map((object) => [object.schema, object.name, object.kind]), [['APP', 'ITEMS', 'table'], ['APP', 'FN', 'function'], ['APP', 'S5_SYN', 'synonym']])
  assert.deepEqual((await session.catalog.search!('it', ['APP'], 25, { kinds: ['table'] }, signal())).map((object) => object.name), ['ITEMS'])
  assert.equal((conn.calls.find((call) => call.sql.includes('END AS kind'))?.binds as readonly unknown[])[2], 25, 'search binds its limit')
  await session.close()
})

test('catalog: OceanBase Oracle without ALL_MVIEWS lists objects from ALL_OBJECTS (ORA-00942 regression)', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    // OceanBase Oracle exposes ALL_MVIEWS only from V4.3.0; older tenants answer ORA-00942.
    if (/all_mviews/i.test(sql)) throw oraError(942, "ORA-00942: table or view 'GAPS.ALL_MVIEWS' does not exist")
    if (sql.includes('num_rows')) {
      return { rows: [
        { NAME: 'ORDERS', OBJECT_TYPE: 'TABLE', NUM_ROWS: '5' },
        { NAME: 'ORDERS_MV', OBJECT_TYPE: 'TABLE' },
        { NAME: 'ORDERS_MV', OBJECT_TYPE: 'MATERIALIZED VIEW' },
      ] }
    }
    return { rows: [] }
  }
  const session = new OracleSession(conn, { ...baseEnv, profile: ORACLE_PROFILES['oceanbase-oracle'], defaultSchema: 'GAPS' })
  const objects = await session.catalog.objects(['GAPS'], {}, signal())
  assert.deepEqual(objects.map((object) => [object.name, object.kind]), [['ORDERS', 'table'], ['ORDERS_MV', 'materialized-view']])
  assert.equal(conn.calls.some((call) => /all_mviews/i.test(call.sql)), false)
  await session.close()
})

test('catalog: synonyms carry the end of their chain in details.target; an unresolvable synonym has no target', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql, binds) => {
    const name = String((binds as readonly unknown[])[1] ?? '')
    if (sql.includes('num_rows')) return { rows: [{ NAME: 'S5_SYN', OBJECT_TYPE: 'SYNONYM' }, { NAME: 'S5_DEAD', OBJECT_TYPE: 'SYNONYM' }, { NAME: 'S5_REMOTE', OBJECT_TYPE: 'SYNONYM' }] }
    if (sql.includes('SELECT synonym_name FROM sys.all_synonyms')) return { rows: [{ SYNONYM_NAME: 'S5_SYN' }, { SYNONYM_NAME: 'S5_DEAD' }, { SYNONYM_NAME: 'S5_REMOTE' }] }
    if (sql.includes('all_synonyms')) return { rows: name === 'S5_DEAD' ? [] : [{ TABLE_OWNER: 'OTHER', TABLE_NAME: name === 'S5_SYN' ? 'BASE_T' : 'R_T', DB_LINK: name === 'S5_REMOTE' ? 'PROD' : null }] }
    if (sql.includes('object_type FROM sys.all_objects')) return { rows: [{ OBJECT_TYPE: 'TABLE' }] }
    return { rows: [] }
  }
  const session = new OracleSession(conn, baseEnv)
  const objects = await session.catalog.objects(['APP'], { kinds: ['synonym'] }, signal())
  assert.deepEqual(objects.map((object) => [object.name, object.details]), [
    ['S5_SYN', { target: { schema: 'OTHER', name: 'BASE_T' } }],
    ['S5_DEAD', undefined],
    ['S5_REMOTE', { target: { schema: 'OTHER', name: 'R_T', dbLink: 'PROD' } }],
  ])
  await session.close()
})

test('catalog: routineSource serves package bodies and picks an overload by signature', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql, binds) => {
    const [owner, name, type] = binds as readonly unknown[]
    if (sql === 'SELECT object_type FROM sys.all_objects WHERE owner = :1 AND object_name = :2') return { rows: name === 'PKG' ? [{ OBJECT_TYPE: 'PACKAGE' }, { OBJECT_TYPE: 'PACKAGE BODY' }] : name === 'FN' ? [{ OBJECT_TYPE: 'FUNCTION' }] : name === 'TP' ? [{ OBJECT_TYPE: 'TYPE' }, { OBJECT_TYPE: 'TYPE BODY' }] : [] }
    if (sql.includes('all_arguments')) return { rows: [{ OBJECT_NAME: 'FN', OVERLOAD: 1, POSITION: 1, DATA_TYPE: 'NUMBER' }, { OBJECT_NAME: 'FN', OVERLOAD: 2, POSITION: 1, DATA_TYPE: 'VARCHAR2' }] }
    if (sql.includes('all_source')) return { rows: [{ TEXT: `-- ${String(type)}` }] }
    void owner
    return { rows: [] }
  }
  const session = new OracleSession(conn, baseEnv)
  const spec = await session.catalog.routineSource!({ namespace: ['APP'], name: 'PKG' }, signal())
  assert.deepEqual(spec.ref, { namespace: ['APP'], name: 'PKG', kind: 'package' })
  assert.equal(spec.source, '-- PACKAGE', 'an unqualified package name shows the specification')
  const body = await session.catalog.routineSource!({ namespace: ['APP'], name: 'PKG', kind: 'package-body' }, signal())
  assert.deepEqual(body.ref, { namespace: ['APP'], name: 'PKG', kind: 'package-body' })
  assert.equal(body.source, '-- PACKAGE BODY')
  const overload = await session.catalog.routineSource!({ namespace: ['APP'], name: 'fn(varchar2)' }, signal())
  assert.deepEqual(overload.ref, { namespace: ['APP'], name: 'FN', kind: 'function' })
  await assert.rejects(session.catalog.routineSource!({ namespace: ['APP'], name: 'FN(DATE)' }, signal()),
    (error: unknown) => isDriverError(error) && error.kind === 'not-found' && /No overload of "APP\.FN" takes \(DATE\); candidates: FN\(number\), FN\(varchar2\)/.test(error.message))
  await assert.rejects(session.catalog.routineSource!({ namespace: ['APP'], name: 'GHOST' }, signal()), (error: unknown) => isDriverError(error) && error.kind === 'not-found')
  const type = await session.catalog.routineSource!({ namespace: ['APP'], name: 'tp', kind: 'type' }, signal())
  assert.deepEqual(type.ref.kind, 'type')
  assert.equal(type.source, '-- TYPE')
  await session.close()
  assert.deepEqual(parseRoutineName('add(number, varchar2)'), { name: 'ADD', signature: 'number, varchar2' })
  assert.deepEqual(parseRoutineName('"Weird Name"'), { name: 'Weird Name' }, 'a quoted name keeps its case')
  assert.deepEqual(parseRoutineName('pkg.p'), { name: 'PKG.P' })
})

test('catalog: fold helpers for checks, foreign keys, triggers and partitions', () => {
  assert.deepEqual(foldChecks([
    { CONSTRAINT_NAME: 'SYS_C1', SEARCH_CONDITION_VC: '"A" IS NOT NULL' },
    { CONSTRAINT_NAME: 'C1', SEARCH_CONDITION_VC: 'a > 0' },
    { CONSTRAINT_NAME: 'C2', SEARCH_CONDITION: 'b < 1' },
    { CONSTRAINT_NAME: 'C3', SEARCH_CONDITION_VC: null, SEARCH_CONDITION: null },
  ]), [{ name: 'C1', expression: 'a > 0' }, { name: 'C2', expression: 'b < 1' }])
  assert.deepEqual(foldForeignKeys([
    { CONSTRAINT_NAME: 'FK1', COLUMN_NAME: 'A', POSITION: 1, DELETE_RULE: 'NO ACTION', REF_OWNER: 'O', REF_TABLE: 'T', REF_COLUMN: 'ID' },
    { CONSTRAINT_NAME: 'FK1', COLUMN_NAME: 'B', POSITION: 2, DELETE_RULE: 'NO ACTION', REF_OWNER: 'O', REF_TABLE: 'T', REF_COLUMN: 'ID2' },
    { CONSTRAINT_NAME: 'FK2', COLUMN_NAME: 'C', POSITION: 1, DELETE_RULE: 'SET NULL', REF_OWNER: 'O', REF_TABLE: 'U', REF_COLUMN: 'ID' },
  ]), [
    { name: 'FK1', columns: ['A', 'B'], references: { namespace: ['O'], table: 'T', columns: ['ID', 'ID2'] } },
    { name: 'FK2', columns: ['C'], references: { namespace: ['O'], table: 'U', columns: ['ID'] }, onDelete: 'SET NULL' },
  ])
  assert.deepEqual(foldTriggers([{ TRIGGER_NAME: 'T1', TRIGGER_TYPE: 'INSTEAD OF EACH ROW', TRIGGERING_EVENT: 'DELETE' }]), [{ name: 'T1', timing: 'INSTEAD OF', event: 'DELETE' }])
  assert.deepEqual(foldPartition({ PARTITIONING_TYPE: 'RANGE', SUBPARTITIONING_TYPE: 'NONE' }, [{ COLUMN_NAME: 'CREATED', COLUMN_POSITION: 1 }]), { strategy: 'RANGE', key: 'CREATED' })
  assert.equal(foldPartition(undefined, []), undefined)
  assert.deepEqual(foldSignatures([
    { OBJECT_NAME: 'F', OVERLOAD: 1, POSITION: 0, DATA_TYPE: 'NUMBER' }, { OBJECT_NAME: 'F', OVERLOAD: 1, POSITION: 2, DATA_TYPE: 'VARCHAR2' }, { OBJECT_NAME: 'F', OVERLOAD: 1, POSITION: 1, DATA_TYPE: 'NUMBER' },
    { OBJECT_NAME: 'F', OVERLOAD: 2, POSITION: 1, DATA_TYPE: 'DATE' },
  ]), new Map([['F', ['(number, varchar2)', '(date)']]]))
  assert.equal(kindOfObjectType('PACKAGE BODY'), 'package-body')
  assert.equal(kindOfObjectType('SYNONYM'), 'synonym')
  assert.equal(kindOfObjectType('DATABASE LINK'), 'other')
})

test('sessions: wait events, blockers, terminate through ALTER SYSTEM KILL SESSION and the cancel mode refused as unsupported', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql.includes('v$session s')) {
      return { rows: [
        { SID: 7, SERIAL: 99, USERNAME: 'SCOTT', MACHINE: 'ws', STATUS: 'ACTIVE', LAST_CALL_ET: 3, EVENT: 'enq: TX - row lock contention', WAIT_CLASS: 'Application', BLOCKING_SESSION: 12, FINAL_BLOCKING_SESSION: null },
        { SID: 8, SERIAL: 1, USERNAME: 'SCOTT', STATUS: 'INACTIVE', LAST_CALL_ET: 90, EVENT: 'SQL*Net message from client', WAIT_CLASS: 'Idle', BLOCKING_SESSION: null, FINAL_BLOCKING_SESSION: null },
        { SID: 9, SERIAL: 2, USERNAME: 'SCOTT', STATUS: 'ACTIVE', LAST_CALL_ET: 5, EVENT: null, WAIT_CLASS: 'User I/O', BLOCKING_SESSION: 7, FINAL_BLOCKING_SESSION: 12 },
      ] }
    }
    return { rowsAffected: 0 }
  }
  const session = new OracleSession(conn, baseEnv)
  const sessions = await session.sessions.list(signal())
  assert.equal(sessions.length, 3)
  assert.equal(sessions[0]?.id, 7)
  assert.equal(sessions[0]?.elapsedSeconds, 3)
  assert.equal(sessions[0]?.waitEvent, 'Application:enq: TX - row lock contention')
  assert.deepEqual(sessions[0]?.blockedBy, ['12'])
  assert.equal(sessions[1]?.waitEvent, 'Idle:SQL*Net message from client')
  assert.equal(sessions[1]?.blockedBy, undefined)
  assert.equal(sessions[2]?.waitEvent, 'User I/O')
  assert.deepEqual(sessions[2]?.blockedBy, ['7', '12'])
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

test('sessions: a V$SESSION without EVENT / BLOCKING_SESSION columns is read through the basic query', async () => {
  const conn = new FakeConnection()
  const seen: string[] = []
  conn.handler = (sql) => {
    if (sql.includes('s.event AS event')) throw oraError(904, 'ORA-00904: "EVENT": invalid identifier')
    if (sql.includes('v$session s')) return { rows: [{ SID: 7, SERIAL: 99, STATUS: 'ACTIVE', LAST_CALL_ET: 3 }] }
    return { rows: [] }
  }
  const ctx: OracleQueryContext = {
    profile: ORACLE_PROFILES['oceanbase-oracle'], defaultSchema: 'DC', selfSid: 1,
    query: async (sql, binds) => { seen.push(sql); return (await conn.handler(sql, binds ?? [], undefined)).rows as Record<string, unknown>[] },
  }
  const sessions = createSessionsFacet(ctx)
  const listed = await sessions.list(signal())
  assert.deepEqual(listed.map((row) => [row.id, row.waitEvent, row.blockedBy]), [[7, null, undefined]])
  assert.equal(seen.filter((sql) => sql.includes('v$session s')).length, 2, 'full first, then basic')
  assert.ok(seen.filter((sql) => sql.includes('v$session s')).every((sql) => sql.includes('FROM sys.v$session s')),
    'OceanBase Oracle qualifies V$SESSION under SYS instead of resolving it against the business schema')
  await sessions.list(signal())
  assert.equal(seen.filter((sql) => sql.includes('v$session s')).length, 3, 'the basic query is remembered')
})

test('session: setNamespace switches CURRENT_SCHEMA on the live session with an upper-case retry and moves the catalog default', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql === 'ALTER SESSION SET CURRENT_SCHEMA = "dc_s5"') throw oraError(1435, 'ORA-01435: user does not exist')
    return { rowsAffected: 0 }
  }
  const session = new OracleSession(conn, baseEnv)
  await session.setNamespace!(['dc_s5'], signal())
  assert.deepEqual(conn.calls.map((call) => call.sql), ['ALTER SESSION SET CURRENT_SCHEMA = "dc_s5"', 'ALTER SESSION SET CURRENT_SCHEMA = "DC_S5"'])
  assert.deepEqual(await session.catalog.namespaces(signal()), [{ path: ['DC_S5'], isDefault: true }], 'the catalog asks with the spelling the server accepted')
  assert.equal(currentSchemaStatement('APP'), 'ALTER SESSION SET CURRENT_SCHEMA = "APP"')
  assert.equal(upperCasedSchema('dc_s5'), 'DC_S5')
  assert.equal(upperCasedSchema('DC_S5'), undefined)
  assert.equal(upperCasedSchema('Mixed'), 'MIXED')
  // Other failures propagate; a bad namespace is a protocol fault; the same schema is a no-op.
  conn.handler = () => { throw oraError(1031, 'ORA-01031: insufficient privileges') }
  await assert.rejects(session.setNamespace!(['OTHER'], signal()), (error: unknown) => classifyOracleError(error).kind === 'permission')
  await assert.rejects(session.setNamespace!(['A', 'B'], signal()), (error: unknown) => isDriverError(error) && error.driverCode === 'DC-NAMESPACE-LEVELS')
  await assert.rejects(session.setNamespace!([''], signal()), (error: unknown) => isDriverError(error) && error.driverCode === 'DC-NAMESPACE-MISSING')
  conn.handler = () => ({ rowsAffected: 0 })
  await session.setNamespace!(['dc_s5'], signal())
  assert.equal(conn.calls.filter((call) => call.sql.startsWith('ALTER SESSION')).length, 3, 'the same schema in another case is a no-op')
  // ping and reset
  conn.handler = () => ({ rows: [{ OK: 1 }] })
  await session.ping!(signal())
  assert.equal(conn.calls.at(-1)?.sql, 'SELECT 1 AS ok FROM dual')
  await session.reset!(signal())
  assert.equal(conn.rolls, 0, 'nothing open: reset only closes cursors')
  await session.close()
})

test('oracle runtime connect: the target schema becomes CURRENT_SCHEMA of the session; session statements are cancellable', async () => {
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
  assert.ok(conns[0]!.calls[0]?.sql.startsWith('ALTER SESSION SET NLS_'), 'the NLS statements run before the schema')
  // node-oracledb's callTimeout bounds every round trip on the connection itself (the handshake included): timeouts.statementMs in milliseconds.
  assert.equal(conns[0]!.callTimeout, 1000)
  assert.equal((await narrowed.probe(new AbortController().signal)).facts.statementTimeout, 'server')
  await narrowed.close()
  const plain = await runtime.connect(request([]))
  assert.equal(conns[1]!.calls.some((call) => call.sql.includes('CURRENT_SCHEMA') && call.sql.startsWith('ALTER')), false, 'no namespace: the login default schema applies')
  await plain.close()

  // A schema typed in lower case is retried as the dictionary spells it.
  const lower = createOracleRuntime('oracle', {
    getConnection: async () => {
      const conn = new FakeConnection()
      conn.handler = (sql) => { if (sql === 'ALTER SESSION SET CURRENT_SCHEMA = "dc_s5"') throw oraError(1435, 'ORA-01435: user does not exist'); return {} }
      conns.push(conn)
      return conn
    },
  })
  const retried = await lower.connect(request(['dc_s5']))
  assert.deepEqual(conns[2]!.calls.filter((call) => call.sql.startsWith('ALTER SESSION SET CURRENT_SCHEMA')).map((call) => call.sql), ['ALTER SESSION SET CURRENT_SCHEMA = "dc_s5"', 'ALTER SESSION SET CURRENT_SCHEMA = "DC_S5"'])
  assert.deepEqual(await retried.facets.catalog!.namespaces(new AbortController().signal), [{ path: ['DC_S5'], isDefault: true }], 'the catalog uses the spelling the server accepted')
  await retried.close()
  // A missing schema stays the server's answer (as a classified DriverError).
  const missing = createOracleRuntime('oracle', {
    getConnection: async () => { const conn = new FakeConnection(); conn.handler = (sql) => { if (sql.startsWith('ALTER SESSION SET CURRENT_SCHEMA')) throw oraError(1435, 'ORA-01435: user does not exist'); return {} }; conns.push(conn); return conn },
  })
  await assert.rejects(missing.connect(request(['DC_NOPE'])), (error: unknown) => isDriverError(error) && error.kind === 'not-found' && error.driverCode === 'ORA-01435')
  assert.equal(conns[3]!.closes, 1, 'a failed handshake closes the connection')
  // An abort during the handshake stops waiting and closes the connection that arrives.
  const slow = createOracleRuntime('oracle', {
    getConnection: async () => { const conn = new FakeConnection(); conn.handler = () => new Promise<OraResult>(() => undefined); conns.push(conn); return conn },
  })
  const controller = new AbortController()
  const pending = slow.connect({ ...request([]), signal: controller.signal })
  await new Promise((resolve) => setTimeout(resolve, 20))
  controller.abort()
  await assert.rejects(pending, (error: unknown) => isDriverError(error) && error.kind === 'cancelled' && error.driverCode === 'DC-CONNECT-CANCELLED')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(conns[4]!.closes, 1)

  // 0 leaves the Host's timer as the only bound; a connection without the attribute connects all the same.
  const unbounded = await runtime.connect({ ...request([]), timeouts: { connectMs: 1000, statementMs: 0 } })
  assert.equal(conns[5]!.callTimeout, undefined)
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

test('applyCurrentSchema reports the first failure when the retry is not applicable', async () => {
  const conn = new FakeConnection()
  conn.handler = () => { throw oraError(1031, 'ORA-01031: insufficient privileges') }
  await assert.rejects(applyCurrentSchema(conn, 'APP', 1000, signal()), (error: unknown) => isDriverError(error) && error.kind === 'permission')
})

test('product differences live in one profile table; no product boolean is left to branch on', () => {
  for (const profile of Object.values(ORACLE_PROFILES)) {
    assert.equal('oceanbase' in profile, false)
    assert.ok(profile.versionProbes.length > 0)
    assert.ok(profile.nlsSetup.length > 0)
    assert.equal(typeof profile.beginFallback, 'boolean')
    assert.equal(typeof profile.ddlFallback, 'boolean')
    assert.ok(['server', 'static'].includes(profile.maintainedSchemas))
    assert.ok(['explain-plan', 'explain'].includes(profile.estimatedPlan))
    assert.ok(['public-synonym', 'sys'].includes(profile.performanceViews))
    assert.ok(['oracle-cursor', 'oceanbase-last-plan'].includes(profile.actualPlan))
  }
  assert.equal(profileOf('oracle')?.maintainedSchemas, 'server')
  assert.equal(profileOf('oracle')?.estimatedPlan, 'explain-plan')
  assert.equal(profileOf('oracle')?.performanceViews, 'public-synonym')
  assert.equal(profileOf('oracle')?.actualPlan, 'oracle-cursor')
  assert.equal(profileOf('oceanbase-oracle')?.maintainedSchemas, 'static')
  assert.equal(profileOf('oceanbase-oracle')?.estimatedPlan, 'explain')
  assert.equal(profileOf('oceanbase-oracle')?.performanceViews, 'sys')
  assert.equal(profileOf('oceanbase-oracle')?.actualPlan, 'oceanbase-last-plan')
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

const OB_PLAN_TEXT = [
  '=============================================================',
  '|ID|OPERATOR                 |NAME    |EST.ROWS|EST.TIME(us)|',
  ' -------------------------------------------------------------',
  '|0 |PX COORDINATOR           |        |1       |16          |',
  '|1 |└─EXCHANGE OUT DISTR     |:EX10000|1       |16          |',
  '|2 |  └─PX PARTITION ITERATOR|        |1       |16          |',
  '|3 |    └─TABLE FULL SCAN    |T       |1       |16          |',
  '=============================================================',
  'Outputs & filters:',
  '-------------------------------------',
  '  0 - output([T.ID]), filter(nil), rowset=16',
].join('\n')

/** What OceanBase Oracle's `TABLE(sys.DBMS_XPLAN.DISPLAY_CURSOR())` answers for the last statement. */
const OB_ACTUAL_PLAN_LINES = [
  '=================================================================================================',
  '|ID|OPERATOR       |NAME|EST.ROWS|EST.TIME(us)|REAL.ROWS|REAL.TIME(us)|IO TIME(us)|CPU TIME(us)|',
  '-------------------------------------------------------------------------------------------------',
  '|0 |TABLE FULL SCAN|T1  |1       |4           |3        |0            |0          |48          |',
  '=================================================================================================',
  'Outputs & filters:',
  '-------------------------------------',
  '  0 - output([T1.C1]), filter(nil), rowset=16',
]
const OB_ACTUAL_PLAN_TEXT = OB_ACTUAL_PLAN_LINES.join('\n')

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

const DISPLAY_ACTUAL = "SELECT t.plan_table_output AS p FROM TABLE(sys.DBMS_XPLAN.DISPLAY_CURSOR(:1, :2, 'ALLSTATS LAST +COST')) t"
const PREV_CURSOR_SQL = "SELECT prev_sql_id AS sql_id, prev_child_number AS child_number FROM v$session WHERE audsid = SYS_CONTEXT('USERENV', 'SESSIONID')"
const CURSOR_OWNERS_SQL = 'SELECT DISTINCT object_owner, object_name FROM v$sql_plan WHERE sql_id = :1 AND child_number = :2 AND object_name IS NOT NULL'
const PLAN_OWNERS_SQL = 'SELECT DISTINCT object_owner, object_name FROM plan_table WHERE statement_id = :1 AND object_name IS NOT NULL'
const PROBE_STATEMENT = `SELECT /*+ GATHER_PLAN_STATISTICS */ * FROM (SELECT 1 AS ok FROM dual\n) FETCH FIRST ${ACTUAL_PLAN_ROW_CAP} ROWS ONLY`
const OB_DISPLAY_ACTUAL_SQL = 'SELECT * FROM TABLE(sys.DBMS_XPLAN.DISPLAY_CURSOR())'
const OB_PROBE_STATEMENT = `SELECT * FROM (SELECT 1 AS ok FROM dual\n) FETCH FIRST ${ACTUAL_PLAN_ROW_CAP} ROWS ONLY`
const CURSOR = { SQL_ID: 'abcdefgh1', CHILD_NUMBER: 0 }

interface OracleContractWorld {
  nextSid: number
  readonly serials: Map<number, number>
  readonly running: Map<number, (error: unknown) => void>
  readonly sessionIds: WeakMap<object, number>
}

/** A FakeConnection answering everything the contract suite asks for one product. */
function contractConnection(version: string, world?: OracleContractWorld, sid = 42): FakeConnection {
  const conn = new FakeConnection()
  const serial = sid * 10 + 9
  world?.serials.set(sid, serial)
  conn.handler = (sql, binds, options) => {
    if (sql === 'SELECT slow FROM dual') {
      return new Promise<OraResult>((_, reject) => {
        const fail = (error: unknown): void => { world?.running.delete(sid); reject(error) }
        conn.onBreak = () => fail(oraError(1013, 'ORA-01013: user requested cancel of current operation'))
        world?.running.set(sid, fail)
      })
    }
    if (world !== undefined && sql.startsWith('ALTER SYSTEM KILL SESSION')) {
      const target = /^ALTER SYSTEM KILL SESSION '(\d+),(\d+)' IMMEDIATE$/.exec(sql)
      const fail = target === null ? undefined : world.running.get(Number(target[1]))
      if (target !== null) world.running.delete(Number(target[1]))
      fail?.(oraError(3113, 'ORA-03113: end-of-file on communication channel'))
      return {}
    }
    if (world !== undefined && sql.includes('v$session s') && !sql.includes('prev_sql_id')) {
      return { rows: [...world.serials].map(([id, serialNumber]) => ({
        SID: id, SERIAL: serialNumber, USERNAME: 'SCOTT', MACHINE: 'ws', PROGRAM: 'contract', SCHEMANAME: 'APP',
        STATUS: world.running.has(id) ? 'ACTIVE' : 'INACTIVE', LAST_CALL_ET: 1, SQL_ID: null,
        EVENT: null, WAIT_CLASS: null, BLOCKING_SESSION: null, FINAL_BLOCKING_SESSION: null,
        IS_SELF: id === sid ? 'Y' : 'N',
      })) }
    }
    if (sql.includes('product_component_version') || sql.includes('ob_version')) return { rows: [{ V: version }] }
    if (sql === 'SELECT object_type FROM sys.all_objects WHERE owner = :1 AND object_name = :2') return { rows: [{ OBJECT_TYPE: 'PROCEDURE' }, { OBJECT_TYPE: 'PACKAGE' }, { OBJECT_TYPE: 'PACKAGE BODY' }] }
    if (sql.includes('object_type FROM sys.all_objects')) return { rows: [{ OBJECT_TYPE: 'TABLE' }] }
    if (sql.includes('dbms_metadata.get_ddl')) return { rows: [{ DDL: 'CREATE TABLE "APP"."ITEMS" ("ID" NUMBER(10) NOT NULL ENABLE)' }] }
    if (sql.startsWith('SET TRANSACTION')) { conn.transactionInProgress = true; return {} }
    // ROLLBACK TO SAVEPOINT keeps the transaction open; only a transaction-wide COMMIT/ROLLBACK ends it.
    if (sql.startsWith('ROLLBACK TO SAVEPOINT')) { conn.transactionInProgress = true; return {} }
    if (sql.startsWith('COMMIT') || sql === 'ROLLBACK' || sql === 'ROLLBACK WORK') { conn.transactionInProgress = false; return {} }
    if (sql.includes('all_tab_cols c')) {
      return { rows: [
        { COLUMN_NAME: 'ID', COLUMN_ID: 1, DATA_TYPE: 'NUMBER', DATA_PRECISION: 10, DATA_SCALE: 0, NULLABLE: 'N', VIRTUAL_COLUMN: 'NO', IDENTITY_COLUMN: 'NO', HIDDEN_COLUMN: 'NO' },
        { COLUMN_NAME: 'NAME', COLUMN_ID: 2, DATA_TYPE: 'VARCHAR2', CHAR_LENGTH: 100, NULLABLE: 'Y', VIRTUAL_COLUMN: 'NO', IDENTITY_COLUMN: 'NO', HIDDEN_COLUMN: 'NO' },
      ] }
    }
    if (sql.includes("constraint_type = 'P'")) return { rows: [{ CONSTRAINT_NAME: 'PK_ITEMS', COLUMN_NAME: 'ID', POSITION: 1 }] }
    if (sql.includes('prev_sql_id')) return { rows: [{ SQL_ID: CURSOR.SQL_ID, CHILD_NUMBER: CURSOR.CHILD_NUMBER }] }
    if (sql === OB_DISPLAY_ACTUAL_SQL) return { rows: OB_ACTUAL_PLAN_LINES.map((line) => ({ COLUMN_VALUE: line })) }
    if (sql.includes('DISPLAY_CURSOR')) return { rows: [{ P: ACTUAL_PLAN_TEXT }] }
    if (/^\s*EXPLAIN\s+(?!PLAN\b)/i.test(sql)) return { rows: [{ 'Query Plan': OB_PLAN_TEXT }] }
    if (sql.includes('DBMS_XPLAN')) return { rows: [{ P: PLAN_TEXT }] }
    if (sql.includes('all_source')) return { rows: [{ TEXT: `-- ${String((binds as readonly unknown[])[2])}` }] }
    if (sql.includes('FROM sys.all_errors')) return { rows: [{ NAME: 'WARN_UNIT', TYPE: 'PROCEDURE', SEQUENCE: 1, LINE: 1, POSITION: 1, TEXT: 'PLW-05018: contract warning', ATTRIBUTE: 'WARNING' }] }
    if (sql === 'SELECT id FROM contract_long ORDER BY id') {
      const metaData = [{ name: 'ID', dbTypeName: 'NUMBER', nullable: false }]
      const allRows = [['1'], ['2'], ['3'], ['4'], ['5']]
      return options?.resultSet === true ? { metaData, resultSet: new FakeResultSet(allRows) } : { metaData, rows: allRows }
    }
    if (sql === 'SELECT 1 / 0 FROM dual') throw oraError(1476, 'ORA-01476: divisor is equal to zero', 8)
    void binds
    return { rows: [] }
  }
  return conn
}

test('driver contract suite: both products honour their manifest, the shared Oracle plan path and the full sample tables', async () => {
  const sessions: OracleSession[] = []
  const world: OracleContractWorld = { nextSid: 42, serials: new Map(), running: new Map(), sessionIds: new WeakMap() }
  const waitForRunning = async (session: OracleSession): Promise<void> => {
    const sid = world.sessionIds.get(session)
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (sid !== undefined && world.running.has(sid)) return
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    throw new Error('the blocking Oracle contract statement never reached the fake connection')
  }
  const report = await runContractSuite(contribution, {
    strict: true,
    connect: async (product: ProductManifest) => {
      const profile = profileOf(product.id)
      assert.ok(profile)
      const sid = world.nextSid
      world.nextSid += 1
      const session = new OracleSession(contractConnection(product.id === 'oracle' ? '19.3.0.0.0' : '4.2.1.0', world, sid), { ...baseEnv, profile, selfSid: sid })
      world.sessionIds.set(session, sid)
      sessions.push(session)
      return session
    },
    samples: {
      execute: { sql: 'SELECT 1 FROM dual' },
      namespace: ['APP'],
      describe: { namespace: ['APP'], name: 'ITEMS' },
      ddl: { namespace: ['APP'], name: 'ITEMS' },
      routineSource: { namespace: ['APP'], name: 'DO_IT' },
      edit: { ...editBase, operation: { kind: 'insert', values: { ID: dec('7'), NAME: text('x') } } },
      failingStatement: 'SELECT 1 / 0 FROM dual',
      failingStatementAborts: false,
      warning: { sql: 'CREATE OR REPLACE PROCEDURE WARN_UNIT AS BEGIN NULL; END' },
      analyze: 'SELECT 1 FROM dual',
      longRead: 'SELECT id FROM contract_long ORDER BY id',
      cancel: { sql: 'SELECT slow FROM dual', waitUntilRunning: async (session) => waitForRunning(session as OracleSession) },
      kill: {
        sql: 'SELECT slow FROM dual', targetId: (_owner, peer) => world.sessionIds.get(peer)!,
        waitUntilRunning: async (_owner, peer) => waitForRunning(peer as OracleSession),
      },
    },
    errorSamples,
    lexicalSamples,
  })
  assert.deepEqual(report.map((entry) => entry.productId), ['oracle'])
  const oracle = report[0]!.features
  assert.equal(oracle.find((feature) => feature.id === 'planner.analyze')?.probeState, 'supported')
  assert.equal(oracle.find((feature) => feature.id === 'planner.estimated')?.probeState, 'supported')
  assert.equal(oracle.find((feature) => feature.id === 'planner.estimated')?.exercised, true)
  assert.equal(oracle.find((feature) => feature.id === 'planner.analyze')?.exercised, true)
  for (const product of report) {
    assert.equal(product.features.length, 13, product.productId)
    for (const feature of product.features) {
      assert.equal(feature.facet, 'present', `${product.productId}/${feature.id}`)
      assert.notEqual(feature.probeState, 'unknown', `${product.productId}/${feature.id}`)
    }
    for (const id of ['query.execute', 'query.cancel', 'result.continue', 'transaction.managed', 'catalog.browse', 'catalog.ddl', 'catalog.routines', 'catalog.search', 'planner.estimated', 'planner.analyze', 'session.list', 'session.kill', 'data.edit']) {
      assert.equal(product.features.find((feature) => feature.id === id)?.exercised, true, `${product.productId}/${id}`)
    }
  }
  for (const session of sessions) await session.close()
  // The sample tables are part of the contract: every entry pins a kind or a split.
  assert.ok(lexicalSamples.length >= 30, `lexical samples: ${lexicalSamples.length}`)
  assert.deepEqual(checkLexicalSamples(oracleManifest.products[0]!.authoring, lexicalSamples), [])
})

test('planner: Oracle uses PLAN_TABLE + DBMS_XPLAN while OceanBase Oracle reads direct EXPLAIN without either', async () => {
  for (const profile of Object.values(ORACLE_PROFILES)) {
    const conn = contractConnection(profile.id === 'oracle' ? '19.3.0.0.0' : '4.2.1.0')
    const session = new OracleSession(conn, { ...baseEnv, profile })
    try {
      const probe = await session.probe(signal())
      assert.equal(probe.features['planner.estimated']?.state, 'supported', profile.id)
      if (profile.estimatedPlan === 'explain') {
        assert.ok(conn.calls.some((call) => call.sql === 'EXPLAIN SELECT 1 FROM dual'), `${profile.id}: probe uses plain EXPLAIN`)
      }
      conn.calls.length = 0
      const plan = await session.planner!.explain('SELECT 1 FROM dual', { analyze: false, signal: signal() })
      assert.equal(plan.format, 'text')
      assert.match(plan.text, profile.estimatedPlan === 'explain' ? /TABLE FULL SCAN/ : /TABLE ACCESS FULL/)
      assert.ok(plan.tree?.tables.some((table) => table.name === 'T'), `${profile.id}: normalized tree`)
      if (profile.estimatedPlan === 'explain') {
        const direct = conn.calls.find((call) => call.sql === 'EXPLAIN SELECT 1 FROM dual')
        assert.ok(direct, `${profile.id}: plain EXPLAIN is executed`)
        assert.equal(conn.calls.some((call) => call.sql.startsWith('EXPLAIN PLAN') || /\bplan_table\b/i.test(call.sql) || call.sql.includes('DBMS_XPLAN')), false,
          `${profile.id}: estimated plans never depend on PLAN_TABLE or DBMS_XPLAN`)
        const noCost = await session.planner!.explain('SELECT 1 FROM dual', { analyze: false, costs: false, signal: signal() })
        assert.equal(noCost.format, 'text')
        assert.ok(conn.calls.some((call) => call.sql === 'EXPLAIN BASIC SELECT 1 FROM dual'), `${profile.id}: disabling costs uses EXPLAIN BASIC`)
      } else {
        const explainCall = conn.calls.find((call) => call.sql.startsWith('EXPLAIN PLAN SET STATEMENT_ID'))
        assert.ok(explainCall, `${profile.id}: EXPLAIN PLAN executed`)
        assert.match(explainCall.sql, /FOR SELECT 1 FROM dual$/)
        const statementId = /STATEMENT_ID = '([^']+)'/.exec(explainCall.sql)?.[1]
        assert.ok(statementId, `${profile.id}: statement id`)
        assert.ok(conn.calls.some((call) => call.sql.includes('sys.DBMS_XPLAN.DISPLAY') && call.sql.includes(`'${statementId}'`)), `${profile.id}: DBMS_XPLAN reads the same statement id`)
        assert.deepEqual(conn.calls.find((call) => call.sql.startsWith('DELETE FROM plan_table'))?.binds, [statementId], `${profile.id}: cleanup binds the statement id`)
        // The owner check reads the plan rows (object_owner / object_name) before the display.
        assert.ok(conn.calls.some((call) => call.sql === PLAN_OWNERS_SQL && JSON.stringify(call.binds) === JSON.stringify([statementId])), `${profile.id}: owners of the plan objects`)
        const noCost = await session.planner!.explain('SELECT 1 FROM dual', { analyze: false, costs: false, signal: signal() })
        assert.equal(noCost.format, 'text')
        assert.ok(conn.calls.some((call) => call.sql.includes('sys.DBMS_XPLAN.DISPLAY') && call.sql.includes("'BASIC +ROWS +PREDICATE'")), `${profile.id}: disabling costs removes +COST`)
      }
      await assert.rejects(() => session.planner!.explain('SELECT 1 FROM dual', { analyze: false, verbose: true, signal: signal() }),
        (error: unknown) => isDriverError(error) && error.kind === 'unsupported' && error.driverCode === 'DC-PLAN-OPTION-UNSUPPORTED',
        `${profile.id}: unsupported planner options are refused rather than silently ignored`)
    } finally {
      await session.close()
    }
  }
})

test('planner: a plan whose objects share a bare name across schemas is refused as DC-PLAN-AMBIGUOUS and still cleaned up', async () => {
  const conn = contractConnection('19.3.0.0.0')
  const inner = conn.handler
  conn.handler = (sql, binds, options) => sql === PLAN_OWNERS_SQL
    ? { rows: [{ OBJECT_OWNER: 'DC', OBJECT_NAME: 'T' }, { OBJECT_OWNER: 'HR', OBJECT_NAME: 'T' }, { OBJECT_OWNER: 'DC', OBJECT_NAME: 'U' }] }
    : inner(sql, binds, options)
  const session = new OracleSession(conn, baseEnv)
  try {
    await assert.rejects(session.planner!.explain('SELECT * FROM dc.t JOIN hr.t ON 1 = 1', { analyze: false, signal: signal() }),
      (error: unknown) => isDriverError(error) && error.driverCode === 'DC-PLAN-AMBIGUOUS' && error.kind === 'data' && /\(T\)/.test(error.message) && error.details?.hint !== undefined)
    assert.ok(conn.calls.some((call) => call.sql.startsWith('DELETE FROM plan_table')), 'the refused plan is cleaned up')
    // Same owner twice is fine; the actual-plan owner check is best effort (an unreadable V$SQL_PLAN does not fail the plan).
    assert.deepEqual(ambiguousPlanObjects([{ OBJECT_OWNER: 'DC', OBJECT_NAME: 'T' }, { OBJECT_OWNER: 'DC', OBJECT_NAME: 'T' }]), [])
    assert.deepEqual(ambiguousPlanObjects([{ OBJECT_OWNER: null, OBJECT_NAME: 'T' }]), [])
  } finally {
    await session.close()
  }
})

test('planner: a missing PLAN_TABLE disables Oracle estimated plans but not OceanBase Oracle direct EXPLAIN', async () => {
  for (const profile of Object.values(ORACLE_PROFILES)) {
    const conn = new FakeConnection()
    conn.handler = (sql) => {
      if (sql.includes('ob_version') || sql.includes('product_component_version') || sql.includes('v$version')) return { rows: [{ V: '19.3.0.0.0' }] }
      if (sql.includes('plan_table') || sql.includes('prev_sql_id')) throw oraError(942, 'ORA-00942: table or view does not exist')
      if (sql === 'EXPLAIN SELECT 1 FROM dual' && profile.estimatedPlan === 'explain') return { rows: [{ 'Query Plan': OB_PLAN_TEXT }] }
      if (sql === OB_DISPLAY_ACTUAL_SQL) return { rows: OB_ACTUAL_PLAN_LINES.map((line) => ({ COLUMN_VALUE: line })) }
      return { rows: [{ OK: 1 }] }
    }
    const session = new OracleSession(conn, { ...baseEnv, profile })
    try {
      const probe = await session.probe(signal())
      if (profile.estimatedPlan === 'explain') {
        assert.equal(probe.features['planner.estimated']?.state, 'supported', profile.id)
        assert.equal(conn.calls.some((call) => call.sql.startsWith('SELECT 1 AS ok FROM plan_table')), false, `${profile.id}: no PLAN_TABLE probe`)
      } else {
        assert.equal(probe.features['planner.estimated']?.state, 'unavailable', profile.id)
        assert.equal(probe.features['planner.estimated']?.state === 'unavailable' ? probe.features['planner.estimated']?.reason : '', 'privilege', profile.id)
      }
      if (profile.actualPlan === 'oceanbase-last-plan') {
        assert.equal(probe.features['planner.analyze']?.state, 'supported', `${profile.id}: actual plans use DISPLAY_CURSOR(), not PLAN_TABLE or V$SESSION`)
      } else {
        assert.equal(probe.features['planner.analyze']?.state === 'unavailable' ? probe.features['planner.analyze']?.reason : '', 'privilege', profile.id)
      }
    } finally {
      await session.close()
    }
  }
})

const planCalls = (conn: FakeConnection): string[] => conn.calls.map((call) =>
  call.sql === PREV_CURSOR_SQL ? 'PREV'
    : call.sql === DISPLAY_ACTUAL ? 'DISPLAY'
      : call.sql === CURSOR_OWNERS_SQL ? 'OWNERS'
        : call.sql === OB_DISPLAY_ACTUAL_SQL ? 'OB_DISPLAY'
          : call.sql === OB_PROBE_STATEMENT ? 'OB_WRAPPER'
            : call.sql)

test('planner.analyze: Oracle identifies the cursor by V$SESSION, while OceanBase reads its last plan through DISPLAY_CURSOR()', async () => {
  for (const profile of Object.values(ORACLE_PROFILES)) {
    const conn = contractConnection('19.3.0.0.0')
    const session = new OracleSession(conn, { ...baseEnv, profile })
    try {
      const probe = await session.probe(signal())
      assert.equal(probe.features['planner.analyze']?.state, 'supported', profile.id)
      if (profile.actualPlan === 'oceanbase-last-plan') {
        assert.deepEqual(planCalls(conn).filter((sql) => sql === 'OB_WRAPPER' || sql === 'OB_DISPLAY'), ['OB_WRAPPER', 'OB_DISPLAY'], `${profile.id}: the probe runs the whole actual-plan path`)
        conn.calls.length = 0
        const plan = await session.planner!.explain('SELECT 1 AS ok FROM dual', { analyze: true, signal: signal() })
        assert.equal(plan.format, 'text')
        assert.match(plan.text, /REAL\.ROWS/)
        assert.deepEqual(plan.tree?.nodes.map((node) => [node.depth, node.operation, node.table, node.estimatedRows, node.actualRows, node.actualTimeMs]), [
          [0, 'TABLE FULL SCAN', 'T1', 1, 3, 0],
        ])
        assert.deepEqual(plan.summary, {
          estimatedRows: 1, actualRows: 3, actualTimeMs: 0,
          text: `Actual plan: the statement ran behind FETCH FIRST ${ACTUAL_PLAN_ROW_CAP} ROWS ONLY; REAL.ROWS and REAL.TIME describe those rows.`,
        })
        assert.deepEqual(planCalls(conn), ['OB_WRAPPER', 'OB_DISPLAY'], profile.id)
        assert.equal(conn.calls[0]?.options?.maxRows, ACTUAL_PLAN_ROW_CAP, `${profile.id}: the wrapper stops at the row budget`)
        assert.match(conn.calls[0]?.sql ?? '', /SELECT \* FROM \(SELECT 1 AS ok FROM dual\n\) FETCH FIRST 1000 ROWS ONLY$/, `${profile.id}: no Oracle-only GATHER_PLAN_STATISTICS hint`)
        assert.equal(conn.calls.some((call) => /v\$session|v\$sql_plan|plan_table/i.test(call.sql)), false, `${profile.id}: actual plans do not read Oracle V$SESSION / V$SQL_PLAN`)
      } else {
        assert.deepEqual(planCalls(conn).filter((sql) => sql === PROBE_STATEMENT || sql === 'PREV' || sql === 'OWNERS' || sql === 'DISPLAY'), [PROBE_STATEMENT, 'PREV', 'OWNERS', 'DISPLAY'], `${profile.id}: the probe runs the whole actual-plan path`)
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
        assert.deepEqual(planCalls(conn), [PROBE_STATEMENT, 'PREV', 'OWNERS', 'DISPLAY'], profile.id)
        assert.equal(conn.calls[0]?.options?.maxRows, ACTUAL_PLAN_ROW_CAP + 1, `${profile.id}: one row above the server-side limit, so the cursor ends naturally`)
        assert.deepEqual(conn.calls[1]?.binds, [], `${profile.id}: the cursor comes from the session, never from a text match`)
        assert.deepEqual(conn.calls[2]?.binds, [CURSOR.SQL_ID, CURSOR.CHILD_NUMBER], `${profile.id}: the owner check names the sql_id and child`)
        assert.deepEqual(conn.calls[3]?.binds, [CURSOR.SQL_ID, CURSOR.CHILD_NUMBER], `${profile.id}: DISPLAY_CURSOR names the sql_id and child`)
        assert.equal(conn.calls.some((call) => call.sql.includes('STATISTICS_LEVEL')), false, `${profile.id}: the session statistics level is never touched`)
      }
    } finally {
      await session.close()
    }
  }
})

test('planner.analyze: a failing statement propagates, a missing cursor and a plan without runtime statistics are refused, an unreadable V$SQL_PLAN only skips the owner check', async () => {
  const conn = contractConnection('19.3.0.0.0')
  const inner = conn.handler
  let lookup: 'cursor' | 'none' = 'cursor'
  conn.handler = (sql, binds, options) => {
    if (sql.includes('FROM (SELECT * FROM missing')) throw oraError(942, 'ORA-00942: table or view does not exist')
    if (sql === PREV_CURSOR_SQL) return lookup === 'cursor' ? inner(sql, binds, options) : { rows: [] }
    if (sql === DISPLAY_ACTUAL) return { rows: [{ P: PLAN_TEXT }] }
    if (sql === CURSOR_OWNERS_SQL) throw oraError(942, 'ORA-00942: table or view does not exist')
    return inner(sql, binds, options)
  }
  const session = new OracleSession(conn, baseEnv)
  try {
    await assert.rejects(session.planner!.explain('SELECT * FROM missing', { analyze: true, signal: signal() }),
      (error: unknown) => classifyOracleError(error).kind === 'not-found')
    assert.equal(conn.calls.length, 1, 'nothing is looked up after a failed statement')
    lookup = 'none'
    await assert.rejects(session.planner!.explain('SELECT 1 FROM dual', { analyze: true, signal: signal() }),
      (error: unknown) => isDriverError(error) && error.driverCode === 'DC-PLAN-EMPTY')
    // A server that ignored the hint reports an estimated plan: that is not an actual plan, so it is refused by name.
    lookup = 'cursor'
    await assert.rejects(session.planner!.explain('SELECT 1 FROM dual', { analyze: true, signal: signal() }),
      (error: unknown) => isDriverError(error) && error.driverCode === 'DC-PLAN-NO-STATS')
    assert.equal(classifyOracleError(fault('unsupported', 'DC-FEATURE', 'nope')).kind, 'unsupported')
  } finally {
    await session.close()
  }
})

test('planner.analyze: a tenant without the V$ catalog degrades to privilege while estimated plans stay supported', async () => {
  for (const profile of Object.values(ORACLE_PROFILES)) {
    const failingCalls = profile.actualPlan === 'oceanbase-last-plan' ? [OB_DISPLAY_ACTUAL_SQL] : [PREV_CURSOR_SQL, DISPLAY_ACTUAL]
    for (const failing of failingCalls) {
      const conn = contractConnection('19.3.0.0.0')
      const inner = conn.handler
      conn.handler = (sql, binds, options) => {
        if (sql === failing) throw oraError(942, 'ORA-00942: table or view does not exist')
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
  // FOR UPDATE reads are refused by the Host's gate; the driver explains them like any other read.
  assert.equal(actualPlanStatement('SELECT * FROM t FOR UPDATE'), 'SELECT /*+ GATHER_PLAN_STATISTICS */ * FROM (SELECT * FROM t FOR UPDATE\n) FETCH FIRST 1000 ROWS ONLY')
  assert.equal(oceanBaseActualPlanStatement('SELECT 1 FROM dual'), 'SELECT * FROM (SELECT 1 FROM dual\n) FETCH FIRST 1000 ROWS ONLY')
  assert.equal(oceanBaseActualPlanStatement('SELECT /*+ INDEX(t i) */ * FROM t -- note'), 'SELECT * FROM (SELECT /*+ INDEX(t i) */ * FROM t -- note\n) FETCH FIRST 1000 ROWS ONLY')
})

test('planner: plan text normalisation (ALLSTATS LAST, predicate markers, A-Time units)', () => {
  const text = [
    'SQL_ID  abc, child number 0',
    '---------------------------------------------------------------------------',
    '| Id  | Operation        | Name | Starts | E-Rows | Cost (%CPU)| A-Rows | A-Time |',
    '---------------------------------------------------------------------------',
    '|   0 | SELECT STATEMENT |      |      1 |      1 |     2   (0)|      1 |00:00:00.01|',
    '|*  1 |  INDEX UNIQUE SCAN| PK_T |      1 |      1 |     1   (0)|      1 |00:00:00.01|',
    '|   2 |   TABLE ACCESS FULL| T   |      1 |      1 |     1   (0)|      1 |00:00:00.01|',
    '|   3 |    FOR UPDATE     |      |        |         |            |        |          |',
    '---------------------------------------------------------------------------',
    'Predicate Information (identified by operation id):',
    '---------------------------------------------------',
    '   1 - access("ID"=1)',
  ].join('\n')
  const tree = normalizeOraclePlan(text)
  assert.ok(tree)
  assert.deepEqual(tree.nodes.map((node) => [node.depth, node.operation, node.table, node.index, node.actualTimeMs]), [
    [0, 'SELECT STATEMENT', undefined, undefined, 10],
    [1, 'INDEX UNIQUE SCAN', undefined, 'PK_T', 10],
    [2, 'TABLE ACCESS FULL', 'T', undefined, 10],
    [3, 'FOR UPDATE', undefined, undefined, undefined],
  ])
  assert.deepEqual(tree.tables, [{ name: 'T', estimatedRows: 1, actualRows: 1 }], 'tables are the TABLE ACCESS rows; an index is not a table')
  assert.equal(normalizeOraclePlan('no table here'), undefined)
  assert.equal(planTimeMs('12us'), 0.012)
  assert.equal(planTimeMs('1.5ms'), 1.5)
  assert.equal(planTimeMs('2s'), 2000)
  assert.equal(planTimeMs('01:02:03.456'), 3723456)
  assert.equal(planTimeMs('n/a'), undefined)
})

test('planner: OceanBase Oracle direct EXPLAIN text normalises branches, estimates and table access names', () => {
  const tree = normalizeOceanBaseOraclePlan(OB_PLAN_TEXT)
  assert.ok(tree)
  assert.deepEqual(tree.nodes.map((node) => [node.depth, node.operation, node.table, node.estimatedRows]), [
    [0, 'PX COORDINATOR', undefined, 1],
    [1, 'EXCHANGE OUT DISTR', undefined, 1],
    [2, 'PX PARTITION ITERATOR', undefined, 1],
    [3, 'TABLE FULL SCAN', 'T', 1],
  ])
  assert.deepEqual(tree.tables, [{ name: 'T', estimatedRows: 1 }])

  const legacy = [
    '|ID|OPERATOR        |NAME   |EST. ROWS|COST |',
    '|0 |HASH JOIN       |       |10       |80   |',
    '|1 | TABLE SCAN     |T(IDX) |2        |12   |',
  ].join('\n')
  const legacyTree = normalizeOceanBaseOraclePlan(legacy)
  assert.ok(legacyTree)
  assert.deepEqual(legacyTree.nodes.map((node) => [node.depth, node.operation, node.table, node.index, node.estimatedRows, node.cost]), [
    [0, 'HASH JOIN', undefined, undefined, 10, 80],
    [1, 'TABLE SCAN', 'T', 'IDX', 2, 12],
  ])
  assert.equal(normalizeOceanBaseOraclePlan('no operator table here'), undefined)

  const actual = normalizeOceanBaseOraclePlan(OB_ACTUAL_PLAN_TEXT)
  assert.ok(actual)
  assert.deepEqual(actual.nodes.map((node) => [node.depth, node.operation, node.table, node.estimatedRows, node.actualRows, node.actualTimeMs]), [
    [0, 'TABLE FULL SCAN', 'T1', 1, 3, 0],
  ])
  assert.deepEqual(actual.tables, [{ name: 'T1', estimatedRows: 1, actualRows: 3 }])
})

test('sessions: OceanBase Oracle qualifies V$ views under SYS so CURRENT_SCHEMA=GAPS cannot shadow them', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (/\bFROM\s+v\$[a-z_]+/i.test(sql)) {
      throw oraError(942, "ORA-00942: table or view 'GAPS.V$SESSION' does not exist")
    }
    if (sql.includes('sys.v$session s')) return { rows: [{ SID: 7, SERIAL: 99, STATUS: 'ACTIVE', LAST_CALL_ET: 3, SQL_ID: 'abc' }] }
    if (sql.includes('sys.v$sql')) return { rows: [{ SQL_ID: 'abc', SQL_TEXT: 'SELECT 1 FROM dual' }] }
    if (sql.includes('ob_version') || sql.includes('product_component_version')) return { rows: [{ V: '4.2.1.0' }] }
    if (sql.startsWith('EXPLAIN SELECT 1 FROM dual')) return { rows: [{ 'Query Plan': OB_PLAN_TEXT }] }
    if (sql === OB_PROBE_STATEMENT) return { rows: [] }
    if (sql === OB_DISPLAY_ACTUAL_SQL) return { rows: OB_ACTUAL_PLAN_LINES.map((line) => ({ COLUMN_VALUE: line })) }
    return { rows: [{ OK: 1 }] }
  }
  const session = new OracleSession(conn, { ...baseEnv, profile: ORACLE_PROFILES['oceanbase-oracle'], defaultSchema: 'GAPS' })
  try {
    const probe = await session.probe(signal())
    assert.equal(probe.features['planner.estimated']?.state, 'supported')
    assert.equal(probe.features['planner.analyze']?.state, 'supported')
    assert.equal(probe.features['session.list']?.state, 'supported')
    const listed = await session.sessions.list(signal())
    assert.deepEqual(listed.map((row) => [row.id, row.statement]), [[7, 'SELECT 1 FROM dual']])
    const queries = conn.calls.map((call) => call.sql)
    assert.ok(queries.includes('SELECT 1 AS ok FROM sys.v$session WHERE ROWNUM = 1'), 'the capability probe uses SYS.V$SESSION')
    assert.equal(queries.some((sql) => /\bFROM\s+v\$/i.test(sql)), false, 'no bare V$ name is sent while CURRENT_SCHEMA is a business schema')
    assert.equal(queries.some((sql) => /GAPS\.V\$/i.test(sql)), false, 'the driver never prefixes V$ views with the business schema')
  } finally {
    await session.close()
  }
})

test('planner.analyze: OceanBase Oracle refuses a DISPLAY_CURSOR plan without REAL runtime columns', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql === OB_DISPLAY_ACTUAL_SQL) return { rows: OB_PLAN_TEXT.split('\n').map((line) => ({ COLUMN_VALUE: line })) }
    return { rows: [] }
  }
  const session = new OracleSession(conn, { ...baseEnv, profile: ORACLE_PROFILES['oceanbase-oracle'] })
  try {
    await assert.rejects(session.planner!.explain('SELECT 1 FROM dual', { analyze: true, signal: signal() }),
      (error: unknown) => isDriverError(error) && error.driverCode === 'DC-PLAN-NO-STATS' && error.kind === 'unknown')
  } finally {
    await session.close()
  }
})

test('planner.analyze: a cancelled statement is reported as cancelled and nothing is read back afterwards', async () => {
  const conn = contractConnection('19.3.0.0.0')
  const inner = conn.handler
  let started: (() => void) | undefined
  const began = new Promise<void>((resolve) => { started = resolve })
  conn.handler = (sql, binds, options) => (sql.includes('FROM (SELECT slow FROM dual')
    ? new Promise<OraResult>((_resolve, reject) => {
      conn.onBreak = () => reject(oraError(1013, 'ORA-01013: user requested cancel of current operation'))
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

test('temporal: wall clock for DATE / TIMESTAMP, local offset for TIMESTAMP WITH TIME ZONE, to the millisecond', () => {
  const local = new Date(2024, 5, 15, 8, 30, 0, 0)
  assert.deepEqual(temporalFromDate(local, 'timestamp'), { kind: 'temporal', subtype: 'timestamp', value: '2024-06-15 08:30:00' })
  const instant = new Date('2024-06-15T00:30:00Z') // 08:30 at +08:00
  const offsetMinutes = -instant.getTimezoneOffset()
  const sign = offsetMinutes < 0 ? '-' : '+'
  const expected = `2024-06-15 ${String(instant.getHours()).padStart(2, '0')}:${String(instant.getMinutes()).padStart(2, '0')}:00 ${sign}${String(Math.floor(Math.abs(offsetMinutes) / 60)).padStart(2, '0')}:${String(Math.abs(offsetMinutes) % 60).padStart(2, '0')}`
  assert.deepEqual(temporalFromDate(instant, 'timestamptz'), { kind: 'temporal', subtype: 'timestamptz', value: expected })
  assert.deepEqual((temporalFromDate(new Date('2024-06-15T00:30:00.500Z'), 'timestamptz') as Extract<CellValue, { kind: 'temporal' }>).value, expected.replace(':00 ', ':00.500 '))
  assert.deepEqual(temporalFromDate(new Date(NaN), 'timestamp').kind, 'opaque')
})

test('edit facet: buildBatch builds one named-placeholder multi-row INSERT with table-ordered params', async () => {
  const rows = await oracleEditFacet.buildBatch!([
    { ...editBase, operation: { kind: 'insert', values: { ID: dec('7'), NAME: text("O'Reilly") } } },
    { ...editBase, operation: { kind: 'insert', values: { NAME: text('second'), ID: dec('8') } } },
  ])
  const statement = rows.statements[0]!
  assert.equal(statement.sql, 'INSERT INTO "APP"."ITEMS" ("ID", "NAME") VALUES (:1, :2), (:3, :4)')
  assert.equal(statement.params?.length, 4)
  assert.deepEqual(statement.params?.map((cell) => cell.kind), ['decimal', 'text', 'decimal', 'text'])
  assert.equal(statement.preview, "INSERT INTO \"APP\".\"ITEMS\" (\"ID\", \"NAME\") VALUES (7, 'O''Reilly'), (8, 'second')")
  assert.match(statement.summary, /2 rows, 2 columns/)
})

test('wire SQL: named END labels from the Host splitter receive the PL/SQL DDL terminator', () => {
  const authoring = oracleManifest.products[0]!.authoring
  for (const source of [
    'CREATE OR REPLACE PROCEDURE p AS BEGIN NULL; END p;',
    'CREATE OR REPLACE PACKAGE BODY pkg AS PROCEDURE p IS BEGIN NULL; END; END pkg;',
    'CREATE OR REPLACE TRIGGER trg BEFORE INSERT ON t BEGIN NULL; END trg;',
    'CREATE OR REPLACE PROCEDURE "P" AS BEGIN NULL; END "P";',
  ]) {
    const [slice] = splitSqlBoundaries(source, authoring)
    assert.ok(slice)
    assert.equal(wireSqlOf(slice.sql, false), `${slice.sql}\n;`, slice.sql.slice(-40))
  }
  assert.match(wireSqlOf('CREATE OR REPLACE PROCEDURE p AS BEGIN NULL; END p -- final note', false), /\n;$/)
  assert.equal(wireSqlOf('CREATE OR REPLACE PROCEDURE p AS BEGIN NULL; END p;', false), 'CREATE OR REPLACE PROCEDURE p AS BEGIN NULL; END p;', 'an already present terminator is not doubled')
  assert.equal(wireSqlOf('ALTER PROCEDURE p COMPILE', false), 'ALTER PROCEDURE p COMPILE', 'ALTER … COMPILE does not need a PL/SQL terminator')
  assert.equal(wireSqlOf('CREATE OR REPLACE VIEW v AS SELECT x AS end FROM t', false), 'CREATE OR REPLACE VIEW v AS SELECT x AS end FROM t')
  assert.deepEqual(compileTargetOf('CREATE OR REPLACE PROCEDURE "Mixed"."P" IS BEGIN NULL; END;'), { owner: 'Mixed', name: 'P', types: ['PROCEDURE'] })
})

test('errors: a rewritten NJS code wins over its retained ORA errorNum and marks the session broken', async () => {
  const transformed = Object.assign(new Error('NJS-500: connection to Oracle Database was closed or broken\nORA-00028: your session has been killed'), { code: 'NJS-500', errorNum: 28 })
  assert.equal(classifyOracleError(transformed).kind, 'disconnect')
  assert.equal(classifyOracleError(transformed).driverCode, 'NJS-500')
  const internal = Object.assign(new Error('NJS-500: connection was closed\nORA-00600: internal error'), { code: 'NJS-500', errorNum: 600 })
  assert.equal(classifyOracleError(internal).kind, 'disconnect')
  const thick = njsError('NJS-045', 'NJS-045: cannot load a node-oracledb Thick mode binary for Node.js. Please try using Thin mode.')
  assert.equal(classifyOracleError(thick).kind, 'unsupported')
  assert.equal(classifyOracleError(thick).retryable, false)

  const conn = new FakeConnection()
  conn.handler = (sql) => { if (sql === 'SELECT broken') throw transformed; return { rowsAffected: 0 } }
  const session = new OracleSession(conn, baseEnv)
  await assert.rejects(session.execute(request({ sql: 'SELECT broken' })), (error: unknown) => classifyOracleError(error).kind === 'disconnect')
  await assert.rejects(session.execute(request({ sql: 'SELECT 1 FROM dual' })), (error: unknown) => isDriverError(error) && error.driverCode === 'DC-SESSION-BROKEN')
  await session.close()
})

test('values: NUMBER fractional/negative scale, exact nanosecond intervals and Oracle float literal constants', () => {
  const fractional = columnMetadataFromOracleMeta({ name: 'N45', dbTypeName: 'NUMBER', precision: 4, scale: 5 }, 0)
  assert.deepEqual([fractional.nativeType, fractional.precision, fractional.scale], ['NUMBER(4,5)', 4, 5])
  assert.equal((oracleValueCodec.decode('0.00001', fractional) as { scale?: number }).scale, 5)
  const negative = columnMetadataFromOracleMeta({ name: 'NEG', dbTypeName: 'NUMBER', precision: 10, scale: -2 }, 1)
  assert.deepEqual([negative.nativeType, negative.precision, negative.scale], ['NUMBER(10,-2)', 10, -2])
  assert.equal((oracleValueCodec.decode('1200', negative) as { scale?: number }).scale, undefined, 'negative decimal scale is not sent as a negative CellValue.scale')

  assert.equal(intervalText({ days: 0, hours: 0, minutes: 0, seconds: 0, fseconds: 123456789 }), '00:00:00.123456789')
  assert.equal(intervalText({ days: 0, hours: 0, minutes: 0, seconds: 59, fseconds: 999999999 }), '00:00:59.999999999')
  assert.equal(intervalText({ days: -1, hours: 0, minutes: 0, seconds: 0, fseconds: -999999999 }), '-1 day 00:00:00.999999999')

  assert.equal(oracleDialect.literal({ kind: 'float-special', value: 'NaN' }), 'BINARY_DOUBLE_NAN')
  assert.equal(oracleDialect.literal({ kind: 'float-special', value: 'Infinity' }), 'BINARY_DOUBLE_INFINITY')
  assert.equal(oracleDialect.literal({ kind: 'float-special', value: '-Infinity' }), '-BINARY_DOUBLE_INFINITY')
})

test('session: LOB error/abort closes every locator and remains in flight while materializing', async () => {
  const closed: string[] = []
  const failing: OraLob = {
    length: 10,
    async getData() { throw new Error('lob read failed') },
    async close() { closed.push('failing') },
  }
  const later: OraLob = {
    length: 10,
    async getData() { return 'never reached' },
    async close() { closed.push('later') },
  }
  const conn = new FakeConnection()
  conn.handler = (sql) => sql.startsWith('SELECT failing lobs')
    ? { metaData: [{ name: 'A', dbTypeName: 'CLOB' }, { name: 'B', dbTypeName: 'CLOB' }], rows: [[failing, later]] }
    : { rowsAffected: 0 }
  const session = new OracleSession(conn, baseEnv)
  await assert.rejects(session.execute(request({ sql: 'SELECT failing lobs', maxCellBytes: 4 })), /lob read failed/)
  assert.ok(closed.includes('failing'))
  assert.ok(closed.includes('later'), 'locators after the failing cell are closed by the page cleanup')
  await session.close()

  let started!: () => void
  const reading = new Promise<void>((resolve) => { started = resolve })
  let release!: (value: string) => void
  let pendingClosed = false
  const pending: OraLob = {
    length: 10,
    async getData() { started(); return await new Promise<string>((resolve) => { release = resolve }) },
    async close() { await Promise.resolve(); pendingClosed = true },
  }
  const pendingConn = new FakeConnection()
  pendingConn.handler = (sql) => sql.startsWith('SELECT pending lob') ? { metaData: [{ name: 'A', dbTypeName: 'CLOB' }], rows: [[pending]] } : { rowsAffected: 0 }
  const aborting = new OracleSession(pendingConn, baseEnv)
  const controller = new AbortController()
  const running = aborting.execute(request({ sql: 'SELECT pending lob', maxCellBytes: 4, signal: controller.signal }))
  await reading
  controller.abort()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(pendingConn.breaks, 1, 'the LOB read still counts as an in-flight statement')
  release('abcdefgh')
  await assert.rejects(running, (error: unknown) => classifyOracleError(error).kind === 'cancelled')
  assert.equal(pendingClosed, true, 'close is awaited in the read path')
  await aborting.close()
})

test('session: per-request timeoutMs temporarily overrides callTimeout and always restores it', async () => {
  const conn = new FakeConnection()
  conn.callTimeout = 777
  conn.handler = () => {
    assert.equal(conn.callTimeout, 42, 'the statement ran with its own call timeout')
    return { rows: [['1']], metaData: [{ name: 'N', dbTypeName: 'NUMBER' }] }
  }
  const session = new OracleSession(conn, baseEnv)
  await session.execute(request({ sql: 'SELECT 1 AS n FROM dual', timeoutMs: 42 }))
  assert.equal(conn.callTimeout, 777)
  conn.handler = () => { assert.equal(conn.callTimeout, 55); throw oraError(1476, 'ORA-01476: divisor is equal to zero') }
  await assert.rejects(session.execute(request({ sql: 'SELECT 1/0 FROM dual', timeoutMs: 55 })))
  assert.equal(conn.callTimeout, 777, 'a failed statement also restores the connection default')
  await session.close()
})

test('session: a late break resolution is waited for and absorbed before the next statement', async () => {
  let finishBreak!: () => void
  let settleSlow!: (result: OraResult) => void
  let staleBreak = false
  const conn = new FakeConnection()
  conn.handler = (sql) => {
    if (sql === 'SELECT slow') return new Promise<OraResult>((resolve) => { settleSlow = resolve })
    if (sql === 'SELECT 1 AS ok FROM dual' && staleBreak) {
      staleBreak = false
      throw oraError(1013, 'ORA-01013: user requested cancel of current operation')
    }
    return { rowsAffected: 0 }
  }
  conn.break = async () => { await new Promise<void>((resolve) => { finishBreak = resolve }); staleBreak = true; conn.breaks += 1 }
  const session = new OracleSession(conn, baseEnv)
  const running = session.execute(request({ sql: 'SELECT slow' }))
  await new Promise((resolve) => setTimeout(resolve, 0))
  const cancelling = session.cancel('user')
  settleSlow({ rowsAffected: 0 })
  await new Promise((resolve) => setTimeout(resolve, 0))
  finishBreak()
  await cancelling
  assert.equal((await running).results[0]?.commandTag, 'SELECT')
  assert.equal(conn.calls.filter((call) => call.sql === 'SELECT 1 AS ok FROM dual').length, 1, 'the late break was absorbed by a probe')
  assert.deepEqual((await session.execute(request({ sql: 'SELECT next' }))).results[0]?.commandTag, 'SELECT', 'the next statement is not hit by a stray ORA-01013')
  await session.close()
})

test('session: ALTER SESSION keeps the server transaction and real implicit/explicit end clears managed autocommit', async () => {
  const conn = new FakeConnection()
  conn.handler = (sql, _binds, options) => {
    if (sql.startsWith('SET TRANSACTION')) { conn.transactionInProgress = true; return {} }
    if (sql.startsWith('CREATE') || sql === 'COMMIT' || sql === 'ROLLBACK') { conn.transactionInProgress = false; return { rowsAffected: 0 } }
    if (sql.startsWith('INSERT')) { if (options?.autoCommit !== true) conn.transactionInProgress = true; return { rowsAffected: 1 } }
    return { rowsAffected: 0 }
  }
  const session = new OracleSession(conn, baseEnv)
  await session.transaction.begin(signal())
  await session.execute(request({ sql: 'INSERT INTO t VALUES (1)' }))
  await session.execute(request({ sql: "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS'" }))
  assert.deepEqual(await session.transaction.status(), { state: 'open', aborted: false }, 'ALTER SESSION is session control and did not commit')
  await session.execute(request({ sql: 'CREATE TABLE after_alter (id NUMBER)' }))
  assert.deepEqual(await session.transaction.status(), { state: 'ended', disposition: 'implicit-commit' })
  await session.execute(request({ sql: 'INSERT INTO t VALUES (2)' }))
  assert.equal(conn.calls.at(-1)?.options?.autoCommit, true, 'the statement after the implicit commit runs in Host-style autocommit')
  assert.deepEqual(await session.transaction.status(), { state: 'ended', disposition: 'implicit-commit' })

  await session.transaction.begin(signal())
  await session.execute(request({ sql: 'INSERT INTO t VALUES (3)' }))
  await session.execute(request({ sql: 'COMMIT' }))
  assert.deepEqual(await session.transaction.status(), { state: 'ended', disposition: 'committed' })
  await session.execute(request({ sql: 'INSERT INTO t VALUES (4)' }))
  assert.equal(conn.calls.at(-1)?.options?.autoCommit, true, 'a user-written COMMIT also ends the managed lease')
  await session.close()
})

test('catalog: materialized-view describe/ddl uses the specific type, checks keep composite predicates and search pushes kinds down', async () => {
  const conn = new FakeConnection()
  const ddlBinds: unknown[][] = []
  conn.handler = (sql, binds) => {
    if (sql.includes('dbms_metadata.get_ddl')) {
      if (Array.isArray(binds)) ddlBinds.push([...binds])
      else if (binds !== undefined) ddlBinds.push([...Object.values(binds)])
      return { rows: [{ DDL: 'CREATE MATERIALIZED VIEW "APP"."MV1" AS SELECT 1 AS N FROM DUAL' }] }
    }
    if (sql.includes('object_type FROM sys.all_objects') && sql.includes('ORDER BY CASE')) return { rows: [{ OBJECT_TYPE: 'MATERIALIZED VIEW' }] }
    if (sql.includes('END AS kind')) return { rows: [{ SCHEMA_NAME: 'APP', NAME: 'ONLY_SEQ', KIND: 'sequence' }] }
    return { rows: [] }
  }
  const session = new OracleSession(conn, baseEnv)
  const described = await session.catalog.describe({ namespace: ['APP'], name: 'MV1' }, signal())
  assert.equal(described.kind, 'materialized-view')
  assert.equal(described.ref.kind, 'materialized-view')
  assert.match(await session.catalog.ddl!({ namespace: ['APP'], name: 'MV1' }, signal()), /CREATE MATERIALIZED VIEW/)
  assert.equal(ddlBinds[0]?.[0], 'MATERIALIZED_VIEW')
  const typeSql = conn.calls.find((call) => call.sql.includes('object_type FROM sys.all_objects'))?.sql ?? ''
  assert.ok(typeSql.indexOf("'MATERIALIZED VIEW' THEN 0") < typeSql.indexOf("'TABLE' THEN 1"), 'MV takes priority over its synthetic TABLE row')
  assert.deepEqual(foldChecks([
    { CONSTRAINT_NAME: 'C_COMPOSITE', SEARCH_CONDITION_VC: 'n > 0 AND name IS NOT NULL' },
    { CONSTRAINT_NAME: 'SYS_NN', SEARCH_CONDITION_VC: '"NAME" IS NOT NULL' },
  ]), [{ name: 'C_COMPOSITE', expression: 'n > 0 AND name IS NOT NULL' }])

  const found = await session.catalog.search!('x', ['APP'], 1, { kinds: ['sequence'] }, signal())
  assert.deepEqual(found.map((item) => item.name), ['ONLY_SEQ'])
  const searchSql = conn.calls.find((call) => call.sql.includes('END AS kind'))?.sql ?? ''
  assert.match(searchSql, /AND o\.object_type IN \('SEQUENCE'\)/)
  await session.close()
})

test('catalog: static dictionary views and DBMS packages stay qualified under SYS when CURRENT_SCHEMA is a business schema', async () => {
  const sqls: string[] = []
  const ctx: OracleQueryContext = {
    profile: ORACLE_PROFILES['oceanbase-oracle'], defaultSchema: 'GAPS',
    query: async (sql) => {
      sqls.push(sql)
      if (sql.includes('FROM sys.all_objects WHERE owner = :1 AND object_name = :2')) return [{ OBJECT_TYPE: 'TABLE' }]
      if (sql.includes('FROM sys.all_users')) return [{ NAME: 'GAPS' }]
      if (sql.includes('FROM sys.all_tab_cols')) return [{ COLUMN_NAME: 'ID', COLUMN_ID: 1, DATA_TYPE: 'NUMBER', NULLABLE: 'N', VIRTUAL_COLUMN: 'NO', IDENTITY_COLUMN: 'NO', HIDDEN_COLUMN: 'NO' }]
      if (sql.includes('sys.dbms_metadata.get_ddl')) return [{ DDL: 'CREATE TABLE "GAPS"."T" ("ID" NUMBER)' }]
      return []
    },
  }
  const catalog = createCatalogFacet(ctx)
  await catalog.namespaces(signal())
  await catalog.objects(['GAPS'], {}, signal())
  await catalog.describe({ namespace: ['GAPS'], name: 'T' }, signal())
  await catalog.ddl!({ namespace: ['GAPS'], name: 'T' }, signal())
  await catalog.routines!(['GAPS'], {}, signal())
  await catalog.search!('T', undefined, 10, {}, signal())
  sqls.push(compileErrorsSql(2))

  for (const sql of sqls) {
    assert.doesNotMatch(sql, /\b(?:FROM|JOIN)\s+(?:all_[a-z_]+|product_component_version|dbms_[a-z_]+)\b/i, sql)
  }
  assert.ok(sqls.some((sql) => sql.includes('FROM sys.all_objects')))
  assert.ok(sqls.some((sql) => sql.includes('FROM sys.all_tab_cols')))
  assert.ok(sqls.some((sql) => sql.includes('FROM sys.all_users')))
  assert.ok(sqls.some((sql) => sql.includes('sys.dbms_metadata.get_ddl')))
  assert.ok(sqls.some((sql) => sql.includes('FROM sys.all_errors')))
})

test('errors: constraint→table cache is owner-scoped', () => {
  rememberConstraintTable('CK_SHARED_CASE', 'T_DC', 'DC')
  rememberConstraintTable('CK_SHARED_CASE', 'T_HR', 'HR')
  assert.equal(classifyOracleError(oraError(2290, 'ORA-02290: check constraint (HR.CK_SHARED_CASE) violated')).details?.table, 'T_HR')
  assert.equal(classifyOracleError(oraError(2290, 'ORA-02290: check constraint (DC.CK_SHARED_CASE) violated')).details?.table, 'T_DC')
  assert.equal(classifyOracleError(oraError(2290, 'ORA-02290: check constraint (XX.CK_SHARED_CASE) violated')).details?.table, undefined)
})

test('planner: parameterised EXPLAIN is refused as unsupported instead of silently dropping binds', async () => {
  const conn = new FakeConnection()
  const session = new OracleSession(conn, baseEnv)
  for (const analyze of [false, true]) {
    await assert.rejects(session.planner.explain('SELECT * FROM t WHERE id = :1', { analyze, params: [dec('1')], signal: signal() }),
      (error: unknown) => isDriverError(error) && error.kind === 'unsupported' && error.driverCode === 'DC-PLAN-BINDS'
        && error.featureId === (analyze ? 'planner.analyze' : 'planner.estimated'))
  }
  assert.equal(conn.calls.length, 0)
  await session.close()
})

test('runtime: the native Oracle pack refuses OceanBase Oracle; that transport belongs to JDBC', () => {
  assert.throws(() => createOracleRuntime('oceanbase-oracle'), /serves only product "oracle"/)
})
