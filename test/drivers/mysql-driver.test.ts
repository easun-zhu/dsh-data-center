import assert from 'node:assert/strict'
import test from 'node:test'
import { validateManifest } from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { columnsFromFields, decodeRows, isGeneratedExtra, logicalTypeForDataType, valueCodec } from '../../packages/driver-mysql/src/codec.ts'
import { connectionOptionsFor, resolveConnectConfig } from '../../packages/driver-mysql/src/config.ts'
import { buildEdit, dialectRuntime, literal, quoteIdentifier } from '../../packages/driver-mysql/src/dialect.ts'
import { classifyMysqlError, DriverFault } from '../../packages/driver-mysql/src/errors.ts'
import * as plugin from '../../packages/driver-mysql/src/index.ts'
import { manifest, MYSQL_DRIVER_ID, MYSQL_DRIVER_VERSION } from '../../packages/driver-mysql/src/manifest.ts'
import { MYSQL_PROFILES, MYSQL_PRODUCT_IDS } from '../../packages/driver-mysql/src/profiles.ts'
import { createProductRuntime, loadProduct } from '../../packages/driver-mysql/src/runtime.ts'
import { MysqlSession, stringEscapesFromSqlMode } from '../../packages/driver-mysql/src/session.ts'
import {
  causesImplicitCommit, isPaginateCandidate, leadingKeyword, mysqlTransactionEffect, paginateRead,
} from '../../packages/driver-mysql/src/sql.ts'
import { checkOutcome, runContractSuite } from '@dsh-data-center/driver-sdk/contract'
import type { ProductManifest } from '@dsh-data-center/driver-sdk/wire'
import type { DriverSession } from '@dsh-data-center/driver-sdk/runtime'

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
    assert.deepEqual(product.features['query.execute'].limits, undefined, 'execute declares no further limits')
    assert.deepEqual(product.features['planner.estimated'].limits, undefined)
    assert.deepEqual(product.features['data.edit'].limits, undefined)
    assert.deepEqual(product.features['catalog.ddl'].limits, undefined)
    assert.deepEqual(product.features['query.cancel'].limits, { mode: 'protocol' })
    assert.deepEqual(product.features['result.continue'].limits, { mode: 'offset' })
    assert.deepEqual(product.features['transaction.managed'].limits, {
      isolations: ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'], savepoints: false, readOnlyBegin: true,
    })
    assert.deepEqual(product.features['session.kill'].limits, { modes: ['terminate'] })
    assert.deepEqual(product.namespaces, [{ key: 'database', label: '数据库', required: true }], 'the optional database option means the tab must pick a database before executing')
    assert.deepEqual(product.secretSlots.map((slot) => [slot.key, slot.required]), [['password', false]])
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
    assert.equal(fields.get('tls')?.default, 'prefer')
    assert.deepEqual(fields.get('tls')?.options?.map((option) => option.value), ['disabled', 'prefer', 'require'])
    const authoring = product.authoring
    assert.equal(authoring.version, 2)
    assert.deepEqual(authoring.lineComments, ['--', '#'])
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

