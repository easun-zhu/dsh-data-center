import assert from 'node:assert/strict'
import test from 'node:test'
import { validateManifest } from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { driverId, productId } from '@dsh-data-center/driver-sdk/wire'
import { checkErrorSamples, checkLexicalSamples, checkOutcome, runContractSuite } from '@dsh-data-center/driver-sdk/contract'
import { columnsFromFields, decodeRows, isGeneratedExtra, logicalTypeForDataType, valueCodec } from '../../packages/driver-mysql/src/codec.ts'
import { connectionOptionsFor, resolveConnectConfig, sslForTls, tlsMaterialFor } from '../../packages/driver-mysql/src/config.ts'
import { buildBatchEditWith, buildEdit, createDialectRuntime, dialectForSqlMode, dialectRuntime, literal, quoteIdentifier, quoteString } from '../../packages/driver-mysql/src/dialect.ts'
import { classifyMysqlError, DriverFault, errorDetails, isTlsHandshakeFailure, isWrapRefusal } from '../../packages/driver-mysql/src/errors.ts'
import * as plugin from '../../packages/driver-mysql/src/index.ts'
import { manifest, MYSQL_DRIVER_ID, MYSQL_DRIVER_VERSION } from '../../packages/driver-mysql/src/manifest.ts'
import { MYSQL_PROFILES, MYSQL_PRODUCT_IDS } from '../../packages/driver-mysql/src/profiles.ts'
import { createProductRuntime, loadProduct } from '../../packages/driver-mysql/src/runtime.ts'
import { analyzeOutcome, formatPlanTable, normalizeObPlanTable, planOutcomeFromLegacyTable } from '../../packages/driver-mysql/src/planner.ts'
import { MysqlSession, stringEscapesFromSqlMode } from '../../packages/driver-mysql/src/session.ts'
import {
  causesImplicitCommit, isolationFromSetTransaction, isPaginateCandidate, leadingKeyword, mainStatementOfWith, mysqlTransactionEffect, paginateRead,
  placeholderPositions, setsSqlMode,
} from '../../packages/driver-mysql/src/sql.ts'
import type { ProductManifest } from '@dsh-data-center/driver-sdk/wire'
import type { DriverSession } from '@dsh-data-center/driver-sdk/runtime'
import { errorSamples, lexicalSamples } from './mysql-samples.ts'

const FEATURE_IDS = [
  'query.execute', 'query.cancel', 'result.continue', 'transaction.managed', 'catalog.browse', 'catalog.ddl', 'catalog.routines',
  'catalog.search', 'planner.estimated', 'planner.analyze', 'session.list', 'session.kill', 'data.edit',
]

const INT: ColumnMetadata = {
  name: 'id', ordinal: 0, nativeType: 'BIGINT', logicalType: 'integer', nullable: false, editable: true, generated: false, identity: false,
}
const TEXT: ColumnMetadata = {
  name: 'name', ordinal: 1, nativeType: 'VARCHAR(64)', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false,
}
const JSON_COLUMN: ColumnMetadata = {
  name: 'doc', ordinal: 2, nativeType: 'JSON', logicalType: 'json', nullable: true, editable: true, generated: false, identity: false,
}

function text(value: string): CellValue { return { kind: 'text', value } }
function int(value: string): CellValue { return { kind: 'int64', value } }

test('mysql manifest: one apiVersion-3 pack with two products and all declared features known', () => {
  assert.equal(manifest.apiVersion, 3)
  assert.equal(manifest.id, MYSQL_DRIVER_ID)
  assert.equal(manifest.version, MYSQL_DRIVER_VERSION)
  assert.deepEqual(manifest.products.map((product) => product.id), ['mysql', 'oceanbase-mysql'])
  assert.deepEqual(validateManifest(manifest, new Set(FEATURE_IDS)), [])
  for (const product of manifest.products) {
    assert.deepEqual(Object.keys(product.features).sort(), [...FEATURE_IDS].sort())
    for (const [id, feature] of Object.entries(product.features)) assert.equal(feature.available, true, `${product.id}/${id}`)
    // `limits` appears only where the feature has facts to add; absent means none.
    assert.deepEqual(product.features['query.execute'].limits, { paramModes: ['in', 'out', 'inout'] }, 'CALL parameters may be OUT / INOUT')
    assert.deepEqual(product.features['planner.estimated'].limits, undefined)
    assert.deepEqual(product.features['data.edit'].limits, { batchInsert: true })
    assert.deepEqual(product.features['catalog.ddl'].limits, undefined)
    assert.deepEqual(product.features['query.cancel'].limits, { mode: 'protocol' })
    assert.deepEqual(product.features['result.continue'].limits, { mode: 'offset', nextResultSet: true })
    assert.deepEqual(product.features['transaction.managed'].limits, {
      isolations: ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'], savepoints: true, readOnlyBegin: true,
    })
    assert.deepEqual(product.features['session.kill'].limits, { modes: ['cancel', 'terminate'] })
    assert.deepEqual(product.namespaces, [{ key: 'database', label: '数据库', required: true }], 'the optional database option means the tab must pick a database before executing')
    assert.deepEqual(product.secretSlots.map((slot) => [slot.key, slot.required]), [['password', false]])
    const tls = product.fields.find((field) => field.key === 'tls')
    assert.deepEqual(tls?.options?.map((option) => option.value), ['disabled', 'prefer', 'require', 'verify-ca', 'verify-full'])
    for (const key of ['sslCa', 'sslCert', 'sslKey']) {
      const field = product.fields.find((candidate) => candidate.key === key)
      assert.equal(field?.kind, 'path', key)
      assert.deepEqual(field?.visibleWhen, { field: 'tls', notEquals: 'disabled' }, `${key}: only shown while TLS is enabled`)
    }
  }
})

