import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { JdbcDriverConfig, JavaSettings, JdbcProviderContext } from '@dsh-data-center/driver-sdk/wire'
import { asDriverError, DriverFault, SidecarReplyError } from '@dsh-data-center/driver-sdk/runtime'
import { DriverCatalog } from '../packages/data-center/src/host/catalog.ts'
import { createFeatureRegistry } from '../packages/data-center/src/host/features/index.ts'
import { splitSql } from '../packages/data-center/src/host/application/query-rules.ts'
import { manifestFor } from '../packages/driver-jdbc/src/manifest.ts'
import { JDBC_FAMILIES, JDBC_PRESETS } from '../packages/driver-jdbc/src/presets.ts'
import { bindJdbcSql, toJdbcSql, renderJdbcUrl, dialectFor, leadingKeywordOf } from '../packages/driver-jdbc/src/dialect.ts'
import { classifyJdbcError, jdbcError } from '../packages/driver-jdbc/src/errors.ts'
import { jdbcValueCodec } from '../packages/driver-jdbc/src/values.ts'
import { createJdbcProvider } from '../packages/driver-jdbc/src/provider.ts'
import { JvmManager } from '../packages/driver-jdbc/src/jvm.ts'
import { createGenericCatalogFacet } from '../packages/driver-jdbc/src/catalog-generic.ts'
import { createJdbcRuntime } from '../packages/driver-jdbc/src/runtime.ts'
import { JdbcSession } from '../packages/driver-jdbc/src/session.ts'
import type { JvmGroup } from '../packages/driver-jdbc/src/jvm.ts'
import { jdbcPreset } from '../packages/driver-jdbc/src/presets.ts'

/**
 * driver-jdbc 会话（Step 4a）：每种预设生成的 manifest 都能过 Host 的注册校验；`$n` → `?` 改写跳过字符串 /
 * 注释 / 引号标识符 / $$ 引用；桥接错误按 类名 → SQLSTATE → 厂商码 分类；wire 值 ↔ CellValue；通过假桥接进程
 * 走通 connect（open 帧：URL 渲染、user / password / 属性）、execute（rows / status / OUT 参数 / 多结果集 / 游标续取）、
 * 事务（begin / commit / rollback / status）、取消（cancel 帧 + ping 确认）、DatabaseMetaData 目录。
 */
const FAKE_BRIDGE = fileURLToPath(new URL('./helpers/fake-bridge.ts', import.meta.url))
const JAVA_FOUND = { platform: 'win32' as const, env: {}, exists: (path: string) => /[\\/]bin[\\/]java\.exe$/.test(path), run: async () => ({ stdout: 'openjdk version "17.0.13" 2024-10-15\n', stderr: '' }) }
const SETTINGS: JavaSettings = { mode: 'manual', javaHome: 'C:\\jdk-17', maxHeapMb: 512, idleMinutes: 5 }
const CONTEXT: JdbcProviderContext = { javaSettings: () => SETTINGS }
const managers: JvmManager[] = []
after(async () => { await Promise.all(managers.map((manager) => manager.closeAll())) })

function fakeSpawn(mode?: string, extraEnv: Readonly<Record<string, string>> = {}) {
  return (_java: string, _args: readonly string[]) => ({
    command: process.execPath, args: ['--no-warnings', '--experimental-strip-types', FAKE_BRIDGE],
    env: { ...process.env, ...(mode ? { FAKE_BRIDGE_MODE: mode } : {}), ...extraEnv },
  })
}

export function jdbcConfig(overrides: Partial<JdbcDriverConfig> = {}): JdbcDriverConfig {
  return {
    id: 'jdbc-fake-1', familyId: 'generic', familyLabel: { zh: '测试库', en: 'Fake DB' }, presetId: 'generic', driverClass: 'fake.Driver', driverVersion: '9.9.9', driverTitle: 'fake-jdbc',
    jars: [{ path: 'C:\\drivers\\fake.jar', digest: 'a'.repeat(64), size: 1, name: 'fake.jar' }],
    urlTemplate: 'jdbc:fake://{host}:{port}/{database}', defaultPort: 5432, properties: { schema: 'main' }, jvmOptions: [], enabled: true, createdAt: 0, ...overrides,
  }
}

async function connectFake(options: { readonly presetId?: string; readonly mode?: string; readonly access?: 'read-write' | 'read-only'; readonly options?: Record<string, unknown>; readonly namespace?: readonly string[]; readonly config?: Partial<JdbcDriverConfig>; readonly env?: Readonly<Record<string, string>> } = {}) {
  const presetId = options.presetId ?? 'generic'
  const config = jdbcConfig({ presetId, familyId: presetId, ...(options.config ?? {}) })
  const manager = new JvmManager({ detect: async () => ({ source: 'setting', javaHome: 'C:\\jdk-17', version: '17.0.13', vendor: 'Temurin', ok: true }), spawnFor: fakeSpawn(options.mode, options.env) })
  managers.push(manager)
  const preset = jdbcPreset(config.presetId)
  const runtime = createJdbcRuntime(config, preset, { manager, context: CONTEXT, manifest: manifestFor(config, preset) })
  const session = await runtime.connect({
    connectionId: 'c1', revision: 1, driverId: config.id as never, productId: config.familyId as never, options: { host: 'db.example', port: 5433, database: 'app', user: 'alice', schema: 'public', ...options.options },
    secrets: { password: 'secret' }, namespace: options.namespace ?? [], access: options.access ?? 'read-write', timeouts: { connectMs: 5_000, statementMs: 0 }, signal: new AbortController().signal,
  })
  return { config, manager, runtime, session }
}

