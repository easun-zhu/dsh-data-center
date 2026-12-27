import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import type { JdbcDriverConfig, JavaSettings, JdbcProviderContext } from '@dsh-data-center/driver-sdk/wire'
import { manifestFor } from '../packages/driver-jdbc/src/manifest.ts'
import { JDBC_PRESETS } from '../packages/driver-jdbc/src/presets.ts'
import { detectJava } from '../packages/driver-jdbc/src/java-detect.ts'
import { JvmManager } from '../packages/driver-jdbc/src/jvm.ts'
import { createJdbcRuntime } from '../packages/driver-jdbc/src/runtime.ts'

/**
 * The real Java bridge end to end (design §10): the committed `dc-jdbc-bridge.jar` runs on the
 * machine's JDK with the H2 in-memory driver, driven by the real `JvmManager` and `JdbcSession` —
 * hello / open / execute with binds / status results / cursors / transactions and savepoints /
 * the DatabaseMetaData catalog / error classification / a true cancel / close. Needs a JDK (≥ 11)
 * and the H2 JAR (downloaded into `node_modules/.cache` on first run); skipped without either.
 */
const H2_VERSION = '2.3.232'
const H2_URL = `https://repo1.maven.org/maven2/com/h2database/h2/${H2_VERSION}/h2-${H2_VERSION}.jar`
const H2_SHA256 = '8dae62d22db8982c3dcb3826edb9c727c5d302063a67eef7d63d82de401f07d3'
const H2_JAR = fileURLToPathCompat(new URL('../node_modules/.cache/dsh-dc/h2.jar', import.meta.url))

function fileURLToPathCompat(url: URL): string { return decodeURIComponent(url.pathname.replace(/^\/([A-Za-z]:)/, '$1')) }

async function ensureH2(): Promise<string | undefined> {
  if (existsSync(H2_JAR) && sha256Of(H2_JAR) === H2_SHA256) return H2_JAR
  try {
    mkdirSync(fileURLToPathCompat(new URL('../node_modules/.cache/dsh-dc/', import.meta.url)), { recursive: true })
    await new Promise<void>((resolve, reject) => {
      request(H2_URL, { headers: { 'User-Agent': 'dsh-data-center-test' } }, (response) => {
        if (response.statusCode !== 200) { reject(new Error(`HTTP ${response.statusCode}`)); response.resume(); return }
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => { writeFileSync(H2_JAR, Buffer.concat(chunks)); resolve() })
        response.on('error', reject)
      }).on('error', reject).end()
    })
  } catch { return undefined }
  return sha256Of(H2_JAR) === H2_SHA256 ? H2_JAR : undefined
}

function sha256Of(path: string): string { return createHash('sha256').update(readFileSync(path)).digest('hex') }

const signal = (): AbortSignal => new AbortController().signal
const SETTINGS: JavaSettings = { mode: 'auto', maxHeapMb: 256, idleMinutes: 1 }
const CONTEXT: JdbcProviderContext = { javaSettings: () => SETTINGS }
const managers: JvmManager[] = []
after(async () => { await Promise.all(managers.map((manager) => manager.closeAll())) })