test('mysql manifest: shared connection fields, Chinese labels, authoring v2 facts and product differences', () => {
  const [mysql, oceanbase] = manifest.products
  assert.ok(mysql !== undefined && oceanbase !== undefined)
  assert.equal(mysql.label, 'MySQL 数据库')
  assert.ok(String(oceanbase.label).includes('OceanBase'))
  assert.notEqual(mysql.description, oceanbase.description)
  for (const product of [mysql, oceanbase]) {
    const fields = new Map(product.fields.map((field) => [field.key, field]))
    assert.deepEqual(fields.get('host'), { ...fields.get('host'), kind: 'text', required: true, default: 'localhost' })
    assert.equal(fields.get('port')?.kind, 'integer')
    assert.equal(fields.get('port')?.min, 1)
    assert.equal(fields.get('port')?.max, 65535)
    assert.equal(fields.get('port')?.default, 3306)
    assert.equal(fields.get('user')?.required, true)
    assert.notEqual(fields.get('database')?.required, true)
    assert.equal(fields.get('tls')?.kind, 'enum')
    assert.equal(fields.get('tls')?.default, 'verify-full', 'TLS verifies the server by default')
    assert.deepEqual(fields.get('tls')?.options?.map((option) => option.value), ['disabled', 'prefer', 'require', 'verify-ca', 'verify-full'])
    assert.match(String(fields.get('tls')?.options?.find((option) => option.value === 'disabled')?.label), /明文|不安全|plaintext|unsafe/)
    const authoring = product.authoring
    assert.equal(authoring.version, 2)
    assert.deepEqual(authoring.lineComments, ['--', '#'])
    assert.deepEqual(authoring.lineCommentWhitespaceMarkers, ['--'])
    // `--` needs whitespace after it: `5--3` is subtraction, not a comment.
    assert.equal(authoring.lineCommentRequiresWhitespace, true)
    assert.deepEqual(authoring.blockComments, [{ start: '/*', end: '*/', nested: false }])
    // `/*! … */` bodies are executed by the server and must reach the statement skeleton.
    assert.deepEqual(authoring.executableComments, ['/*!'])
    // Without ANSI_QUOTES a double-quoted word is a string literal.
    assert.deepEqual(authoring.extraStringQuotes, ['"'])
    assert.deepEqual(authoring.escapeStringPrefixes, [])
    assert.equal(authoring.batchTerminator, '')
    assert.equal(authoring.identifierQuote, '`')
    assert.equal(authoring.stringEscape, 'backslash')
    assert.equal(authoring.supportsDollarQuote, false)
    assert.equal(authoring.editorLanguageId, 'mysql')
    // Stored-program blocks: `WHILE` is a block opener for MySQL because it closes with `END WHILE`.
    assert.deepEqual(authoring.blockOpeners, ['BEGIN', 'CASE', 'LOOP', 'IF', 'REPEAT', 'WHILE'])
    assert.deepEqual(authoring.routineObjectKeywords, ['PROCEDURE', 'FUNCTION', 'TRIGGER', 'EVENT'])
    assert.deepEqual(authoring.lockingReadPatterns, ['\\bFOR\\s+(?:NO\\s+KEY\\s+)?UPDATE\\b', '\\bFOR\\s+SHARE\\b', '\\bLOCK\\s+IN\\s+SHARE\\s+MODE\\b'])
    assert.deepEqual(authoring.writingReadPatterns, ['\\bINTO\\s+(?:OUTFILE|DUMPFILE)\\b', '\\bINTO\\s+TEMPORARY\\b'])
    assert.deepEqual(authoring.implicitCommitKeywords, [
      'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'RENAME', 'GRANT', 'REVOKE', 'LOAD', 'LOCK', 'UNLOCK',
      'ANALYZE', 'OPTIMIZE', 'REPAIR', 'FLUSH',
    ])
    // `SET` is mostly session variables; only `SET autocommit = 1` commits, which the shared rules know.
    assert.ok(!authoring.implicitCommitKeywords.includes('SET'))
    // MySQL spells temporal literals as bare text, intervals as ISO 8601 and JSON as a plain string.
    assert.deepEqual(authoring.literals, {
      booleanLiteral: 'integers', bytesLiteral: { kind: 'hex-string' }, arrayLiteral: 'json-text',
      timestampLiteral: 'bare', timestamptzLiteral: 'bare', intervalLiteral: 'iso-8601', jsonLiteral: 'text',
    })
    assert.equal(authoring.statementCategories['WITH'], 'read')
    assert.equal(authoring.statementCategories['SELECT'], 'read')
    assert.equal(authoring.statementCategories['SHOW'], 'read')
    assert.equal(authoring.statementCategories['EXPLAIN'], 'explain')
    for (const keyword of ['WITH', 'SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'TABLE', 'VALUES', 'INSERT', 'REPLACE', 'UPDATE', 'DELETE',
      'CREATE', 'ALTER', 'DROP', 'RENAME', 'TRUNCATE', 'GRANT', 'REVOKE', 'CALL', 'LOAD', 'DO', 'SET', 'USE', 'BEGIN', 'START', 'COMMIT',
      'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'XA', 'ANALYZE', 'OPTIMIZE', 'REPAIR', 'CHECK', 'FLUSH', 'KILL']) {
      assert.ok(keyword in authoring.statementCategories, `missing category ${keyword}`)
    }
    assert.ok(authoring.keywords.includes('SELECT'))
    assert.ok(authoring.keywords.includes('JOIN'))
    // The manifest's implicit-commit list and the session's manual mirror are one source of truth.
    assert.equal(causesImplicitCommit('LOAD DATA INFILE \'x\' INTO TABLE t'), true)
    assert.equal(causesImplicitCommit('CHECK TABLE t'), false)
  }
  assert.deepEqual(mysql.authoring, oceanbase.authoring)
  assert.deepEqual(mysql.features, oceanbase.features)
  assert.deepEqual(Object.keys(MYSQL_PROFILES), ['mysql', 'oceanbase-mysql'])
  assert.deepEqual([...MYSQL_PRODUCT_IDS], ['mysql', 'oceanbase-mysql'])
})

test('value codec: decode keeps integer/decimal precision and maps native families to canonical cells', () => {
  const bigint = { nativeType: 'BIGINT', logicalType: 'integer' as const }
  assert.deepEqual(valueCodec.decode('9007199254740993', bigint), { kind: 'int64', value: '9007199254740993' })
  assert.deepEqual(valueCodec.decode(-42, bigint), { kind: 'int64', value: '-42' })
  assert.deepEqual(valueCodec.decode(null, bigint), { kind: 'null' })
  assert.deepEqual(valueCodec.decode(undefined, bigint), { kind: 'null' })
  assert.deepEqual(valueCodec.decode('123.4500', { nativeType: 'DECIMAL(10,4)', logicalType: 'decimal' }), { kind: 'decimal', value: '123.4500' })
  assert.deepEqual(valueCodec.decode('3.5', { nativeType: 'DOUBLE', logicalType: 'number' }), { kind: 'number', value: 3.5 })
  assert.deepEqual(valueCodec.decode(1, { nativeType: 'BOOLEAN', logicalType: 'bool' }), { kind: 'bool', value: true })
  assert.deepEqual(valueCodec.decode('hello', { nativeType: 'VARCHAR', logicalType: 'text' }), { kind: 'text', value: 'hello' })

  const bytes = valueCodec.decode(Buffer.from('hi'), { nativeType: 'BLOB', logicalType: 'bytes' })
  assert.deepEqual(bytes, { kind: 'bytes', base64: 'aGk=', length: 2 })
  assert.deepEqual(valueCodec.decode('2024-01-02', { nativeType: 'DATE', logicalType: 'date' }),
    { kind: 'temporal', subtype: 'date', value: '2024-01-02' })
  assert.deepEqual(valueCodec.decode('2024-01-02 03:04:05.123', { nativeType: 'DATETIME(3)', logicalType: 'timestamp' }),
    { kind: 'temporal', subtype: 'timestamp', value: '2024-01-02 03:04:05.123' })
  assert.deepEqual(valueCodec.decode('12:34:56', { nativeType: 'TIME', logicalType: 'time' }),
    { kind: 'temporal', subtype: 'time', value: '12:34:56' })
  // JSON keeps the server's own text: a big integer is never rounded through a JS number, and a
  // parsed object (jsonStrings off) is re-serialised.
  assert.deepEqual(valueCodec.decode('{"a":[1,true,"x"]}', { nativeType: 'JSON', logicalType: 'json' }), { kind: 'json', raw: '{"a":[1,true,"x"]}' })
  assert.deepEqual(valueCodec.decode('{"id":12345678901234567890}', { nativeType: 'JSON', logicalType: 'json' }), { kind: 'json', raw: '{"id":12345678901234567890}' })
  assert.deepEqual(valueCodec.decode({ a: 1 }, { nativeType: 'JSON', logicalType: 'json' }), { kind: 'json', raw: '{"a":1}' })
  assert.deepEqual(valueCodec.decode(Buffer.from('[1,2]'), { nativeType: 'JSON', logicalType: 'json' }), { kind: 'json', raw: '[1,2]' })
  // IEEE specials arrive as float-special, never as null or a silent number.
  assert.deepEqual(valueCodec.decode(NaN, { nativeType: 'DOUBLE', logicalType: 'number' }), { kind: 'float-special', value: 'NaN' })
  assert.deepEqual(valueCodec.decode(Number.POSITIVE_INFINITY, { nativeType: 'DOUBLE', logicalType: 'number' }), { kind: 'float-special', value: 'Infinity' })
  const opaque = valueCodec.decode(7, { nativeType: 'MYSTERY', logicalType: 'unknown' })
  assert.deepEqual(opaque, { kind: 'opaque', typeName: 'MYSTERY', display: '7' })
  // A text that merely looks like a binary/JSON prefix stays text: no prefix guessing.
  assert.deepEqual(valueCodec.decode('hex:abcd', { nativeType: 'VARCHAR', logicalType: 'text' }), { kind: 'text', value: 'hex:abcd' })
})

test('value codec: encode produces bindable parameter values', () => {
  assert.equal(valueCodec.encode({ kind: 'null' }), null)
  assert.equal(valueCodec.encode({ kind: 'bool', value: true }), 1)
  assert.equal(valueCodec.encode({ kind: 'number', value: 1.5 }), 1.5)
  assert.equal(valueCodec.encode(int('9007199254740993')), '9007199254740993')
  assert.equal(valueCodec.encode({ kind: 'decimal', value: '12.30' }), '12.30')
  assert.equal(valueCodec.encode(text("a'b")), "a'b")
  assert.deepEqual(valueCodec.encode({ kind: 'bytes', base64: 'aGk=', length: 2 }), Buffer.from('hi'))
  assert.equal(valueCodec.encode({ kind: 'temporal', subtype: 'date', value: '2024-01-02' }), '2024-01-02')
  // The server's own text is bound verbatim, not parse-then-stringify.
  assert.equal(valueCodec.encode({ kind: 'json', raw: '{"a":1}' }), '{"a":1}')
  assert.equal(valueCodec.encode({ kind: 'json', raw: '{"id":12345678901234567890}' }), '{"id":12345678901234567890}')
  // MySQL has no bindable NaN / Infinity; the codec refuses instead of silently binding NULL.
  assert.throws(() => valueCodec.encode({ kind: 'float-special', value: 'NaN' }), (error: unknown) => error instanceof DriverFault && error.kind === 'unsupported')
})

test('column metadata from mysql2 fields: type codes, nullability, identity, binary charsets', () => {
  const columns = columnsFromFields([
    { name: 'id', type: 8, flags: 1 | 2 | 512 },
    { name: 'amount', type: 246, flags: 1 },
    { name: 'doc', type: 245, flags: 0 },
    { name: 'payload', type: 252, flags: 16 },
    { name: 'created_at', type: 12, flags: 1 },
    { name: 'label', type: 253, flags: 0 },
    { name: 'raw', type: 253, flags: 128, charsetNr: 63 },
  ])
  assert.deepEqual(columns.map((column) => column.logicalType), ['integer', 'decimal', 'json', 'bytes', 'timestamp', 'text', 'bytes'])
  assert.deepEqual(columns.map((column) => column.ordinal), [0, 1, 2, 3, 4, 5, 6])
  assert.equal(columns[0]?.nullable, false)
  assert.equal(columns[0]?.identity, true)
  assert.equal(columns[1]?.nullable, false)
  assert.equal(columns[5]?.nullable, true)
  assert.ok(columns.every((column) => column.generated === false && column.editable === true))
  assert.equal(columns[6]?.nativeType, 'VARBINARY')
  const unknownColumns = columnsFromFields([{ name: 'mystery', type: 999 }])
  assert.equal(unknownColumns[0]?.logicalType, 'unknown')
  assert.equal(unknownColumns[0]?.editable, false)
})

test('column metadata from mysql2 fields: declared bounds from columnLength / decimals, unsigned, and the table column a result column comes from', () => {
  // Widths as an 8.4 server sends them: DECIMAL(10,2) → 12, DECIMAL(7,0) → 8 signed / 7 unsigned, VARCHAR(20) utf8mb4 → 80,
  // DATETIME(3) → 26 with decimals 3, FLOAT(10,2) → 10 with decimals 2, plain DOUBLE → 22 with decimals 31.
  const columns = columnsFromFields([
    { name: 'amount', type: 246, columnLength: 12, decimals: 2, flags: 0, table: 'dc_t', orgTable: 'dc_t', orgName: 'amount', db: 'dc_s4' },
    { name: 'signed7', type: 246, columnLength: 8, decimals: 0, flags: 0 },
    { name: 'unsigned7', type: 246, columnLength: 7, decimals: 0, flags: 32 },
    { name: 'label', type: 253, columnLength: 80, decimals: 0, flags: 0, characterSet: 224, table: 'dc_t', orgTable: 'dc_t', orgName: 'label', db: 'dc_s4' },
    { name: 'created', type: 12, columnLength: 26, decimals: 3, flags: 128 },
    { name: 'ratio', type: 4, columnLength: 10, decimals: 2, flags: 0 },
    { name: 'ratio_free', type: 5, columnLength: 22, decimals: 31, flags: 0 },
    { name: 'big', type: 8, columnLength: 20, decimals: 0, flags: 32 },
    { name: 'nxt', type: 8, columnLength: 9, decimals: 0, flags: 129, table: '', orgTable: '', orgName: '', db: '' },
  ])
  assert.deepEqual(columns.map((column) => [column.name, column.precision, column.scale, column.length, column.unsigned]), [
    ['amount', 10, 2, undefined, undefined],
    ['signed7', 7, undefined, undefined, undefined],
    ['unsigned7', 7, undefined, undefined, true],
    ['label', undefined, undefined, 20, undefined],
    ['created', 3, undefined, undefined, undefined],
    ['ratio', 10, 2, undefined, undefined],
    ['ratio_free', undefined, undefined, undefined, undefined],
    ['big', undefined, undefined, undefined, true],
    ['nxt', undefined, undefined, undefined, undefined],
  ])
  assert.deepEqual(columns[0]?.source, { namespace: 'dc_s4', table: 'dc_t', column: 'amount' })
  assert.deepEqual(columns[3]?.source, { namespace: 'dc_s4', table: 'dc_t', column: 'label' })
  assert.equal(columns[8]?.source, undefined, 'an expression column has no table source')
  // A paged read wraps the statement in a derived table: the alias shows in `table`, the real origin in `orgTable`.
  const paged = columnsFromFields([{ name: 'id', type: 8, flags: 1, table: 'dc_page', orgTable: 'parent', orgName: 'id', db: 'dc_s4' }])
  assert.deepEqual(paged[0]?.source, { namespace: 'dc_s4', table: 'parent', column: 'id' })
  assert.equal(columnsFromFields([{ name: 'nxt', type: 8, flags: 1, table: 'dc_page', orgTable: '', orgName: 'nxt', db: '' }])[0]?.source, undefined)
})

test('catalog logical types and generated-column detection follow information_schema values', () => {
  assert.equal(logicalTypeForDataType('bigint', 'bigint(20) unsigned'), 'integer')
  assert.equal(logicalTypeForDataType('tinyint', 'tinyint(1)'), 'integer')
  assert.equal(logicalTypeForDataType('decimal', 'decimal(10,2)'), 'decimal')
  assert.equal(logicalTypeForDataType('json', 'json'), 'json')
  assert.equal(logicalTypeForDataType('varbinary', 'varbinary(16)'), 'bytes')
  assert.equal(logicalTypeForDataType('blob', 'blob'), 'bytes')
  assert.equal(logicalTypeForDataType('datetime', 'datetime(6)'), 'timestamp')
  assert.equal(logicalTypeForDataType('timestamp', 'timestamp'), 'timestamp')
  assert.equal(logicalTypeForDataType('time', 'time'), 'time')
  assert.equal(logicalTypeForDataType('date', 'date'), 'date')
  assert.equal(logicalTypeForDataType('varchar', 'varchar(20)'), 'text')
  assert.equal(logicalTypeForDataType('', ''), 'unknown')
  assert.equal(isGeneratedExtra('VIRTUAL GENERATED'), true)
  assert.equal(isGeneratedExtra('STORED GENERATED'), true)
  assert.equal(isGeneratedExtra('DEFAULT_GENERATED'), false)
  assert.equal(isGeneratedExtra('auto_increment'), false)
})

test('decodeRows uses columns and preserves row width', () => {
  const rows = decodeRows([['7', 'Ann', '{"ok":true}'], [8, null, null]], [INT, TEXT, JSON_COLUMN])
  assert.deepEqual(rows, [
    [int('7'), text('Ann'), { kind: 'json', raw: '{"ok":true}' }],
    [int('8'), { kind: 'null' }, { kind: 'null' }],
  ])
})

test('bounded reads: first-keyword scanning ignores comments; SELECT/VALUES/TABLE and WITH … SELECT paginate, WITH … DML does not', () => {
  assert.equal(leadingKeyword('  -- a comment\n SELECT 1'), 'SELECT')
  assert.equal(leadingKeyword('# comment\n/* block */ values row(1)'), 'VALUES')
  assert.equal(leadingKeyword('/* x */ TABLE t'), 'TABLE')
  assert.equal(leadingKeyword('(SELECT 1)'), undefined)
  assert.equal(leadingKeyword('WITH x AS (SELECT 1) SELECT * FROM x'), 'WITH')
  assert.equal(isPaginateCandidate('/* hint */ SELECT * FROM t'), true)
  assert.equal(isPaginateCandidate('VALUES ROW(1, 2)'), true)
  assert.equal(isPaginateCandidate('TABLE t'), true)
  assert.equal(isPaginateCandidate('WITH x AS (SELECT 1) SELECT * FROM x'), true, 'a CTE read nests as a derived table')
  assert.equal(isPaginateCandidate('WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s WHERE n < 3) SELECT n FROM s'), true)
  assert.equal(mainStatementOfWith('WITH c AS (SELECT 1) INSERT INTO t SELECT * FROM c'), 'INSERT')
  assert.equal(mainStatementOfWith('WITH c AS (SELECT 1) UPDATE t SET a = 1'), 'UPDATE')
  assert.equal(mainStatementOfWith('WITH c AS (SELECT 1) DELETE FROM t'), 'DELETE')
  assert.equal(mainStatementOfWith("WITH c AS (SELECT 'update' AS w) SELECT w FROM c"), 'SELECT', 'words inside the CTE body are at depth 1')
  assert.equal(mainStatementOfWith('WITH c AS (SELECT 1) SELECT * FROM c FOR UPDATE'), 'SELECT', 'a locking read is still a read')
  assert.equal(mainStatementOfWith('WITH c AS (SELECT 1) FOR UPDATE'), undefined, 'not a valid statement: no DML keyword')
  for (const sql of ['SHOW TABLES', 'EXPLAIN SELECT 1', 'DESCRIBE t', 'DESC t', 'INSERT INTO t VALUES (1)', 'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x', 'WITH x AS (SELECT 1) UPDATE t SET a = 1', 'UPDATE t SET a = 1', 'CALL p()']) {
    assert.equal(isPaginateCandidate(sql), false, sql)
  }
  assert.equal(paginateRead('SELECT * FROM t', 10, 0), 'SELECT * FROM (SELECT * FROM t) AS `dc_page` LIMIT 11 OFFSET 0')
  assert.equal(paginateRead('SELECT 1;', 99, 20), 'SELECT * FROM (SELECT 1) AS `dc_page` LIMIT 100 OFFSET 20')
  assert.equal(paginateRead("SELECT ';' AS x", 2, 3), "SELECT * FROM (SELECT ';' AS x) AS `dc_page` LIMIT 3 OFFSET 3")
  // A trailing line comment would swallow the wrapper's `) AS dc_page LIMIT …`: a newline is added first.
  assert.equal(paginateRead('SELECT 1 -- note', 1, 0), 'SELECT * FROM (SELECT 1 -- note\n) AS `dc_page` LIMIT 2 OFFSET 0')
  // The `;` is inside the `#` comment, so it is not a statement terminator: only the wrapper's
  // newline is added, and the commented semicolon stays in the server's comment.
  assert.equal(paginateRead('SELECT 1 # note;', 1, 0), 'SELECT * FROM (SELECT 1 # note;\n) AS `dc_page` LIMIT 2 OFFSET 0')
  assert.equal(paginateRead('SELECT 1 -- note\n', 1, 0), 'SELECT * FROM (SELECT 1 -- note\n) AS `dc_page` LIMIT 2 OFFSET 0', 'a comment that already ends its line is left alone')
  assert.equal(paginateRead("SELECT '-- not a comment'", 1, 0), "SELECT * FROM (SELECT '-- not a comment') AS `dc_page` LIMIT 2 OFFSET 0")
  assert.equal(paginateRead('WITH c AS (SELECT 1) SELECT * FROM c', 2, 0), 'SELECT * FROM (WITH c AS (SELECT 1) SELECT * FROM c) AS `dc_page` LIMIT 3 OFFSET 0')
  assert.throws(() => paginateRead('SELECT 1', -1, 0), RangeError)
  assert.throws(() => paginateRead('SELECT 1', 1, -3), RangeError)
  assert.throws(() => paginateRead('SELECT 1', 1.5, 0), RangeError)
})

test('placeholder positions skip strings, quoted identifiers and comments; sql_mode / isolation statements are recognised', () => {
  assert.deepEqual(placeholderPositions('CALL p(?, "?", @x, ?) -- ?'), [7, 19])
  assert.deepEqual(placeholderPositions("SELECT '?', `a?b`, ?"), [19])
  assert.deepEqual(placeholderPositions('SELECT /* ? */ 1 # ?'), [])
  assert.equal(setsSqlMode("SET SESSION sql_mode = 'STRICT_TRANS_TABLES'"), true)
  assert.equal(setsSqlMode("SET @@sql_mode = 'NO_BACKSLASH_ESCAPES'"), true)
  assert.equal(setsSqlMode("SET sql_mode = ''"), true)
  assert.equal(setsSqlMode("SET SESSION TRANSACTION ISOLATION LEVEL SERIALIZABLE"), false)
  assert.equal(setsSqlMode('SET NAMES utf8mb4'), false)
  assert.deepEqual(isolationFromSetTransaction('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE'), { scope: 'next', level: 'serializable' })
  assert.deepEqual(isolationFromSetTransaction('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED'), { scope: 'session', level: 'read-committed' })
  assert.deepEqual(isolationFromSetTransaction("SET @@session.transaction_isolation = 'REPEATABLE-READ'"), { scope: 'session', level: 'repeatable-read' })
  assert.equal(isolationFromSetTransaction('SET GLOBAL TRANSACTION ISOLATION LEVEL SERIALIZABLE'), undefined, 'a global change does not touch this session')
  assert.equal(isolationFromSetTransaction('SET TRANSACTION ISOLATION LEVEL SNAPSHOT'), undefined)
})

test('sql_mode fact and manual transaction transitions', () => {
  assert.equal(stringEscapesFromSqlMode('STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES'), 'standard')
  assert.equal(stringEscapesFromSqlMode('STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION'), 'backslash')
  assert.equal(mysqlTransactionEffect('BEGIN'), 'begin')
  assert.equal(mysqlTransactionEffect('SELECT 1'), 'unchanged')
  assert.equal(mysqlTransactionEffect('CREATE TABLE t (id int)'), 'end')
  assert.equal(mysqlTransactionEffect('CREATE TEMPORARY TABLE t (id int)'), 'unchanged')
  assert.equal(mysqlTransactionEffect('DROP TEMPORARY TABLE t'), 'unchanged')
  assert.equal(mysqlTransactionEffect('ROLLBACK TO SAVEPOINT s1'), 'unchanged')
  assert.equal(mysqlTransactionEffect('ROLLBACK'), 'end')
  assert.equal(mysqlTransactionEffect('COMMIT'), 'end')
  assert.equal(mysqlTransactionEffect('COMMIT AND CHAIN'), 'begin')
  assert.equal(mysqlTransactionEffect('START TRANSACTION'), 'begin')
  assert.equal(mysqlTransactionEffect('SET autocommit = 1'), 'end')
  assert.equal(mysqlTransactionEffect('SET autocommit = 0'), 'unchanged')
  assert.equal(causesImplicitCommit('ALTER TABLE t ADD c int'), true)
  assert.equal(causesImplicitCommit('CREATE TEMPORARY TABLE t (id int)'), false)
})

test('dialect: quoting, placeholders and safe literal previews', () => {
  assert.equal(quoteIdentifier('a`b'), '`a``b`')
  assert.equal(dialectRuntime.qualify({ namespace: ['db', 'sch'], name: 't' }), '`db`.`sch`.`t`')
  assert.equal(dialectRuntime.placeholder(0), '?')
  assert.equal(dialectRuntime.placeholder(7), '?')
  assert.equal(literal({ kind: 'null' }), 'NULL')
  assert.equal(literal({ kind: 'bool', value: true }), 'TRUE')
  assert.equal(literal({ kind: 'int64', value: '9007199254740993' }), '9007199254740993')
  assert.equal(literal({ kind: 'decimal', value: '12.30' }), '12.30')
  assert.equal(literal(text("O'Brien")), "'O''Brien'")
  assert.equal(literal(text('a\\b\nc')), "'a\\\\b\\nc'")
  assert.equal(literal({ kind: 'bytes', base64: 'aGk=', length: 2 }), "X'6869'")
  assert.equal(literal({ kind: 'json', raw: '{"a":1}' }), `'{"a":1}'`)
  // The server's own text is rendered verbatim: a big integer never passes through a JS number.
  assert.equal(literal({ kind: 'json', raw: '{"id":12345678901234567890}' }), `'{"id":12345678901234567890}'`)
  assert.equal(literal({ kind: 'opaque', typeName: 'X', display: 'x' }), undefined)
  assert.equal(literal({ kind: 'float-special', value: 'Infinity' }), undefined)
})

test('dialect: the session-bound runtime escapes strings the way sql_mode allows', () => {
  assert.equal(quoteString("O'Brien\\x\n"), "'O''Brien\\\\x\\n'")
  assert.equal(quoteString("O'Brien\\x\n", 'standard'), "'O''Brien\\x\n'", 'NO_BACKSLASH_ESCAPES: only the quote doubles, control characters travel raw')
  const standard = dialectForSqlMode('STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES')
  const backslash = dialectForSqlMode('STRICT_TRANS_TABLES')
  assert.equal(backslash.literal(text("a\\b")), "'a\\\\b'")
  assert.equal(standard.literal(text("a\\b")), "'a\\b'")
  assert.equal(standard.literal(text("it's")), "'it''s'")
  assert.equal(standard.literal({ kind: 'json', raw: '{"a":"q\\\\b"}' }), `'{"a":"q\\\\b"}'`)
  assert.equal(standard.paginateRead?.('SELECT 1', 1, 0), 'SELECT * FROM (SELECT 1) AS `dc_page` LIMIT 2 OFFSET 0', 'quoting and pagination are mode-independent')
  assert.equal(createDialectRuntime('backslash').quoteIdentifier('x'), '`x`')
  assert.equal(dialectRuntime.literal(text('a\\b')), "'a\\\\b'", 'the default runtime assumes backslash escapes')
})

test('edit build: parameterised INSERT/UPDATE/DELETE with literal previews and JSON-safe comparisons', async () => {
  const table = { namespace: ['shop'], name: 'items' }
  const columns = [INT, TEXT, JSON_COLUMN]
  const rowIdentity = { columns: ['id'], kind: 'primary-key' as const }

  const insertPlan = buildEdit({
    table, columns, rowIdentity,
    operation: { kind: 'insert', values: { name: text("O'Brien\\x"), doc: { kind: 'json', raw: '{"a":1}' }, id: int('7') } },
  })
  assert.equal(insertPlan.statements.length, 1)
  const stmt = insertPlan.statements[0]!
  assert.equal(stmt.sql, 'INSERT INTO `shop`.`items` (`id`, `name`, `doc`) VALUES (?, ?, ?)')
  assert.deepEqual(stmt.params, [int('7'), text("O'Brien\\x"), { kind: 'json', raw: '{"a":1}' }])
  assert.equal(stmt.preview,
    "INSERT INTO `shop`.`items` (`id`, `name`, `doc`) VALUES (7, 'O''Brien\\\\x', '{\"a\":1}')")
  assert.ok(stmt.summary.includes('INSERT'))

  const updatePlan = buildEdit({
    table, columns, rowIdentity,
    operation: { kind: 'update', key: { id: int('7') }, values: { name: text('new'), doc: { kind: 'json', raw: '[1,2]' } } },
  })
  const update = updatePlan.statements[0]!
  assert.equal(update.sql, 'UPDATE `shop`.`items` SET `name` = ?, `doc` = ? WHERE `id` = ?')
  assert.deepEqual(update.params, [text('new'), { kind: 'json', raw: '[1,2]' }, int('7')])
  assert.equal(update.preview, "UPDATE `shop`.`items` SET `name` = 'new', `doc` = '[1,2]' WHERE `id` = 7")

  const deletePlan = buildEdit({
    table, columns, rowIdentity, operation: { kind: 'delete', key: { id: int('7') } },
  })
  const del = deletePlan.statements[0]!
  assert.equal(del.sql, 'DELETE FROM `shop`.`items` WHERE `id` = ?')
  assert.deepEqual(del.params, [int('7')])
  assert.equal(del.preview, 'DELETE FROM `shop`.`items` WHERE `id` = 7')

  const jsonKeyPlan = buildEdit({
    table, columns, rowIdentity: { columns: ['doc'], kind: 'unique-key' },
    operation: { kind: 'delete', key: { doc: { kind: 'json', raw: '{"k":1}' } } },
  })
  assert.equal(jsonKeyPlan.statements[0]!.sql, 'DELETE FROM `shop`.`items` WHERE `doc` = CAST(? AS JSON)')
  assert.equal(jsonKeyPlan.statements[0]!.preview, `DELETE FROM \`shop\`.\`items\` WHERE \`doc\` = CAST('{"k":1}' AS JSON)`)

  assert.throws(() => buildEdit({ table, columns, rowIdentity, operation: { kind: 'insert', values: { missing: text('x') } } }), DriverFault)
  assert.throws(() => buildEdit({ table, columns, rowIdentity: { columns: [], kind: 'none' }, operation: { kind: 'delete', key: { id: int('1') } } }), DriverFault)
  assert.throws(() => buildEdit({ table, columns, rowIdentity, operation: { kind: 'delete', key: {} } }), DriverFault)
})

test('error mapping covers auth, permission, syntax, constraint, cancellation, disconnect and unsupported', () => {
  const mapped = (error: unknown): ReturnType<typeof classifyMysqlError> => classifyMysqlError(error)
  assert.equal(mapped({ code: 'ER_ACCESS_DENIED_ERROR', errno: 1045, sqlState: '28000', sqlMessage: 'denied' }).kind, 'auth')
  const permission = mapped({ code: 'ER_DBACCESS_DENIED_ERROR', errno: 1044, sqlState: '42000', sqlMessage: 'denied' })
  assert.equal(permission.kind, 'permission')
  assert.equal(permission.driverCode, 'ER_DBACCESS_DENIED_ERROR')
  assert.equal(permission.sqlState, '42000')
  assert.equal(mapped({ code: 'ER_PARSE_ERROR', errno: 1064, sqlState: '42000' }).kind, 'syntax')
  assert.equal(mapped({ code: 'ER_SYNTAX_ERROR', errno: 1149 }).kind, 'syntax')
  for (const code of ['ER_DUP_ENTRY', 'ER_NO_REFERENCED_ROW', 'ER_ROW_IS_REFERENCED', 'ER_BAD_NULL_ERROR', 'ER_CHECK_CONSTRAINT_VIOLATED']) {
    assert.equal(mapped({ code }).kind, 'constraint', code)
  }
  // Value and conversion problems are `data` (SQLSTATE 22*), not constraint violations.
  for (const code of ['ER_DATA_TOO_LONG', 'ER_TRUNCATED_WRONG_VALUE', 'ER_DIVISION_BY_ZERO', 'ER_WARN_DATA_OUT_OF_RANGE', 'ER_NO_DB_ERROR', 'ER_TABLE_EXISTS_ERROR']) {
    assert.equal(mapped({ code }).kind, 'data', code)
  }
  assert.equal(mapped({ code: 'ER_QUERY_INTERRUPTED', errno: 1317 }).kind, 'cancelled')
  assert.equal(mapped({ code: 'PROTOCOL_CONNECTION_LOST' }).kind, 'disconnect')
  assert.equal(mapped({ code: 'ECONNRESET' }).kind, 'disconnect')
  const timedOut = mapped({ code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' })
  assert.ok(timedOut.kind === 'transient' || timedOut.kind === 'disconnect' || timedOut.kind === 'timeout')
  assert.equal(timedOut.retryable, true)
  assert.equal(mapped({ code: 'ER_NOT_SUPPORTED_YET', errno: 1235 }).kind, 'unsupported')
  assert.equal(mapped({ code: 'ER_UNKNOWN_STORAGE_ENGINE', errno: 1286 }).kind, 'unsupported')
  assert.equal(mapped({ errno: 1062, sqlState: '23000', message: 'dup' }).kind, 'constraint')
  assert.equal(mapped({ errno: 1193, sqlState: 'HY000', message: 'Unknown system variable' }).kind, 'syntax')
  assert.equal(mapped({ errno: 1060, sqlState: '42S21', message: 'Duplicate column name' }).kind, 'syntax')
  assert.equal(mapped({ errno: 1205, sqlState: 'HY000', message: 'Lock wait timeout exceeded' }).kind, 'transient')
  assert.equal(mapped({ errno: 3024, sqlState: 'HY000', message: 'maximum statement execution time exceeded' }).kind, 'timeout')
  assert.equal(mapped({ errno: 2003, message: "Can't connect to MySQL server on 'h'" }).kind, 'disconnect')
  assert.equal(mapped({ errno: 2002, message: "Can't connect to local MySQL server" }).kind, 'transient')
  // A server code the tables do not know still gets a class: HY000 has none, so it is a statement-level data error.
  assert.equal(mapped({ code: 'ER_BRAND_NEW', errno: 9998, sqlState: 'HY000', message: 'brand new' }).kind, 'data')
  assert.equal(mapped({ code: 'ER_BRAND_NEW', errno: 9999, sqlState: '42S02', message: 'no such table' }).kind, 'not-found')
  assert.equal(mapped(new Error('something else')).kind, 'unknown')
  assert.equal(mapped(new Error("Can't add new command when connection is in closed state")).kind, 'disconnect')
  const fault = mapped(new DriverFault('unsupported', 'no cursor', { driverCode: 'DC_NO_CURSOR' }))
  assert.deepEqual({ kind: fault.kind, driverCode: fault.driverCode, retryable: fault.retryable },
    { kind: 'unsupported', driverCode: 'DC_NO_CURSOR', retryable: false })
  // Retry defaults are the SDK's: transient/timeout only; a disconnect needs a new connection first.
  assert.equal(mapped({ code: 'PROTOCOL_CONNECTION_LOST' }).retryable, false)
  assert.equal(mapped({ code: 'ER_LOCK_DEADLOCK' }).retryable, true)
  assert.equal(mapped({ errno: 1289 }).kind, 'unsupported')
  assert.equal(mapped({ errno: 1146 }).kind, 'not-found')
})

test('error sample table: the contract suite\'s checker passes for every faked server, client and OceanBase error', () => {
  assert.ok(errorSamples.length >= 25, `error samples: ${errorSamples.length}`)
  assert.deepEqual(checkErrorSamples(classifyMysqlError, errorSamples), [])
  const runtime = createProductRuntime(MYSQL_PROFILES.mysql)
  assert.deepEqual(checkErrorSamples(runtime.classifyError, errorSamples), [])
  // OceanBase numbers reach us negative or as the 16-bit two's complement; both map to the same class and code.
  const wire = classifyMysqlError({ errno: 61524, sqlState: 'HY000', sqlMessage: 'Timeout' })
  assert.equal(wire.kind, 'timeout')
  assert.equal(wire.driverCode, 'OB_TIMEOUT')
  assert.equal(wire.retryable, true)
  assert.equal(classifyMysqlError({ errno: 61524 }).driverCode, 'OB_TIMEOUT')
  // libuv's negative errnos (ECONNREFUSED = -4078) are client codes, not OceanBase numbers.
  assert.equal(classifyMysqlError({ code: 'ECONNREFUSED', errno: -4078, message: 'connect ECONNREFUSED' }).kind, 'disconnect')
})

test('error details come from the server text: duplicate key, foreign key, unknown column / table, NOT NULL, check', () => {
  assert.deepEqual(errorDetails(1062, "Duplicate entry '1' for key 'dc_t.PRIMARY'"), { constraint: 'PRIMARY', table: 'dc_t' })
  assert.deepEqual(errorDetails(1062, "Duplicate entry 'a' for key 'uq_name'"), { constraint: 'uq_name' })
  assert.deepEqual(errorDetails(1452, 'Cannot add or update a child row: a foreign key constraint fails `dc_s4`.`child`, CONSTRAINT `fk_child` FOREIGN KEY (`pid`) REFERENCES `dc_s4`.`parent` (`id`)'),
    { constraint: 'fk_child', table: 'child', column: 'pid' })
  assert.deepEqual(errorDetails(1451, 'Cannot delete or update a parent row: a foreign key constraint fails (`db`.`child`, CONSTRAINT `fk_child` FOREIGN KEY (`pid`) REFERENCES `parent` (`id`))'),
    { constraint: 'fk_child', table: 'child', column: 'pid' }, 'the table named is the one carrying the constraint')
  assert.deepEqual(errorDetails(1054, "Unknown column 'nope' in 'field list'"), { column: 'nope' })
  assert.deepEqual(errorDetails(1054, "Unknown column 't.nope' in 'on clause'"), { table: 't', column: 'nope' })
  assert.deepEqual(errorDetails(1146, "Table 'dc_s4.dc_nope' doesn't exist"), { table: 'dc_nope' })
  assert.deepEqual(errorDetails(1049, "Unknown database 'dc_nope'"), { table: 'dc_nope' })
  assert.deepEqual(errorDetails(1048, "Column 'name' cannot be null"), { column: 'name' })
  assert.deepEqual(errorDetails(3819, "Check constraint 'dc_t_chk_1' is violated."), { constraint: 'dc_t_chk_1' })
  assert.deepEqual(errorDetails(1305, 'SAVEPOINT sp_never does not exist'), { constraint: 'sp_never' })
  assert.equal(errorDetails(1062, 'Duplicate entry for something unexpected'), undefined)
  assert.equal(errorDetails(9999, 'anything'), undefined)
  const classified = classifyMysqlError({ code: 'ER_DUP_ENTRY', errno: 1062, sqlState: '23000', sqlMessage: "Duplicate entry '7-9' for key 'child.fk_child'" })
  assert.deepEqual(classified.details, { constraint: 'fk_child', table: 'child' })
})

test('wrap refusals and TLS handshake failures are recognised by code and by errno', () => {
  for (const errno of [1064, 1149, 1221, 1060, 3954, 1234, 1248, 1146, 1054, 1046, 1305]) {
    assert.equal(isWrapRefusal({ code: 'ER_X', errno, sqlState: '42000' }), true, String(errno))
  }
  for (const code of ['ER_PARSE_ERROR', 'ER_DUP_FIELDNAME', 'ER_DERIVED_MUST_HAVE_ALIAS', 'ER_NO_SUCH_TABLE']) {
    assert.equal(isWrapRefusal({ code }), true, code)
  }
  assert.equal(isWrapRefusal({ code: 'ER_DUP_ENTRY', errno: 1062 }), false, 'a constraint violation is the statement\'s own error, not the wrapper\'s')
  assert.equal(isWrapRefusal({ code: 'ER_LOCK_DEADLOCK', errno: 1213 }), false)
  assert.equal(isTlsHandshakeFailure({ code: 'HANDSHAKE_NO_SSL_SUPPORT' }), true)
  assert.equal(isTlsHandshakeFailure({ code: 'HANDSHAKE_SSL_ERROR', message: 'self-signed certificate in certificate chain' }), true)
  assert.equal(isTlsHandshakeFailure({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }), true)
  assert.equal(isTlsHandshakeFailure({ code: 'ER_ACCESS_DENIED_ERROR' }), false)
  assert.equal(classifyMysqlError({ code: 'HANDSHAKE_NO_SSL_SUPPORT', message: 'Server does not support secure connection' }).kind, 'unsupported')
  assert.equal(classifyMysqlError({ code: 'HANDSHAKE_SSL_ERROR', message: 'self-signed certificate in certificate chain' }).kind, 'protocol')
})

test('runtime facade: validateConnection, codec exposure and lazy product loading; the dialect lives on the session', async () => {
  for (const id of MYSQL_PRODUCT_IDS) {
    const runtime = createProductRuntime(MYSQL_PROFILES[id])
    const valid = await runtime.validateConnection({
      driverId: 'mysql2', productId: id, readOnly: false,
      options: { host: 'localhost', port: 3306, user: 'root', tls: 'prefer' }, secrets: {},
    })
    assert.deepEqual(valid, [])
    const invalid = await runtime.validateConnection({
      driverId: 'mysql2', productId: id, readOnly: false,
      options: { host: '', port: 70000, user: '', database: 3, tls: 'never' }, secrets: {},
    })
    const paths = invalid.map((issue) => issue.path)
    for (const path of ['host', 'port', 'user', 'database', 'tls']) assert.ok(paths.includes(path), `${id}: ${path}`)
    // apiVersion 3 moved the dialect from the runtime to the session (literal escaping may depend on session state).
    assert.equal('dialect' in runtime, false)
    assert.equal(typeof runtime.valueCodec.decode, 'function')
    assert.equal(runtime.classifyError({ code: 'ER_PARSE_ERROR' }).kind, 'syntax')
    for (const code of ['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR', 'ER_BAD_DB_ERROR']) assert.equal(runtime.classifyError({ code }).kind, 'not-found', code)
    assert.equal(runtime.classifyError({ errno: 1146 }).kind, 'not-found')
  }
  const mysql = await loadProduct('mysql')
  const oceanbase = await loadProduct('oceanbase-mysql')
  assert.notEqual(mysql, oceanbase)
  // Core's catalog caches runtimes; the pack hands out a fresh stateless runtime per load.
  const again = await loadProduct('mysql')
  assert.notEqual(again, mysql)
  assert.equal(typeof again.connect, 'function')
  await assert.rejects(loadProduct('not-a-product'))
})

test('plugin entry: name/inject/apply register the contribution through ctx.effect', async () => {
  assert.deepEqual(plugin.inject, ['dataCenterDrivers'])
  assert.equal(plugin.name, '@dsh-data-center/driver-mysql')
  let registered: unknown
  let effectLabel: string | undefined
  let effectResult: unknown
  const disposer = async (): Promise<void> => undefined
  const ctx = {
    effect(execute: () => (() => unknown) | Promise<() => unknown>, label?: string) {
      effectLabel = label
      effectResult = execute()
      return effectResult
    },
    get(service: 'dataCenterDrivers') {
      assert.equal(service, 'dataCenterDrivers')
      return {
        async register(contribution: unknown) {
          registered = contribution
          return disposer
        },
      }
    },
  }
  plugin.apply(ctx as never)
  assert.equal(registered, plugin.contribution)
  assert.equal(await (effectResult as Promise<() => Promise<void>>), disposer)
  assert.ok(typeof effectLabel === 'string')
  assert.equal(plugin.contribution.manifest, manifest)
  const loaded = await plugin.contribution.load('mysql') as Record<string, unknown>
  assert.equal('dialect' in loaded, false, 'the runtime no longer carries a dialect')
  assert.equal(typeof loaded.valueCodec, 'object')
  await assert.rejects(plugin.contribution.load('not-a-product'))
})

test('the session-bound dialect exposes quoting, paginateRead and literal rendering', () => {
  assert.equal(dialectRuntime.quoteIdentifier('x'), '`x`')
  assert.equal(dialectRuntime.qualify({ namespace: ['db'], name: 't' }), '`db`.`t`')
  assert.equal(dialectRuntime.paginateRead?.('SELECT 1', 4, 8), 'SELECT * FROM (SELECT 1) AS `dc_page` LIMIT 5 OFFSET 8')
  assert.equal(dialectRuntime.literal(text("a'b")), "'a''b'")
  // A session hands out that runtime as its `dialect`: the only surface feature facets are read from.
  const session = contractSession(manifest.products[0]!, '8.0.36') as MysqlSession
  assert.equal(session.dialect, dialectRuntime)
  assert.equal(session.facets.transaction !== undefined && typeof session.facets.transaction.status, 'function')
  assert.equal(typeof session.facets.transaction?.savepoint, 'function', 'savepoints are declared and implemented')
  assert.equal(typeof session.facets.continuation?.next, 'function', 'a multi-result CALL exposes its later sets through next()')
})

test('lexical sample table: the shared splitter under the MySQL authoring profile', () => {
  assert.ok(lexicalSamples.length >= 30, `lexical samples: ${lexicalSamples.length}`)
  for (const product of manifest.products) assert.deepEqual(checkLexicalSamples(product.authoring, lexicalSamples), [])
  const runtime = createProductRuntime(MYSQL_PROFILES['oceanbase-mysql'])
  assert.equal(runtime.classifyError({ errno: -5065, sqlState: '70100', message: 'Query execution was interrupted' }).kind, 'cancelled')
})

interface MysqlContractWorld {
  nextThreadId: number
  readonly running: Map<number, { readonly sql: string; readonly reject: (error: unknown) => void }>
  readonly sessionIds: WeakMap<DriverSession, number>
  readonly createSecondary: () => Promise<unknown>
}

/** Small in-memory server for the contract suite: distinct thread ids plus real blocking cancel/kill semantics. */
function createMysqlContractWorld(): MysqlContractWorld {
  const world: MysqlContractWorld = {
    nextThreadId: 77,
    running: new Map(),
    sessionIds: new WeakMap(),
    createSecondary: async () => ({
      on: () => undefined,
      destroy: () => undefined,
      end: async () => undefined,
      query: async (sql: string, values?: unknown[]) => {
        if (sql.startsWith('SELECT INFO AS info')) {
          const active = world.running.get(Number(values?.[0]))
          return [[{ info: active?.sql ?? null }], []]
        }
        if (sql.startsWith('KILL QUERY ') || sql.startsWith('KILL ')) {
          const id = Number(sql.replace(/^KILL(?: QUERY)?\s+/, ''))
          const active = world.running.get(id)
          if (active !== undefined) {
            world.running.delete(id)
            active.reject(Object.assign(new Error('Query execution was interrupted'), sql.startsWith('KILL QUERY ')
              ? { code: 'ER_QUERY_INTERRUPTED', errno: 1317, sqlState: '70100' }
              : { code: 'ER_CONNECTION_KILLED', errno: 1927, sqlState: '70100' }))
          }
          return [{ affectedRows: 0 }, undefined]
        }
        throw new Error(`unexpected secondary MySQL statement: ${sql}`)
      },
    }),
  }
  return world
}

/** Answers every statement the contract suite issues through a MysqlSession backed by a fake connection. */
function contractSession(product: ProductManifest, version: string, world: MysqlContractWorld = createMysqlContractWorld()): DriverSession {
  const threadId = world.nextThreadId
  world.nextThreadId += 1
  const idField: { name: string; type: number; flags: number } = { name: 'id', type: 8, flags: 1 }
  const rows = (values: Record<string, unknown>[], asArray = false): unknown[] => (asArray ? values.map((row) => Object.values(row)) : values)
  const createTable = 'CREATE TABLE items (id bigint NOT NULL)'
  const ids = [1, 2, 3, 4, 5]
  const idRows = (slice: number[], asArray: boolean): unknown[] => (asArray ? slice.map((id) => [String(id)]) : slice.map((id) => ({ id: String(id) })))
  // The fake server tracks `@@session.in_transaction` so `status()` has a truth to report.
  let inTransaction = 0
  // No explicit tuple return type here: Node's type stripper mis-parses that combination.
  function respond(options: { sql: string; rowsAsArray?: boolean; values?: unknown[] }) {
    const sql = options.sql
    const asArray = options.rowsAsArray === true
    if (sql.startsWith('SELECT VERSION()')) return [rows([{ version }], asArray), []]
    if (sql.startsWith('SELECT @@sql_mode')) return [rows([{ sql_mode: 'STRICT_TRANS_TABLES' }], asArray), []]
    if (sql.startsWith('SELECT @@transaction_isolation')) return [rows([{ v: 'REPEATABLE-READ' }], asArray), []]
    if (sql.startsWith('SELECT @@aurora_version')) throw Object.assign(new Error("Unknown system variable 'aurora_version'"), { code: 'ER_UNKNOWN_SYSTEM_VARIABLE', errno: 1193, sqlState: 'HY000' })
    if (sql.includes('@@session.in_transaction')) return [rows([{ in_transaction: inTransaction }], asArray), []]
    if (sql === 'BEGIN' || sql === 'START TRANSACTION READ ONLY') { inTransaction = 1; return [{ affectedRows: 0, insertId: 0 }, undefined] }
    if (sql === 'COMMIT' || sql === 'ROLLBACK') { inTransaction = 0; return [{ affectedRows: 0, insertId: 0 }, undefined] }
    if (sql.startsWith('SAVEPOINT') || sql.startsWith('ROLLBACK TO SAVEPOINT')) return [{ affectedRows: 0, insertId: 0 }, undefined]
    if (sql.startsWith('EXPLAIN') || sql.includes('information_schema.ROUTINES') || sql.includes('information_schema.SCHEMATA') || sql.includes('information_schema.PARAMETERS')) return [[], undefined]
    if (sql.startsWith('SELECT TABLE_TYPE AS type, TABLE_COMMENT')) return [rows([{ type: 'BASE TABLE', comment: 'items' }]), undefined]
    if (sql.startsWith('SELECT TABLE_TYPE AS type FROM')) return [rows([{ type: 'BASE TABLE' }]), undefined]
    if (sql.startsWith('SHOW CREATE TABLE')) return [rows([{ 'Create Table': createTable }]), undefined]
    if (sql === 'SHOW WARNINGS') return [rows([{ Level: 'Warning', Code: 1265, Message: 'contract warning' }]), []]
    if (sql === 'DO SLEEP(30)') return new Promise((_, reject) => { world.running.set(threadId, { sql, reject }) })
    if (sql.startsWith('INSERT INTO items')) throw Object.assign(new Error("Duplicate entry '1' for key 'items.PRIMARY'"), { code: 'ER_DUP_ENTRY', errno: 1062, sqlState: '23000', sqlMessage: "Duplicate entry '1' for key 'items.PRIMARY'" })
    if (sql.startsWith('SELECT INFO AS info')) return [[{ info: null }], []]
    if (sql.includes('dc_page')) {
      const match = /LIMIT (\d+) OFFSET (\d+)$/.exec(sql)
      const limit = Number(match?.[1] ?? 1)
      const offset = Number(match?.[2] ?? 0)
      return [idRows(ids.slice(offset, offset + limit), asArray), [idField]]
    }
    if (sql.startsWith('SELECT * FROM t')) return [idRows(ids, asArray), [idField]]
    // `CALL dc_pick(?, @dc_out_1)`: one rows set and the call's own OK packet, as mysql2's text protocol hands them back.
    if (sql.startsWith('CALL dc_pick')) return [[idRows([21], true), { fieldCount: 0, affectedRows: 0, insertId: 0, warningStatus: 0 }], [[idField], undefined]]
    if (sql.startsWith('SET @dc_out_1')) return [{ affectedRows: 0, insertId: 0 }, undefined]
    if (sql.startsWith('SELECT @dc_out_1')) return [[['42']], [{ name: 'p1', type: 8, flags: 0 }]]
    return [[], undefined]
  }
  const fake = {
    threadId,
    on: () => undefined,
    destroy: () => undefined,
    end: async () => undefined,
    execute: async (options: { sql: string; rowsAsArray?: boolean; values?: unknown[] }) => respond(options),
    query: async (options: { sql: string; rowsAsArray?: boolean; values?: unknown[] }) => respond(options),
  }
  const session = new MysqlSession(fake as never, {
    host: 'localhost', port: 3306, user: 'root', tls: 'disabled', connectTimeout: 1000, statementMs: 0, readOnly: false,
  }, MYSQL_PROFILES[product.id as keyof typeof MYSQL_PROFILES], {} as never, { createSecondary: world.createSecondary as never })
  world.sessionIds.set(session, threadId)
  return session
}

test('mysql connect config: the target namespace is the database the connection opens on', () => {
  const base = { secrets: {}, timeouts: { connectMs: 1000, statementMs: 1000 }, access: 'read-write' as const }
  const options = { host: 'h', port: 3306, user: 'root', database: 'default_db' }
  assert.equal(resolveConnectConfig({ ...base, options }).database, 'default_db', 'without a namespace the record default applies')
  assert.equal(resolveConnectConfig({ ...base, options, namespace: ['chosen'] }).database, 'chosen')
  assert.equal(resolveConnectConfig({ ...base, options: { ...options, database: '' }, namespace: ['chosen'] }).database, 'chosen')
  assert.equal(resolveConnectConfig({ ...base, options, namespace: [] }).database, 'default_db')
  assert.throws(() => resolveConnectConfig({ ...base, options, namespace: ['a', 'b'] }), /one namespace level/)
  assert.equal(resolveConnectConfig({ ...base, options: { host: 'h', user: 'root' }, namespace: ['chosen'] }).database, 'chosen')
})

test('mysql connect config: connection options explicitly request CLIENT_FOUND_ROWS for matched-row counts', () => {
  const config = resolveConnectConfig({
    options: { host: 'h', port: 3306, user: 'root', database: 'shop' }, secrets: {}, timeouts: { connectMs: 1000, statementMs: 1000 }, access: 'read-write',
  })
  const options = connectionOptionsFor(config)
  assert.ok(Array.isArray(options.flags), 'mysql2 ConnectionOptions.flags is a string array')
  assert.ok(options.flags?.includes('FOUND_ROWS'), 'FOUND_ROWS is requested so affectedRows counts matched, not changed, rows')
  assert.ok(options.flags?.includes('-LOCAL_FILES'), 'LOCAL_FILES is removed from mysql2\'s defaults: the server can never ask for a local file')
  assert.equal(options.multipleStatements, false)
  assert.equal(options.jsonStrings, true)
})

test('connect config: TLS modes map onto mysql2 ssl options, PEM material is read from the configured paths, LOCAL_FILES is disabled', () => {
  const base = { secrets: {}, timeouts: { connectMs: 1000, statementMs: 1000 }, access: 'read-write' as const }
  const configFor = (tls: string, extra: Record<string, unknown> = {}) => resolveConnectConfig({ ...base, options: { host: 'h', port: 3306, user: 'root', tls, ...extra } })
  const files: Record<string, string> = { '/ca.pem': 'CA', '/cert.pem': 'CERT', '/key.pem': 'KEY' }
  const read = (path: string): string => { const text = files[path]; if (text === undefined) throw new Error('ENOENT'); return text }
  assert.equal(sslForTls('disabled'), undefined)
  assert.deepEqual(sslForTls('prefer'), { rejectUnauthorized: false, verifyIdentity: false })
  assert.deepEqual(sslForTls('require'), { rejectUnauthorized: false, verifyIdentity: false }, 'require encrypts without verifying')
  assert.deepEqual(sslForTls('verify-ca'), { rejectUnauthorized: true, verifyIdentity: false }, 'verify-ca checks the chain, not the host name')
  assert.deepEqual(sslForTls('verify-full'), { rejectUnauthorized: true, verifyIdentity: true })
  assert.equal(connectionOptionsFor(configFor('disabled')).ssl, undefined)
  assert.deepEqual(connectionOptionsFor(configFor('require')).ssl, { rejectUnauthorized: false, verifyIdentity: false })
  assert.deepEqual(connectionOptionsFor(configFor('verify-full', { sslCa: '/ca.pem', sslCert: '/cert.pem', sslKey: '/key.pem' }), read).ssl, {
    rejectUnauthorized: true, verifyIdentity: true, ca: 'CA', cert: 'CERT', key: 'KEY',
  })
  // The files are read through the injected reader; a missing file is a configuration fault, not a disconnect.
  const material = tlsMaterialFor({ sslCa: '/ca.pem', sslKey: '/key.pem' }, read)
  assert.deepEqual(material, { ca: 'CA', key: 'KEY' })
  assert.throws(() => tlsMaterialFor({ sslCa: '/missing.pem' }, read), (error: unknown) => error instanceof DriverFault && error.kind === 'protocol' && error.driverCode === 'DC_TLS_FILE')
  assert.throws(() => connectionOptionsFor(configFor('verify-ca', { sslCa: '/missing.pem' }), read), (error: unknown) => error instanceof DriverFault && error.driverCode === 'DC_TLS_FILE')
  assert.deepEqual(tlsMaterialFor({}), {})
  for (const options of [configFor('require'), configFor('verify-ca')]) assert.ok(connectionOptionsFor(options).flags?.includes('-LOCAL_FILES'))
  assert.throws(() => configFor('verify'), /tls must be one of/)
  assert.equal(resolveConnectConfig({ ...base, options: { host: 'h', user: 'root', tls: 'prefer', sslCa: '  ' } }).sslCa, undefined, 'a blank path is no path')
})

test('driver contract suite: manifest, probe and facets agree for both products, with the sample tables, a long read, a failing statement and a multi-result CALL', async () => {
  const world = createMysqlContractWorld()
  const waitForRunning = async (session: DriverSession): Promise<void> => {
    const id = world.sessionIds.get(session)
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (id !== undefined && world.running.has(id)) return
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    throw new Error('the blocking contract statement never reached the fake server')
  }
  const report = await runContractSuite(plugin.contribution, {
    knownFeatureIds: new Set(FEATURE_IDS),
    strict: true,
    // EXPLAIN ANALYZE is gated by version for the mysql product (8.0.18+); OceanBase is probed.
    connect: async (product: ProductManifest) => contractSession(product, product.id === 'mysql' ? '8.0.36' : '5.7.25-OceanBase_CE-v4.2.1.0', world),
    samples: {
      namespace: ['shop'],
      execute: { sql: 'SELECT * FROM t', maxRows: 1 },
      warning: { sql: 'SELECT * FROM t' },
      analyze: 'SELECT * FROM t',
      describe: { namespace: ['shop'], name: 'items' },
      ddl: { namespace: ['shop'], name: 'items' },
      // More rows than the suite's 2-row pages, so the offset continuation is exercised to exhaustion.
      longRead: 'SELECT * FROM t ORDER BY id',
      // A statement the server rejects with a constraint error; a MySQL transaction stays open after it.
      failingStatement: 'INSERT INTO items VALUES (1)',
      failingStatementAborts: false,
      cancel: { sql: 'DO SLEEP(30)', waitUntilRunning: async (session) => waitForRunning(session) },
      kill: {
        sql: 'DO SLEEP(30)', targetId: (_owner, peer) => world.sessionIds.get(peer)!,
        waitUntilRunning: async (_owner, peer) => waitForRunning(peer),
      },
      // A procedure with an OUT parameter: one rows set plus the call's own status, and `p1` from the user variable.
      multiResult: { sql: 'CALL dc_pick(?, ?)', params: [int('21'), { kind: 'null' }], paramModes: ['in', 'out'], resultSets: 2, outParams: ['p1'] },
      edit: {
        table: { namespace: ['shop'], name: 'items' }, columns: [INT, TEXT, JSON_COLUMN],
        rowIdentity: { columns: ['id'], kind: 'primary-key' },
        operation: { kind: 'insert', values: { name: text('contract') } },
      },
    },
    errorSamples,
    lexicalSamples,
  })
  assert.deepEqual(report.map((entry) => entry.productId), ['mysql', 'oceanbase-mysql'])
  for (const product of report) {
    assert.equal(product.serverVersion.startsWith('8.0') || product.serverVersion.startsWith('5.7'), true)
    assert.equal(product.features.length, FEATURE_IDS.length)
    for (const feature of product.features) {
      assert.equal(feature.facet, 'present', `${product.productId}/${feature.id}`)
      assert.notEqual(feature.probeState, 'unknown', `${product.productId}/${feature.id}`)
      assert.notEqual(feature.probeState, 'missing', `${product.productId}/${feature.id}`)
    }
    for (const id of ['query.execute', 'query.cancel', 'result.continue', 'transaction.managed', 'catalog.browse', 'catalog.ddl', 'catalog.routines', 'catalog.search', 'planner.estimated', 'planner.analyze', 'session.list', 'session.kill', 'data.edit']) {
      assert.equal(product.features.find((feature) => feature.id === id)?.exercised, true, `${product.productId}/${id} should be exercised`)
    }
    assert.equal(product.features.find((feature) => feature.id === 'planner.analyze')?.probeState, 'supported')
  }
})

test('driver contract suite: an older mysql server reports EXPLAIN ANALYZE as version-gated, never unknown', async () => {
  const report = await runContractSuite(plugin.contribution, {
    products: ['mysql'],
    connect: async (product: ProductManifest) => contractSession(product, '5.7.44-log'),
    samples: {
      namespace: ['shop'],
      edit: {
        table: { namespace: ['shop'], name: 'items' }, columns: [INT, TEXT, JSON_COLUMN],
        rowIdentity: { columns: ['id'], kind: 'primary-key' },
        operation: { kind: 'insert', values: { name: text('contract') } },
      },
    },
  })
  const analyze = report[0]!.features.find((feature) => feature.id === 'planner.analyze')
  assert.equal(analyze?.probeState, 'unavailable')
  // A statement without a result set is a `status` result with a synthesised tag and the server's counters.
  assert.deepEqual(checkOutcome({ results: [{ kind: 'status', commandTag: 'UPDATE', affectedRows: 3, changedRows: 2, warnings: [] }] }), [])
  assert.ok(checkOutcome({ results: [{ kind: 'status', commandTag: 'X', affectedRows: -1, warnings: [] }] }).length > 0, 'a negative counter is refused')
})

test('connect: tls=prefer falls back to plaintext once when the TLS handshake fails, and says so; other modes surface the failure', async () => {
  const attempts: { host: string; ssl?: unknown }[] = []
  const warnings: string[] = []
  const makeFake = (): unknown => ({
    threadId: 77, on: () => undefined, destroy: () => undefined, end: async () => undefined,
    execute: async (options: { sql: string }) => (options.sql.startsWith('SELECT VERSION()') ? [[{ version: '8.4.13' }], []] : [[], undefined]),
    query: async () => [[], undefined],
  })
  const request = (tls: string) => ({
    connectionId: 'c', revision: 1, driverId: driverId('mysql2'), productId: productId('mysql'), namespace: [] as string[], access: 'read-write' as const,
    options: { host: 'db.example', port: 3306, user: 'root', tls }, secrets: { password: 'x' }, timeouts: { connectMs: 1000, statementMs: 0 }, signal: new AbortController().signal,
  })
  // 1. The server has no TLS: `prefer` retries without ssl and the probe reports the downgrade.
  const noTls = createProductRuntime(MYSQL_PROFILES.mysql, {
    createConnection: async (options) => {
      attempts.push({ host: options.host ?? '', ssl: options.ssl })
      if (options.ssl !== undefined) throw Object.assign(new Error('Server does not support secure connection'), { code: 'HANDSHAKE_NO_SSL_SUPPORT', fatal: true })
      return makeFake() as never
    },
    onWarning: (message) => { warnings.push(message) },
  })
  const session = await noTls.connect(request('prefer')) as MysqlSession
  try {
    assert.equal(attempts.length, 2, 'exactly one retry')
    assert.notEqual(attempts[0]?.ssl, undefined, 'the first attempt asks for TLS')
    assert.equal(attempts[1]?.ssl, undefined, 'the retry is plaintext')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0]!, /tls-fallback.*db\.example:3306.*Server does not support secure connection/)
    const probe = await session.probe(new AbortController().signal)
    assert.equal(probe.facts.tls, 'plaintext-fallback')
  } finally { await session.close() }
  // 2. A certificate failure with verify-full is not retried: the handshake error is the answer.
  attempts.length = 0
  const strict = createProductRuntime(MYSQL_PROFILES.mysql, {
    createConnection: async (options) => {
      attempts.push({ host: options.host ?? '', ssl: options.ssl })
      throw Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'HANDSHAKE_SSL_ERROR', fatal: true })
    },
    onWarning: (message) => { warnings.push(message) },
  })
  await assert.rejects(strict.connect(request('verify-full')), (error: unknown) => error instanceof Error && error.message.includes('self-signed certificate'))
  assert.equal(attempts.length, 1)
  assert.equal(warnings.length, 1, 'no fallback, no warning')
  // 3. Any other failure of a `prefer` dial is not a TLS matter and is not retried either.
  const refused = createProductRuntime(MYSQL_PROFILES.mysql, {
    createConnection: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', errno: -4078 }) },
    onWarning: (message) => { warnings.push(message) },
  })
  await assert.rejects(refused.connect(request('prefer')), (error: unknown) => error instanceof Error && error.message.includes('ECONNREFUSED'))
  assert.equal(warnings.length, 1)
})