test('createContribution builds one product per configuration and load() returns a runtime on the provider JVMs; shutdown closes them', async () => {
  const provider = createJdbcProvider({ java: JAVA_FOUND, spawnFor: fakeSpawn() })
  try {
    const config = jdbcConfig({ familyId: 'postgresql', presetId: 'postgresql' })
    const contribution = provider.createContribution(config, CONTEXT)
    assert.equal(contribution.manifest.id, config.id)
    assert.deepEqual(contribution.manifest.products.map((product) => product.id), ['postgresql'])
    await assert.rejects(() => contribution.load('mysql'), /does not provide product/)
    const runtime = await contribution.load('postgresql') as import('@dsh-data-center/driver-sdk/runtime').ProductRuntime
    const session = await runtime.connect({
      connectionId: 'c9', revision: 1, driverId: config.id as never, productId: config.familyId as never, options: { host: 'h', port: 5432, database: 'd', user: 'u' },
      secrets: {}, namespace: [], access: 'read-write', timeouts: { connectMs: 5_000, statementMs: 0 }, signal: new AbortController().signal,
    })
    assert.equal(provider.jvms().length, 1, 'the connection started the driver group')
    assert.deepEqual(provider.jvms()[0]?.driverIds, [config.id])
    await session.close()
    assert.deepEqual(provider.jvms()[0]?.driverIds, [], 'the session left the group; the JVM idles out later')
  } finally { await provider.shutdown?.() }
  assert.deepEqual(provider.jvms(), [])
})

test('a JDBC session removes its JVM exit listener exactly once when closed', async () => {
  let listener: ((error: DriverFault) => void) | undefined
  let unsubscribed = 0
  let released = 0
  const group: JvmGroup = {
    key: 'g', hello: { bridgeVersion: '2', javaVersion: '17', driverClass: 'fake.Driver', driverVersion: '1', majorVersion: 1, classes: ['fake.Driver'], pid: 1 },
    java: { source: 'setting', javaHome: 'C:\\jdk-17', version: '17', ok: true },
    client: { request: async () => ({}) } as never,
    onExit(next) {
      listener = next
      return () => { unsubscribed += 1; if (listener === next) listener = undefined }
    },
    kill: async () => undefined,
    startedAt: 0, driverIds: () => ['jdbc-fake-1'], sessionsOf: () => 1,
  }
  const config = jdbcConfig()
  const preset = jdbcPreset('generic')
  const session = new JdbcSession({
    group, sessionId: 'listener-test', config, preset, manifest: manifestFor(config, preset),
    open: { sessionId: 'listener-test', productName: 'fake', productVersion: '1', driverName: 'fake', driverVersion: '1', autoCommit: true, isolation: 2, readOnly: false },
    access: 'read-write', statementTimeoutMs: 0, defaultSchema: undefined,
    release: async () => { released += 1 },
  })
  assert.equal(typeof listener, 'function')
  await session.close()
  await session.close()
  assert.equal(unsubscribed, 1, 'idempotent close unsubscribes once')
  assert.equal(listener, undefined)
  assert.equal(released, 1)
})

test('concurrent opens for one connection use distinct bridge session ids and close only their own session', async () => {
  const log = join(tmpdir(), `dc-jdbc-open-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.log`)
  rmSync(log, { force: true })
  try {
    const { runtime, config, session: first } = await connectFake({ env: { FAKE_BRIDGE_LOG: log } })
    const request = {
      connectionId: 'c1', revision: 1, driverId: config.id as never, productId: config.familyId as never,
      options: { host: 'db.example', port: 5433, database: 'app', user: 'alice', schema: 'public' },
      secrets: { password: 'secret' }, namespace: [], access: 'read-write' as const,
      timeouts: { connectMs: 5_000, statementMs: 0 }, signal: new AbortController().signal,
    }
    const second = await runtime.connect(request)
    const frames = readFileSync(log, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line) as { kind: string; sessionId?: string })
    const opened = frames.filter((frame) => frame.kind === 'open').map((frame) => frame.sessionId)
    assert.equal(opened.length, 2)
    assert.equal(new Set(opened).size, 2, 'the Host leases share connectionId but must never share a sidecar session')
    await first.close()
    const afterClose = readFileSync(log, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line) as { kind: string; sessionId?: string })
    assert.deepEqual(afterClose.filter((frame) => frame.kind === 'close').map((frame) => frame.sessionId), [opened[0]])
    await second.probe(new AbortController().signal)
    await second.close()
    const final = readFileSync(log, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line) as { kind: string; sessionId?: string })
    assert.deepEqual(final.filter((frame) => frame.kind === 'close').map((frame) => frame.sessionId), opened)
  } finally {
    rmSync(log, { force: true })
  }
})

