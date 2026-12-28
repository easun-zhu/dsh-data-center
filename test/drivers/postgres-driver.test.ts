import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { checkErrorSamples, checkLexicalSamples } from '@dsh-data-center/driver-sdk/contract'
import { isDriverError, unsupportedFeature, validateManifest } from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ColumnMetadata, DriverError, EditBuildRequest, LogicalType } from '@dsh-data-center/driver-sdk/wire'
import { columnsOf } from '@dsh-data-center/driver-sdk/wire'
import type { PostgresQueryResult, QueryRunner } from '../../packages/driver-postgres/src/client.ts'
import { createSessionAdminFacet, blockedPidsOf, waitEventOf } from '../../packages/driver-postgres/src/admin.ts'
import {
  createCatalogFacet, fkAction, indexDirection, normalizeSignature, parseRoutineName, partitionKey, partitionStrategy, triggerEvent, triggerTiming,
} from '../../packages/driver-postgres/src/catalog.ts'
import {
  columnFromField, columnsFromFields, decodeCell, encodeCell, limitCell, logicalTypeForUdtName, parsePgArrayLiteral, pgTypeInfo,
  typeInfoFromRow, typmodBounds, type PgTypeRow,
} from '../../packages/driver-postgres/src/codec.ts'
import { postgresQueryTypes } from '../../packages/driver-postgres/src/pg-types.ts'
import {
  createPostgresDialect, cursorPlan, cursorStatement, firstKeyword, isCursorRead, literal, pgArrayLiteralFromCells, postgresComparable, postgresDialect, quoteIdentifier,
} from '../../packages/driver-postgres/src/dialect.ts'
import { buildEditBatch, buildEditPlan, createPostgresEditFacet, postgresEditFacet } from '../../packages/driver-postgres/src/edit.ts'
import { classifyError, classifyFault, isTlsFailure, makeDriverError } from '../../packages/driver-postgres/src/errors.ts'
import * as plugin from '../../packages/driver-postgres/src/index.ts'
import { manifest, postgresProduct, DRIVER_ID, DRIVER_VERSION, PRODUCT_ID } from '../../packages/driver-postgres/src/manifest.ts'
import { createPlannerFacet, summarizePostgresPlan } from '../../packages/driver-postgres/src/planner.ts'
import { errorSamples, lexicalSamples } from './postgres-samples.ts'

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
function result(rows: unknown[][], fields: { name: string; dataTypeID: number }[] = [], extra: Partial<PostgresQueryResult> = {}): PostgresQueryResult {
  return { rows, fields, rowCount: rows.length, command: 'SELECT', ...extra }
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
  assert.deepEqual(product.features['result.continue'], { available: true, limits: { mode: 'cursor' } }, 'no nextResultSet: PostgreSQL has no multi-result statements')
  assert.deepEqual(product.features['transaction.managed'], {
    available: true,
    limits: { isolations: ['read-committed', 'repeatable-read', 'serializable'], savepoints: true, readOnlyBegin: true },
  })
  assert.deepEqual(product.features['session.kill'], { available: true, minServerVersion: '12', limits: { modes: ['cancel', 'terminate'] } })
  assert.deepEqual(product.features['data.edit'], { available: true, minServerVersion: '12', limits: { batchInsert: true } })
  // Features without a limits entry declare no limits.
  for (const id of ['query.execute', 'catalog.browse', 'catalog.routines', 'planner.estimated', 'planner.analyze']) {
    assert.equal(product.features[id]!.limits, undefined, id)
  }
  assert.deepEqual(product.namespaces, [{ key: 'schema', label: { zh: '模式', en: 'Schema' } }])
  assert.deepEqual(product.secretSlots.map((slot) => [slot.key, slot.required]), [['password', false]])

  const fields = new Map(product.fields.map((field) => [field.key, field]))
  assert.deepEqual([...fields.keys()], ['host', 'port', 'user', 'database', 'schema', 'ssl', 'sslCa', 'sslCert', 'sslKey'])
  assert.equal(fields.get('host')?.kind, 'text')
  assert.equal(fields.get('host')?.default, 'localhost')
  assert.equal(fields.get('host')?.required, true)
  assert.equal(fields.get('port')?.kind, 'integer')
  assert.equal(fields.get('port')?.min, 1)
  assert.equal(fields.get('port')?.max, 65535)
  assert.equal(fields.get('port')?.default, 5432)
  assert.equal(fields.get('user')?.required, true)
  assert.equal(fields.get('database')?.required, true)
  assert.equal(fields.get('schema')?.kind, 'text')
  assert.equal(fields.get('schema')?.role, 'database', 'the namespace level "schema" takes its default from this field')
  assert.equal(fields.get('schema')?.default, 'public')
  assert.equal(fields.get('ssl')?.kind, 'enum')
  assert.equal(fields.get('ssl')?.default, 'disabled', 'new connections disable TLS by default')
  assert.deepEqual(fields.get('ssl')?.options?.map((option) => option.value), ['disabled', 'prefer', 'require', 'verify-full'])
  const disabledLabel = fields.get('ssl')?.options?.find((option) => option.value === 'disabled')?.label
  assert.match(String(typeof disabledLabel === 'object' && disabledLabel !== null ? disabledLabel.zh : disabledLabel), /明文|不安全/)
  // The PEM files are ordinary paths (not secrets), shown only while TLS is enabled.
  for (const key of ['sslCa', 'sslCert', 'sslKey']) {
    assert.equal(fields.get(key)?.kind, 'path', key)
    assert.equal(fields.get(key)?.sensitive, false, key)
    assert.equal(fields.get(key)?.required, undefined, key)
    assert.deepEqual(fields.get(key)?.visibleWhen, { field: 'ssl', notEquals: 'disabled' }, key)
  }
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
  assert.deepEqual(authoring.lockingReadPatterns, ['\\bFOR\\s+(?:(?:NO\\s+)?KEY\\s+)?(?:UPDATE|SHARE)\\b'])
  const locking = new RegExp(authoring.lockingReadPatterns[0]!, 'i')
  for (const sql of ['SELECT 1 FOR UPDATE', 'SELECT 1 FOR NO KEY UPDATE', 'SELECT 1 FOR SHARE', 'SELECT 1 FOR KEY SHARE', 'SELECT 1 FOR KEY SHARE OF t NOWAIT']) {
    assert.ok(locking.test(sql), sql)
  }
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
  // The lexical sample table pins the shared splitter under this profile.
  assert.ok(lexicalSamples.length >= 30, `lexical samples: ${lexicalSamples.length}`)
  assert.deepEqual(checkLexicalSamples(authoring, lexicalSamples), [])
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
  const runtime = await plugin.contribution.load('postgres') as { connect: unknown; dialect?: unknown; valueCodec: unknown; classifyError: (error: unknown) => DriverError }
  assert.equal(typeof runtime.connect, 'function')
  assert.equal(runtime.dialect, undefined, 'apiVersion 3: the dialect lives on the session, not on the ProductRuntime')
  assert.equal(typeof runtime.valueCodec, 'object')
  // The runtime classifier answers the plain wire shape.
  const plain = runtime.classifyError(Object.assign(new Error('relation "t" does not exist'), { code: '42P01' }))
  assert.deepEqual(plain, { kind: 'not-found', message: 'relation "t" does not exist', retryable: false, driverCode: '42P01', sqlState: '42P01' })
  assert.equal(plain instanceof Error, false)
  await assert.rejects(() => plugin.contribution.load('mysql'))
})