test('plans: the traditional EXPLAIN table is rendered column-aligned and read into access-type nodes; OceanBase\'s dashed table is understood', () => {
  const columns = ['id', 'select_type', 'table', 'type', 'possible_keys', 'key', 'rows', 'Extra']
  const rows = [
    { id: '1', select_type: 'PRIMARY', table: 'dc_t', type: 'ref', possible_keys: 'uq_name', key: 'uq_name', rows: '1', Extra: null },
    { id: '2', select_type: 'SUBQUERY', table: '<derived3>', type: 'ALL', possible_keys: null, key: null, rows: '3', Extra: 'Using where' },
  ]
  const outcome = planOutcomeFromLegacyTable(rows, columns)
  assert.equal(outcome.format, 'text')
  assert.ok(outcome.text.startsWith('id  select_type  table       type  possible_keys  key      rows  Extra\n--  -----------  ----------  ----  -------------  -------  ----  -----------\n'), outcome.text)
  assert.ok(outcome.text.includes('1   PRIMARY      dc_t        ref   uq_name        uq_name  1     NULL'))
  assert.ok(outcome.text.includes('2   SUBQUERY     <derived3>  ALL   NULL           NULL     3     Using where'))
  assert.deepEqual(outcome.tree?.nodes, [
    { depth: 0, operation: 'ref', table: 'dc_t', index: 'uq_name', estimatedRows: 1 },
    { depth: 1, operation: 'ALL', estimatedRows: 3 },
  ])
  assert.deepEqual(outcome.tree?.tables, [{ name: 'dc_t', index: 'uq_name', estimatedRows: 1 }])
  assert.equal(planOutcomeFromLegacyTable([], columns).tree, undefined, 'no rows, no tree')
  assert.ok(planOutcomeFromLegacyTable([], columns).text.startsWith('id  select_type'), 'the header still names the columns')
  assert.equal(formatPlanTable([{ a: 1, b: 'x' }, { a: 22, b: null }], ['a', 'b']), 'a   b\n--  ----\n1   x\n22  NULL', 'columns are as wide as their widest cell')

  // OceanBase EXPLAIN ANALYZE: `|ID|OPERATOR|NAME|EST. ROWS|COST|TIME|` with two-space indentation per level.
  const ob = [
    '|ID|OPERATOR      |NAME|EST. ROWS|COST|TIME      |',
    '|--|--------------|----|----------|----|----------|',
    '|0 |SCALAR GROUP BY|    |1         |    |144.941 µs|',
    '|1 | TABLE SCAN   |T   |1         |49  |1.234 ms  |',
    '|2 |  SUBPLAN SCAN |VIEW1|1        |49  |          |',
    '=====================================',
    'Outputs & filters:',
    '-------------------------------------',
    '  0 - output([T.C1]), filter(nil),',
  ].join('\n')
  const analyzed = analyzeOutcome(ob)
  assert.equal(analyzed.format, 'text')
  assert.equal(analyzed.text, ob)
  assert.deepEqual(analyzed.tree?.nodes, [
    { depth: 0, operation: 'SCALAR GROUP BY', estimatedRows: 1, actualTimeMs: 0.144941 },
    { depth: 0, operation: 'TABLE SCAN', table: 'T', estimatedRows: 1, actualTimeMs: 1.234 },
    { depth: 1, operation: 'SUBPLAN SCAN', table: 'VIEW1', estimatedRows: 1 },
  ])
  assert.deepEqual(analyzed.tree?.tables.map((table) => table.name), ['T', 'VIEW1'])
  assert.equal(analyzed.summary?.estimatedRows, 1)
  assert.equal(normalizeObPlanTable('-> Rows fetched before execution  (cost=0..0 rows=1)'), undefined, 'MySQL tree text is not an OB table')
  // MySQL's own iterator tree still parses through the same entry point.
  const mysql = analyzeOutcome('-> Rows fetched before execution  (cost=0..0 rows=1) (actual time=0.00345..0.0035 rows=1 loops=1)\n')
  assert.equal(mysql.tree?.nodes[0]?.actualRows, 1)
})