test('every preset yields a manifest the Host accepts; MySQL, PostgreSQL and Oracle reuse their native-pack depth', () => {
  const catalog = new DriverCatalog(createFeatureRegistry())
  for (const [id, preset] of Object.entries(JDBC_PRESETS)) {
    const familyId = JDBC_FAMILIES.find((family) => family.presetId === id)?.id ?? id
    const config = jdbcConfig({ id: `jdbc-${id}-1`, familyId, presetId: id, driverClass: preset.driverClasses[0] ?? 'x.Driver', urlTemplate: preset.urlTemplate || 'jdbc:generic://{host}:{port}/{database}', defaultPort: preset.defaultPort, familyLabel: id === 'generic' ? { zh: '测试库', en: 'Fake DB' } : undefined })
    const manifest = manifestFor(config, preset)
    assert.deepEqual(catalog.registrationIssues(manifest), [], `${id}: ${JSON.stringify(catalog.registrationIssues(manifest))}`)
    const product = manifest.products[0]!
    assert.equal(product.id, familyId, 'the family id matches the native product id so the connection form can group them')
    // MySQL, PostgreSQL and Oracle reuse their native pack's knowledge; generic stops at the generic depth.
    const deep = id === 'mysql' || id === 'postgresql' || id === 'oracle'
    assert.equal(product.features['catalog.ddl'] !== undefined, deep, `${id}: ddl follows the native-pack reuse`)
    assert.equal(product.features['planner.estimated'] !== undefined, deep)
    assert.equal(product.features['session.kill'] !== undefined, deep)
    if (deep) assert.equal(product.authoring.editorLanguageId, id, "the native pack's lexical profile, verbatim")
    assert.equal((product.features['query.cancel'] as unknown as { limits: { mode: string } }).limits.mode, 'protocol')
    assert.equal((product.features['result.continue'] as unknown as { limits: { nextResultSet?: boolean } }).limits.nextResultSet, true)
    assert.equal(product.secretSlots[0]?.key, 'password')
    assert.ok(product.fields.some((field) => field.key === 'host') && product.fields.some((field) => field.key === 'port' && field.default === (preset.defaultPort ?? undefined)))
    assert.ok(product.namespaces.length === (id === 'postgresql' || config.urlTemplate.includes('{database}') ? 1 : 0), `${id}: namespaces follow the preset`)
    const databaseField = product.fields.find((field) => field.key === 'database')
    if (databaseField !== undefined) assert.equal(databaseField.required === true, id !== 'mysql' && id !== 'postgresql', `${id}: only MySQL and PostgreSQL may omit the database`)
    if (id === 'mysql') assert.equal(product.namespaces[0]?.required, true, 'a SQL tab must pick a database before running when the connection has none')
    if (id === 'postgresql') {
      assert.deepEqual(product.namespaces, [{ key: 'schema', label: { zh: '模式', en: 'Schema' } }], 'PostgreSQL namespaces are schemas, as in the native pack')
      assert.equal(product.fields.find((field) => field.key === 'schema')?.default, 'public')
    }
  }
  const deep = manifestFor(jdbcConfig({ presetId: 'postgresql', familyId: 'postgresql' }), JDBC_PRESETS.postgresql, { reuse: { catalogDdl: true, planner: true, sessions: true } })
  assert.ok(deep.products[0]?.features['catalog.ddl'] && deep.products[0]?.features['session.kill'], 'the reuse switches add the native pack depth')
  const custom = manifestFor(jdbcConfig({ familyLabel: { zh: '达梦 DM8', en: 'DM8' } }), JDBC_PRESETS.oracle)
  assert.equal((custom.products[0]?.label as { zh: string }).zh, '达梦 DM8')
  assert.equal((manifestFor(jdbcConfig({ presetId: 'mysql', familyId: 'mysql', familyLabel: undefined }), JDBC_PRESETS.mysql).products[0]?.label as { en: string }).en, 'MySQL (JDBC)')
})

