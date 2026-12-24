import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { unsupportedFeature, validateManifest } from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ColumnMetadata, DriverError, LogicalType } from '@dsh-data-center/driver-sdk/wire'
import { columnsOf } from '@dsh-data-center/driver-sdk/wire'
import type { PostgresQueryResult, QueryRunner } from '../../packages/driver-postgres/src/client.ts'
import { createSessionAdminFacet } from '../../packages/driver-postgres/src/admin.ts'
import { createCatalogFacet } from '../../packages/driver-postgres/src/catalog.ts'
import {
  columnFromField, columnsFromFields, decodeCell, encodeCell, logicalTypeForUdtName, parsePgArrayLiteral, pgTypeInfo,
  postgresQueryTypes,
} from '../../packages/driver-postgres/src/codec.ts'
import {
  firstKeyword, isCursorRead, literal, pgArrayLiteralFromCells, postgresComparable, postgresDialect, quoteIdentifier,
} from '../../packages/driver-postgres/src/dialect.ts'
import { buildEditPlan, postgresEditFacet } from '../../packages/driver-postgres/src/edit.ts'
import { classifyError, makeDriverError } from '../../packages/driver-postgres/src/errors.ts'
import * as plugin from '../../packages/driver-postgres/src/index.ts'
import { manifest, postgresProduct, DRIVER_ID, DRIVER_VERSION, PRODUCT_ID } from '../../packages/driver-postgres/src/manifest.ts'
import { createPlannerFacet, summarizePostgresPlan } from '../../packages/driver-postgres/src/planner.ts'

const FEATURE_IDS = [
  'query.execute', 'query.cancel', 'result.continue', 'transaction.managed', 'catalog.browse', 'catalog.ddl', 'catalog.routines',
  'catalog.search', 'planner.estimated', 'planner.analyze', 'session.list', 'session.kill', 'data.edit',
]
const SIGNAL = new AbortController().signal

function column(name: string, nativeType: string, logicalType: LogicalType, extra: Partial<ColumnMetadata> = {}): ColumnMetadata {
  return { name, ordinal: 1, nativeType, logicalType, nullable: true, editable: logicalType !== 'unknown', generated: false, identity: false, ...extra }
}
function textCell(value: string): CellValue { return { kind: 'text', value } }
function intCell(value: string): CellValue { return { kind: 'int64', value } }
function result(rows: unknown[][], fields: { name: string; dataTypeID: number }[] = []): PostgresQueryResult {
  return { rows, fields, rowCount: rows.length, command: 'SELECT' }
}

test('postgres manifest: apiVersion 3, product fields, Chinese labels and known features', () => {
  assert.equal(manifest.apiVersion, 3)
  assert.equal(manifest.id, DRIVER_ID)
  assert.equal(manifest.version, DRIVER_VERSION)
  assert.equal(manifest.products.length, 1)
  const product = manifest.products[0]!
  assert.equal(product.id, PRODUCT_ID)
  assert.equal(typeof product.label === 'string' ? product.label : product.label.zh, 'PostgreSQL')
  assert.deepEqual(validateManifest(manifest, new Set(FEATURE_IDS)), [])
  assert.deepEqual(Object.keys(product.features).sort(), [...FEATURE_IDS].sort())
  for (const [id, feature] of Object.entries(product.features)) {
    assert.equal(feature.available, true, id)
    if (id !== 'query.execute' && id !== 'query.cancel' && id !== 'result.continue' && id !== 'transaction.managed') assert.equal(feature.minServerVersion, '12', id)
  }
  assert.deepEqual(product.features['query.cancel'], { available: true, limits: { mode: 'protocol' } })
  assert.deepEqual(product.features['result.continue'], { available: true, limits: { mode: 'cursor' } })
  assert.deepEqual(product.features['transaction.managed'], {
    available: true,
    limits: { isolations: ['read-committed', 'repeatable-read', 'serializable'], savepoints: false, readOnlyBegin: true },
  })
  assert.deepEqual(product.features['session.kill'], { available: true, minServerVersion: '12', limits: { modes: ['terminate'] } })
  // Features without a limits entry declare no limits.
  for (const id of ['query.execute', 'catalog.browse', 'catalog.routines', 'planner.estimated', 'planner.analyze', 'data.edit']) {
    assert.equal(product.features[id]!.limits, undefined, id)
  }
  assert.deepEqual(product.namespaces, [{ key: 'schema', label: { zh: '模式', en: 'Schema' } }])
  assert.deepEqual(product.secretSlots.map((slot) => [slot.key, slot.required]), [['password', false]])

  const fields = new Map(product.fields.map((field) => [field.key, field]))
  assert.equal(fields.get('host')?.kind, 'text')
  assert.equal(fields.get('host')?.default, 'localhost')
  assert.equal(fields.get('host')?.required, true)
  assert.equal(fields.get('port')?.kind, 'integer')
  assert.equal(fields.get('port')?.min, 1)
  assert.equal(fields.get('port')?.max, 65535)
  assert.equal(fields.get('port')?.default, 5432)
  assert.equal(fields.get('user')?.required, true)
  assert.equal(fields.get('database')?.required, true)
  assert.equal(fields.get('ssl')?.kind, 'enum')
  assert.equal(fields.get('ssl')?.default, 'prefer')
  assert.deepEqual(fields.get('ssl')?.options?.map((option) => option.value), ['disabled', 'prefer', 'require'])
  assert.ok(product.fields.every((field) => typeof field.label === 'object' && typeof field.label.zh === 'string'))
})