test('bounded reads: first-keyword scanning ignores comments and only SELECT/VALUES/TABLE paginate', () => {
  assert.equal(leadingKeyword('  -- a comment\n SELECT 1'), 'SELECT')
  assert.equal(leadingKeyword('# comment\n/* block */ values row(1)'), 'VALUES')
  assert.equal(leadingKeyword('/* x */ TABLE t'), 'TABLE')
  assert.equal(leadingKeyword('(SELECT 1)'), undefined)
  assert.equal(leadingKeyword('WITH x AS (SELECT 1) SELECT * FROM x'), 'WITH')
  assert.equal(isPaginateCandidate('/* hint */ SELECT * FROM t'), true)
  assert.equal(isPaginateCandidate('VALUES ROW(1, 2)'), true)
  assert.equal(isPaginateCandidate('TABLE t'), true)
  for (const sql of ['SHOW TABLES', 'EXPLAIN SELECT 1', 'DESCRIBE t', 'DESC t', 'INSERT INTO t VALUES (1)', 'WITH x AS (SELECT 1) SELECT * FROM x', 'UPDATE t SET a = 1']) {
    assert.equal(isPaginateCandidate(sql), false, sql)
  }
  assert.equal(paginateRead('SELECT * FROM t', 10, 0), 'SELECT * FROM (SELECT * FROM t) AS `dc_page` LIMIT 11 OFFSET 0')
  assert.equal(paginateRead('SELECT 1;', 99, 20), 'SELECT * FROM (SELECT 1) AS `dc_page` LIMIT 100 OFFSET 20')
  assert.equal(paginateRead("SELECT ';' AS x", 2, 3), "SELECT * FROM (SELECT ';' AS x) AS `dc_page` LIMIT 3 OFFSET 3")
  assert.throws(() => paginateRead('SELECT 1', -1, 0), RangeError)
  assert.throws(() => paginateRead('SELECT 1', 1, -3), RangeError)
  assert.throws(() => paginateRead('SELECT 1', 1.5, 0), RangeError)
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
  for (const code of ['ER_DUP_ENTRY', 'ER_NO_REFERENCED_ROW', 'ER_ROW_IS_REFERENCED', 'ER_BAD_NULL_ERROR', 'ER_DATA_TOO_LONG']) {
    assert.equal(mapped({ code }).kind, 'constraint', code)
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
  assert.equal(mapped(new Error('something else')).kind, 'unknown')
  const fault = mapped(new DriverFault('unsupported', 'no cursor', { driverCode: 'DC_NO_CURSOR' }))
  assert.deepEqual({ kind: fault.kind, driverCode: fault.driverCode, retryable: fault.retryable },
    { kind: 'unsupported', driverCode: 'DC_NO_CURSOR', retryable: false })
  // Retry defaults are the SDK's: transient/timeout only; a disconnect needs a new connection first.
  assert.equal(mapped({ code: 'PROTOCOL_CONNECTION_LOST' }).retryable, false)
  assert.equal(mapped({ code: 'ER_LOCK_DEADLOCK' }).retryable, true)
  assert.equal(mapped({ errno: 1289 }).kind, 'unsupported')
  assert.equal(mapped({ errno: 1146 }).kind, 'not-found')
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
  assert.equal(session.facets.transaction?.savepoint, undefined, 'no savepoint facet is declared')
  assert.equal(session.facets.continuation?.next, undefined, 'offset continuation has no next-result-set')
})

/** Answers every statement the contract suite issues through a MysqlSession backed by a fake connection. */
function contractSession(product: ProductManifest, version: string): DriverSession {
  const idField: { name: string; type: number; flags: number } = { name: 'id', type: 8, flags: 1 }
  const rows = (values: Record<string, unknown>[], asArray = false): unknown[] => (asArray ? values.map((row) => Object.values(row)) : values)
  const createTable = 'CREATE TABLE items (id bigint NOT NULL)'
  // The fake server tracks `@@session.in_transaction` so `status()` has a truth to report.
  let inTransaction = 0
  // No explicit tuple return type here: Node's type stripper mis-parses that combination.
  function respond(options: { sql: string; rowsAsArray?: boolean }) {
    const sql = options.sql
    const asArray = options.rowsAsArray === true
    if (sql.startsWith('SELECT VERSION()')) return [rows([{ version }], asArray), []]
    if (sql.startsWith('SELECT @@sql_mode')) return [rows([{ sql_mode: 'STRICT_TRANS_TABLES' }], asArray), []]
    if (sql.includes('@@session.in_transaction')) return [rows([{ in_transaction: inTransaction }], asArray), []]
    if (sql === 'BEGIN' || sql === 'START TRANSACTION READ ONLY') { inTransaction = 1; return [{ affectedRows: 0, insertId: 0 }, undefined] }
    if (sql === 'COMMIT' || sql === 'ROLLBACK') { inTransaction = 0; return [{ affectedRows: 0, insertId: 0 }, undefined] }
    if (sql.startsWith('EXPLAIN') || sql.includes('information_schema.ROUTINES') || sql.includes('information_schema.SCHEMATA')) return [[], undefined]
    if (sql.startsWith('SELECT TABLE_TYPE AS type, TABLE_COMMENT')) return [rows([{ type: 'BASE TABLE', comment: 'items' }]), undefined]
    if (sql.startsWith('SELECT TABLE_TYPE AS type FROM')) return [rows([{ type: 'BASE TABLE' }]), undefined]
    if (sql.startsWith('SHOW CREATE TABLE')) return [rows([{ 'Create Table': createTable }]), undefined]
    if (sql.includes('dc_page')) return [rows([{ id: '1' }, { id: '2' }], asArray), [idField]]
    return [[], undefined]
  }
  const fake = {
    threadId: 77,
    on: () => undefined,
    destroy: () => undefined,
    end: async () => undefined,
    execute: async (options: { sql: string; rowsAsArray?: boolean }) => respond(options),
    query: async (options: { sql: string; rowsAsArray?: boolean }) => respond(options),
  }
  return new MysqlSession(fake as never, {
    host: 'localhost', port: 3306, user: 'root', tls: 'disabled', connectTimeout: 1000, statementMs: 0, readOnly: false,
  }, MYSQL_PROFILES[product.id as keyof typeof MYSQL_PROFILES], {} as never)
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
  assert.equal(options.multipleStatements, false)
  assert.equal(options.jsonStrings, true)
})