test('the real bridge: H2 in memory through the committed jar — execute, binds, cursors, transactions, catalog, errors, cancel', { timeout: 120_000 }, async (t) => {
  const jar = await ensureH2()
  if (jar === undefined) { t.skip('the H2 driver JAR could not be fetched'); return }
  const java = await detectJava({ mode: 'auto', maxHeapMb: 256, idleMinutes: 1 })
  if (!java.ok || java.javaHome === undefined) { t.skip(`no Java 11+ runtime: ${java.problem ?? java.source}`); return }
  const config: JdbcDriverConfig = {
    id: `jdbc-h2-${H2_VERSION.replace(/\./g, '-')}`, familyId: 'h2', familyLabel: { zh: 'H2（测试）', en: 'H2 (test)' }, presetId: 'generic', driverClass: 'org.h2.Driver',
    driverVersion: H2_VERSION, driverTitle: 'h2', jars: [{ path: jar, digest: sha256Of(jar), size: statSync(jar).size, name: 'h2.jar' }],
    urlTemplate: 'jdbc:h2:mem:{database};DB_CLOSE_DELAY=-1', properties: {}, jvmOptions: [], enabled: true, createdAt: 0,
  }
  const manager = new JvmManager({ detect: async () => java })
  managers.push(manager)
  const preset = JDBC_PRESETS.generic
  const runtime = createJdbcRuntime(config, preset, { manager, context: CONTEXT, manifest: manifestFor(config, preset) })
  const session = await runtime.connect({
    connectionId: 'c-h2', revision: 1, driverId: config.id as never, productId: 'h2' as never, options: { database: 'bridge_test', user: 'sa' },
    secrets: {}, namespace: [], access: 'read-write', timeouts: { connectMs: 30_000, statementMs: 20_000 }, signal: signal(),
  })
  try {
    const probe = await session.probe(signal())
    assert.ok(probe.serverVersion.length > 0, `probe reports the server version (${probe.serverVersion})`)
    assert.equal(probe.facts.transport, 'sidecar')
    assert.equal(probe.facts.driverClass, 'org.h2.Driver')
    assert.equal(probe.features['query.execute']?.state, 'supported')

    // DDL and DML with binds, status results.
    await session.execute({ sql: 'DROP TABLE IF EXISTS bridge_t', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    const created = await session.execute({ sql: 'CREATE TABLE bridge_t (id INT PRIMARY KEY, name VARCHAR(50), score DECIMAL(10,2), created_at TIMESTAMP)', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    assert.deepEqual(created.results[0] && { kind: created.results[0].kind, tag: created.results[0].commandTag }, { kind: 'status', tag: 'CREATE' })
    const inserted = await session.execute({ sql: 'INSERT INTO bridge_t (id, name, score, created_at) VALUES (?, ?, ?, ?)', params: [{ kind: 'int64', value: '1' }, { kind: 'text', value: "O'Reilly" }, { kind: 'decimal', value: '12.50', scale: 2 }, { kind: 'temporal', subtype: 'timestamp', value: '2024-01-02 03:04:05' }], maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    assert.equal(inserted.results[0]?.kind === 'status' && inserted.results[0].affectedRows, 1)

    // A typed read: integer, text, decimal, temporal stay typed.
    const read = await session.execute({ sql: 'SELECT id, name, score, created_at FROM bridge_t WHERE id = ?', params: [{ kind: 'number', value: 1 }], maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: signal() })
    const rows = read.results[0]
    assert.ok(rows?.kind === 'rows')
    assert.deepEqual(rows.columns.map((column) => [column.name, column.logicalType]), [['ID', 'integer'], ['NAME', 'text'], ['SCORE', 'decimal'], ['CREATED_AT', 'timestamp']])
    assert.deepEqual(rows.rows[0]?.slice(0, 3), [{ kind: 'int64', value: '1' }, { kind: 'text', value: "O'Reilly" }, { kind: 'decimal', value: '12.50', scale: 2 }])
    assert.equal(rows.rows[0]?.[3]?.kind, 'temporal')

    // Cursors: five rows, read two at a time through the continuation facet.
    for (const id of [2, 3, 4, 5]) await session.execute({ sql: 'INSERT INTO bridge_t (id, name) VALUES (?, ?)', params: [{ kind: 'number', value: id }, { kind: 'text', value: `row ${id}` }], maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    // JDBC cannot peek, so a page carries the lookahead row too (up to maxRows + 1), as the core expects.
    const values = (page: { readonly rows: readonly (readonly unknown[])[] }): string[] => page.rows.map((row) => (row[0] as { value: string }).value)
    const page1 = await session.execute({ sql: 'SELECT id FROM bridge_t ORDER BY id', maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal: signal() })
    assert.deepEqual(page1.results[0]?.kind === 'rows' ? values(page1.results[0]) : [], ['1', '2', '3'], 'the first page: maxRows + the lookahead row')
    assert.equal(page1.results[0]?.kind === 'rows' && page1.results[0].hasMore, true)
    const page2 = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: signal() })
    assert.deepEqual(values(page2), ['4', '5'], 'the tail')
    assert.equal(page2.hasMore, false)

    // Transactions: begin / savepoint / rollbackTo / commit, and the status truth between them.
    const tx = session.facets.transaction!
    await tx.begin(signal(), { isolation: 'read-committed' })
    assert.deepEqual(await tx.status(), { state: 'open', aborted: false, isolation: 'read-committed', readOnly: false })
    await tx.savepoint!('sp1', signal())
    await session.execute({ sql: "INSERT INTO bridge_t (id, name) VALUES (99, 'rolled back')", maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    await tx.rollbackTo!('sp1', signal())
    assert.equal((await tx.status()).state, 'open')
    assert.deepEqual(await tx.commit(signal()), { commandTag: 'COMMIT' })
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'committed' })
    await tx.begin(signal())
    await session.execute({ sql: "INSERT INTO bridge_t (id, name) VALUES (98, 'discarded')", maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    await tx.rollback(signal())
    assert.deepEqual(await tx.status(), { state: 'ended', disposition: 'rolled-back' })
    const count = await session.execute({ sql: 'SELECT COUNT(*) AS n FROM bridge_t', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    assert.deepEqual(count.results[0]?.kind === 'rows' && count.results[0].rows[0], [{ kind: 'int64', value: '5' }], 'the savepoint rollback and the transaction rollback both undid their inserts')

    // Errors: SQLSTATE classification from a real server.
    await assert.rejects(() => session.execute({ sql: 'SELECT * FROM no_such_table', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() }), (error: unknown) => runtime.classifyError(error).kind === 'not-found')
    await assert.rejects(() => session.execute({ sql: "INSERT INTO bridge_t (id, name) VALUES (1, 'dup')", maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() }), (error: unknown) => runtime.classifyError(error).kind === 'constraint')
    await assert.rejects(() => session.execute({ sql: 'SELEKT 1', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() }), (error: unknown) => runtime.classifyError(error).kind === 'syntax')
    await session.ping!(signal())

    // The DatabaseMetaData catalog over a real connection.
    const catalog = session.facets.catalog!
    const namespaces = await catalog.namespaces(signal())
    assert.ok(namespaces.some((info) => info.path[0] === 'PUBLIC'), `H2 exposes its PUBLIC schema: ${JSON.stringify(namespaces)}`)
    const objects = await catalog.objects(['PUBLIC'], {}, signal())
    assert.ok(objects.some((info) => info.name === 'BRIDGE_T' && info.kind === 'table'))
    const described = await catalog.describe({ namespace: ['PUBLIC'], name: 'BRIDGE_T' }, signal())
    assert.deepEqual(described.rowIdentity, { columns: ['ID'], kind: 'primary-key' })
    assert.equal(described.columns.find((column) => column.name === 'SCORE')?.logicalType, 'decimal')

    // A true cancel: a long cross join is interrupted through Statement.cancel(); the session survives.
    const controller = new AbortController()
    const slow = session.execute({ sql: 'SELECT COUNT(*) AS n FROM SYSTEM_RANGE(1, 300000000) a, SYSTEM_RANGE(1, 3) b', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 300))
    const started = performance.now()
    await session.cancel('user')
    await assert.rejects(() => slow, (error: unknown) => runtime.classifyError(error).kind === 'cancelled')
    assert.ok(performance.now() - started < 4_000, 'the cancel interrupted the sleep instead of waiting it out')
    const after = await session.execute({ sql: 'SELECT 1 AS n', maxRows: 1, fetchSize: 1, offset: 0, continuable: false, signal: signal() })
    assert.equal(after.results[0]?.kind, 'rows', 'the session still works after a cancel')
    await session.ping!(signal())
    assert.equal(manager.processes().length, 1)
    assert.equal(manager.processes()[0]?.driverIds.join(), config.id)
  } finally {
    await session.close()
    await manager.closeAll()
  }
  assert.equal(manager.size, 0, 'the JVM left with its last session')
})
