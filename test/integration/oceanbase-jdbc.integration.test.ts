/**
 * Real OceanBase through the JDBC DriverPack, OceanBase Connector/J and the committed Java bridge.
 * MySQL mode and Oracle mode have separate opt-in URLs and are skipped unless their URL and the
 * driver JAR are available:
 *
 *   DC_OB_URL=mysql://root@test@127.0.0.1:2881/test
 *   DC_OB_ORACLE_URL=oracle://app@oracle_tenant@127.0.0.1:2881/APP
 *   DC_OB_JDBC_JAR  (optional; default node_modules/.cache/dsh-dc/oceanbase-client-2.4.18.jar)
 *
 * The URL username decodes to `root@test`; the test feeds it back as the separate `user` / `tenant`
 * form fields so the OceanBase username assembly and the real driver are exercised together.
 *
 * Covered: probe (including the dynamic EXPLAIN ANALYZE gate), bound parameters and typed values,
 * DDL/DML, multi-page cursor continuation, early cursor close, catalog browse/describe/search/DDL,
 * estimated plan, edit facet, managed transactions and savepoints, classified errors, statement
 * cancellation, session listing + KILL QUERY, and a 100k-row streaming run under a 96 MB JVM heap.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { CellValue, ColumnMetadata, JdbcDriverConfig, JavaSettings, ResultSet } from '@dsh-data-center/driver-sdk/wire'
import type { DriverSession } from '@dsh-data-center/driver-sdk/runtime'
import { inspectJars } from '../../packages/driver-jdbc/src/jar-inspect.ts'
import { JvmManager } from '../../packages/driver-jdbc/src/jvm.ts'
import { manifestFor } from '../../packages/driver-jdbc/src/manifest.ts'
import { JDBC_PRESETS } from '../../packages/driver-jdbc/src/presets.ts'
import { createJdbcRuntime } from '../../packages/driver-jdbc/src/runtime.ts'

const CACHE_DIR = fileURLToPath(new URL('../../node_modules/.cache/dsh-dc/', import.meta.url))
const URL_VALUE = process.env['DC_OB_URL'] ?? ''
const ODP_URL = process.env['DC_OB_ODP_URL'] ?? ''
const ORACLE_URL = process.env['DC_OB_ORACLE_URL'] ?? ''
const JAR_PATH = process.env['DC_OB_JDBC_JAR'] || `${CACHE_DIR}oceanbase-client-2.4.18.jar`
const SKIP: string | false = URL_VALUE === ''
  ? 'DC_OB_URL is not set'
  : !existsSync(JAR_PATH)
    ? `DC_OB_JDBC_JAR is not set and ${JAR_PATH} is missing`
    : false
const ODP_SKIP: string | false = ODP_URL === ''
  ? 'DC_OB_ODP_URL is not set'
  : !existsSync(JAR_PATH)
    ? `DC_OB_JDBC_JAR is not set and ${JAR_PATH} is missing`
    : false
const ORACLE_SKIP: string | false = ORACLE_URL === ''
  ? 'DC_OB_ORACLE_URL is not set'
  : !existsSync(JAR_PATH)
    ? `DC_OB_JDBC_JAR is not set and ${JAR_PATH} is missing`
    : false

function cellText(cell: CellValue | undefined): string {
  if (cell === undefined) return ''
  switch (cell.kind) {
    case 'number': case 'int64': case 'decimal': case 'text': return String(cell.value)
    case 'bool': return String(cell.value)
    case 'null': return 'NULL'
    default: return cell.kind
  }
}

type RowSet = ResultSet | { readonly rows: readonly (readonly CellValue[])[] }

function rowsOf(set: RowSet | undefined): string[][] {
  return set !== undefined && 'rows' in set ? set.rows.map((row) => row.map(cellText)) : []
}

test('real JDBC OceanBase MySQL: connect, cursor, catalog, plan, edit, transactions, cancel, sessions and bounded streaming', { skip: SKIP, timeout: 180_000 }, async () => {
  const parsed = new URL(URL_VALUE)
  const decodedUser = decodeURIComponent(parsed.username)
  const at = decodedUser.indexOf('@')
  const user = at >= 0 ? decodedUser.slice(0, at) : decodedUser
  const tenant = at >= 0 ? decodedUser.slice(at + 1) : (process.env['DC_OB_TENANT'] ?? 'test')
  const password = decodeURIComponent(parsed.password)
  const port = Number(parsed.port || 2881)
  const database = parsed.pathname.replace(/^\/+/, '') || 'test'
  const host = parsed.hostname
  const signal = (): AbortSignal => new AbortController().signal

  const inspected = await inspectJars([JAR_PATH], 'oceanbase-mysql')
  assert.equal(inspected.candidate.driverClass, 'com.oceanbase.jdbc.Driver')
  const preset = JDBC_PRESETS['oceanbase-mysql']
  const config: JdbcDriverConfig = {
    id: 'jdbc-it-oceanbase-mysql', familyId: 'oceanbase-mysql', presetId: 'oceanbase-mysql',
    driverClass: inspected.candidate.driverClass, driverVersion: inspected.candidate.driverVersion, driverTitle: inspected.candidate.title,
    jars: inspected.jars, urlTemplate: preset.urlTemplate, defaultPort: preset.defaultPort,
    properties: { ...preset.propertyDefaults }, jvmOptions: [], enabled: true, createdAt: 0,
  }
  const settings: JavaSettings = { mode: 'auto', maxHeapMb: 96, idleMinutes: 5 }
  const manager = new JvmManager()
  const runtime = createJdbcRuntime(config, preset, { manager, context: { javaSettings: () => settings }, manifest: manifestFor(config, preset) })
  const connect = (connectionId: string): Promise<DriverSession> => runtime.connect({
    connectionId, revision: 1, driverId: config.id as never, productId: config.familyId as never,
    options: { access: 'observer', host, port, database, user, tenant }, secrets: password === '' ? {} : { password },
    namespace: [], access: 'read-write', timeouts: { connectMs: 30_000, statementMs: 30_000 }, signal: signal(),
  })

  const table = `dc_ji_ob_${Math.random().toString(36).slice(2, 8)}`
  let session: DriverSession | undefined
  try {
    session = await connect('ob-primary')
    const probe = await session.probe(signal())
    assert.equal(probe.facts.driverClass, 'com.oceanbase.jdbc.Driver')
    assert.ok(probe.facts.driverVersion !== '', 'the driver version is reported')
    assert.match(probe.serverVersion, /^\d+\.\d+/)
    assert.equal(probe.features['query.execute']?.state, 'supported')
    assert.equal(probe.features['result.continue']?.state, 'supported')
    assert.equal(probe.features['catalog.browse']?.state, 'supported')
    assert.equal(probe.features['planner.estimated']?.state, 'supported')
    assert.equal(probe.features['session.list']?.state, 'supported')

    // Bound values keep their typed wire representation in MySQL mode.
    const bound = await session.execute({
      sql: 'SELECT ? AS n, ? AS s', params: [{ kind: 'number', value: 7 }, { kind: 'text', value: 'ok' }],
      maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: signal(),
    })
    assert.deepEqual(rowsOf(bound.results[0]), [['7', 'ok']])

    await session.execute({ sql: `DROP TABLE IF EXISTS ${table}`, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    await session.execute({
      sql: `CREATE TABLE ${table} (id INT PRIMARY KEY, name VARCHAR(50), score DECIMAL(10,2))`,
      maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal(),
    })
    const inserted = await session.execute({
      sql: `INSERT INTO ${table} (id, name, score) VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?), (?, ?, ?), (?, ?, ?)`,
      params: [
        { kind: 'number', value: 1 }, { kind: 'text', value: 'one' }, { kind: 'decimal', value: '1.50', scale: 2 },
        { kind: 'number', value: 2 }, { kind: 'text', value: 'two' }, { kind: 'decimal', value: '2.50', scale: 2 },
        { kind: 'number', value: 3 }, { kind: 'text', value: 'three' }, { kind: 'decimal', value: '3.50', scale: 2 },
        { kind: 'number', value: 4 }, { kind: 'text', value: 'four' }, { kind: 'decimal', value: '4.50', scale: 2 },
        { kind: 'number', value: 5 }, { kind: 'text', value: 'five' }, { kind: 'decimal', value: '5.50', scale: 2 },
      ],
      maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal(),
    })
    assert.equal(inserted.results[0]?.kind === 'status' && inserted.results[0].affectedRows, 5)

    // A real server-side cursor: the result is pulled page by page under useCursorFetch.
    const first = await session.execute({
      sql: `SELECT id, name, score FROM ${table} ORDER BY id`,
      maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal: signal(),
    })
    assert.deepEqual(rowsOf(first.results[0]), [['1', 'one', '1.50'], ['2', 'two', '2.50']])
    assert.equal(first.results[0]?.kind === 'rows' && first.results[0].hasMore, true)
    const second = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: signal() })
    assert.deepEqual(rowsOf(second), [['3', 'three', '3.50'], ['4', 'four', '4.50']])
    assert.equal(second.hasMore, true)
    const third = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: signal() })
    assert.deepEqual(rowsOf(third), [['5', 'five', '5.50']])
    assert.equal(third.hasMore, false)
    assert.equal(await session.facets.continuation!.next!(signal()), undefined, 'the Host probes and ends the exhausted statement cleanly')

    // Closing a cursor early must not pin or corrupt the session.
    const early = await session.execute({
      sql: `SELECT id FROM ${table} ORDER BY id`,
      maxRows: 1, fetchSize: 1, offset: 0, continuable: true, signal: signal(),
    })
    assert.equal(early.results[0]?.kind === 'rows' && early.results[0].hasMore, true)
    await session.facets.continuation!.close(signal())
    const afterClose = await session.execute({ sql: 'SELECT COUNT(*) AS n FROM ' + table, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    assert.deepEqual(rowsOf(afterClose.results[0]), [['5']])

    // The reused MySQL knowledge over the bridge: namespaces, objects, describe, search, routines, DDL.
    const catalog = session.facets.catalog!
    assert.ok((await catalog.namespaces(signal())).some((entry) => entry.path[0] === database))
    const objects = await catalog.objects([database], {}, signal())
    assert.ok(objects.some((object) => object.name.toLowerCase() === table.toLowerCase() && object.kind === 'table'))
    const described = await catalog.describe({ namespace: [database], name: table }, signal())
    assert.deepEqual(described.columns.map((column) => column.name), ['id', 'name', 'score'])
    assert.equal(described.columns.find((column) => column.name === 'score')?.logicalType, 'decimal')
    assert.deepEqual(described.rowIdentity, { columns: ['id'], kind: 'primary-key' })
    assert.ok((await catalog.search!(table.toLowerCase(), [database], 10, {}, signal())).some((object) => object.name.toLowerCase() === table.toLowerCase()))
    assert.ok(Array.isArray(await catalog.routines!([database], {}, signal())))
    assert.match(await catalog.ddl!({ namespace: [database], name: table }, signal()), new RegExp(table, 'i'))

    // Estimated plan uses OceanBase's flat operator JSON; EXPLAIN ANALYZE is version-gated by probe.
    const estimated = await session.facets.planner!.explain(`SELECT * FROM ${table} WHERE id = 1`, { analyze: false, signal: signal() })
    assert.ok(estimated.text.toLowerCase().includes(table.toLowerCase()) || estimated.raw !== undefined)
    assert.ok(probe.features['planner.analyze']?.state === 'supported' || probe.features['planner.analyze']?.state === 'unavailable')
    if (probe.features['planner.analyze']?.state === 'supported') {
      const actual = await session.facets.planner!.explain(`SELECT * FROM ${table} WHERE id = 1`, { analyze: true, signal: signal() })
      assert.ok(actual.text.length > 0)
    } else {
      await assert.rejects(() => session!.facets.planner!.explain(`SELECT * FROM ${table} WHERE id = 1`, { analyze: true, signal: signal() }),
        (error: unknown) => error instanceof Error,
        'a probe that reports EXPLAIN ANALYZE unavailable must match what the server accepts')
    }

    // Edit facet emits positional bind markers that the bridge can apply.
    const idColumn: ColumnMetadata = { name: 'ID', ordinal: 1, nativeType: 'INT', logicalType: 'integer', nullable: false, editable: true, generated: false, identity: false }
    const nameColumn: ColumnMetadata = { name: 'NAME', ordinal: 2, nativeType: 'VARCHAR(50)', logicalType: 'text', nullable: true, editable: true, generated: false, identity: false }
    const edit = session.facets.edit!
    const insertPlan = await edit.build({
      table: { namespace: [database], name: table }, columns: [idColumn, nameColumn], rowIdentity: { columns: ['ID'], kind: 'primary-key' },
      operation: { kind: 'insert', values: { ID: { kind: 'int64', value: '6' }, NAME: { kind: 'text', value: 'six' } } },
    })
    assert.match(insertPlan.statements[0]!.sql, /\?/)
    assert.equal(insertPlan.statements[0]!.sql.includes(':1'), false)
    await session.execute({ sql: insertPlan.statements[0]!.sql, params: insertPlan.statements[0]!.params, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    const updated = await edit.build({
      table: { namespace: [database], name: table }, columns: [idColumn, nameColumn], rowIdentity: { columns: ['ID'], kind: 'primary-key' },
      operation: { kind: 'update', key: { ID: { kind: 'int64', value: '6' } }, values: { NAME: { kind: 'text', value: 'six-updated' } } },
    })
    await session.execute({ sql: updated.statements[0]!.sql, params: updated.statements[0]!.params, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    const afterUpdate = await session.execute({ sql: `SELECT name FROM ${table} WHERE id = 6`, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    assert.deepEqual(rowsOf(afterUpdate.results[0]), [['six-updated']])

    // Managed transactions: savepoint rollback then full rollback, then commit.
    const tx = session.facets.transaction!
    await tx.begin(signal())
    assert.equal((await tx.status()).state, 'open')
    await session.execute({ sql: `INSERT INTO ${table} (id, name) VALUES (7, 'seven')`, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    await tx.savepoint!('sp1', signal())
    await session.execute({ sql: `INSERT INTO ${table} (id, name) VALUES (8, 'eight')`, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    await tx.rollbackTo!('sp1', signal())
    const rolledBackTo = await session.execute({ sql: `SELECT COUNT(*) AS n FROM ${table} WHERE id IN (7, 8)`, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    assert.deepEqual(rowsOf(rolledBackTo.results[0]), [['1']], 'the savepoint kept 7 and rolled back 8')
    await tx.rollback(signal())
    const afterRollback = await session.execute({ sql: `SELECT COUNT(*) AS n FROM ${table} WHERE id IN (7, 8)`, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    assert.deepEqual(rowsOf(afterRollback.results[0]), [['0']])
    await tx.begin(signal())
    await session.execute({ sql: `INSERT INTO ${table} (id, name) VALUES (9, 'nine')`, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    assert.equal((await tx.commit(signal())).commandTag, 'COMMIT')
    const afterCommit = await session.execute({ sql: `SELECT COUNT(*) AS n FROM ${table} WHERE id = 9`, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    assert.deepEqual(rowsOf(afterCommit.results[0]), [['1']])

    // Error classification through the MySQL-family table.
    await assert.rejects(() => session!.execute({ sql: 'SELECT * FROM no_such_table_xyz', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() }),
      (error: unknown) => runtime.classifyError(error).kind === 'not-found')
    await assert.rejects(() => session!.execute({ sql: `INSERT INTO ${table} (id) VALUES (1)`, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() }),
      (error: unknown) => runtime.classifyError(error).kind === 'constraint')
    await assert.rejects(() => session!.execute({ sql: 'SELEKT 1', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() }),
      (error: unknown) => runtime.classifyError(error).kind === 'syntax')

    // Statement cancellation: cancel() confirms through the bridge and the session remains usable.
    const pending = session.execute({ sql: 'SELECT SLEEP(30) AS slept', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    await new Promise((resolve) => setTimeout(resolve, 400))
    const cancelStarted = Date.now()
    await session.cancel('user')
    await assert.rejects(() => pending, (error: unknown) => runtime.classifyError(error).kind === 'cancelled')
    assert.ok(Date.now() - cancelStarted < 8_000, 'cancel interrupted the sleep promptly')
    const afterCancel = await session.execute({ sql: 'SELECT 1 AS n', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    assert.deepEqual(rowsOf(afterCancel.results[0]), [['1']])

    // Session administration: another connection appears in the list and KILL QUERY stops its SLEEP.
    const peer = await connect('ob-peer')
    try {
      const sleeping = peer.execute({ sql: 'SELECT SLEEP(30) AS slept', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
      // Statement.cancel() above briefly leaves Connector/J's own cancellation connection in the
      // process list, so select the peer by the statement it is actually running rather than the
      // first non-self session.
      let other: Awaited<ReturnType<NonNullable<typeof session.facets.sessions>['list']>>[number] | undefined
      for (let attempt = 0; attempt < 50 && other === undefined; attempt += 1) {
        const list = await session.facets.sessions!.list(signal())
        assert.ok(list.some((entry) => entry.self === true), 'the observer session identifies itself')
        other = list.find((entry) => entry.self !== true && entry.statement?.includes('SLEEP(30)') === true)
        if (other === undefined) await new Promise((resolve) => setTimeout(resolve, 100))
      }
      assert.ok(other !== undefined, 'the peer connection running SLEEP(30) is listed')
      await session.facets.sessions!.kill(other!.id, { mode: 'cancel' }, signal())
      await assert.rejects(() => sleeping, /interrupt|cancel|query execution/i)
    } finally {
      await peer.close()
    }

    // 100k rows x 300-byte payload under a 96 MB heap: only driver-level cursor fetching survives.
    await session.execute({ sql: 'SET SESSION cte_max_recursion_depth = 120000', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    let page = await session.execute({
      sql: "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 100000) SELECT n, REPEAT('x', 300) AS payload FROM seq",
      maxRows: 500, fetchSize: 500, offset: 0, continuable: true, signal: signal(),
    })
    let streamed = page.results[0]!.kind === 'rows' ? page.results[0]!.rows.length : 0
    let pages = 1
    let hasMore = page.results[0]!.kind === 'rows' && page.results[0]!.hasMore
    while (hasMore) {
      const chunk = await session.facets.continuation!.fetch({ maxRows: 500, fetchSize: 500, signal: signal() })
      streamed += chunk.rows.length
      pages += 1
      hasMore = chunk.hasMore && chunk.rows.length > 0
    }
    assert.equal(streamed, 100000)
    assert.ok(pages >= 200, `expected at least 200 pages, got ${pages}`)
    assert.equal(manager.processes().length, 1)
  } finally {
    if (session !== undefined) {
      await session.execute({ sql: `DROP TABLE IF EXISTS ${table}`, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() }).catch(() => undefined)
      await session.close().catch(() => undefined)
    }
    await manager.closeAll().catch(() => undefined)
  }
})

test('real JDBC OceanBase MySQL through ODP: tenant#cluster routing, browsing and paging', { skip: ODP_SKIP, timeout: 120_000 }, async () => {
  const parsed = new URL(ODP_URL)
  const decodedUser = decodeURIComponent(parsed.username)
  const at = decodedUser.indexOf('@')
  const user = at >= 0 ? decodedUser.slice(0, at) : decodedUser
  const tenant = at >= 0 ? decodedUser.slice(at + 1) : (process.env['DC_OB_TENANT'] ?? 'test')
  const password = decodeURIComponent(parsed.password)
  const database = parsed.pathname.replace(/^\/+/, '') || 'test'
  const inspected = await inspectJars([JAR_PATH], 'oceanbase-mysql')
  const preset = JDBC_PRESETS['oceanbase-mysql']
  const config: JdbcDriverConfig = {
    id: 'jdbc-it-oceanbase-odp', familyId: 'oceanbase-mysql', presetId: 'oceanbase-mysql',
    driverClass: inspected.candidate.driverClass, driverVersion: inspected.candidate.driverVersion, driverTitle: inspected.candidate.title,
    jars: inspected.jars, urlTemplate: preset.urlTemplate, defaultPort: preset.defaultPort,
    properties: { ...preset.propertyDefaults }, jvmOptions: [], enabled: true, createdAt: 0,
  }
  const settings: JavaSettings = { mode: 'auto', maxHeapMb: 96, idleMinutes: 5 }
  const manager = new JvmManager()
  const runtime = createJdbcRuntime(config, preset, { manager, context: { javaSettings: () => settings }, manifest: manifestFor(config, preset) })
  const session = await runtime.connect({
    connectionId: 'ob-odp-jdbc', revision: 1, driverId: config.id as never, productId: config.familyId as never,
    options: {
      access: 'odp-cluster', host: parsed.hostname, port: Number(parsed.port || 2883), database, user, tenant,
      cluster: process.env['DC_OB_CLUSTER'] ?? 'obcluster',
    },
    secrets: password === '' ? {} : { password }, namespace: [], access: 'read-write',
    timeouts: { connectMs: 30_000, statementMs: 30_000 }, signal: new AbortController().signal,
  })
  try {
    const probe = await session.probe(new AbortController().signal)
    assert.equal(probe.facts.driverClass, 'com.oceanbase.jdbc.Driver')
    const first = await session.execute({
      sql: 'SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3 ORDER BY n',
      maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal: new AbortController().signal,
    })
    assert.deepEqual(rowsOf(first.results[0]?.kind === 'rows' ? first.results[0] : undefined), [['1'], ['2']])
    const next = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: new AbortController().signal })
    assert.deepEqual(rowsOf(next), [['3']])
    assert.equal(await session.facets.continuation!.next!(), undefined, 'ending the cursor and probing next() stays valid')
  } finally {
    await session.close()
    await manager.closeAll()
  }
})

test('real JDBC OceanBase Oracle: no ALL_MVIEWS dependency, Oracle types, ROWID editing and transaction state recovery', { skip: ORACLE_SKIP, timeout: 120_000 }, async () => {
  const parsed = new URL(ORACLE_URL)
  const decodedUser = decodeURIComponent(parsed.username)
  const at = decodedUser.indexOf('@')
  const user = at >= 0 ? decodedUser.slice(0, at) : decodedUser
  const tenant = at >= 0 ? decodedUser.slice(at + 1) : (process.env['DC_OB_TENANT'] ?? 'oracle')
  const password = decodeURIComponent(parsed.password)
  const port = Number(parsed.port || 2881)
  const database = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''))
  const schema = database || user.toUpperCase()
  const signal = (): AbortSignal => new AbortController().signal

  const inspected = await inspectJars([JAR_PATH], 'oceanbase-oracle')
  assert.equal(inspected.candidate.driverClass, 'com.oceanbase.jdbc.Driver')
  const preset = JDBC_PRESETS['oceanbase-oracle']
  const config: JdbcDriverConfig = {
    id: 'jdbc-it-oceanbase-oracle', familyId: 'oceanbase-oracle', presetId: 'oceanbase-oracle',
    driverClass: inspected.candidate.driverClass, driverVersion: inspected.candidate.driverVersion, driverTitle: inspected.candidate.title,
    jars: inspected.jars, urlTemplate: preset.urlTemplate, defaultPort: preset.defaultPort,
    properties: { ...preset.propertyDefaults }, jvmOptions: [], enabled: true, createdAt: 0,
  }
  const settings: JavaSettings = { mode: 'auto', maxHeapMb: 128, idleMinutes: 5 }
  const manager = new JvmManager()
  const runtime = createJdbcRuntime(config, preset, { manager, context: { javaSettings: () => settings }, manifest: manifestFor(config, preset) })
  const session = await runtime.connect({
    connectionId: 'ob-oracle-jdbc', revision: 1, driverId: config.id as never, productId: config.familyId as never,
    options: { access: 'observer', host: parsed.hostname, port, database, user, tenant },
    secrets: password === '' ? {} : { password }, namespace: [], access: 'read-write',
    timeouts: { connectMs: 30_000, statementMs: 30_000 }, signal: signal(),
  })
  const table = `DC_OB_ORA_${Math.random().toString(36).slice(2, 8)}`.toUpperCase()
  try {
    const probe = await session.probe(signal())
    assert.equal(probe.facts.driverClass, 'com.oceanbase.jdbc.Driver')
    assert.equal(probe.features['query.execute']?.state, 'supported')
    assert.notEqual(probe.features['planner.estimated']?.state, 'unknown')
    assert.notEqual(probe.features['planner.analyze']?.state, 'unknown')
    assert.notEqual(probe.features['session.list']?.state, 'unknown')

    // Catalog browsing must work on releases before ALL_MVIEWS existed; only ALL_OBJECTS is used.
    const catalog = session.facets.catalog!
    await catalog.objects([schema], {}, signal())

    await session.execute({
      sql: `CREATE TABLE ${table} (name VARCHAR2(64), bf BINARY_FLOAT, bd BINARY_DOUBLE, tstz TIMESTAMP(6) WITH TIME ZONE, tslz TIMESTAMP(6) WITH LOCAL TIME ZONE)`,
      maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal(),
    })
    await session.execute({
      sql: `INSERT INTO ${table} (name, bf, bd, tstz, tslz) VALUES (?, ?, ?, ?, ?)`,
      params: [
        { kind: 'text', value: 'one' },
        { kind: 'number', value: 1.25 },
        { kind: 'number', value: -2.5 },
        { kind: 'temporal', subtype: 'timestamptz', value: '2025-01-02T03:04:05.123456+08:00' },
        { kind: 'temporal', subtype: 'timestamptz', value: '2025-01-02T03:04:05.654321+08:00' },
      ],
      maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal(),
    })

    const selected = await session.execute({
      sql: `SELECT name, bf, bd, tstz, tslz, ROWID AS rid FROM ${table}`,
      maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: signal(),
    })
    const selectedRows = selected.results[0]
    assert.ok(selectedRows?.kind === 'rows')
    assert.deepEqual(selectedRows.columns.slice(0, 6).map((column) => column.logicalType), ['text', 'number', 'number', 'timestamptz', 'timestamptz', 'text'])
    const firstRow = selectedRows.rows[0]!
    assert.equal(firstRow[0]?.kind, 'text')
    assert.equal(firstRow[1]?.kind, 'number')
    assert.equal(firstRow[2]?.kind, 'number')
    assert.equal(firstRow[3]?.kind, 'temporal')
    assert.equal(firstRow[4]?.kind, 'temporal')
    assert.equal(firstRow[5]?.kind, 'text', 'ROWID is readable text, not an opaque cell')
    const rowid = firstRow[5]!
    assert.ok(rowid.kind === 'text' && rowid.value !== '')

    const described = await catalog.describe({ namespace: [schema], name: table }, signal())
    assert.deepEqual(described.rowIdentity, { columns: ['ROWID'], kind: 'rowid' })
    const ridColumn = described.columns.find((column) => column.name.toUpperCase() === 'ROWID')
    assert.equal(ridColumn?.logicalType, 'text')
    assert.equal(ridColumn?.generated, true)
    const plan = await session.facets.edit!.build({
      table: { namespace: [schema], name: table }, columns: described.columns, rowIdentity: described.rowIdentity,
      operation: { kind: 'update', key: { ROWID: rowid }, values: { NAME: { kind: 'text', value: 'two' } } },
    })
    await session.execute({
      sql: plan.statements[0]!.sql, params: plan.statements[0]!.params,
      maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal(),
    })
    const updated = await session.execute({
      sql: `SELECT name FROM ${table} WHERE ROWID = ?`, params: [rowid],
      maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal(),
    })
    assert.deepEqual(rowsOf(updated.results[0]), [['two']])

    // The Host's final-page path: 604 rows split 200 / 200 / 200 / 4, then the Host probes
    // next() once. OceanBase Connector/J must still have a valid Statement for that probe.
    const paged = await session.execute({
      sql: 'SELECT LEVEL AS N FROM DUAL CONNECT BY LEVEL <= 604', maxRows: 200, fetchSize: 200,
      offset: 0, continuable: true, signal: signal(),
    })
    let pagedTotal = paged.results[0]?.kind === 'rows' ? paged.results[0].rows.length : 0
    let pagedMore = paged.results[0]?.kind === 'rows' && paged.results[0].hasMore
    while (pagedMore) {
      const chunk = await session.facets.continuation!.fetch({ maxRows: 200, fetchSize: 200, signal: signal() })
      pagedTotal += chunk.rows.length
      pagedMore = chunk.hasMore
    }
    assert.equal(pagedTotal, 604)
    assert.equal(await session.facets.continuation!.next!(signal()), undefined)

    // A read-only serializable transaction must reject writes, then commit/rollback restores the
    // lease default so the next begin() is read-write and read-committed again.
    const tx = session.facets.transaction!
    await tx.begin(signal(), { isolation: 'serializable', readOnly: true })
    const readOnlyStatus = await tx.status()
    assert.deepEqual(readOnlyStatus, { state: 'open', aborted: false, isolation: 'serializable', readOnly: true })
    await assert.rejects(() => session.execute({
      sql: `INSERT INTO ${table} (name) VALUES ('blocked')`,
      maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal(),
    }), (error: unknown) => runtime.classifyError(error).kind !== 'protocol')
    await tx.rollback(signal())
    await tx.begin(signal(), { isolation: 'read-committed' })
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: 'read-committed', readOnly: false })
    await session.execute({
      sql: `INSERT INTO ${table} (name) VALUES ('written')`,
      maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal(),
    })
    assert.equal((await tx.commit(signal())).commandTag, 'COMMIT')
  } finally {
    await session.execute({ sql: `DROP TABLE ${table} PURGE`, maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() }).catch(() => undefined)
    await session.close().catch(() => undefined)
    await manager.closeAll().catch(() => undefined)
  }
})