test('PostgreSQL placeholders become JDBC `?` outside strings, comments, quoted identifiers and dollar quotes', () => {
  const pg = JDBC_PRESETS.postgresql
  assert.equal(toJdbcSql('SELECT $1, $2 WHERE x = $1', pg), 'SELECT ?, ? WHERE x = ?')
  assert.equal(toJdbcSql("SELECT '$1', \"col$1\", $1 -- $2\n, $3 /* $4 */", pg), "SELECT '$1', \"col$1\", ? -- $2\n, ? /* $4 */")
  assert.equal(toJdbcSql('SELECT $$a $1 b$$, $1, $tag$x$tag$', pg), 'SELECT $$a $1 b$$, ?, $tag$x$tag$')
  assert.equal(toJdbcSql('SELECT $1$', pg), 'SELECT $1$', 'a `$` glued to a parameter is part of a longer word, as in PostgreSQL')
  assert.equal(toJdbcSql("SELECT E'\\$1', $1", pg), "SELECT E'\\$1', ?", 'an E-string is still a string')
  assert.equal(
    toJdbcSql("SELECT E'it\\'s $1', $1", pg),
    "SELECT E'it\\'s $1', ?",
    'a backslash-escaped quote in an E-string must not expose its body as SQL',
  )
  assert.equal(
    toJdbcSql('SELECT /* outer /* inner */ $1 */ $1', pg),
    'SELECT /* outer /* inner */ $1 */ ?',
    'PostgreSQL block comments nest',
  )
  assert.equal(toJdbcSql('SELECT $1', JDBC_PRESETS.mysql), 'SELECT $1', 'other presets are untouched')
  const repeated = bindJdbcSql('SELECT $1::int AS a, $2::text AS b, $1::int AS again', [7, 'x'], pg)
  assert.equal(repeated.sql, 'SELECT ?::int AS a, ?::text AS b, ?::int AS again')
  assert.deepEqual(repeated.params, [7, 'x', 7], 'a repeated $1 is bound twice')
  assert.deepEqual(repeated.order, [0, 1, 0])
  const swapped = bindJdbcSql('SELECT $2::text AS s, $1::int AS n', [7, 'x'], pg)
  assert.deepEqual(swapped.params, ['x', 7], 'parameters follow the placeholder appearance order')
  assert.throws(() => bindJdbcSql('SELECT $2::int', [7], pg), /\$2/)
  const escaped = bindJdbcSql("SELECT E'it\\'s $1' AS literal, $1 AS real", ['VALUE'], pg)
  assert.equal(escaped.sql, "SELECT E'it\\'s $1' AS literal, ? AS real")
  assert.deepEqual(escaped.params, ['VALUE'])
  const nested = bindJdbcSql('SELECT /* outer /* inner */ $1 */ $1 AS real', ['VALUE'], pg)
  assert.equal(nested.sql, 'SELECT /* outer /* inner */ $1 */ ? AS real')
  assert.deepEqual(nested.params, ['VALUE'])
  const untouched = bindJdbcSql('SELECT ?', [7], JDBC_PRESETS.mysql)
  assert.equal(untouched.sql, 'SELECT ?')
  assert.deepEqual(untouched.params, [7])
  assert.deepEqual(untouched.order, [0])
  assert.equal(leadingKeywordOf('  /* c */ WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x'), 'WITH')
  assert.equal(leadingKeywordOf('select 1'), 'SELECT')
  assert.equal(leadingKeywordOf('-- nothing'), '')
})

test('MySQL JDBC follows the live sql_mode for policy classification, dialect literals and later SET statements', async () => {
  const { session } = await connectFake({
    presetId: 'mysql',
    env: { FAKE_BRIDGE_SQL_MODE: 'NO_BACKSLASH_ESCAPES,ANSI_QUOTES' },
  })
  try {
    assert.equal((await session.probe(new AbortController().signal)).facts.stringEscapes, 'standard')
    assert.equal(session.authoring.stringEscape, 'standard')
    assert.deepEqual(session.authoring.extraStringQuotes, [])
    const attack = "SELECT '\\' INTO OUTFILE '/tmp/dc-audit'; -- '"
    const slices = splitSql(attack, session.authoring)
    assert.equal(slices.length, 1)
    assert.equal(slices[0]!.category, 'read')
    assert.equal(slices[0]!.risk, 'write', 'the corrected profile must see INTO OUTFILE behind the closed string')
    assert.equal(session.dialect.literal({ kind: 'text', value: 'a\\b' }), "'a\\b'")

    await session.execute({
      sql: "SET SESSION sql_mode = ''", params: [], maxRows: 10, fetchSize: 10, offset: 0, continuable: false,
      signal: new AbortController().signal,
    })
    assert.equal(session.authoring.stringEscape, 'backslash')
    assert.equal((await session.probe(new AbortController().signal)).facts.stringEscapes, 'backslash')
    assert.deepEqual(session.authoring.extraStringQuotes, ['"'])
    assert.equal(session.dialect.literal({ kind: 'text', value: 'a\\b' }), "'a\\\\b'")
  } finally {
    await session.close()
  }
})

test('MySQL JDBC refuses a connection when its live sql_mode cannot be read', async () => {
  await assert.rejects(
    () => connectFake({ presetId: 'mysql', mode: 'fail-sql-mode' }),
    (error: unknown) => error instanceof DriverFault && error.driverCode === 'DC_MYSQL_SQL_MODE_UNKNOWN',
  )
})