test('postgres value codec: strict scalar decode keeps int64/decimal precision and temporal text', () => {
  const decode = (raw: unknown, nativeType: string, logicalType: LogicalType) => decodeCell(raw, column('c', nativeType, logicalType))
  assert.deepEqual(decode('9007199254740993123', 'int8', 'integer'), { kind: 'int64', value: '9007199254740993123' })
  assert.deepEqual(decode(21, 'int2', 'integer'), { kind: 'number', value: 21 })
  assert.deepEqual(decode('23', 'int4', 'integer'), { kind: 'number', value: 23 })
  assert.deepEqual(decode('12345678901234567890.123450', 'numeric', 'decimal'), { kind: 'decimal', value: '12345678901234567890.123450', scale: 6 })
  assert.deepEqual(decode('NaN', 'numeric', 'decimal'), { kind: 'opaque', typeName: 'numeric', display: 'NaN' }, 'numeric NaN has no decimal spelling')
  assert.deepEqual(decode(true, 'bool', 'bool'), { kind: 'bool', value: true })
  assert.deepEqual(decode('t', 'bool', 'bool'), { kind: 'bool', value: true })
  assert.deepEqual(decode(1.5, 'float4', 'number'), { kind: 'number', value: 1.5 })
  assert.deepEqual(decode('2.25', 'float8', 'number'), { kind: 'number', value: 2.25 })
  assert.deepEqual(decode(Buffer.from([0, 255, 1]), 'bytea', 'bytes'), { kind: 'bytes', base64: 'AP8B', length: 3 })
  assert.deepEqual(decode('\\x00ff01', 'bytea', 'bytes'), { kind: 'bytes', base64: 'AP8B', length: 3 })
  assert.deepEqual(decode('2024-02-29', 'date', 'date'), { kind: 'temporal', subtype: 'date', value: '2024-02-29' })
  assert.deepEqual(decode('2024-01-02 03:04:05.123456', 'timestamp', 'timestamp'), { kind: 'temporal', subtype: 'timestamp', value: '2024-01-02 03:04:05.123456' })
  assert.deepEqual(decode('2024-01-02 03:04:05+08', 'timestamptz', 'timestamptz'), { kind: 'temporal', subtype: 'timestamptz', value: '2024-01-02 03:04:05+08:00' })
  assert.deepEqual(decode('2024-01-02 03:04:05.123456+00', 'timestamptz', 'timestamptz'), { kind: 'temporal', subtype: 'timestamptz', value: '2024-01-02 03:04:05.123456+00:00' })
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

test('postgres value codec: arrays decode recursively; user types resolved from pg_type decode by kind', () => {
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

  // An unresolved OID is opaque and says why; a type nobody resolved is still unknown, never a text guess.
  assert.deepEqual(pgTypeInfo(999999), { oid: 999999, name: 'oid:999999', logicalType: 'unknown', unsupported: true })
  assert.deepEqual(decode('secret', 'oid:999999', 'unknown'), { kind: 'opaque', typeName: 'oid:999999', display: 'secret', reason: 'unsupported-type' })
  assert.deepEqual(decode({ x: 1 }, 'point', 'unknown'), { kind: 'opaque', typeName: 'point', display: '{"x":1}', reason: 'unsupported-type' })
  assert.deepEqual(decode('hello', 'uuid', 'text'), { kind: 'text', value: 'hello' })

  // pg_type rows → type info: enums and other base types read as text, composites / ranges / pseudo-types stay opaque,
  // domains take their base type, arrays wrap their element (resolved in dependency order).
  const lookup = (oid: number) => (oid === 1700 ? { oid, name: 'numeric', logicalType: 'decimal' as const } : oid === 23 ? { oid, name: 'int4', logicalType: 'integer' as const } : undefined)
  const row = (oid: number, name: string, kind: string, elementOid = 0, baseOid = 0): PgTypeRow => ({ oid, name, kind, elementOid, baseOid, schema: 'app' })
  assert.deepEqual(typeInfoFromRow(row(16390, 'mood', 'e'), lookup), { oid: 16390, name: 'mood', logicalType: 'text', schema: 'app' })
  assert.deepEqual(typeInfoFromRow(row(790, 'money', 'b'), lookup), { oid: 790, name: 'money', logicalType: 'text', schema: 'app' })
  assert.deepEqual(typeInfoFromRow(row(16391, 'amount', 'd', 0, 1700), lookup), {
    oid: 16391, name: 'amount', logicalType: 'decimal', baseName: 'numeric', schema: 'app',
    base: { oid: 1700, name: 'numeric', logicalType: 'decimal' },
  })
  assert.equal(typeInfoFromRow(row(16391, 'amount', 'd', 0, 1700), () => undefined), undefined, 'a domain waits for its base type')
  assert.deepEqual(typeInfoFromRow(row(16392, 'pair', 'c'), lookup), { oid: 16392, name: 'pair', logicalType: 'unknown', unsupported: true, schema: 'app' })
  assert.deepEqual(typeInfoFromRow(row(16393, 'floatrange', 'r'), lookup), { oid: 16393, name: 'floatrange', logicalType: 'unknown', unsupported: true, schema: 'app' })
  assert.equal(typeInfoFromRow(row(16394, 'record', 'p'), lookup)?.unsupported, true)
  const arrayInfo = typeInfoFromRow(row(16395, '_mood', 'b', 16390), (oid) => (oid === 16390 ? { oid, name: 'mood', logicalType: 'text' as const } : undefined))
  assert.deepEqual(arrayInfo, { oid: 16395, name: '_mood', logicalType: 'array', arrayElementOid: 16390, element: { oid: 16390, name: 'mood', logicalType: 'text' }, schema: 'app' })
  assert.equal(typeInfoFromRow(row(600, 'point', 'b', 701), lookup)?.logicalType, 'text', 'typelem alone does not make an array type')

  // Decoding with a resolved type: enum text, money text, composite opaque with a reason, enum array, composite array.
  const mood = { oid: 16390, name: 'mood', logicalType: 'text' as const }
  const pair = { oid: 16392, name: 'pair', logicalType: 'unknown' as const, unsupported: true }
  const enumColumn = column('mood', 'mood', 'text')
  assert.deepEqual(decodeCell('ok', enumColumn, mood), { kind: 'text', value: 'ok' })
  assert.deepEqual(decodeCell('$1,234.57', column('m', 'money', 'text'), { oid: 790, name: 'money', logicalType: 'text' }), { kind: 'text', value: '$1,234.57' })
  assert.deepEqual(decodeCell('(1,x)', column('p', 'pair', 'unknown'), pair), { kind: 'opaque', typeName: 'pair', display: '(1,x)', reason: 'unsupported-type' })
  assert.deepEqual(decodeCell('{ok,sad}', column('moods', '_mood', 'array'), arrayInfo), {
    kind: 'array', elementType: 'mood', value: [{ kind: 'text', value: 'ok' }, { kind: 'text', value: 'sad' }],
  })
  const pairArray = { oid: 16396, name: '_pair', logicalType: 'array' as const, arrayElementOid: 16392, element: pair }
  assert.deepEqual(decodeCell('{"(1,x)",NULL}', column('pairs', '_pair', 'array'), pairArray), {
    kind: 'array', elementType: 'pair', value: [{ kind: 'opaque', typeName: 'pair', display: '(1,x)', reason: 'unsupported-type' }, { kind: 'null' }],
  })
  // Without a resolved element type an array column still parses its literal and keeps text elements.
  assert.deepEqual(decode('{a,b}', '_mood', 'array'), { kind: 'array', value: [{ kind: 'text', value: 'a' }, { kind: 'text', value: 'b' }] })
  assert.deepEqual(decode('not an array', '_weird', 'array'), { kind: 'opaque', typeName: '_weird', display: 'not an array', reason: 'unsupported-type' })
})

test('postgres value codec: logical type mapping, field metadata (typmod, source) and the raw-text parsers', () => {
  assert.equal(logicalTypeForUdtName('int8'), 'integer')
  assert.equal(logicalTypeForUdtName('numeric'), 'decimal')
  assert.equal(logicalTypeForUdtName('_int4'), 'array')
  assert.equal(logicalTypeForUdtName('timestamptz'), 'timestamptz')
  assert.equal(logicalTypeForUdtName('uuid'), 'text')
  assert.equal(logicalTypeForUdtName('int4[]'), 'array')
  assert.equal(logicalTypeForUdtName('money'), 'unknown', 'by name alone only the built-in table answers; the session resolves money from pg_type')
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
  // RowDescription typmod: numeric(p,s) → precision + scale; varchar / bpchar (n) → length; bit(n) → length; timestamp(p) → precision.
  assert.deepEqual(typmodBounds('numeric', 655366), { precision: 10, scale: 2 })
  assert.deepEqual(typmodBounds('numeric', 786436), { precision: 12, scale: 0 })
  assert.deepEqual(typmodBounds('numeric', -1), {})
  assert.deepEqual(typmodBounds('varchar', 24), { length: 20 })
  assert.deepEqual(typmodBounds('bpchar', 9), { length: 5 })
  assert.deepEqual(typmodBounds('bit', 12), { length: 12 })
  assert.deepEqual(typmodBounds('timestamp', 3), { precision: 3 })
  assert.deepEqual(typmodBounds('interval', 2147418114), {}, 'interval typmods encode fields, not a precision')
  const typed = columnFromField({ name: 'amount', dataTypeID: 1700, dataTypeModifier: 655366, tableID: 16384, columnID: 3 }, 2,
    { source: { namespace: 'public', table: 'people', column: 'amount' } })
  assert.deepEqual(typed, {
    name: 'amount', ordinal: 3, nativeType: 'numeric', logicalType: 'decimal', nullable: true, editable: true, generated: false, identity: false,
    precision: 10, scale: 2, source: { namespace: 'public', table: 'people', column: 'amount' },
  })
  // Every text-format value arrives as the exact server text: pg's own parsers (point → {x,y}, int → number) never reshape it.
  assert.equal(postgresQueryTypes.getTypeParser(1082)('2024-01-01'), '2024-01-01')
  assert.equal(postgresQueryTypes.getTypeParser(1184)('2024-01-01 00:00:00+00'), '2024-01-01 00:00:00+00')
  assert.equal(postgresQueryTypes.getTypeParser(114)('{"a":1}'), '{"a":1}')
  assert.equal(postgresQueryTypes.getTypeParser(1007)('{1,2}'), '{1,2}')
  assert.equal(postgresQueryTypes.getTypeParser(23)('42'), '42')
  assert.equal(postgresQueryTypes.getTypeParser(600)('(1,2)'), '(1,2)')
  assert.equal(postgresQueryTypes.getTypeParser(17)('\\x00ff'), '\\x00ff')
})

test('postgres value codec: encode binds canonical values as lossless driver parameters; unbindable values are DriverFaults', () => {
  assert.equal(encodeCell({ kind: 'null' }), null)
  assert.equal(encodeCell({ kind: 'bool', value: true }), true)
  assert.equal(encodeCell({ kind: 'number', value: 1.5 }), 1.5)
  assert.equal(encodeCell(intCell('9007199254740993123')), '9007199254740993123')
  assert.equal(encodeCell({ kind: 'decimal', value: '1.250' }), '1.250')
  assert.equal(encodeCell(textCell('x')), 'x')
  assert.deepEqual(encodeCell({ kind: 'bytes', base64: 'AP8B', length: 3 }), Buffer.from([0, 255, 1]))
  assert.equal(encodeCell({ kind: 'temporal', subtype: 'date', value: '2024-01-01' }), '2024-01-01')
  assert.equal(encodeCell({ kind: 'json', raw: '{ "a": 12345678901234567890 }' }), '{ "a": 12345678901234567890 }', 'the server text is bound as written')
  assert.equal(encodeCell({ kind: 'float-special', value: 'NaN' }), 'NaN', 'PostgreSQL reads the float8 spellings as text input')
  assert.equal(encodeCell({ kind: 'float-special', value: '-Infinity' }), '-Infinity')
  const encoded = encodeCell({ kind: 'array', value: [intCell('5'), textCell('a"b\\c'), { kind: 'null' }] })
  assert.equal(typeof encoded, 'string')
  assert.deepEqual(parsePgArrayLiteral(encoded as string), [['5', 'a"b\\c', null]].flat())
  // Opaque values (alone or inside an array) are refused as `unsupported`, never silently bound as NULL.
  for (const value of [{ kind: 'opaque', typeName: 'point', display: '(1,2)' }, { kind: 'array', value: [{ kind: 'opaque', typeName: 'pair', display: '(1,x)' }] }] as CellValue[]) {
    assert.throws(() => encodeCell(value), (error: unknown) => isDriverError(error) && error.kind === 'unsupported' && error.driverCode === 'DC_OPAQUE_PARAMETER' && error.retryable === false)
  }
  assert.throws(() => encodeCell({ kind: 'decimal', value: 'not-a-number' }), (error: unknown) => isDriverError(error) && error.kind === 'data' && error.driverCode === 'DC_BAD_PARAM')
  assert.throws(() => encodeCell({ kind: 'int64', value: '1.5' }), (error: unknown) => isDriverError(error) && error.kind === 'data')
  assert.throws(() => encodeCell({ kind: 'number', value: Number.NaN }), (error: unknown) => isDriverError(error) && error.kind === 'data')
  assert.equal(pgArrayLiteralFromCells([intCell('1'), { kind: 'array', value: [textCell('x')] }]), '{"1",{"x"}}')
})

test('postgres dialect: identifiers, placeholders, cursor-eligible statements and safe preview literals', () => {
  assert.equal(quoteIdentifier('a"b'), '"a""b"')
  assert.equal(postgresDialect.qualify({ namespace: ['s"1'], name: 't' }), '"s""1"."t"')
  assert.equal(postgresDialect.qualify({ namespace: [], name: 't' }), '"t"')
  assert.equal(postgresDialect.placeholder(3), '$3')
  assert.throws(() => postgresDialect.placeholder(0))
  assert.equal(postgresDialect.paginateRead, undefined, 'a cursor product exposes no offset pagination hook')
  assert.equal(firstKeyword(' -- comment\n /* outer /* inner */ end */ ( SELECT 1'), 'SELECT')
  // Reads a portal can own.
  assert.equal(isCursorRead('SELECT 1'), true)
  assert.equal(isCursorRead('VALUES (1)'), true)
  assert.equal(isCursorRead('TABLE foo'), true)
  assert.equal(isCursorRead('(SELECT 1) UNION (SELECT 2)'), true, 'a parenthesised primary select')
  assert.equal(isCursorRead('WITH x AS (SELECT 1) SELECT * FROM x'), true)
  assert.equal(isCursorRead('WITH RECURSIVE t(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM t) SELECT sum(n) FROM t'), true)
  assert.equal(isCursorRead("WITH x AS (SELECT 1), y(a, b) AS NOT MATERIALIZED (SELECT 1, 2) SELECT y.a FROM y WHERE x = 1; -- ;"), true)
  assert.equal(cursorPlan('WITH x AS (SELECT 1) SELECT * FROM x'), 'read')
  assert.equal(cursorPlan('WITH x AS (INSERT INTO log VALUES (1) RETURNING id) SELECT * FROM x'), 'read', 'a data-modifying CTE runs to completion on its own')
  assert.equal(cursorPlan('INSERT INTO t VALUES (1) RETURNING id'), 'write')
  assert.equal(cursorPlan('UPDATE t SET a = 1 WHERE id = $1 RETURNING *'), 'write')
  assert.equal(cursorPlan('DELETE FROM t RETURNING *'), 'write')
  assert.equal(cursorPlan('MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DO NOTHING RETURNING t.*'), 'write')
  assert.equal(cursorPlan('WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x RETURNING id'), 'write')
  assert.equal(cursorPlan('WITH x AS (SELECT 1) UPDATE t SET a = x RETURNING a'), 'write')
  assert.equal(cursorStatement('WITH x AS (SELECT 1) SELECT * FROM x')?.keyword, 'SELECT')
  assert.equal(cursorStatement('WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x RETURNING id')?.keyword, 'INSERT')
  // Everything else stays on the ordinary path.
  assert.equal(isCursorRead('INSERT INTO t VALUES (1)'), false, 'DML without RETURNING yields no rows')
  assert.equal(isCursorRead('UPDATE t SET a = (SELECT max(x) FROM u WHERE u.id = t.id)'), false)
  assert.equal(isCursorRead('EXPLAIN SELECT 1'), false)
  assert.equal(isCursorRead('SHOW server_version'), false)
  assert.equal(isCursorRead('CREATE TABLE t (a int)'), false)
  assert.equal(isCursorRead('SELECT 1'), true)
  assert.equal(cursorPlan("SELECT 'unterminated"), undefined, 'text the lexer cannot read stays off the portal path')
  assert.equal(cursorPlan('WITH x AS (SELECT 1)'), undefined)
  assert.equal(cursorPlan(''), undefined)
  assert.equal(cursorPlan('-- only a comment'), undefined)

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

test('postgres error classification: the sample table plus details, plain runtime shape and the TLS test', () => {
  assert.ok(errorSamples.length >= 20, `error samples: ${errorSamples.length}`)
  assert.deepEqual(checkErrorSamples(classifyError, errorSamples), [])
  assert.equal(classifyError({ code: '57014', message: 'canceling statement due to user request' }).retryable, false)
  assert.equal(classifyError({ code: '57014', message: 'canceling statement due to statement timeout' }).retryable, true)
  // Server facts ride along; the position is a 1-based integer; the kind follows the shared SQLSTATE table with the PG overlay.
  const unique = classifyError({ code: '23505', message: 'duplicate key', constraint: 'people_name_key', table: 'people', detail: 'Key (name)=(x) already exists.' })
  assert.deepEqual(unique.details, { constraint: 'people_name_key', table: 'people' })
  assert.equal(unique.kind, 'constraint')
  assert.equal(classifyError({ code: '99999', message: 'custom' }).kind, 'data', 'a SQLSTATE-shaped code the tables do not know is still a statement failure, never unknown')
  assert.equal(classifyError({ code: 'XX000', message: 'internal' }).kind, 'transient')
  assert.equal(classifyError({ code: '2B000', message: 'invalid transaction termination' }).kind, 'data')
  assert.equal(classifyError({ code: 'HV000', message: 'fdw' }).kind, 'data')
  assert.equal(classifyError({ code: '57P04', message: 'database_dropped' }).kind, 'disconnect')
  assert.equal(classifyError({ code: '08P01', message: 'protocol violation' }).kind, 'syntax')
  assert.equal(classifyError({ code: '57P03', message: 'starting up' }).kind, 'transient')
  assert.equal(classifyError({ code: 'position: x' as string, message: 'weird' }).kind, 'unknown')
  // Faults keep their class for throwing (cause = native error); the runtime classifier answers plain objects.
  const native = Object.assign(new Error('syntax error'), { code: '42601', position: '7' })
  const fault = classifyFault(native)
  assert.equal(fault instanceof Error, true)
  assert.equal(fault, classifyFault(fault), 'an error that already is a DriverError passes through')
  assert.equal((fault as { cause?: unknown }).cause, native)
  assert.equal(fault.details?.position, 7)
  assert.deepEqual(classifyError(fault), { kind: 'syntax', message: 'syntax error', retryable: false, driverCode: '42601', sqlState: '42601', details: { position: 7 } })
  assert.equal(classifyError(fault) instanceof Error, false)
  const passthrough = makeDriverError('timeout', 'custom timeout', { driverCode: 'DC_X', retryable: true })
  assert.deepEqual(classifyError(passthrough), { kind: 'timeout', message: 'custom timeout', driverCode: 'DC_X', retryable: true })
  // Unavailable-feature refusals carry their feature id through classification.
  assert.equal(classifyError(unsupportedFeature('planner.analyze')).featureId, 'planner.analyze')
  assert.equal(classifyError(Object.assign(new Error('aborted'), { name: 'AbortError' })).kind, 'cancelled')
  assert.equal(classifyError(Object.assign(new Error('slow'), { name: 'TimeoutError' })).kind, 'timeout')
  assert.equal(classifyError(new Error('Connection terminated unexpectedly')).kind, 'disconnect')
  assert.equal(classifyError(new Error('self-signed certificate in certificate chain')).kind, 'disconnect')
  assert.equal(classifyError(undefined).kind, 'unknown')
  assert.equal(classifyError('a string').kind, 'unknown')
  // `prefer` falls back from a TLS refusal only.
  assert.equal(isTlsFailure(new Error('The server does not support SSL connections')), true)
  assert.equal(isTlsFailure(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })), true)
  assert.equal(isTlsFailure(Object.assign(new Error('bang'), { code: 'ERR_TLS_HANDSHAKE_TIMEOUT' })), true)
  assert.equal(isTlsFailure(Object.assign(new Error('password authentication failed'), { code: '28P01' })), false)
  assert.equal(isTlsFailure(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })), false)
  assert.equal(isTlsFailure(new Error('Connection terminated unexpectedly')), false)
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
  const bound = await planner.explain('SELECT $1::int AS n', {
    analyze: true, verbose: true, buffers: true, costs: false, params: [{ kind: 'number', value: 7 }], signal: SIGNAL,
  })
  assert.equal(calls[2]!.sql, 'EXPLAIN (ANALYZE, VERBOSE, BUFFERS, COSTS FALSE, FORMAT JSON) SELECT $1::int AS n')
  assert.deepEqual(calls[2]!.values, [7], 'bind parameters ride the same codec as execute')
  assert.equal(bound.format, 'json')
  const noBuffersWithoutAnalyze = await planner.explain('SELECT 1', { analyze: false, buffers: true, signal: SIGNAL })
  assert.equal(calls[3]!.sql, 'EXPLAIN (FORMAT JSON) SELECT 1', 'BUFFERS is only valid with ANALYZE')
  assert.equal(noBuffersWithoutAnalyze.format, 'json')
  assert.equal(summarizePostgresPlan(plan)?.totalCost, 42.5)
  assert.equal(summarizePostgresPlan({}), undefined)
})