test('mysql fixes: TEXT by charset, maxCellBytes truncation and unsigned DECIMAL precision', () => {
  const columns = columnsFromFields([
    { name: 'text_value', type: 252, flags: 16, characterSet: 224, columnLength: 262140 },
    { name: 'blob_value', type: 252, flags: 16, characterSet: 63, columnLength: 10 },
    { name: 'unsigned_money', type: 246, flags: 32, columnLength: 11, decimals: 2 },
  ])
  assert.deepEqual(columns.map((column) => [column.nativeType, column.logicalType]), [
    ['TEXT', 'text'], ['BLOB', 'bytes'], ['DECIMAL', 'decimal'],
  ])
  assert.equal(columns[2]?.precision, 10, 'UNSIGNED DECIMAL(10,2) has no sign byte in the wire width')
  assert.equal(columns[2]?.scale, 2)
  const [row] = decodeRows([['héllo', Buffer.from([0, 1, 2, 3, 4, 5]), '1.25']], columns, 4)
  assert.deepEqual(row?.[0], { kind: 'text', value: 'hél', truncated: true }, 'UTF-8 boundary-safe byte-limited text')
  assert.deepEqual(row?.[1], { kind: 'bytes', base64: 'AAECAw==', length: 4, truncated: true })
  assert.deepEqual(row?.[2], { kind: 'decimal', value: '1.25' })
})