test('dialects: quoting, placeholders the user writes, literals per product, URL rendering', () => {
  const pg = dialectFor(JDBC_PRESETS.postgresql)
  assert.equal(pg.quoteIdentifier('a"b'), '"a""b"')
  assert.equal(pg.qualify({ namespace: ['public'], name: 'T' }), '"public"."T"')
  assert.equal(pg.placeholder(1), '$1')
  assert.equal(pg.literal({ kind: 'bytes', base64: 'AQI=', length: 2 }), "decode('0102', 'hex')", 'the native pack spells bytea literals its own way')
  assert.equal(pg.literal({ kind: 'json', raw: '{"a":1}' }), "'{\"a\":1}'")
  const my = dialectFor(JDBC_PRESETS.mysql)
  assert.equal(my.quoteIdentifier('a`b'), '`a``b`')
  assert.equal(my.placeholder(1), '?')
  assert.equal(my.literal({ kind: 'bool', value: true }), 'TRUE', 'the native MySQL dialect spells booleans as SQL keywords')
  assert.equal(my.literal({ kind: 'text', value: "it's" }), "'it''s'")
  assert.equal(my.literal({ kind: 'bytes', base64: 'AQI=', length: 2 }), "X'0102'")
  const ora = dialectFor(JDBC_PRESETS.oracle)
  assert.equal(ora.placeholder(1), ':1', 'the native Oracle dialect spells positional binds :n')
  assert.equal(ora.literal({ kind: 'bytes', base64: 'AQI=', length: 2 }), "HEXTORAW('0102')")
  assert.equal(ora.literal({ kind: 'opaque', typeName: 'XMLTYPE', display: '<x/>' }), undefined)
  assert.equal(dialectFor(JDBC_PRESETS.generic).literal({ kind: 'null' }), 'NULL')
  assert.equal(renderJdbcUrl('jdbc:postgresql://{host}:{port}/{database}', { host: 'h', port: 5432, database: 'app', service: undefined, user: undefined }), 'jdbc:postgresql://h:5432/app')
  assert.equal(renderJdbcUrl('jdbc:oracle:thin:@//{host}:{port}/{service}', { host: 'h', port: 1521, database: undefined, service: 'ORCL', user: undefined }), 'jdbc:oracle:thin:@//h:1521/ORCL')
  assert.equal(renderJdbcUrl('jdbc:fake://{host}:{port}', { host: 'h', port: undefined, database: undefined, service: undefined, user: undefined }), 'jdbc:fake://h:')
  assert.throws(() => renderJdbcUrl('jdbc:x://{host}', { host: undefined }), /needs a host/)
})

test('bridge failures are classified by class name, SQLSTATE and the preset vendor table', () => {
  function reply(reply: Record<string, unknown>): unknown { return new SidecarReplyError(reply as never) }
  assert.equal(classifyJdbcError(reply({ message: 'cancelled', className: 'cancelled' })).kind, 'cancelled')
  assert.equal(classifyJdbcError(reply({ message: 'timeout', className: 'MySQLTimeoutException', sqlState: null, vendorCode: 0 })).kind, 'timeout')
  assert.equal(classifyJdbcError(reply({ message: 'ORA-01013', className: 'SQLException', sqlState: '72000', vendorCode: 1013 }), 'oracle').kind, 'timeout')
  assert.equal(classifyJdbcError(reply({ message: 'dup', className: 'SQLIntegrityConstraintViolationException', sqlState: '23000', vendorCode: 1062 }), 'mysql').kind, 'constraint')
  assert.equal(classifyJdbcError(reply({ message: "Table 'app.t' doesn't exist", className: 'SQLException', sqlState: '42S02', vendorCode: 1146 }), 'mysql').kind, 'not-found')
  assert.equal(classifyJdbcError(reply({ message: 'ER_DUP_ENTRY', className: 'SQLException', sqlState: null, vendorCode: 1062 }), 'mysql').kind, 'constraint')
  assert.equal(classifyJdbcError(reply({ message: 'ORA-00942: table or view does not exist', className: 'SQLException', sqlState: '42000', vendorCode: 942 }), 'oracle').kind, 'not-found')
  assert.equal(classifyJdbcError(reply({ message: 'current transaction is aborted', className: 'PSQLException', sqlState: '25P02', vendorCode: 0 }), 'postgresql').kind, 'data')
  assert.equal(classifyJdbcError(reply({ message: 'canceling statement due to user request', className: 'PSQLException', sqlState: '57014', vendorCode: 7 })).kind, 'cancelled')
  assert.equal(classifyJdbcError(reply({ message: 'syntax error at or near "FROM" at character 1', className: 'PSQLException', sqlState: '42601', vendorCode: 0 })).kind, 'syntax')
  assert.deepEqual(asDriverError(classifyJdbcError(reply({ message: 'syntax error at character 42', className: 'PSQLException', sqlState: '42601', vendorCode: 0 })))?.details, { position: 42 })
  assert.equal(classifyJdbcError(reply({ message: 'nope', className: 'SQLException', sqlState: null, vendorCode: 0 })).kind, 'unknown')
  assert.equal(classifyJdbcError(jdbcError('database/unsupported', 'x')).kind, 'disconnect', 'a non-reply error is a transport failure')
  assert.equal(classifyJdbcError(reply({ message: 'nope', className: 'SQLFeatureNotSupportedException', sqlState: '0A000', vendorCode: 0 })).kind, 'unsupported')
})