test('postgres sessions facet: wait events, blockers, self flag, cancel and terminate modes', async () => {
  const calls: { sql: string; values?: readonly unknown[] }[] = []
  const rows = [[101, 'alice', 'local', 'appdb', 'active', 'SELECT 1', 12.5, 'Lock', 'transactionid'], [4242, 'bob', '10.0.0.2', 'appdb', null, null, 3, null, null], [7, 'carol', 'local', 'appdb', 'idle', null, 1, 'Client', 'ClientRead']]
  let killResult: unknown = 't'
  let blockersFail = false
  const runner: QueryRunner = {
    async query(sql, values) {
      calls.push({ sql, values })
      if (sql.includes('pg_stat_activity')) return result(rows)
      if (sql.includes('pg_blocking_pids(p.pid)')) {
        if (blockersFail) throw Object.assign(new Error('permission denied'), { code: '42501' })
        return result([[101, '{900,901}']])
      }
      if (sql.includes('pg_cancel_backend') || sql.includes('pg_terminate_backend')) return result([[killResult]])
      throw new Error(`unexpected SQL: ${sql}`)
    },
  }
  const admin = createSessionAdminFacet(runner, 4242)
  const list = await admin.list(SIGNAL)
  assert.equal(list.length, 3)
  assert.deepEqual(list[0], {
    id: 101, user: 'alice', host: 'local', namespace: 'appdb', command: 'active', state: 'active',
    elapsedSeconds: 12.5, statement: 'SELECT 1', self: false, waitEvent: 'Lock:transactionid', blockedBy: ['900', '901'],
  })
  // Blockers are resolved for lock waiters only (one bound query over their pids).
  assert.deepEqual(calls.at(-1)!.values, [[101]])
  assert.equal(list[1]!.id, 4242)
  assert.equal(list[1]!.self, true)
  assert.equal(list[1]!.state, null)
  assert.equal(list[1]!.statement, null)
  assert.equal(list[1]!.waitEvent, undefined, 'an active backend that is not waiting has no wait event')
  assert.equal(list[1]!.blockedBy, undefined)
  assert.equal(list[2]!.waitEvent, 'Client:ClientRead')
  // Without the privilege the listing is still useful, minus the blockers.
  blockersFail = true
  const withoutBlockers = await admin.list(SIGNAL)
  assert.equal(withoutBlockers[0]!.waitEvent, 'Lock:transactionid')
  assert.equal(withoutBlockers[0]!.blockedBy, undefined)

  blockersFail = false
  await admin.kill(101, { mode: 'cancel' }, SIGNAL)
  assert.equal(calls.at(-1)!.sql, 'SELECT pg_cancel_backend($1)')
  assert.deepEqual(calls.at(-1)!.values, [101])
  await admin.kill('101', { mode: 'terminate' }, SIGNAL)
  assert.equal(calls.at(-1)!.sql, 'SELECT pg_terminate_backend($1)')
  assert.deepEqual(calls.at(-1)!.values, [101])
  // Both modes refuse the workbench's own backend before any SQL reaches the server.
  const before = calls.length
  for (const mode of ['cancel', 'terminate'] as const) {
    await assert.rejects(() => admin.kill(4242, { mode }, SIGNAL), (error: unknown) => (error as DriverError).driverCode === 'DC_SELF_KILL' && (error as DriverError).kind === 'permission')
  }
  await assert.rejects(() => admin.kill('abc', { mode: 'terminate' }, SIGNAL), (error: unknown) => (error as DriverError).driverCode === 'DC_INVALID_SESSION_ID')
  await assert.rejects(() => admin.kill(101, { mode: 'restart' as never }, SIGNAL), (error: unknown) =>
    (error as DriverError).kind === 'unsupported' && (error as DriverError).featureId === 'session.kill' && (error as DriverError).driverCode === 'DC_SESSION_KILL_MODE')
  assert.equal(calls.length, before, 'a refused kill never reaches the server')
  // A false answer means the backend is gone (or idle for cancel): the session was not found.
  killResult = 'f'
  await assert.rejects(() => admin.kill(101, { mode: 'terminate' }, SIGNAL), (error: unknown) => (error as DriverError).kind === 'not-found' && (error as DriverError).driverCode === 'DC_SESSION_NOT_FOUND')
  await assert.rejects(() => admin.kill(101, { mode: 'cancel' }, SIGNAL), (error: unknown) => (error as DriverError).kind === 'not-found')
  killResult = null
  await assert.rejects(() => admin.kill(101, { mode: 'cancel' }, SIGNAL), (error: unknown) => (error as DriverError).kind === 'not-found')
  assert.deepEqual(blockedPidsOf('{1,2}'), ['1', '2'])
  assert.deepEqual(blockedPidsOf([3, 4]), ['3', '4'])
  assert.equal(blockedPidsOf('{}'), undefined)
  assert.equal(blockedPidsOf(null), undefined)
  assert.equal(waitEventOf('Lock', 'relation'), 'Lock:relation')
  assert.equal(waitEventOf(null, 'X'), 'X')
  assert.equal(waitEventOf('IO', null), 'IO')
  assert.equal(waitEventOf(null, null), undefined)
})