test('mysql fixes: trailing semicolon before comments and # comments without a space', () => {
  assert.equal(paginateRead('SELECT 1; -- note', 1, 0), 'SELECT * FROM (SELECT 1  -- note\n) AS `dc_page` LIMIT 2 OFFSET 0')
  assert.equal(paginateRead('SELECT 1; /* note */', 1, 0), 'SELECT * FROM (SELECT 1  /* note */) AS `dc_page` LIMIT 2 OFFSET 0')
  assert.equal(leadingKeyword('#note\nSELECT 1'), 'SELECT')
  assert.equal(isPaginateCandidate('#note\nSELECT * FROM t'), true)
})

test('mysql fixes: # comments do not swallow a following semicolon terminator', () => {
  assert.equal(paginateRead('SELECT 1 #note; still comment', 1, 0), 'SELECT * FROM (SELECT 1 #note; still comment\n) AS `dc_page` LIMIT 2 OFFSET 0')
  assert.equal(setsSqlMode("SET time_zone = '+00:00', sql_mode = 'NO_BACKSLASH_ESCAPES'"), true)
})

test('mysql fixes: buildBatch emits one multi-row INSERT with columns × rows parameters and session escaping', () => {
  const columns = [INT, TEXT, JSON_COLUMN]
  const rowIdentity = { columns: ['id'], kind: 'primary-key' as const }
  const rows = [1, 2, 3].map((id) => ({
    table: { namespace: ['shop'], name: 'items' }, columns, rowIdentity,
    operation: {
      kind: 'insert' as const,
      values: { id: int(String(id)), name: text(`n'${id}\\x`), doc: { kind: 'json' as const, raw: `{"id":${id}}` } },
    },
  }))
  const standard = buildBatchEditWith('standard')(rows)
  assert.equal(standard.statements.length, 1)
  const statement = standard.statements[0]!
  assert.match(statement.sql, /^INSERT INTO `shop`\.`items` \(`id`, `name`, `doc`\) VALUES \(\?, \?, \?\), \(\?, \?, \?\), \(\?, \?, \?\)$/)
  assert.equal(statement.params.length, 9)
  assert.match(statement.preview, /VALUES \(1, 'n''1\\\\x'|VALUES \(1, 'n''1\\x'/)
})

test('mysql fixes: errno collisions (3940, 1226, 1290) are consistent with server codes', () => {
  const notFound = classifyMysqlError({ code: 'ER_CONSTRAINT_NOT_FOUND', errno: 3940, sqlState: 'HY000', sqlMessage: "Constraint 'x' does not exist." })
  assert.equal(notFound.kind, 'not-found')
  assert.equal(classifyMysqlError({ errno: 3940, sqlState: 'HY000', sqlMessage: "Constraint 'x' does not exist." }).kind, 'not-found')
  assert.equal(classifyMysqlError({ errno: 1226 }).kind, classifyMysqlError({ code: 'ER_USER_LIMIT_REACHED' }).kind)
  assert.equal(classifyMysqlError({ errno: 1290 }).kind, 'permission')
})