test('wire values ↔ CellValue: typed getters stay typed, int64 / decimal / temporal / json keep their text', () => {
  const decode = (raw: unknown, logicalType: 'integer' | 'text' | 'decimal' | 'json' | 'unknown') => jdbcValueCodec.decode(raw, { nativeType: 'x', logicalType })
  assert.deepEqual(decode(null, 'integer'), { kind: 'null' })
  assert.deepEqual(decode(17, 'integer'), { kind: 'int64', value: '17' })
  assert.deepEqual(decode(1.5, 'unknown'), { kind: 'number', value: 1.5 })
  assert.deepEqual(decode({ $int64: '9223372036854775807' }, 'integer'), { kind: 'int64', value: '9223372036854775807' })
  assert.deepEqual(decode({ $decimal: '12.50', scale: 2 }, 'decimal'), { kind: 'decimal', value: '12.50', scale: 2 })
  assert.deepEqual(decode({ $temporal: 'timestamptz', value: '2024-01-01 10:00:00+01' }, 'unknown'), { kind: 'temporal', subtype: 'timestamptz', value: '2024-01-01 10:00:00+01' })
  assert.deepEqual(decode({ $json: '{"a":1}' }, 'json'), { kind: 'json', raw: '{"a":1}' })
  assert.deepEqual(decode({ $float: 'NaN' }, 'unknown'), { kind: 'float-special', value: 'NaN' })
  assert.deepEqual(decode({ $bytes: 'AQI=', truncated: true }, 'unknown'), { kind: 'bytes', base64: 'AQI=', length: 2, truncated: true })
  assert.deepEqual(decode({ $text: 'abc', truncated: true }, 'text'), { kind: 'text', value: 'abc', truncated: true })
  assert.deepEqual(decode({ $opaque: 'XMLTYPE', display: '<x/>' }, 'unknown'), { kind: 'opaque', typeName: 'XMLTYPE', display: '<x/>', reason: 'unsupported-type' })
  assert.deepEqual(decode('plain', 'json'), { kind: 'json', raw: 'plain' })
  const encode = jdbcValueCodec.encode.bind(jdbcValueCodec)
  assert.equal(encode({ kind: 'null' }), null)
  assert.equal(encode({ kind: 'bool', value: true }), true)
  assert.deepEqual(encode({ kind: 'int64', value: '-5' }), { $int64: '-5' })
  assert.deepEqual(encode({ kind: 'decimal', value: '1.10' }), { $decimal: '1.10' })
  assert.deepEqual(encode({ kind: 'temporal', subtype: 'date', value: '2024-01-01' }), { $temporal: 'date', value: '2024-01-01' })
  assert.deepEqual(encode({ kind: 'json', raw: '[1]' }), { $json: '[1]' })
  assert.deepEqual(encode({ kind: 'bytes', base64: 'AQI=', length: 2 }), { $bytes: 'AQI=' })
  assert.throws(() => encode({ kind: 'int64', value: '99999999999999999999' }), /BIGINT range/)
  assert.throws(() => encode({ kind: 'opaque', typeName: 'x', display: '' }), /opaque/)
  assert.throws(() => encode({ kind: 'float-special', value: 'NaN' }), /NaN/)
})

test('through the fake bridge: connect renders the URL and opens a session; execute, cursors, OUT params and next() follow the facets', async () => {
  const { session, runtime } = await connectFake()
  try {
    assert.equal((await session.probe(new AbortController().signal)).serverVersion, '1.0')
    assert.equal((await session.probe(new AbortController().signal)).facts.driverClass, 'fake.Driver')
    assert.deepEqual((await session.facets.catalog!.namespaces(new AbortController().signal)).map((info) => info.path), [['public'], ['audit']])
    const objects = await session.facets.catalog!.objects(['public'], {}, new AbortController().signal)
    assert.deepEqual(objects.map((info) => [info.name, info.kind, info.comment]), [['users', 'table', undefined], ['v_users', 'view', 'a view']])
    const described = await session.facets.catalog!.describe({ namespace: ['public'], name: 'users' }, new AbortController().signal)
    assert.deepEqual(described.columns.map((column) => [column.name, column.logicalType, column.nullable, column.identity]), [['id', 'integer', false, true], ['name', 'text', true, false]])
    assert.deepEqual(described.rowIdentity, { columns: ['id'], kind: 'primary-key' })
    assert.equal(described.foreignKeys.length, 0)
    await assert.rejects(() => session.facets.catalog!.describe({ namespace: ['public'], name: 'missing' }, new AbortController().signal), /was not found/)
    const routines = await session.facets.catalog!.routines!(['public'], {}, new AbortController().signal)
    assert.deepEqual(routines.map((routine) => [routine.name, routine.kind]), [['add_user', 'procedure'], ['user_count', 'function']])
    assert.deepEqual((await session.facets.catalog!.search!('V_', ['public'], 10, {}, new AbortController().signal)).map((info) => info.name), ['v_users'])
    await session.ping!(new AbortController().signal)
    // A plain read.
    const one = await session.execute({ sql: 'SELECT 1 AS n', maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: new AbortController().signal })
    assert.deepEqual(one.results[0], { kind: 'rows', columns: [{ name: 'n', ordinal: 1, nativeType: 'integer', logicalType: 'integer', nullable: false, editable: false, generated: false, identity: false, precision: 32, scale: 0, length: 11 }], rows: [[{ kind: 'int64', value: '1' }]], hasMore: false, commandTag: 'SELECT', warnings: [] })
    const update = await session.execute({ sql: "UPDATE t SET a = 'x' WHERE id = $1", params: [{ kind: 'number', value: 1 }], maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: new AbortController().signal })
    assert.deepEqual(update.results[0], { kind: 'status', commandTag: 'UPDATE', affectedRows: 3, warnings: [] })
    // Cursor: 5 rows in pages of 2 (the first page in execute, the rest through fetch).
    const first = await session.execute({ sql: 'SELECT i FROM CURSOR_TABLE', maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal: new AbortController().signal })
    assert.equal(first.results[0]?.kind === 'rows' && first.results[0].hasMore, true)
    const second = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: new AbortController().signal })
    assert.equal(second.rows.length, 2)
    assert.equal(second.hasMore, true)
    const third = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: new AbortController().signal })
    assert.equal(third.rows.length, 1)
    assert.equal(third.hasMore, false)
    // CALL: two results then OUT parameters through next().
    const call = await session.execute({ sql: 'CALL p(1, ?)', params: [{ kind: 'number', value: 7 }, { kind: 'number', value: 0 }], paramModes: ['in', 'out'], maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: new AbortController().signal })
    assert.equal(call.results[0]?.kind, 'rows')
    const next1 = await session.facets.continuation!.next!()
    assert.deepEqual(next1, { kind: 'status', commandTag: 'NEXT', affectedRows: 1, warnings: [] })
    assert.equal(await session.facets.continuation!.next!(), undefined)
    assert.equal(await session.facets.continuation!.next!(), undefined, 'next() past the end stays undefined')
    // Failures classify through the runtime.
    await assert.rejects(() => session.execute({ sql: 'SELECT THROW_25P02', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: new AbortController().signal }), (error: unknown) => runtime.classifyError(error).kind === 'data')
    await assert.rejects(() => session.execute({ sql: 'SELECT THROW_TIMEOUT', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: new AbortController().signal }), (error: unknown) => runtime.classifyError(error).kind === 'timeout')
    // Transactions: begin / status / commit, and the status after a hand-run statement.
    const tx = session.facets.transaction!
    await tx.begin(new AbortController().signal)
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: 'read-committed', readOnly: false })
    assert.deepEqual(await tx.commit(new AbortController().signal), { commandTag: 'COMMIT' })
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'committed' })
    assert.deepEqual(await tx.status(), { state: 'none' })
    await assert.rejects(() => tx.begin(new AbortController().signal, { isolation: 'snapshot' }), /isolation level/, 'no preset offers snapshot isolation')
    // A cancelled statement: the abort sends `cancel`, the request rejects as cancelled, the session stays usable.
    const controller = new AbortController()
    const slow = session.execute({ sql: 'SELECT SLEEP(60)', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 100))
    await session.cancel('user')
    await assert.rejects(() => slow, (error: unknown) => runtime.classifyError(error).kind === 'cancelled')
    const again = await session.execute({ sql: 'SELECT 1 AS n', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: new AbortController().signal })
    assert.equal(again.results[0]?.kind, 'rows')
  } finally { await session.close() }
})