test('postgres manifest: authoring facts and statement categories', () => {
  const authoring = postgresProduct.authoring
  assert.equal(authoring.version, 2)
  assert.equal(authoring.editorLanguageId, 'postgresql')
  assert.equal(authoring.identifierQuote, '"')
  assert.equal(authoring.stringQuote, "'")
  assert.equal(authoring.stringEscape, 'standard')
  assert.deepEqual(authoring.extraStringQuotes, [], 'a double-quoted word is always an identifier')
  assert.deepEqual(authoring.escapeStringPrefixes, ['E'], "E'…' keeps backslash escapes under standard_conforming_strings")
  assert.deepEqual(authoring.lineComments, ['--'])
  assert.equal(authoring.lineCommentRequiresWhitespace, false, '5--3 is 5 - (-3)')
  assert.deepEqual(authoring.blockComments, [{ start: '/*', end: '*/', nested: true }])
  assert.deepEqual(authoring.executableComments, [])
  assert.equal(authoring.batchTerminator, '', 'no GO / / line: the semicolon ends a statement')
  assert.deepEqual(authoring.blockOpeners, ['BEGIN', 'CASE', 'LOOP', 'IF'], 'plpgsql closes with END LOOP / END CASE / END IF; no END WHILE')
  assert.equal(authoring.supportsDollarQuote, true)
  assert.deepEqual(authoring.routineObjectKeywords, ['PROCEDURE', 'FUNCTION', 'TRIGGER'])
  assert.deepEqual(authoring.lockingReadPatterns, ['\\bFOR\\s+(?:NO\\s+KEY\\s+)?(?:UPDATE|SHARE)\\b'])
  assert.ok(authoring.writingReadPatterns.length > 0)
  const writing = new RegExp(authoring.writingReadPatterns[0]!, 'i')
  assert.ok(writing.test('SELECT * INTO temp new_t FROM t') && writing.test('SELECT 1 INTO new_t'), 'INTO [TEMP] writes from a read')
  assert.ok(!writing.test('SELECT 1 AS into_x FROM t'), 'an identifier merely starting with INTO is not a write')
  assert.deepEqual(authoring.implicitCommitKeywords, [], 'PostgreSQL DDL is transactional')
  const categories = authoring.statementCategories
  assert.equal(categories.WITH, 'read')
  assert.equal(categories.SELECT, 'read')
  assert.equal(categories.SHOW, 'read')
  assert.equal(categories.TABLE, 'read')
  assert.equal(categories.VALUES, 'read')
  assert.equal(categories.EXPLAIN, 'explain')
  for (const [word, category] of Object.entries({
    INSERT: 'insert', UPDATE: 'update', DELETE: 'delete', CREATE: 'create', ALTER: 'alter', DROP: 'drop', GRANT: 'grant',
    TRUNCATE: 'drop', CALL: 'call', DO: 'call', COPY: 'maintain', VACUUM: 'maintain', ANALYZE: 'maintain',
    CLUSTER: 'maintain', REINDEX: 'maintain', COMMENT: 'maintain', SET: 'maintain', RESET: 'maintain',
    BEGIN: 'transaction', START: 'transaction', COMMIT: 'transaction', ROLLBACK: 'transaction', SAVEPOINT: 'transaction', RELEASE: 'transaction',
  })) assert.equal(categories[word], category, word)
  assert.ok(authoring.keywords.includes('RETURNING'))
  assert.ok(authoring.keywords.includes('LATERAL'))
  assert.deepEqual(authoring.literals, {
    booleanLiteral: 'keywords', bytesLiteral: { kind: 'backslash-hex', cast: 'bytea' }, arrayLiteral: 'brace-list',
    timestampLiteral: 'bare', timestamptzLiteral: 'bare', intervalLiteral: 'unit-text', jsonLiteral: 'text',
  })
  // Every v2 pattern compiles (validateManifest checks the same).
  for (const pattern of [...authoring.lockingReadPatterns, ...authoring.writingReadPatterns]) assert.doesNotThrow(() => new RegExp(pattern, 'i'))
})