test('driver contract suite: manifest, probe and facets agree for both products', async () => {
  const report = await runContractSuite(plugin.contribution, {
    knownFeatureIds: new Set(FEATURE_IDS),
    // EXPLAIN ANALYZE is gated by version for the mysql product (8.0.18+); OceanBase is probed.
    connect: async (product: ProductManifest) => contractSession(product, product.id === 'mysql' ? '8.0.36' : '5.7.25-OceanBase_CE-v4.2.1.0'),
    samples: {
      namespace: ['shop'],
      execute: { sql: 'SELECT * FROM t', maxRows: 1 },
      describe: { namespace: ['shop'], name: 'items' },
      ddl: { namespace: ['shop'], name: 'items' },
      edit: {
        table: { namespace: ['shop'], name: 'items' }, columns: [INT, TEXT, JSON_COLUMN],
        rowIdentity: { columns: ['id'], kind: 'primary-key' },
        operation: { kind: 'insert', values: { name: text('contract') } },
      },
    },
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
    for (const id of ['query.execute', 'transaction.managed', 'catalog.browse', 'catalog.ddl', 'catalog.routines', 'catalog.search', 'planner.estimated', 'session.list', 'data.edit']) {
      assert.equal(product.features.find((feature) => feature.id === id)?.exercised, true, `${product.productId}/${id} should be exercised`)
    }
    assert.equal(product.features.find((feature) => feature.id === 'planner.analyze')?.probeState, 'supported')
  }
})

test('driver contract suite: an older mysql server reports EXPLAIN ANALYZE as version-gated, never unknown', async () => {
  const report = await runContractSuite(plugin.contribution, {
    products: ['mysql'],
    connect: async (product: ProductManifest) => contractSession(product, '5.7.44-log'),
    samples: { namespace: ['shop'] },
  })
  const analyze = report[0]!.features.find((feature) => feature.id === 'planner.analyze')
  assert.equal(analyze?.probeState, 'unavailable')
  // A statement without a result set is a `status` result with a synthesised tag and the server's counters.
  assert.deepEqual(checkOutcome({ results: [{ kind: 'status', commandTag: 'UPDATE', affectedRows: 3, changedRows: 2, warnings: [] }] }), [])
  assert.ok(checkOutcome({ results: [{ kind: 'status', commandTag: 'X', affectedRows: -1, warnings: [] }] }).length > 0, 'a negative counter is refused')
})