test('connect validation and failures: an incomplete form is a data error, a refused host is classified, a rejected template fails the load', async () => {
  const { runtime } = await connectFake()
  const draft = { driverId: 'jdbc-fake-1' as never, productId: 'generic' as never, options: { host: '', port: 70000, properties: 'nope=1' }, readOnly: false }
  assert.deepEqual((await runtime.validateConnection(draft)).map((issue) => issue.path), ['host', 'port', 'database'])
  await assert.rejects(() => runtime.connect({ connectionId: 'c2', revision: 1, driverId: 'jdbc-fake-1' as never, productId: 'generic' as never, options: { host: 'bad-host', port: 5432, database: 'x' }, secrets: {}, namespace: [], access: 'read-write', timeouts: { connectMs: 2_000, statementMs: 0 }, signal: new AbortController().signal }),
    (error: unknown) => runtime.classifyError(error).kind === 'disconnect' && /Connection refused/.test((error as Error).message))
  const rejecting = createJdbcProvider({ java: JAVA_FOUND, spawnFor: fakeSpawn('reject-url') })
  try { await assert.rejects(() => rejecting.testLoad(jdbcConfig(), CONTEXT), /not the URL template/) } finally { await rejecting.shutdown?.() }
})

test('MySQL JDBC: the database is optional, an empty value connects at server level, and the picked namespace opens that database', async () => {
  const log = join(tmpdir(), `dsh-dc-jdbc-mysql-${process.pid}-${Date.now()}.log`)
  const previous = process.env.FAKE_BRIDGE_LOG
  process.env.FAKE_BRIDGE_LOG = log
  try {
    const opened = await connectFake({
      presetId: 'mysql', namespace: ['shop'], options: { port: 3306 },
      config: { familyLabel: undefined, urlTemplate: JDBC_PRESETS.mysql.urlTemplate, defaultPort: 3306, properties: {} },
    })
    try {
      const draft = { driverId: 'jdbc-fake-1' as never, productId: 'mysql' as never, options: { host: 'db.example', port: 3306, user: 'alice' }, readOnly: false }
      assert.deepEqual(await opened.runtime.validateConnection(draft), [], 'a MySQL JDBC connection may leave the database empty')
      const bare = await opened.runtime.connect({
        connectionId: 'c2', revision: 1, driverId: opened.config.id as never, productId: opened.config.familyId as never,
        options: { host: 'db.example', port: 3306, user: 'alice' }, secrets: {}, namespace: [], access: 'read-write',
        timeouts: { connectMs: 5_000, statementMs: 0 }, signal: new AbortController().signal,
      })
      try {
        const frames = readFileSync(log, 'utf8').split(/\r?\n/).filter((line) => line.trim() !== '')
          .map((line) => JSON.parse(line) as { kind?: string; url?: string })
        assert.deepEqual(frames.filter((frame) => frame.kind === 'open').map((frame) => frame.url), [
          'jdbc:mysql://db.example:3306/shop',
          'jdbc:mysql://db.example:3306/',
        ], 'the picked namespace overrides the default database; without either the URL stays at the server level')
      } finally { await bare.close() }
    } finally {
      await opened.session.close()
      await opened.manager.closeAll()
    }
  } finally {
    if (previous === undefined) delete process.env.FAKE_BRIDGE_LOG
    else process.env.FAKE_BRIDGE_LOG = previous
    rmSync(log, { force: true })
  }
})