const CATALOG_COLUMN_ROWS: unknown[][] = [
  // attname, attnum, format_type, attnotnull, attgenerated, attidentity, udt_name, typtype, base_udt_name, base_typtype, typmod, comment, default
  ['id', 1, 'integer', true, '', '', 'int4', 'b', null, null, '-1', null, "nextval('people_id_seq'::regclass)"],
  ['name', 2, 'character varying(50)', false, '', '', 'varchar', 'b', null, null, '54', 'full name', null],
  ['full', 3, 'text', false, 's', '', 'text', 'b', null, null, '-1', null, 'lower(name)'],
  ['seq', 4, 'bigint', true, '', 'a', 'int8', 'b', null, null, '-1', null, null],
  ['doc', 5, 'jsonb', false, '', '', 'jsonb', 'b', null, null, '-1', null, null],
  ['tags', 6, 'text[]', false, '', '', '_text', 'b', null, null, '-1', null, null],
  ['mystery', 7, 'mystery_type', false, '', '', 'mystery_type', 'e', null, null, '-1', null, null],
  ['amount', 8, 'price', false, '', '', 'price', 'd', 'numeric', 'b', '786436', null, '0'],
]
const CATALOG_INDEX_ROWS: unknown[][] = [
  // index_name, primary, unique, method, partial, valid, ord, attnum, attname, column_def, indoption
  ['people_pkey', true, true, 'btree', false, true, 1, 1, 'id', 'id', '0'],
  ['people_name_key', false, true, 'btree', false, true, 1, 2, 'name', 'name', '1'],
  ['people_lower_idx', false, false, 'btree', false, true, 1, 0, null, 'lower(name)', '0'],
]
const CATALOG_FK_ROWS: unknown[][] = [
  ['people_group_fk', 'group_id', 'public', 'groups', 'id', 1, 'c', 'n'],
  ['people_group_fk', 'tenant_id', 'public', 'groups', 'tenant_id', 2, 'c', 'n'],
  ['people_plain_fk', 'other_id', 'public', 'others', 'id', 1, 'a', 'a'],
]
const CATALOG_OBJECT_ROWS: unknown[][] = [
  ['people', 'table', 'public', null, 'people table', '4'],
  ['people_id_seq', 'sequence', 'public', '{"dataType":"integer","start":1,"increment":1,"min":1,"max":2147483647,"cache":1,"cycle":false,"ownedBy":"people.id"}', null, null],
  ['people_log', 'trigger', 'public', '{"table":"people","timing":"AFTER","event":"INSERT OR UPDATE","enabled":"origin","function":"log_people"}', null, null],
  ['mood', 'type', 'public', '{"type":"enum","labels":["sad","ok"]}', 'moods', null],
]