test('postgres plugin entry: injects dataCenterDrivers, registers through ctx.effect, patch names the package', async () => {
  assert.equal(plugin.name, '@dsh-data-center/driver-postgres')
  assert.deepEqual(plugin.inject, ['dataCenterDrivers'])
  const effects: (() => Promise<() => Promise<void>>)[] = []
  let registered: unknown
  const ctx = {
    get(name: string) { assert.equal(name, 'dataCenterDrivers'); return { register: async (contribution: unknown) => { registered = contribution; return async () => undefined } } },
    effect(execute: () => Promise<() => Promise<void>>) { effects.push(execute) },
  }
  plugin.apply(ctx as never)
  assert.equal(effects.length, 1)
  const dispose = await effects[0]!()
  assert.equal(typeof dispose, 'function')
  assert.equal((registered as { manifest: unknown }).manifest, manifest)
  const patch = readFileSync(new URL('../../packages/driver-postgres/cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /id:\s*dc-driver-postgres/)
  assert.match(patch, /name:\s*['"]?@dsh-data-center\/driver-postgres['"]?/)
  const runtime = await plugin.contribution.load('postgres') as { connect: unknown; dialect?: unknown; valueCodec: unknown }
  assert.equal(typeof runtime.connect, 'function')
  assert.equal(runtime.dialect, undefined, 'apiVersion 3: the dialect lives on the session, not on the ProductRuntime')
  assert.equal(typeof runtime.valueCodec, 'object')
  await assert.rejects(() => plugin.contribution.load('mysql'))
})

test('postgres value codec: strict scalar decode keeps int64/decimal precision and temporal text', () => {
  const decode = (raw: unknown, nativeType: string, logicalType: LogicalType) => decodeCell(raw, column('c', nativeType, logicalType))
  assert.deepEqual(decode('9007199254740993123', 'int8', 'integer'), { kind: 'int64', value: '9007199254740993123' })
  assert.deepEqual(decode(21, 'int2', 'integer'), { kind: 'number', value: 21 })
  assert.deepEqual(decode('23', 'int4', 'integer'), { kind: 'number', value: 23 })
  assert.deepEqual(decode('12345678901234567890.123450', 'numeric', 'decimal'), { kind: 'decimal', value: '12345678901234567890.123450', scale: 6 })
  assert.deepEqual(decode('NaN', 'numeric', 'decimal'), { kind: 'opaque', typeName: 'numeric', display: 'NaN' })
  assert.deepEqual(decode(true, 'bool', 'bool'), { kind: 'bool', value: true })
  assert.deepEqual(decode('t', 'bool', 'bool'), { kind: 'bool', value: true })
  assert.deepEqual(decode(1.5, 'float4', 'number'), { kind: 'number', value: 1.5 })
  assert.deepEqual(decode('2.25', 'float8', 'number'), { kind: 'number', value: 2.25 })
  assert.deepEqual(decode(Buffer.from([0, 255, 1]), 'bytea', 'bytes'), { kind: 'bytes', base64: 'AP8B', length: 3 })
  assert.deepEqual(decode('\\x00ff01', 'bytea', 'bytes'), { kind: 'bytes', base64: 'AP8B', length: 3 })
  assert.deepEqual(decode('2024-02-29', 'date', 'date'), { kind: 'temporal', subtype: 'date', value: '2024-02-29' })
  assert.deepEqual(decode('2024-01-02 03:04:05.123456', 'timestamp', 'timestamp'), { kind: 'temporal', subtype: 'timestamp', value: '2024-01-02 03:04:05.123456' })
  assert.deepEqual(decode('2024-01-02 03:04:05+08', 'timestamptz', 'timestamptz'), { kind: 'temporal', subtype: 'timestamptz', value: '2024-01-02 03:04:05+08' })
  assert.deepEqual(decode('03:04:05', 'time', 'time'), { kind: 'temporal', subtype: 'time', value: '03:04:05' })
  assert.deepEqual(decode('1 day 02:03:00', 'interval', 'interval'), { kind: 'temporal', subtype: 'interval', value: '1 day 02:03:00' })
  assert.deepEqual(decode('{"a":[1,true,null]}', 'json', 'json'), { kind: 'json', raw: '{"a":[1,true,null]}' })
  assert.deepEqual(decode('"123"', 'jsonb', 'json'), { kind: 'json', raw: '"123"' })
  assert.deepEqual(decode('null', 'jsonb', 'json'), { kind: 'json', raw: 'null' }, 'JSON null is a value, not SQL NULL')
  assert.deepEqual(decode('{ "big": 12345678901234567890 }', 'jsonb', 'json'), { kind: 'json', raw: '{ "big": 12345678901234567890 }' }, 'server text stays verbatim')
  assert.deepEqual(decode({ a: 1 }, 'jsonb', 'json'), { kind: 'json', raw: '{"a":1}' }, 'a value pg already parsed is re-serialised')
  assert.deepEqual(decode(12, 'jsonb', 'json'), { kind: 'json', raw: '12' })
  assert.deepEqual(decode('not json', 'json', 'json'), { kind: 'opaque', typeName: 'json', display: 'not json' })
  assert.deepEqual(decode(null, 'int8', 'integer'), { kind: 'null' })
  // IEEE specials never round through a non-finite `number` cell.
  assert.deepEqual(decode(NaN, 'float8', 'number'), { kind: 'float-special', value: 'NaN' })
  assert.deepEqual(decode('Infinity', 'float8', 'number'), { kind: 'float-special', value: 'Infinity' })
  assert.deepEqual(decode('-Infinity', 'float4', 'number'), { kind: 'float-special', value: '-Infinity' })
  assert.deepEqual(decode('NaN', 'float8', 'number'), { kind: 'float-special', value: 'NaN' })
})

test('postgres value codec: arrays decode recursively, unknown OIDs stay opaque', () => {
  const decode = (raw: unknown, nativeType: string, logicalType: LogicalType) => decodeCell(raw, column('c', nativeType, logicalType))
  assert.deepEqual(decode('{1,NULL,3}', '_int4', 'array'), {
    kind: 'array', elementType: 'int4', value: [{ kind: 'number', value: 1 }, { kind: 'null' }, { kind: 'number', value: 3 }],
  })
  assert.deepEqual(decode('{9007199254740993}', '_int8', 'array'), {
    kind: 'array', elementType: 'int8', value: [{ kind: 'int64', value: '9007199254740993' }],
  })
  const nested = decode('{{1,2},{3,4}}', '_int4', 'array')
  assert.equal(nested.kind, 'array')
  if (nested.kind === 'array') {
    assert.equal(nested.value.length, 2)
    assert.deepEqual(nested.value[0], { kind: 'array', elementType: 'int4', value: [{ kind: 'number', value: 1 }, { kind: 'number', value: 2 }] })
  }
  assert.deepEqual(decode('{"a,b","x\\"y","NULL",NULL,"a\\\\b"}', '_text', 'array'), {
    kind: 'array', elementType: 'text',
    value: [
      { kind: 'text', value: 'a,b' }, { kind: 'text', value: 'x"y' }, { kind: 'text', value: 'NULL' }, { kind: 'null' }, { kind: 'text', value: 'a\\b' },
    ],
  })
  assert.deepEqual(decode('{1.25,2.50}', '_numeric', 'array'), {
    kind: 'array', elementType: 'numeric', value: [{ kind: 'decimal', value: '1.25', scale: 2 }, { kind: 'decimal', value: '2.50', scale: 2 }],
  })
  assert.deepEqual(decode('{"{\\"a\\":1}","{\\"b\\":2}"}', '_jsonb', 'array'), {
    kind: 'array', elementType: 'jsonb', value: [{ kind: 'json', raw: '{"a":1}' }, { kind: 'json', raw: '{"b":2}' }],
  })
  assert.deepEqual(decode('{NaN,Infinity,-Infinity,1.5}', '_float8', 'array'), {
    kind: 'array', elementType: 'float8',
    value: [{ kind: 'float-special', value: 'NaN' }, { kind: 'float-special', value: 'Infinity' }, { kind: 'float-special', value: '-Infinity' }, { kind: 'number', value: 1.5 }],
  })
  assert.deepEqual(parsePgArrayLiteral('{{1,2},{3,4}}'), [['1', '2'], ['3', '4']])
  assert.equal(parsePgArrayLiteral('{1,2'), undefined)

  assert.deepEqual(pgTypeInfo(999999), { oid: 999999, name: 'oid:999999', logicalType: 'unknown' })
  assert.deepEqual(decode('secret', 'oid:999999', 'unknown'), { kind: 'opaque', typeName: 'oid:999999', display: 'secret' })
  assert.deepEqual(decode({ x: 1 }, 'point', 'unknown'), { kind: 'opaque', typeName: 'point', display: '{"x":1}' })
  assert.deepEqual(decode('hello', 'uuid', 'text'), { kind: 'text', value: 'hello' })
})

test('postgres value codec: logical type mapping, field metadata and query-level text parsers', () => {
  assert.equal(logicalTypeForUdtName('int8'), 'integer')
  assert.equal(logicalTypeForUdtName('numeric'), 'decimal')
  assert.equal(logicalTypeForUdtName('_int4'), 'array')
  assert.equal(logicalTypeForUdtName('timestamptz'), 'timestamptz')
  assert.equal(logicalTypeForUdtName('uuid'), 'text')
  assert.equal(logicalTypeForUdtName('int4[]'), 'array')
  assert.equal(logicalTypeForUdtName('money'), 'unknown')
  assert.equal(logicalTypeForUdtName(null), 'unknown')
  const columns = columnsFromFields([{ name: 'id', dataTypeID: 23 }, { name: 'doc', dataTypeID: 3802 }, { name: 'weird', dataTypeID: 999999 }])
  assert.deepEqual(columns[0], {
    name: 'id', ordinal: 1, nativeType: 'int4', logicalType: 'integer', nullable: true, editable: true, generated: false, identity: false,
  })
  assert.equal(columns[1]?.logicalType, 'json')
  assert.deepEqual(columns[2], {
    name: 'weird', ordinal: 3, nativeType: 'oid:999999', logicalType: 'unknown', nullable: true, editable: false, generated: false, identity: false,
  })
  assert.equal(columnFromField({ name: 'x', dataTypeID: 1007 }, 0).nativeType, '_int4')
  assert.equal(postgresQueryTypes.getTypeParser(1082)('2024-01-01'), '2024-01-01')
  assert.equal(postgresQueryTypes.getTypeParser(1184)('2024-01-01 00:00:00+00'), '2024-01-01 00:00:00+00')
  assert.equal(postgresQueryTypes.getTypeParser(114)('{"a":1}'), '{"a":1}')
  assert.equal(postgresQueryTypes.getTypeParser(1007)('{1,2}'), '{1,2}')
  assert.equal(postgresQueryTypes.getTypeParser(23)('42'), 42)
})

test('postgres value codec: encode binds canonical values as lossless driver parameters', () => {
  assert.equal(encodeCell({ kind: 'null' }), null)
  assert.equal(encodeCell({ kind: 'bool', value: true }), true)
  assert.equal(encodeCell({ kind: 'number', value: 1.5 }), 1.5)
  assert.equal(encodeCell(intCell('9007199254740993123')), '9007199254740993123')
  assert.equal(encodeCell({ kind: 'decimal', value: '1.250' }), '1.250')
  assert.equal(encodeCell(textCell('x')), 'x')
  assert.deepEqual(encodeCell({ kind: 'bytes', base64: 'AP8B', length: 3 }), Buffer.from([0, 255, 1]))
  assert.equal(encodeCell({ kind: 'temporal', subtype: 'date', value: '2024-01-01' }), '2024-01-01')
  assert.equal(encodeCell({ kind: 'json', raw: '{ "a": 1 }' }), '{ "a": 1 }', 'the server text is bound as written')
  assert.equal(encodeCell({ kind: 'float-special', value: 'NaN' }), 'NaN')
  assert.equal(encodeCell({ kind: 'float-special', value: '-Infinity' }), '-Infinity')
  const encoded = encodeCell({ kind: 'array', value: [intCell('5'), textCell('a"b\\c'), { kind: 'null' }] })
  assert.equal(typeof encoded, 'string')
  assert.deepEqual(parsePgArrayLiteral(encoded as string), [['5', 'a"b\\c', null]].flat())
  assert.throws(() => encodeCell({ kind: 'opaque', typeName: 'point', display: '(1,2)' }), /opaque/i)
  assert.throws(() => encodeCell({ kind: 'decimal', value: 'not-a-number' }), /decimal/i)
  assert.equal(pgArrayLiteralFromCells([intCell('1'), { kind: 'array', value: [textCell('x')] }]), '{"1",{"x"}}')
})

test('postgres dialect: identifiers, placeholders, cursor-eligible reads and safe preview literals', () => {
  assert.equal(quoteIdentifier('a"b'), '"a""b"')
  assert.equal(postgresDialect.qualify({ namespace: ['s"1'], name: 't' }), '"s""1"."t"')
  assert.equal(postgresDialect.qualify({ namespace: [], name: 't' }), '"t"')
  assert.equal(postgresDialect.placeholder(3), '$3')
  assert.throws(() => postgresDialect.placeholder(0))
  assert.equal(postgresDialect.paginateRead, undefined, 'a cursor product exposes no offset pagination hook')
  assert.equal(firstKeyword(' -- comment\n /* outer /* inner */ end */ ( SELECT 1'), 'SELECT')
  assert.equal(isCursorRead('SELECT 1'), true)
  assert.equal(isCursorRead('VALUES (1)'), true)
  assert.equal(isCursorRead('TABLE foo'), true)
  assert.equal(isCursorRead('WITH x AS (SELECT 1) SELECT * FROM x'), false)
  assert.equal(isCursorRead('EXPLAIN SELECT 1'), false)
  assert.equal(isCursorRead('SHOW server_version'), false)
  assert.equal(isCursorRead('INSERT INTO t VALUES (1) RETURNING *'), false)

  assert.equal(literal({ kind: 'null' }), 'NULL')
  assert.equal(literal({ kind: 'bool', value: false }), 'FALSE')
  assert.equal(literal({ kind: 'number', value: 1.5 }), '1.5')
  assert.equal(literal(intCell('9007199254740993123')), '9007199254740993123')
  assert.equal(literal(textCell("O'Brien'); DROP TABLE users; --")), "'O''Brien''); DROP TABLE users; --'")
  assert.equal(literal({ kind: 'json', raw: `{"a":"x'y"}` }), `'{"a":"x''y"}'`)
  assert.equal(pgArrayLiteralFromCells([{ kind: 'json', raw: '{"a":1}' }]), `{"{\\"a\\":1}"}`)
  assert.equal(literal({ kind: 'temporal', subtype: 'date', value: '2024-01-01' }), "'2024-01-01'")
  assert.equal(literal({ kind: 'bytes', base64: 'AP8B', length: 3 }), "decode('00ff01', 'hex')")
  assert.equal(literal({ kind: 'array', value: [intCell('1'), textCell('a b')] }), `'{"1","a b"}'`)
  assert.equal(literal({ kind: 'opaque', typeName: 'point', display: 'x' }), undefined)
  assert.equal(literal({ kind: 'float-special', value: 'NaN' }), `'NaN'::float8`)
})

test('postgres error classification: auth, permission, syntax, constraint, cancel, disconnect, transient, unsupported', () => {
  const check = (input: unknown, kind: DriverError['kind'], sqlState?: string) => {
    const classified = classifyError(input)
    assert.equal(classified.kind, kind, `${JSON.stringify(input)} -> ${JSON.stringify(classified)}`)
    if (sqlState !== undefined) { assert.equal(classified.sqlState, sqlState); assert.equal(classified.driverCode, sqlState) }
    return classified
  }
  check({ code: '28P01', message: 'password authentication failed' }, 'auth', '28P01')
  check({ code: '28000', message: 'no role' }, 'auth', '28000')
  check({ code: '42501', message: 'permission denied' }, 'permission', '42501')
  check({ code: '42601', message: 'syntax error' }, 'syntax', '42601')
check({ code: '42P01', message: 'undefined table' }, 'not-found', '42P01')
  check({ code: '23505', message: 'duplicate key' }, 'constraint', '23505')
  const cancelled = check({ code: '57014', message: 'canceling statement' }, 'cancelled', '57014')
  assert.equal(cancelled.retryable, false)
  for (const code of ['57P01', '57P02', '57P03', '08006']) check({ code, message: 'gone' }, 'disconnect', code)
  const reset = classifyError({ code: 'ECONNRESET', message: 'socket hang up' })
  assert.equal(reset.kind, 'disconnect')
  assert.equal(reset.driverCode, 'ECONNRESET')
  assert.equal(reset.sqlState, undefined)
  assert.equal(check({ code: '40001', message: 'serialization' }, 'transient', '40001').retryable, true)
  assert.equal(check({ code: '40P01', message: 'deadlock' }, 'transient', '40P01').retryable, true)
  check({ code: '0A000', message: 'not supported' }, 'unsupported', '0A000')
  check({ code: '25006', message: 'read-only transaction' }, 'permission', '25006')
  check({ code: '99999', message: 'custom' }, 'unknown', '99999')
  const passthrough = makeDriverError('timeout', 'custom timeout', { driverCode: 'DC_X', retryable: true })
  assert.deepEqual(classifyError(passthrough), { kind: 'timeout', message: 'custom timeout', driverCode: 'DC_X', retryable: true })
  assert.equal(classifyError(passthrough).retryable, true)
  // Unavailable-feature refusals carry their feature id through classification.
  assert.equal(classifyError(unsupportedFeature('planner.analyze')).featureId, 'planner.analyze')
  assert.equal(classifyError(Object.assign(new Error('aborted'), { name: 'AbortError' })).kind, 'cancelled')
  assert.equal(classifyError(Object.assign(new Error('slow'), { name: 'TimeoutError' })).kind, 'timeout')
  assert.equal(classifyError(new Error('Connection terminated unexpectedly')).kind, 'disconnect')
  assert.equal(classifyError(new Error('self-signed certificate in certificate chain')).kind, 'disconnect')
  for (const code of ['42P01', '42703', '42883', '3D000']) assert.equal(classifyError({ code, message: 'does not exist' }).kind, 'not-found', code)
})

test('postgres edit facet: parameterised INSERT/UPDATE/DELETE, safe previews and invalid requests', async () => {
  const columns: ColumnMetadata[] = [
    column('id', 'int4', 'integer', { ordinal: 1, nullable: false }),
    column('name', 'varchar', 'text', { ordinal: 2 }),
    column('full_name', 'text', 'text', { ordinal: 3, generated: true, editable: false }),
  ]
  const table = { namespace: ['public'], name: 'people', kind: 'table' as const }
  const rowIdentity = { columns: ['id'], kind: 'primary-key' as const }
  const base = { table, columns, rowIdentity }
  const insert = await postgresEditFacet.build({
    ...base,
    operation: { kind: 'insert', values: { id: intCell('7'), name: textCell("O'Brien") } },
  })
  assert.equal(insert.statements.length, 1)
  assert.equal(insert.statements[0]!.sql, 'INSERT INTO "public"."people" ("id", "name") VALUES ($1, $2)')
  assert.deepEqual(insert.statements[0]!.params, [intCell('7'), textCell("O'Brien")])
  assert.equal(insert.statements[0]!.preview, "INSERT INTO \"public\".\"people\" (\"id\", \"name\") VALUES (7, 'O''Brien')")
  assert.ok(insert.statements[0]!.summary.length > 0)

  const update = buildEditPlan({
    ...base, operation: { kind: 'update', key: { id: intCell('7') }, values: { name: textCell('new') } },
  }, postgresDialect)
  assert.equal(update.statements[0]!.sql, 'UPDATE "public"."people" SET "name" = $1 WHERE "id" = $2')
  assert.deepEqual(update.statements[0]!.params, [textCell('new'), intCell('7')])
  assert.equal(update.statements[0]!.preview, `UPDATE "public"."people" SET "name" = 'new' WHERE "id" = 7`)
  const deletion = buildEditPlan({
    ...base, operation: { kind: 'delete', key: { id: intCell('7') } },
  }, postgresDialect)
  assert.equal(deletion.statements[0]!.sql, 'DELETE FROM "public"."people" WHERE "id" = $1')
  assert.deepEqual(deletion.statements[0]!.params, [intCell('7')])
  assert.equal(deletion.statements[0]!.preview, 'DELETE FROM "public"."people" WHERE "id" = 7')

  const compositeColumns = [column('a', 'int4', 'integer', { nullable: false }), column('b', 'text', 'text', { nullable: false }), column('v', 'text', 'text')]
  const composite = buildEditPlan({
    table, columns: compositeColumns, rowIdentity: { columns: ['a', 'b'], kind: 'unique-key' },
    operation: { kind: 'update', key: { a: intCell('1'), b: textCell('x') }, values: { v: textCell("y'z") } },
  }, postgresDialect)
  assert.equal(composite.statements[0]!.sql, 'UPDATE "public"."people" SET "v" = $1 WHERE "a" = $2 AND "b" = $3')
  assert.deepEqual(composite.statements[0]!.params, [textCell("y'z"), intCell('1'), textCell('x')])
  assert.equal(composite.statements[0]!.preview, `UPDATE "public"."people" SET "v" = 'y''z' WHERE "a" = 1 AND "b" = 'x'`)
  assert.ok(!composite.statements[0]!.preview.includes('$1'))

  await assert.rejects(() => postgresEditFacet.build({ ...base, operation: { kind: 'insert', values: {} } }))
  await assert.rejects(() => postgresEditFacet.build({ ...base, operation: { kind: 'update', key: { id: intCell('7') }, values: {} } }))
  await assert.rejects(() => postgresEditFacet.build({ ...base, rowIdentity: { columns: [], kind: 'none' }, operation: { kind: 'delete', key: { id: intCell('7') } } }))
  await assert.rejects(() => postgresEditFacet.build({ ...base, operation: { kind: 'delete', key: { id: intCell('7'), name: textCell('x') } } }))
  await assert.rejects(() => postgresEditFacet.build({ ...base, operation: { kind: 'update', key: { name: textCell('x') }, values: { name: textCell('y') } } }))
  await assert.rejects(() => postgresEditFacet.build({ ...base, operation: { kind: 'insert', values: { full_name: textCell('x') } } }))
  await assert.rejects(() => postgresEditFacet.build({ ...base, operation: { kind: 'insert', values: { nope: textCell('x') } } }))
})

test('postgres edit facet: optimistic concurrency excludes json, xml and non-round-trippable cells but keeps jsonb', async () => {
  assert.equal(postgresComparable(column('payload', 'json', 'json')), false, 'json has no = operator')
  assert.equal(postgresComparable(column('doc', 'xml', 'text')), false, 'xml is catalogued as logical text but has no = operator')
  assert.equal(postgresComparable(column('docs', 'xml[]', 'array')), false)
  assert.equal(postgresComparable(column('payloads', 'json[]', 'array')), false)
  assert.equal(postgresComparable(column('meta', 'jsonb', 'json')), true, 'jsonb has an equality operator')
  assert.equal(postgresComparable(column('raw', 'bytea', 'bytes')), false)
  assert.equal(postgresComparable(column('mystery', 'mystery_type', 'unknown')), false)
  assert.equal(postgresComparable(column('name', 'character varying(64)', 'text')), true)
  assert.equal(postgresComparable(column('created_at', 'timestamp(6) without time zone', 'timestamp')), true)

  const columns: ColumnMetadata[] = [
    column('id', 'int4', 'integer', { ordinal: 1, nullable: false }),
    column('name', 'character varying(64)', 'text', { ordinal: 2 }),
    column('payload', 'json', 'json', { ordinal: 3 }),
    column('doc', 'xml', 'text', { ordinal: 4 }),
    column('meta', 'jsonb', 'json', { ordinal: 5 }),
    column('raw', 'bytea', 'bytes', { ordinal: 6 }),
    column('mystery', 'mystery_type', 'unknown', { ordinal: 7, editable: false }),
  ]
  const plan = await postgresEditFacet.build({
    table: { namespace: ['public'], name: 'items' },
    columns,
    rowIdentity: { kind: 'primary-key', columns: ['id'] },
    operation: {
      kind: 'update', key: { id: intCell('1') }, values: { name: textCell('new') },
      expected: {
        id: intCell('1'), name: textCell('old'), payload: { kind: 'json', raw: '{"a":1}' },
        doc: textCell('<x/>'), meta: { kind: 'json', raw: '{"b":2}' }, raw: { kind: 'bytes', base64: 'AP8B', length: 3 },
        mystery: { kind: 'opaque', typeName: 'mystery_type', display: '?' },
      },
    },
  })
  assert.equal(
    plan.statements[0]!.sql,
    'UPDATE "public"."items" SET "name" = $1 WHERE "id" = $2 AND "name" = $3 AND "meta" = $4',
    'only the key, the changed text column and comparable jsonb widen the optimistic WHERE',
  )
  assert.deepEqual(plan.statements[0]!.params.map((cell) => cell.kind), ['text', 'int64', 'text', 'json'])
})

test('postgres planner: EXPLAIN JSON parse, summary and analyze prefix', async () => {
  const calls: { sql: string; values?: readonly unknown[] }[] = []
  const plan = [{ Plan: { 'Node Type': 'Seq Scan', 'Total Cost': 42.5, 'Plan Rows': 10, 'Actual Rows': 4, 'Actual Total Time': 0.25 }, 'Execution Time': 0.5 }]
  const runner: QueryRunner = {
    async query(sql, values) {
      calls.push({ sql, values })
      return result([[JSON.stringify(plan)]], [{ name: 'QUERY PLAN', dataTypeID: 114 }])
    },
  }
  const planner = createPlannerFacet(runner)
  const estimated = await planner.explain('SELECT * FROM t', { analyze: false, signal: SIGNAL })
  assert.equal(calls[0]!.sql, 'EXPLAIN (FORMAT JSON) SELECT * FROM t')
  assert.equal(estimated.format, 'json')
  assert.ok(estimated.text.includes('\n  '))
  assert.deepEqual(estimated.summary, {
    totalCost: 42.5, estimatedRows: 10, actualRows: 4, actualTimeMs: 0.25,
    text: 'Total Cost: 42.5 · Plan Rows: 10 · Actual Rows: 4 · Actual Total Time: 0.25 ms',
  })
  assert.deepEqual(estimated.raw, plan)
  const analyzed = await planner.explain('SELECT 1', { analyze: true, signal: SIGNAL })
  assert.equal(calls[1]!.sql, 'EXPLAIN (ANALYZE, FORMAT JSON) SELECT 1')
  assert.equal(analyzed.format, 'json')
  assert.equal(summarizePostgresPlan(plan)?.totalCost, 42.5)
  assert.equal(summarizePostgresPlan({}), undefined)
})

test('postgres sessions facet: pg_stat_activity mapping, self flag, terminate-only kill semantics', async () => {
  const calls: { sql: string; values?: readonly unknown[] }[] = []
  const rows = [[101, 'alice', 'local', 'appdb', 'active', 'SELECT 1', 12.5], [4242, 'bob', '10.0.0.2', 'appdb', null, null, 3]]
  let killResult: unknown = true
  const runner: QueryRunner = {
    async query(sql, values) {
      calls.push({ sql, values })
      if (sql.includes('pg_stat_activity')) return result(rows)
      if (sql.includes('pg_terminate_backend')) return result([[killResult]])
      throw new Error(`unexpected SQL: ${sql}`)
    },
  }
  const admin = createSessionAdminFacet(runner, 4242)
  const list = await admin.list(SIGNAL)
  assert.equal(list.length, 2)
  assert.deepEqual(list[0], {
    id: 101, user: 'alice', host: 'local', namespace: 'appdb', command: 'active', state: 'active',
    elapsedSeconds: 12.5, statement: 'SELECT 1', self: false,
  })
  assert.equal(list[1]!.id, 4242)
  assert.equal(list[1]!.self, true)
  assert.equal(list[1]!.state, null)
  assert.equal(list[1]!.statement, null)
  await admin.kill(101, { mode: 'terminate' }, SIGNAL)
  assert.equal(calls.at(-1)!.sql, 'SELECT pg_terminate_backend($1)')
  assert.deepEqual(calls.at(-1)!.values, [101])
  await assert.rejects(() => admin.kill(4242, { mode: 'terminate' }, SIGNAL), (error: unknown) => (error as DriverError).driverCode === 'DC_SELF_KILL' && (error as DriverError).kind === 'permission')
  assert.equal(calls.filter((call) => call.sql.includes('pg_terminate_backend')).length, 1, 'self-kill never reaches the server')
  killResult = false
  await assert.rejects(() => admin.kill('101', { mode: 'terminate' }, SIGNAL), (error: unknown) =>
    (error as DriverError).kind === 'permission' && (error as DriverError).driverCode === 'DC_SESSION_NOT_TERMINATED')
  await assert.rejects(() => admin.kill('abc', { mode: 'terminate' }, SIGNAL), (error: unknown) => (error as DriverError).driverCode === 'DC_INVALID_SESSION_ID')
  // The manifest declares `modes: ['terminate']`; `cancel` refuses as an unsupported feature before any SQL runs.
  const before = calls.length
  await assert.rejects(() => admin.kill(101, { mode: 'cancel' }, SIGNAL), (error: unknown) =>
    (error as DriverError).kind === 'unsupported' && (error as DriverError).featureId === 'session.kill' && (error as DriverError).driverCode === 'DC_SESSION_KILL_MODE')
  await assert.rejects(() => admin.kill(4242, { mode: 'cancel' }, SIGNAL), (error: unknown) => (error as DriverError).kind === 'unsupported', 'the mode is checked before the self-kill guard')
  assert.equal(calls.length, before, 'an unsupported mode never reaches the server')
})

const CATALOG_COLUMN_ROWS: unknown[][] = [
  ['id', 1, 'integer', true, '', '', 'int4', 'b', null],
  ['name', 2, 'character varying(50)', false, '', '', 'varchar', 'b', null],
  ['full', 3, 'text', false, 's', '', 'text', 'b', null],
  ['seq', 4, 'bigint', true, '', 'a', 'int8', 'b', null],
  ['doc', 5, 'jsonb', false, '', '', 'jsonb', 'b', null],
  ['tags', 6, 'text[]', false, '', '', '_text', 'b', null],
  ['mystery', 7, 'mystery_type', false, '', '', 'mystery_type', 'e', null],
]
const CATALOG_INDEX_ROWS: unknown[][] = [
  ['people_pkey', true, true, 'btree', false, true, 1, 1, 'id', 'id'],
  ['people_name_key', false, true, 'btree', false, true, 1, 2, 'name', 'name'],
  ['people_lower_idx', false, false, 'btree', false, true, 1, 0, null, 'lower(name)'],
]

function catalogRunner(input: { indexes?: unknown[][]; relation?: unknown[][]; callLog?: { sql: string; values?: readonly unknown[] }[] } = {}): QueryRunner {
  return {
    async query(sql, values) {
      input.callLog?.push({ sql, values })
      if (sql.includes('obj_description(c.oid')) return result(input.relation ?? [[16384, 'r', 'people table', 'public', 'people']])
      if (sql.includes('FROM pg_attribute a JOIN pg_type t')) return result(CATALOG_COLUMN_ROWS)
      if (sql.includes('FROM pg_index ix')) return result(input.indexes ?? CATALOG_INDEX_ROWS)
      if (sql.includes('FROM pg_constraint con')) {
        return result([
          ['people_group_fk', 'group_id', 'public', 'groups', 'id', 1],
          ['people_group_fk', 'tenant_id', 'public', 'groups', 'tenant_id', 2],
        ])
      }
      if (sql.includes('pg_get_viewdef')) return result([['\n SELECT 1;\n']])
      if (sql.includes('pg_get_expr(d.adbin, d.adrelid)')) {
        return result([
          ['id', '', '', "nextval('people_id_seq'::regclass)"], ['name', '', '', null], ['full', '', 's', 'lower(name)'],
          ['seq', 'a', '', null], ['doc', '', '', null], ['tags', '', '', null], ['mystery', '', '', null],
        ])
      }
      return result([])
    },
  }
}

test('postgres catalog: describe maps columns, generated/identity flags, indexes, foreign keys and primary row identity', async () => {
  const catalog = createCatalogFacet(catalogRunner(), postgresDialect, { defaultNamespace: ['public'] })
  const described = await catalog.describe({ namespace: ['public'], name: 'people' }, SIGNAL)
  assert.deepEqual(described.ref, { namespace: ['public'], name: 'people', kind: 'table' })
  assert.equal(described.kind, 'table')
  assert.equal(described.comment, 'people table')
  const cols = new Map(described.columns.map((entry) => [entry.name, entry]))
  assert.deepEqual(cols.get('id'), {
    name: 'id', ordinal: 1, nativeType: 'integer', logicalType: 'integer', nullable: false, editable: true, generated: false, identity: false,
  })
  assert.equal(cols.get('name')?.nullable, true)
  assert.equal(cols.get('full')?.generated, true)
  assert.equal(cols.get('full')?.editable, false)
  assert.equal(cols.get('seq')?.identity, true)
  assert.equal(cols.get('seq')?.editable, true)
  assert.equal(cols.get('doc')?.logicalType, 'json')
  assert.equal(cols.get('tags')?.logicalType, 'array')
  assert.equal(cols.get('mystery')?.logicalType, 'unknown')
  assert.equal(cols.get('mystery')?.editable, false)
  assert.deepEqual(described.indexes.map((index) => [index.name, index.kind, columnsOf(index)]), [
    ['people_pkey', 'primary', ['id']],
    ['people_name_key', 'unique', ['name']],
    ['people_lower_idx', 'nonUnique', ['lower(name)']],
  ])
  assert.deepEqual(described.indexes[0]!.columns, [{ name: 'id', position: 1, direction: 'asc' }])
  assert.deepEqual(described.indexes[2]!.columns, [{ name: 'lower(name)', position: 1, direction: 'asc' }], 'an expression index keeps its expression as the column name')
  assert.deepEqual(described.checkConstraints, [])
  assert.deepEqual(described.triggers, [])
  assert.equal(described.indexes[0]?.method, 'btree')
  assert.equal(described.indexes[2]?.partial, undefined)
  assert.deepEqual(described.rowIdentity, { columns: ['id'], kind: 'primary-key' })
  assert.deepEqual(described.foreignKeys, [{
    name: 'people_group_fk', columns: ['group_id', 'tenant_id'],
    references: { namespace: ['public'], table: 'groups', columns: ['id', 'tenant_id'] },
  }])
})

test('postgres catalog: row identity falls back to a non-null unique key or none', async () => {
  const withoutPk = CATALOG_INDEX_ROWS.filter((row) => row[0] !== 'people_pkey')
  const nullableOnly = createCatalogFacet(catalogRunner({ indexes: withoutPk }), postgresDialect)
  assert.deepEqual((await nullableOnly.describe({ namespace: ['public'], name: 'people' }, SIGNAL)).rowIdentity, { columns: [], kind: 'none' })
  const withNotNullUnique = [...withoutPk, ['people_seq_key', false, true, 'btree', false, true, 1, 4, 'seq', 'seq']]
  const uniqueKey = createCatalogFacet(catalogRunner({ indexes: withNotNullUnique }), postgresDialect)
  const uniqueDescription = await uniqueKey.describe({ namespace: ['public'], name: 'people' }, SIGNAL)
  assert.deepEqual(uniqueDescription.rowIdentity, { columns: ['seq'], kind: 'unique-key' })
  assert.deepEqual(uniqueDescription.rowIdentityCandidates, [{ index: 'people_seq_key', columns: ['seq'] }])
  const partial = createCatalogFacet(catalogRunner({ indexes: [...withoutPk, ['people_seq_key', false, true, 'btree', true, true, 1, 4, 'seq', 'seq']] }), postgresDialect)
  assert.deepEqual((await partial.describe({ namespace: ['public'], name: 'people' }, SIGNAL)).rowIdentity, { columns: [], kind: 'none' })
  assert.equal((await partial.describe({ namespace: ['public'], name: 'people' }, SIGNAL)).rowIdentityCandidates, undefined)
})

test('postgres catalog: DDL uses pg_get_viewdef for views and quoted column definitions for tables', async () => {
  const viewCatalog = createCatalogFacet(catalogRunner({ relation: [[16384, 'v', '', 'public', 'v']] }), postgresDialect)
  assert.equal(await viewCatalog.ddl!({ namespace: ['public'], name: 'v', kind: 'view' }, SIGNAL), 'CREATE OR REPLACE VIEW "public"."v" AS\nSELECT 1;\n')
  const materialized = createCatalogFacet(catalogRunner({ relation: [[16384, 'm', '', 'public', 'mv']] }), postgresDialect)
  assert.equal(await materialized.ddl!({ namespace: ['public'], name: 'mv' }, SIGNAL), 'CREATE MATERIALIZED VIEW "public"."mv" AS\nSELECT 1;\n')
  const tableCatalog = createCatalogFacet(catalogRunner(), postgresDialect)
  const ddl = await tableCatalog.ddl!({ namespace: ['public'], name: 'people' }, SIGNAL)
  assert.match(ddl, /^CREATE TABLE "public"\."people" \(/)
  assert.ok(ddl.includes(`"id" integer DEFAULT nextval('people_id_seq'::regclass) NOT NULL`))
  assert.ok(ddl.includes('"full" text GENERATED ALWAYS AS (lower(name)) STORED'))
  assert.ok(ddl.includes('"seq" bigint GENERATED ALWAYS AS IDENTITY NOT NULL'))
  assert.ok(ddl.includes('PRIMARY KEY ("id")'))
})

test('postgres catalog: metadata queries bind every namespace/name/search/limit value', async () => {
  const calls: { sql: string; values?: readonly unknown[] }[] = []
  const runner: QueryRunner = {
    async query(sql, values) {
      calls.push({ sql, values })
      if (sql.includes('pg_stat_activity')) return result([])
      return result([])
    },
  }
  const catalog = createCatalogFacet(runner, postgresDialect)
  await catalog.namespaces(SIGNAL)
  assert.deepEqual(calls.at(-1)!.values, [])
  assert.ok(calls.at(-1)!.sql.includes('pg_toast') && calls.at(-1)!.sql.includes('pg_temp'))
  await catalog.objects(['pub"lic'], {}, SIGNAL)
  assert.deepEqual(calls.at(-1)!.values, ['pub"lic'])
  assert.ok(!calls.at(-1)!.sql.includes('pub"lic'))
  await catalog.routines!(["o'brien"], {}, SIGNAL)
  assert.deepEqual(calls.at(-1)!.values, ["o'brien"])
  assert.ok(!calls.at(-1)!.sql.includes("o'brien"))
  await assert.rejects(() => catalog.routineSource!({ namespace: ['pub"lic'], name: "weird'name" }, SIGNAL),
    (error: unknown) => /not found/.test((error as DriverError).message) && (error as DriverError).kind === 'not-found' && (error as DriverError).driverCode === 'DC_OBJECT_NOT_FOUND')
  assert.deepEqual(calls.at(-1)!.values, ['pub"lic', "weird'name", null])
  assert.ok(!calls.at(-1)!.sql.includes("weird'name"))
  const found = await catalog.search!('50%_\\', ['pub"lic'], 25, {}, SIGNAL)
  assert.deepEqual(found, [])
  const searchCall = calls.at(-1)!
  assert.ok(searchCall.sql.includes('ILIKE $1::text'))
  assert.ok(!searchCall.sql.includes('50%'))
  assert.deepEqual(searchCall.values, ['%50\\%\\_\\\\%', 'pub"lic', 25])
  assert.deepEqual(await catalog.search!('x', undefined, 0, {}, SIGNAL), [])
})

test('postgres catalog: namespaces are single-level paths and options.kinds filters objects, routines and search', async () => {
  const runner: QueryRunner = {
    async query(sql) {
      if (sql.includes('pg_namespace n WHERE')) return result([['public', true], ['app', false]])
      if (sql.includes('information_schema.tables')) return result([['users', 'table', 'public'], ['v_users', 'view', 'public'], ['mv', 'materialized-view', 'app']])
      if (sql.includes('FROM pg_proc p') && sql.includes('pg_get_function_identity_arguments')) return result([['public', 'add', 'f', 'integer, integer'], ['public', 'reset', 'p', '']])
      if (sql.includes('DISTINCT hits.name')) return result([['users', 'table', 'public'], ['add', 'function', 'public'], ['reset', 'procedure', 'public']])
      return result([])
    },
  }
  const catalog = createCatalogFacet(runner, postgresDialect)
  assert.deepEqual(await catalog.namespaces(SIGNAL), [{ path: ['public'], isDefault: true }, { path: ['app'], isDefault: false }])

  // The fake ignores the schema bind (the SQL filters it); the kind filter is applied by the facet.
  const all = await catalog.objects(['public'], {}, SIGNAL)
  assert.deepEqual(all.map((object) => [object.name, object.kind]), [['users', 'table'], ['v_users', 'view'], ['mv', 'materialized-view']])
  assert.deepEqual((await catalog.objects(['public'], { kinds: ['view'] }, SIGNAL)).map((object) => object.name), ['v_users'])
  assert.deepEqual(await catalog.objects(['public'], { kinds: ['sequence', 'trigger'] }, SIGNAL), [], 'PostgreSQL lists no sequences or triggers here')
  assert.deepEqual(await catalog.objects(['public'], { kinds: [] }, SIGNAL), [], 'an empty kinds list selects nothing')

  const routines = await catalog.routines!(['public'], {}, SIGNAL)
  assert.deepEqual(routines.map((routine) => [routine.name, routine.kind, routine.signature]), [['add', 'function', 'integer, integer'], ['reset', 'procedure', undefined]])
  assert.deepEqual((await catalog.routines!(['public'], { kinds: ['procedure'] }, SIGNAL)).map((routine) => routine.name), ['reset'])
  assert.deepEqual(await catalog.routines!(['public'], { kinds: ['package'] }, SIGNAL), [])

  const hits = await catalog.search!('user', ['public'], 10, {}, SIGNAL)
  assert.deepEqual(hits, [{ name: 'users', kind: 'table', schema: 'public' }, { name: 'add', kind: 'function', schema: 'public' }, { name: 'reset', kind: 'procedure', schema: 'public' }])
  assert.deepEqual((await catalog.search!('user', ['public'], 10, { kinds: ['table'] }, SIGNAL)).map((hit) => hit.name), ['users'])
  assert.deepEqual((await catalog.search!('user', ['public'], 10, { kinds: ['function', 'procedure'] }, SIGNAL)).map((hit) => hit.name), ['add', 'reset'])
})
