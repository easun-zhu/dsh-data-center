import assert from 'node:assert/strict'
import test from 'node:test'
import { validateManifest } from '../../packages/driver-sdk/src/runtime.ts'
import type { CellValue, ColumnMetadata } from '../../packages/driver-sdk/src/wire.ts'
import { columnsFromFields, decodeRows, isGeneratedExtra, logicalTypeForDataType, valueCodec } from '../../packages/driver-mysql/src/codec.ts'
import { buildEdit, dialectRuntime, literal, quoteIdentifier } from '../../packages/driver-mysql/src/dialect.ts'
import { classifyMysqlError, DriverFault } from '../../packages/driver-mysql/src/errors.ts'
import * as plugin from '../../packages/driver-mysql/src/index.ts'
import { manifest, MYSQL_DRIVER_ID, MYSQL_DRIVER_VERSION } from '../../packages/driver-mysql/src/manifest.ts'
import { MYSQL_PROFILES, MYSQL_PRODUCT_IDS } from '../../packages/driver-mysql/src/profiles.ts'
import { createProductRuntime, loadProduct } from '../../packages/driver-mysql/src/runtime.ts'
import { stringEscapesFromSqlMode } from '../../packages/driver-mysql/src/session.ts'
import {
  causesImplicitCommit, isPaginateCandidate, leadingKeyword, nextManualTransaction, paginateRead,
} from '../../packages/driver-mysql/src/sql.ts'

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

test('mysql manifest: one apiVersion-1 pack with two products and all declared features known', () => {
  assert.equal(manifest.apiVersion, 1)
  assert.equal(manifest.id, MYSQL_DRIVER_ID)
  assert.equal(manifest.version, MYSQL_DRIVER_VERSION)
  assert.deepEqual(manifest.products.map((product) => product.id), ['mysql', 'oceanbase-mysql'])
  assert.deepEqual(validateManifest(manifest, new Set(FEATURE_IDS)), [])
  for (const product of manifest.products) {
    assert.deepEqual(Object.keys(product.features).sort(), [...FEATURE_IDS].sort())
    for (const [id, feature] of Object.entries(product.features)) assert.equal(feature.available, true, `${product.id}/${id}`)
    assert.deepEqual(product.features['query.cancel'].limits, { mode: 'protocol' })
    assert.deepEqual(product.features['result.continue'].limits, { mode: 'offset' })
    assert.deepEqual(product.namespaces, [{ key: 'database', label: '数据库' }])
    assert.deepEqual(product.secretSlots.map((slot) => [slot.key, slot.required]), [['password', false]])
  }
})