function catalogRunner(input: {
  indexes?: unknown[][]; relation?: unknown[][]; objects?: unknown[][]; callLog?: { sql: string; values?: readonly unknown[] }[]
} = {}): QueryRunner {
  return {
    async query(sql, values) {
      input.callLog?.push({ sql, values })
      if (sql.includes('SELECT hits.name, hits.kind')) {
        // Mirror the SQL: kind filter first, then LIMIT (the driver now does both in one statement).
        const rows = input.objects ?? CATALOG_OBJECT_ROWS
        const selected = Array.isArray(values?.[3]) ? rows.filter((row) => (values[3] as unknown[]).includes(row[1])) : rows
        return result(typeof values?.[2] === 'number' ? selected.slice(0, values[2]) : selected)
      }
      if (sql.includes('obj_description(c.oid')) return result(input.relation !== undefined || values?.[1] === 'people' ? (input.relation ?? [[16384, 'r', 'people table', 'public', 'people']]) : [])
      if (sql.includes('FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid')) return result(CATALOG_COLUMN_ROWS)
      if (sql.includes('SELECT pg_get_indexdef(ix.indexrelid) FROM pg_index ix')) {
        return result([['CREATE INDEX people_name_desc ON public.people USING btree (name DESC NULLS LAST)']])
      }
      if (sql.includes('FROM pg_index ix')) return result(input.indexes ?? CATALOG_INDEX_ROWS)
      if (sql.includes('FROM pg_constraint con')) {
        if (sql.includes('SELECT con.conname, pg_get_constraintdef(con.oid, true) FROM pg_constraint con WHERE con.conrelid')) {
          return result([['people_balance_check', 'CHECK (balance >= 0)'], ['people_name_uniq', 'UNIQUE (name)']])
        }
        if (sql.includes("con.contype = 'f'")) return result(CATALOG_FK_ROWS)
        return result([['people_balance_check', 'CHECK (balance >= 0)']])
      }
      if (sql.includes('FROM pg_trigger t WHERE')) return result([['people_log', 20], ['people_guard', 80]])
      if (sql.includes('FROM pg_trigger t JOIN pg_class')) return result(values?.[1] === 'people_log' ? [[16390, 'public', 'people_log']] : [])
      if (sql.includes("c.relkind = 'S' LIMIT 1")) return result(values?.[1] === 'people_id_seq' ? [[16391, 'public', 'people_id_seq']] : [])
      if (sql.includes('FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE')) return result(values?.[1] === 'mood' ? [[16392, 'public', 'mood']] : [])
      if (sql.includes('FROM pg_partitioned_table pt WHERE')) return result([['r', 'RANGE (created_at)']])
      if (sql.includes('SELECT pg_get_partkeydef($1::oid)')) return result([['RANGE (created_at)']])
      if (sql.includes('FROM pg_foreign_table ft JOIN pg_foreign_server fs')) return result([['srv', '{table_name=remote_t}']])
      if (sql.includes('FROM pg_inherits i JOIN pg_class pc')) return result([])
      if (sql.includes('FROM pg_range r JOIN pg_type t ON t.oid = r.rngtypid')) return result([])
      if (sql.includes('pg_get_viewdef')) return result([['\n SELECT 1;\n']])
      if (sql.includes('pg_get_triggerdef')) return result([['CREATE TRIGGER people_log AFTER INSERT ON people FOR EACH ROW EXECUTE FUNCTION log_people()']])
      if (sql.includes('FROM pg_sequence s')) return result([['integer', '1', '1', '1', '2147483647', '1', 'f']])
      if (sql.includes('FROM pg_type t WHERE t.oid = $1::oid')) return result([['e', 'f', null, '0', null, '0']])
      if (sql.includes('FROM pg_enum e')) return result([['sad'], ['ok']])
      if (sql.includes('pg_get_expr(d.adbin, d.adrelid)')) {
        return result([
          ['id', '', '', "nextval('people_id_seq'::regclass)"], ['name', '', '', null], ['full', '', 's', 'lower(name)'],
          ['seq', 'a', '', null], ['doc', '', '', null], ['tags', '', '', null], ['mystery', '', '', null], ['amount', '', '', '0'],
        ])
      }
      if (sql.includes('pg_namespace n WHERE')) return result([['public', true], ['app', false]])
      return result([])
    },
  }
}

test('postgres catalog: describe maps columns (typmod, comment, default, domains, enums), indexes with directions, foreign keys with actions, checks, triggers and row identity', async () => {
  const catalog = createCatalogFacet(catalogRunner(), postgresDialect, { defaultNamespace: ['public'] })
  const described = await catalog.describe({ namespace: ['public'], name: 'people' }, SIGNAL)
  assert.deepEqual(described.ref, { namespace: ['public'], name: 'people', kind: 'table' })
  assert.equal(described.kind, 'table')
  assert.equal(described.comment, 'people table')
  const cols = new Map(described.columns.map((entry) => [entry.name, entry]))
  assert.deepEqual(cols.get('id'), {
    name: 'id', ordinal: 1, nativeType: 'integer', logicalType: 'integer', nullable: false, editable: true, generated: false, identity: false,
    defaultValue: "nextval('people_id_seq'::regclass)",
  })
  assert.equal(cols.get('name')?.nullable, true)
  assert.equal(cols.get('name')?.length, 50)
  assert.equal(cols.get('name')?.comment, 'full name')
  assert.equal(cols.get('full')?.generated, true)
  assert.equal(cols.get('full')?.editable, false)
  assert.equal(cols.get('full')?.defaultValue, undefined, 'a generation expression is not a default')
  assert.equal(cols.get('seq')?.identity, true)
  assert.equal(cols.get('seq')?.editable, true)
  assert.equal(cols.get('seq')?.defaultValue, undefined, 'an identity column has no DEFAULT clause')
  assert.equal(cols.get('doc')?.logicalType, 'json')
  assert.equal(cols.get('tags')?.logicalType, 'array')
  assert.equal(cols.get('mystery')?.logicalType, 'text', 'an enum reads as text')
  assert.equal(cols.get('mystery')?.editable, true)
  assert.deepEqual({ t: cols.get('amount')?.logicalType, p: cols.get('amount')?.precision, s: cols.get('amount')?.scale, d: cols.get('amount')?.defaultValue },
    { t: 'decimal', p: 12, s: 0, d: '0' }, 'a domain takes its base type and the typmod its base declares')
  assert.deepEqual(described.indexes.map((index) => [index.name, index.kind, columnsOf(index)]), [
    ['people_pkey', 'primary', ['id']],
    ['people_name_key', 'unique', ['name']],
    ['people_lower_idx', 'nonUnique', ['lower(name)']],
  ])
  assert.deepEqual(described.indexes[0]!.columns, [{ name: 'id', position: 1, direction: 'asc' }])
  assert.deepEqual(described.indexes[1]!.columns, [{ name: 'name', position: 1, direction: 'desc' }], 'indoption bit 0 is DESC')
  assert.deepEqual(described.indexes[2]!.columns, [{ name: 'lower(name)', position: 1, direction: 'asc' }], 'an expression index keeps its expression as the column name')
  assert.deepEqual(described.checkConstraints, [{ name: 'people_balance_check', expression: 'CHECK (balance >= 0)' }])
  assert.deepEqual(described.triggers, [{ name: 'people_log', timing: 'AFTER', event: 'INSERT OR UPDATE' }, { name: 'people_guard', timing: 'INSTEAD OF', event: 'UPDATE' }])
  assert.equal(described.partition, undefined)
  assert.equal(described.indexes[0]?.method, 'btree')
  assert.equal(described.indexes[2]?.partial, undefined)
  assert.deepEqual(described.rowIdentity, { columns: ['id'], kind: 'primary-key' })
  assert.deepEqual(described.foreignKeys, [{
    name: 'people_group_fk', columns: ['group_id', 'tenant_id'],
    references: { namespace: ['public'], table: 'groups', columns: ['id', 'tenant_id'] }, onDelete: 'CASCADE', onUpdate: 'SET NULL',
  }, {
    name: 'people_plain_fk', columns: ['other_id'], references: { namespace: ['public'], table: 'others', columns: ['id'] },
  }], 'NO ACTION (the default) is omitted; the other actions are spelled as the server spells them')
  assert.equal(indexDirection('1'), 'desc')
  assert.equal(indexDirection('3'), 'desc', 'NULLS FIRST lives in bit 1')
  assert.equal(indexDirection('2'), 'asc')
  assert.equal(indexDirection(null), 'asc')
  assert.equal(fkAction('r'), 'RESTRICT')
  assert.equal(fkAction('d'), 'SET DEFAULT')
  assert.equal(fkAction('a'), undefined)
})