test('PostgreSQL JDBC: the database is optional, the namespace is the schema, and connecting sets search_path', async () => {
  const log = join(tmpdir(), `dsh-dc-jdbc-postgres-${process.pid}-${Date.now()}.log`)
  const previous = process.env.FAKE_BRIDGE_LOG
  process.env.FAKE_BRIDGE_LOG = log
  try {
    const opened = await connectFake({
      presetId: 'postgresql', namespace: ['audit'], options: { port: 5432, database: '' },
      config: { familyId: 'postgres', familyLabel: undefined, urlTemplate: JDBC_PRESETS.postgresql.urlTemplate, defaultPort: 5432, properties: {} },
    })
    try {
      const draft = { driverId: 'jdbc-fake-1' as never, productId: 'postgres' as never, options: { host: 'db.example', port: 5432, user: 'alice' }, readOnly: false }
      assert.deepEqual(await opened.runtime.validateConnection(draft), [], 'pgjdbc may omit the database (it defaults to the user-named database)')
      const frames = readFileSync(log, 'utf8').split(/\r?\n/).filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as { kind?: string; url?: string; sql?: string })
      assert.deepEqual(frames.filter((frame) => frame.kind === 'open').map((frame) => frame.url), ['jdbc:postgresql://db.example:5432/'],
        'the schema namespace must not be put into the PostgreSQL database placeholder')
      assert.deepEqual(frames.filter((frame) => frame.kind === 'query' && (frame.sql ?? '').startsWith('SET search_path TO ')).map((frame) => frame.sql), ['SET search_path TO "audit"'],
        'the target schema becomes the session search_path')
    } finally {
      await opened.session.close()
      await opened.manager.closeAll()
    }
  } finally {
    if (previous === undefined) delete process.env.FAKE_BRIDGE_LOG
    else process.env.FAKE_BRIDGE_LOG = previous
    rmSync(log, { force: true })
  }
})

test('the generic catalog folds DatabaseMetaData rows: namespaces, objects, descriptions with indexes and foreign keys', async () => {
  const calls: string[] = []
  const catalog = createGenericCatalogFacet({
    defaultSchema: () => 'public',
    metadata: async (request) => {
      calls.push(request.op)
      if (request.op === 'describe') return { columns: ['ORDINAL_POSITION', 'COLUMN_NAME', 'DATA_TYPE', 'TYPE_NAME', 'COLUMN_SIZE', 'DECIMAL_DIGITS', 'NULLABLE', 'COLUMN_DEF', 'IS_AUTOINCREMENT', 'IS_GENERATEDCOLUMN', 'REMARKS'], rows: [[2, 'name', 12, 'varchar', 50, 0, 1, null, 'NO', 'NO', null], [1, 'id', 4, 'int4', 10, 0, 0, null, 'YES', 'NO', null]], primaryKey: { columns: ['COLUMN_NAME', 'KEY_SEQ', 'PK_NAME'], rows: [['id', 1, 'users_pkey']] } }
      if (request.op === 'indexes') return { columns: ['INDEX_NAME', 'NON_UNIQUE', 'COLUMN_NAME', 'ORDINAL_POSITION', 'TYPE'], rows: [['users_pkey', false, 'id', 1, 0], ['users_name_idx', false, 'name', 1, 0], ['users_name_idx', false, 'id', 2, 0], [null, true, null, 1, 0]], imports: { columns: ['PKTABLE_CAT', 'PKTABLE_SCHEM', 'PKTABLE_NAME', 'PKCOLUMN_NAME', 'FKCOLUMN_NAME', 'FK_NAME', 'PK_NAME', 'UPDATE_RULE', 'DELETE_RULE'], rows: [['main', 'public', 'roles', 'id', 'role_id', 'users_role_fk', 'roles_pkey', 'NO ACTION', 'CASCADE'], ['main', 'public', 'roles', 'code', 'role_code', 'users_role_fk', 'roles_pkey', 'NO ACTION', 'CASCADE']] } }
      return { columns: [], rows: [] }
    },
  })
  const signal = new AbortController().signal
  assert.deepEqual(await catalog.namespaces(signal), [{ path: ['public'], isDefault: true }])
  const described = await catalog.describe({ namespace: [], name: 'users' }, signal)
  assert.deepEqual(described.columns.map((column) => column.name), ['id', 'name'], 'columns are ordered by ORDINAL_POSITION')
  assert.deepEqual(described.indexes.map((index) => [index.name, index.kind, index.columns.map((column) => column.name)]), [['users_pkey', 'primary', ['id']], ['users_name_idx', 'unique', ['name', 'id']]])
  assert.deepEqual(described.foreignKeys, [{ name: 'users_role_fk', columns: ['role_id', 'role_code'], references: { namespace: ['public'], table: 'roles', columns: ['id', 'code'] } }])
  assert.deepEqual(calls, ['namespaces', 'describe', 'indexes'])
})