test('mysql manifest: shared connection fields, Chinese labels, authoring facts and product differences', () => {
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
    assert.deepEqual(product.authoring.lineComments, ['--', '#'])
    assert.deepEqual(product.authoring.blockComments, [{ start: '/*', end: '*/' }])
    assert.equal(product.authoring.identifierQuote, '`')
    assert.equal(product.authoring.stringEscape, 'backslash')
    assert.equal(product.authoring.supportsDollarQuote, false)
    assert.equal(product.authoring.editorLanguageId, 'mysql')
    assert.equal(product.authoring.statementCategories['WITH'], 'unknown')
    assert.equal(product.authoring.statementCategories['SELECT'], 'read')
    assert.equal(product.authoring.statementCategories['SHOW'], 'read')
    assert.equal(product.authoring.statementCategories['EXPLAIN'], 'explain')
    for (const keyword of ['WITH', 'SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'TABLE', 'VALUES', 'INSERT', 'REPLACE', 'UPDATE', 'DELETE',
      'CREATE', 'ALTER', 'DROP', 'RENAME', 'TRUNCATE', 'GRANT', 'REVOKE', 'CALL', 'LOAD', 'DO', 'SET', 'USE', 'BEGIN', 'START', 'COMMIT',
      'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'XA', 'ANALYZE', 'OPTIMIZE', 'REPAIR', 'CHECK', 'FLUSH', 'KILL']) {
      assert.ok(keyword in product.authoring.statementCategories, `missing category ${keyword}`)
    }
    assert.ok(product.authoring.keywords.includes('SELECT'))
    assert.ok(product.authoring.keywords.includes('JOIN'))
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
  assert.deepEqual(valueCodec.decode('{"a":[1,true,"x"]}', { nativeType: 'JSON', logicalType: 'json' }),
    { kind: 'json', value: { a: [1, true, 'x'] } })
  assert.deepEqual(valueCodec.decode({ a: 1 }, { nativeType: 'JSON', logicalType: 'json' }), { kind: 'json', value: { a: 1 } })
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
  assert.equal(valueCodec.encode({ kind: 'json', value: { a: 1 } }), '{"a":1}')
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
    [int('7'), text('Ann'), { kind: 'json', value: { ok: true } }],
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
  assert.equal(nextManualTransaction('BEGIN', false), true)
  assert.equal(nextManualTransaction('SELECT 1', true), true)
  assert.equal(nextManualTransaction('CREATE TABLE t (id int)', true), false)
  assert.equal(nextManualTransaction('CREATE TEMPORARY TABLE t (id int)', true), true)
  assert.equal(nextManualTransaction('DROP TEMPORARY TABLE t', true), true)
  assert.equal(nextManualTransaction('ROLLBACK TO SAVEPOINT s1', true), true)
  assert.equal(nextManualTransaction('ROLLBACK', true), false)
  assert.equal(nextManualTransaction('COMMIT', true), false)
  assert.equal(nextManualTransaction('START TRANSACTION', false), true)
  assert.equal(nextManualTransaction('SET autocommit = 1', true), false)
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
  assert.equal(literal({ kind: 'json', value: { a: 1 } }), `'{"a":1}'`)
  assert.throws(() => literal({ kind: 'opaque', typeName: 'X', display: 'x' }))
})

test('edit build: parameterised INSERT/UPDATE/DELETE with literal previews and JSON-safe comparisons', async () => {
  const table = { namespace: ['shop'], name: 'items' }
  const columns = [INT, TEXT, JSON_COLUMN]
  const rowIdentity = { columns: ['id'], kind: 'primary-key' as const }

  const insertPlan = buildEdit({
    table, columns, rowIdentity,
    operation: { kind: 'insert', values: { name: text("O'Brien\\x"), doc: { kind: 'json', value: { a: 1 } }, id: int('7') } },
  })
  assert.equal(insertPlan.statements.length, 1)
  const stmt = insertPlan.statements[0]!
  assert.equal(stmt.sql, 'INSERT INTO `shop`.`items` (`id`, `name`, `doc`) VALUES (?, ?, ?)')
  assert.deepEqual(stmt.params, [int('7'), text("O'Brien\\x"), { kind: 'json', value: { a: 1 } }])
  assert.equal(stmt.preview,
    "INSERT INTO `shop`.`items` (`id`, `name`, `doc`) VALUES (7, 'O''Brien\\\\x', '{\"a\":1}')")
  assert.ok(stmt.summary.includes('INSERT'))

  const updatePlan = buildEdit({
    table, columns, rowIdentity,
    operation: { kind: 'update', key: { id: int('7') }, values: { name: text('new'), doc: { kind: 'json', value: [1, 2] } } },
  })
  const update = updatePlan.statements[0]!
  assert.equal(update.sql, 'UPDATE `shop`.`items` SET `name` = ?, `doc` = ? WHERE `id` = ?')
  assert.deepEqual(update.params, [text('new'), { kind: 'json', value: [1, 2] }, int('7')])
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
    operation: { kind: 'delete', key: { doc: { kind: 'json', value: { k: 1 } } } },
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
  const fault = mapped(new DriverFault('unsupported', 'no cursor', 'DC_NO_CURSOR'))
  assert.deepEqual({ kind: fault.kind, driverCode: fault.driverCode, retryable: fault.retryable },
    { kind: 'unsupported', driverCode: 'DC_NO_CURSOR', retryable: false })
})

test('runtime facade: validateConnection, dialect/codec exposure and lazy product loading', async () => {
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
    assert.equal(typeof runtime.dialect.paginateRead, 'function')
    assert.equal(typeof runtime.valueCodec.decode, 'function')
    assert.equal(runtime.classifyError({ code: 'ER_PARSE_ERROR' }).kind, 'syntax')
  }
  const mysql = await loadProduct('mysql')
  const oceanbase = await loadProduct('oceanbase-mysql')
  assert.notEqual(mysql, oceanbase)
  assert.equal(await loadProduct('mysql'), mysql)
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
  assert.equal(plugin.contribution.load, plugin.loadProduct)
})

test('selected dialect signature exposes paginateRead and literal on the runtime', () => {
  const runtime = createProductRuntime(MYSQL_PROFILES['oceanbase-mysql'])
  assert.equal(runtime.dialect.quoteIdentifier('x'), '`x`')
  assert.equal(runtime.dialect.qualify({ namespace: ['db'], name: 't' }), '`db`.`t`')
  assert.equal(runtime.dialect.paginateRead('SELECT 1', 4, 8), 'SELECT * FROM (SELECT 1) AS `dc_page` LIMIT 5 OFFSET 8')
  assert.equal(runtime.dialect.literal(text("a'b")), "'a''b'")
})