test('postgres catalog: partitioned tables carry strategy and key; row identity falls back to a non-null unique key or none', async () => {
  const partitioned = createCatalogFacet(catalogRunner({ relation: [[16385, 'p', '', 'public', 'events']] }), postgresDialect)
  const description = await partitioned.describe({ namespace: ['public'], name: 'events' }, SIGNAL)
  assert.equal(description.kind, 'table')
  assert.deepEqual(description.partition, { strategy: 'RANGE', key: 'created_at' })
  assert.equal(partitionStrategy('l'), 'LIST')
  assert.equal(partitionStrategy('h'), 'HASH')
  assert.equal(partitionKey('RANGE (a, b)'), 'a, b')
  assert.equal(partitionKey('HASH (id)'), 'id')
  assert.equal(partitionKey(null), undefined)
  const foreign = createCatalogFacet(catalogRunner({ relation: [[16386, 'f', '', 'public', 'remote']] }), postgresDialect)
  assert.equal((await foreign.describe({ namespace: ['public'], name: 'remote' }, SIGNAL)).kind, 'foreign-table')
  assert.match(await foreign.ddl!({ namespace: ['public'], name: 'remote' }, SIGNAL), /^CREATE FOREIGN TABLE "public"\."remote" \(/)

  const withoutPk = CATALOG_INDEX_ROWS.filter((row) => row[0] !== 'people_pkey')
  const nullableOnly = createCatalogFacet(catalogRunner({ indexes: withoutPk }), postgresDialect)
  assert.deepEqual((await nullableOnly.describe({ namespace: ['public'], name: 'people' }, SIGNAL)).rowIdentity, { columns: [], kind: 'none' })
  const withNotNullUnique = [...withoutPk, ['people_seq_key', false, true, 'btree', false, true, 1, 4, 'seq', 'seq', '0']]
  const uniqueKey = createCatalogFacet(catalogRunner({ indexes: withNotNullUnique }), postgresDialect)
  const uniqueDescription = await uniqueKey.describe({ namespace: ['public'], name: 'people' }, SIGNAL)
  assert.deepEqual(uniqueDescription.rowIdentity, { columns: ['seq'], kind: 'unique-key' })
  assert.deepEqual(uniqueDescription.rowIdentityCandidates, [{ index: 'people_seq_key', columns: ['seq'] }])
  const partial = createCatalogFacet(catalogRunner({ indexes: [...withoutPk, ['people_seq_key', false, true, 'btree', true, true, 1, 4, 'seq', 'seq', '0']] }), postgresDialect)
  assert.deepEqual((await partial.describe({ namespace: ['public'], name: 'people' }, SIGNAL)).rowIdentity, { columns: [], kind: 'none' })
  assert.equal((await partial.describe({ namespace: ['public'], name: 'people' }, SIGNAL)).rowIdentityCandidates, undefined)
  await assert.rejects(() => createCatalogFacet(catalogRunner(), postgresDialect).describe({ namespace: ['public'], name: 'ghost' }, SIGNAL),
    (error: unknown) => (error as DriverError).kind === 'not-found' && (error as DriverError).driverCode === 'DC_OBJECT_NOT_FOUND' && /"public\.ghost" was not found/.test((error as DriverError).message))
})

test('postgres catalog: DDL for views, tables, triggers, sequences and types', async () => {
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
  assert.ok(ddl.includes('"amount" price DEFAULT 0'))
  assert.ok(ddl.includes('PRIMARY KEY ("id")'))

  // Triggers, sequences and user types are found by name when no relation answers; a quoted DDL text comes from the server.
  assert.equal(await tableCatalog.ddl!({ namespace: ['public'], name: 'people_log' }, SIGNAL), 'CREATE TRIGGER people_log AFTER INSERT ON people FOR EACH ROW EXECUTE FUNCTION log_people();\n')
  assert.equal(await tableCatalog.ddl!({ namespace: ['public'], name: 'people_id_seq', kind: 'sequence' }, SIGNAL),
    'CREATE SEQUENCE "public"."people_id_seq" AS integer INCREMENT BY 1 START WITH 1 MINVALUE 1 MAXVALUE 2147483647 CACHE 1 NO CYCLE;\n')
  assert.equal(await tableCatalog.ddl!({ namespace: ['public'], name: 'mood', kind: 'type' }, SIGNAL), 'CREATE TYPE "public"."mood" AS ENUM (\'sad\', \'ok\');\n')
  await assert.rejects(() => tableCatalog.ddl!({ namespace: ['public'], name: 'ghost' }, SIGNAL), (error: unknown) => (error as DriverError).kind === 'not-found')
  // The lookups bind every name.
  const log = { callLog: [] as { sql: string; values?: readonly unknown[] }[] }
  const runner = catalogRunner(log)
  const spy = createCatalogFacet(runner, postgresDialect)
  await spy.ddl!({ namespace: ["o'brien"], name: "weird'name" }, SIGNAL).catch(() => undefined)
  assert.ok(log.callLog.length >= 3)
  for (const call of log.callLog.slice(-3)) {
    assert.deepEqual(call.values, ["o'brien", "weird'name"])
    assert.ok(!call.sql.includes("weird'name"))
  }
})

test('postgres catalog: objects lists every kind with details, kinds filter applies to objects and search, namespaces are single-level', async () => {
  const runner: QueryRunner = {
    async query(sql) {
      if (sql.includes('SELECT hits.name, hits.kind')) return result(CATALOG_OBJECT_ROWS)
      if (sql.includes('pg_namespace n WHERE')) return result([['public', true], ['app', false]])
      if (sql.includes('FROM pg_proc p') && sql.includes('pg_get_function_identity_arguments')) return result([
        ['public', 'add', 'f', 'a integer, b integer'], ['public', 'add', 'f', 'a text, b text'], ['public', 'reset', 'p', ''],
      ])
      return result([])
    },
  }
  const catalog = createCatalogFacet(runner, postgresDialect)
  assert.deepEqual(await catalog.namespaces(SIGNAL), [{ path: ['public'], isDefault: true }, { path: ['app'], isDefault: false }])
  const all = await catalog.objects(['public'], {}, SIGNAL)
  assert.deepEqual(all.map((object) => [object.name, object.kind]), [['people', 'table'], ['people_id_seq', 'sequence'], ['people_log', 'trigger'], ['mood', 'type']])
  assert.deepEqual(all[0], { name: 'people', kind: 'table', schema: 'public', comment: 'people table', rowsEstimate: 4 })
  assert.deepEqual(all[1]!.details, { dataType: 'integer', start: 1, increment: 1, min: 1, max: 2147483647, cache: 1, cycle: false, ownedBy: 'people.id' })
  assert.deepEqual(all[2]!.details, { table: 'people', timing: 'AFTER', event: 'INSERT OR UPDATE', enabled: 'origin', function: 'log_people' })
  assert.deepEqual(all[3], { name: 'mood', kind: 'type', schema: 'public', details: { type: 'enum', labels: ['sad', 'ok'] }, comment: 'moods' })
  assert.deepEqual((await catalog.objects(['public'], { kinds: ['sequence', 'trigger'] }, SIGNAL)).map((object) => object.name), ['people_id_seq', 'people_log'])
  assert.deepEqual((await catalog.objects(['public'], { kinds: ['view', 'foreign-table'] }, SIGNAL)), [])
  assert.deepEqual(await catalog.objects(['public'], { kinds: [] }, SIGNAL), [], 'an empty kinds list selects nothing')

  const routines = await catalog.routines!(['public'], {}, SIGNAL)
  assert.deepEqual(routines.map((routine) => [routine.name, routine.kind, routine.signature]), [['add', 'function', 'a integer, b integer'], ['add', 'function', 'a text, b text'], ['reset', 'procedure', undefined]])
  assert.deepEqual((await catalog.routines!(['public'], { kinds: ['procedure'] }, SIGNAL)).map((routine) => routine.name), ['reset'])
  assert.deepEqual(await catalog.routines!(['public'], { kinds: ['package'] }, SIGNAL), [], 'PostgreSQL has no packages')

  const hits = await catalog.search!('people', ['public'], 10, {}, SIGNAL)
  assert.deepEqual(hits.map((hit) => [hit.name, hit.kind]), [['people', 'table'], ['people_id_seq', 'sequence'], ['people_log', 'trigger'], ['mood', 'type']])
  assert.deepEqual((await catalog.search!('people', ['public'], 10, { kinds: ['trigger'] }, SIGNAL)).map((hit) => hit.name), ['people_log'])
})

test('postgres catalog: metadata queries bind every namespace/name/pattern/limit value; routines resolve by identity signature', async () => {
  const calls: { sql: string; values?: readonly unknown[] }[] = []
  const runner: QueryRunner = {
    async query(sql, values) {
      calls.push({ sql, values })
      return result([])
    },
  }
  const catalog = createCatalogFacet(runner, postgresDialect)
  await catalog.namespaces(SIGNAL)
  assert.deepEqual(calls.at(-1)!.values, [])
  assert.ok(calls.at(-1)!.sql.includes('pg_toast') && calls.at(-1)!.sql.includes('pg_temp'))
  await catalog.objects(['pub"lic'], {}, SIGNAL)
  assert.deepEqual(calls.at(-1)!.values, ['pub"lic', null, null, null])
  assert.ok(!calls.at(-1)!.sql.includes('pub"lic'))
  assert.ok(calls.at(-1)!.sql.includes('hits.kind = ANY($4::text[])'), 'the kind filter is part of the same LIMIT statement')
  await catalog.routines!(["o'brien"], {}, SIGNAL)
  assert.deepEqual(calls.at(-1)!.values, ["o'brien"])
  assert.ok(!calls.at(-1)!.sql.includes("o'brien"))
  await assert.rejects(() => catalog.routineSource!({ namespace: ['pub"lic'], name: "weird'name" }, SIGNAL),
    (error: unknown) => (error as DriverError).kind === 'not-found' && (error as DriverError).driverCode === 'DC_OBJECT_NOT_FOUND' && /not found/.test((error as DriverError).message))
  assert.deepEqual(calls.at(-1)!.values, ['pub"lic', "weird'name", null])
  assert.ok(!calls.at(-1)!.sql.includes("weird'name"))
  const found = await catalog.search!('50%_\\', ['pub"lic'], 25, {}, SIGNAL)
  assert.deepEqual(found, [])
  const searchCall = calls.at(-1)!
  assert.ok(searchCall.sql.includes('hits.name ILIKE $2::text'))
  assert.ok(!searchCall.sql.includes('50%'))
  assert.deepEqual(searchCall.values, ['pub"lic', '%50\\%\\_\\\\%', 25, null])
  await catalog.search!('people', ['public'], 2, { kinds: ['trigger'] }, SIGNAL)
  assert.deepEqual(calls.at(-1)!.values, ['public', '%people%', 2, ['trigger']])
  assert.deepEqual(await catalog.search!('x', undefined, 0, {}, SIGNAL), [])

  // `name(signature)` picks one overload; names and modes in the identity arguments are ignored; ambiguity lists the candidates.
  const routineCalls: { sql: string; values?: readonly unknown[] }[] = []
  const overloads: QueryRunner = {
    async query(sql, values) {
      routineCalls.push({ sql, values })
      if (sql.includes('pg_get_functiondef')) {
        if (values?.[1] === 'add') return result([
          ['CREATE FUNCTION add(a integer, b integer) ...', 'f', 'public', 'add', 'a integer, b integer'],
          ['CREATE FUNCTION add(a text, b text) ...', 'f', 'public', 'add', 'a text, b text'],
        ])
        if (values?.[1] === 'pick') return result([['CREATE FUNCTION pick(vals VARIADIC text[]) ...', 'f', 'public', 'pick', 'VARIADIC vals text[]']])
        if (values?.[1] === 'noop') return result([['CREATE PROCEDURE noop() ...', 'p', 'public', 'noop', '']])
      }
      return result([])
    },
  }
  const routines = createCatalogFacet(overloads, postgresDialect)
  const bySignature = await routines.routineSource!({ namespace: ['public'], name: 'add(INTEGER, integer)' }, SIGNAL)
  assert.deepEqual(bySignature.ref, { namespace: ['public'], name: 'add(a integer, b integer)', kind: 'function' })
  assert.equal(bySignature.source, 'CREATE FUNCTION add(a integer, b integer) ...')
  assert.deepEqual((await routines.routineSource!({ namespace: ['public'], name: 'add(text, TEXT)' }, SIGNAL)).ref.name, 'add(a text, b text)')
  assert.deepEqual((await routines.routineSource!({ namespace: ['public'], name: 'pick(text[])' }, SIGNAL)).ref.name, 'pick(VARIADIC vals text[])')
  assert.deepEqual((await routines.routineSource!({ namespace: ['public'], name: 'noop()' }, SIGNAL)).ref, { namespace: ['public'], name: 'noop()', kind: 'procedure' })
  await assert.rejects(() => routines.routineSource!({ namespace: ['public'], name: 'add' }, SIGNAL), (error: unknown) =>
    (error as DriverError).kind === 'not-found' && /Candidates: add\(a integer, b integer\), add\(a text, b text\)\./.test((error as DriverError).message))
  await assert.rejects(() => routines.routineSource!({ namespace: ['public'], name: 'add(boolean)' }, SIGNAL), (error: unknown) =>
    (error as DriverError).kind === 'not-found' && /Candidates: add\(/.test((error as DriverError).message))
  await assert.rejects(() => routines.routineSource!({ namespace: ['public'], name: 'ghost' }, SIGNAL), (error: unknown) => (error as DriverError).kind === 'not-found')
  assert.deepEqual(routineCalls.at(-1)!.values, ['public', 'ghost', null])
  assert.deepEqual(parseRoutineName('"Weird Name"(integer, text)'), { name: 'Weird Name', signature: 'integer, text' })
  assert.deepEqual(parseRoutineName('plain'), { name: 'plain', signature: undefined })
  assert.deepEqual(parseRoutineName('f()'), { name: 'f', signature: '' })
  assert.equal(normalizeSignature('a INTEGER,  b  Text'), 'integer,text')
  assert.equal(normalizeSignature('double precision, timestamp without time zone'), 'doubleprecision,timestampwithouttimezone')
  assert.equal(normalizeSignature('x double precision'), 'doubleprecision')
  assert.equal(normalizeSignature(''), '')
  assert.equal(triggerTiming(2), 'BEFORE')
  assert.equal(triggerTiming(0), 'AFTER')
  assert.equal(triggerTiming(64), 'INSTEAD OF')
  assert.equal(triggerEvent(4 | 16), 'INSERT OR UPDATE')
  assert.equal(triggerEvent(8 | 32), 'DELETE OR TRUNCATE')
  assert.equal(triggerEvent(1), '')
})

test('postgres fixes: maxCellBytes cuts UTF-8 text/bytes only; unrenderable literals are undefined; negative scale and domain arrays decode', () => {
  const text: CellValue = { kind: 'text', value: 'aé€' }
  assert.deepEqual(limitCell(text, 4), { kind: 'text', value: 'aé', truncated: true }, 'never splits the 3-byte € (1 + 2 = 3 used, 4th byte falls inside the next char)')
  assert.deepEqual(limitCell(text, 3), { kind: 'text', value: 'aé', truncated: true })
  assert.deepEqual(limitCell(text, 6), text, 'a value within the limit is untouched (no truncated flag)')
  const bytes: Extract<CellValue, { kind: 'bytes' }> = { kind: 'bytes', base64: Buffer.from([1, 2, 3, 4]).toString('base64'), length: 4 }
  assert.deepEqual(limitCell(bytes, 2), { kind: 'bytes', base64: 'AQI=', length: 2, truncated: true })
  assert.equal(limitCell(bytes, 5), bytes)
  const json: CellValue = { kind: 'json', raw: '{"a":"ééé"}' }
  assert.equal(limitCell(json, 1), json, 'json is not a LOB: the raw text stays parseable')
  const opaqueArray: CellValue = { kind: 'array', value: [{ kind: 'opaque', typeName: 'pair', display: '(1,x)' }] }
  assert.equal(limitCell(opaqueArray, 1), opaqueArray)

  // A value the dialect cannot render returns undefined (the exporter writes NULL); it must not throw.
  assert.equal(literal({ kind: 'number', value: Number.NaN }), undefined)
  assert.equal(literal({ kind: 'number', value: Number.POSITIVE_INFINITY }), undefined)
  assert.equal(literal(opaqueArray), undefined)
  assert.equal(literal({ kind: 'array', value: [{ kind: 'array', value: [{ kind: 'opaque', typeName: 'pair', display: '?' }] }] }), undefined)
  assert.equal(literal({ kind: 'array', value: [{ kind: 'opaque', typeName: 'pair', display: '?' }] }), undefined)

  // standard_conforming_strings=off uses the always-backslash-escaping E'' form; on keeps plain quotes.
  const off = createPostgresDialect(false)
  const on = createPostgresDialect(true)
  assert.equal(off.literal({ kind: 'text', value: "a\\b'c" }), "E'a\\\\b''c'")
  assert.equal(on.literal({ kind: 'text', value: "a\\b'c" }), "'a\\b''c'")
  assert.equal(off.literal({ kind: 'json', raw: '{"p":"a\\\\b"}' }), `E'{"p":"a\\\\\\\\b"}'`)
  // A live flag makes the same object follow the session setting.
  let standard = true
  const live = createPostgresDialect(() => standard)
  assert.equal(live.literal({ kind: 'text', value: 'a\\b' }), "'a\\b'")
  standard = false
  assert.equal(live.literal({ kind: 'text', value: 'a\\b' }), "E'a\\\\b'")

  // Numeric typmod has a signed 11-bit scale since PG15: numeric(5,-2).
  assert.deepEqual(typmodBounds('numeric', (((5 << 16) | (-2 & 0x7ff)) + 4)), { precision: 5, scale: -2 })
  assert.deepEqual(typmodBounds('numeric', 655366), { precision: 10, scale: 2 }, 'positive scale is unchanged')

  // The element type of an array of a domain carries the domain's base decoder.
  const int4 = pgTypeInfo(23)
  const pos = typeInfoFromRow({ oid: 16391, name: 'pos', kind: 'd', elementOid: 0, baseOid: 23, schema: 'app' }, (oid) => (oid === 23 ? int4 : undefined))
  assert.equal(pos?.logicalType, 'integer')
  const posArray = typeInfoFromRow({ oid: 16395, name: '_pos', kind: 'b', elementOid: 16391, baseOid: 0, schema: 'app' }, (oid) => (oid === 16391 ? pos : undefined))
  assert.equal(posArray?.logicalType, 'array')
  assert.deepEqual(decodeCell('{1,2}', column('pos', '_pos', 'array'), posArray), {
    kind: 'array', elementType: 'pos', value: [{ kind: 'number', value: 1 }, { kind: 'number', value: 2 }],
  })
  // Opaque arrays are never bound (encoding still throws unsupported, only literal returns undefined).
  assert.throws(() => encodeCell({ kind: 'array', value: [{ kind: 'opaque', typeName: 'pair', display: '(1,x)' }] }), (error: unknown) =>
    isDriverError(error) && error.kind === 'unsupported')
})

test('postgres edit facet: buildBatch is the SDK multi-row INSERT with this dialect and hooks', async () => {
  const columns = [
    column('id', 'int4', 'integer', { ordinal: 1, nullable: false }),
    column('name', 'varchar', 'text', { ordinal: 2 }),
  ]
  const table = { namespace: ['public'], name: 'people', kind: 'table' as const }
  const request = (values: Record<string, CellValue>): EditBuildRequest => ({
    table, columns, rowIdentity: { columns: ['id'], kind: 'primary-key' }, operation: { kind: 'insert', values },
  })
  const requests = [request({ id: intCell('1'), name: textCell("O'Brien") }), request({ id: intCell('2'), name: textCell('b') })]
  const plan = buildEditBatch(requests, postgresDialect)
  assert.equal(plan.statements.length, 1)
  assert.equal(plan.statements[0]!.sql, 'INSERT INTO "public"."people" ("id", "name") VALUES ($1, $2), ($3, $4)')
  assert.deepEqual(plan.statements[0]!.params.map((cell) => cell.kind), ['int64', 'text', 'int64', 'text'])
  assert.equal(plan.statements[0]!.preview, `INSERT INTO "public"."people" ("id", "name") VALUES (1, 'O''Brien'), (2, 'b')`)
  assert.equal(postgresEditFacet.buildBatch !== undefined, true)
  assert.equal(createPostgresEditFacet(postgresDialect).buildBatch !== undefined, true)
  await assert.rejects(() => postgresEditFacet.buildBatch!([requests[0]!, { ...requests[1]!, table: { ...table, name: 'other' } }]),
    (error: unknown) => (error as DriverError).driverCode === 'DC_EDIT_BATCH_TABLE')
})

test('postgres catalog fixes: kind filter happens before LIMIT; multirange listed; DDL covers foreign tables, partitions, constraints/indexes and honours ref.kind', async () => {
  const rows: unknown[][] = [
    ['aaa_1', 'table', 'public', null, null, '1'],
    ['aaa_2', 'table', 'public', null, null, '1'],
    ['zzz_trigger', 'trigger', 'public', null, null, null],
  ]
  const calls: { sql: string; values?: readonly unknown[] }[] = []
  const searchable = createCatalogFacet(catalogRunner({ objects: rows, callLog: calls }), postgresDialect)
  const hits = await searchable.search!('x', ['public'], 2, { kinds: ['trigger'] }, SIGNAL)
  assert.deepEqual(hits.map((hit) => hit.name), ['zzz_trigger'], 'the SQL filter runs before LIMIT, so the trigger is not cut off')
  assert.deepEqual(calls.at(-1)!.values, ['public', '%x%', 2, ['trigger']])

  const tableCatalog = createCatalogFacet(catalogRunner(), postgresDialect)
  const tableDdl = await tableCatalog.ddl!({ namespace: ['public'], name: 'people' }, SIGNAL)
  assert.ok(tableDdl.includes('CHECK (balance >= 0)'), 'non-primary constraints are part of the table DDL')
  assert.ok(tableDdl.includes('CREATE INDEX people_name_desc ON public.people'), 'non-constraint indexes follow the table')

  const foreign = createCatalogFacet(catalogRunner({ relation: [[16386, 'f', '', 'public', 'remote']] }), postgresDialect)
  const foreignDdl = await foreign.ddl!({ namespace: ['public'], name: 'remote' }, SIGNAL)
  assert.match(foreignDdl, /^CREATE FOREIGN TABLE "public"\."remote" \(/)
  assert.ok(foreignDdl.includes(' SERVER "srv"'), 'a foreign table DDL must include SERVER')
  assert.ok(foreignDdl.includes(`OPTIONS ("table_name" 'remote_t')`))

  const partitioned = createCatalogFacet(catalogRunner({ relation: [[16385, 'p', '', 'public', 'events']] }), postgresDialect)
  const partitionedDdl = await partitioned.ddl!({ namespace: ['public'], name: 'events' }, SIGNAL)
  assert.ok(partitionedDdl.includes('PARTITION BY RANGE (created_at)'), 'a partitioned parent keeps its partition key')

  const base = catalogRunner({ relation: [[16387, 'r', '', 'public', 'events_2024']] })
  const child = createCatalogFacet({
    async query(sql, values) {
      if (sql.includes('FROM pg_inherits i JOIN pg_class pc')) return result([['public', 'events', "FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')"]])
      return base.query(sql, values)
    },
  }, postgresDialect)
  const childDdl = await child.ddl!({ namespace: ['public'], name: 'events_2024' }, SIGNAL)
  assert.equal(childDdl, `CREATE TABLE "public"."events_2024" PARTITION OF "public"."events" FOR VALUES FROM ('2024-01-01') TO ('2025-01-01');\n`)

  await assert.rejects(() => tableCatalog.ddl!({ namespace: ['public'], name: 'people', kind: 'trigger' }, SIGNAL),
    (error: unknown) => (error as DriverError).kind === 'not-found', 'an explicit kind is not shadowed by a same-named relation')
  assert.match(await tableCatalog.ddl!({ namespace: ['public'], name: 'people_log', kind: 'trigger' }, SIGNAL), /^CREATE TRIGGER people_log/)

  const multirangeCalls: { sql: string; values?: readonly unknown[] }[] = []
  const empty = createCatalogFacet({
    async query(sql, values) { multirangeCalls.push({ sql, values }); return result([]) },
  }, postgresDialect)
  await empty.objects(['public'], { kinds: ['type'] }, SIGNAL)
  assert.ok(multirangeCalls.at(-1)!.sql.includes("'r', 'm'"), 'multirange types participate in the object listing')
  assert.deepEqual(multirangeCalls.at(-1)!.values, ['public', null, null, ['type']])
})
