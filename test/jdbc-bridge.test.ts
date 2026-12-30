import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { JdbcDriverConfig, JavaSettings, JdbcProviderContext } from '@dsh-data-center/driver-sdk/wire'
import { manifestFor } from '../packages/driver-jdbc/src/manifest.ts'
import { JDBC_PRESETS } from '../packages/driver-jdbc/src/presets.ts'
import { detectJava } from '../packages/driver-jdbc/src/java-detect.ts'
import { bridgeArgs, JvmManager, resolveBridgeJar } from '../packages/driver-jdbc/src/jvm.ts'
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

interface RawReply {
  readonly frame: Record<string, unknown>
  readonly bytes: number
}

/** Drives the committed bridge directly when a test needs the exact JSON frame on the wire. */
async function rawBridge(javaHome: string, h2Jar: string, options: {
  readonly classpath?: readonly string[]
  readonly jvmOptions?: readonly string[]
} = {}): Promise<{
  request(payload: Record<string, unknown>): Promise<RawReply>
  send(payload: Record<string, unknown>): { readonly id: number; readonly reply: Promise<RawReply> }
  close(): Promise<void>
}> {
  const executable = join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
  const child = spawn(executable, bridgeArgs({
    maxHeapMb: 256, jvmOptions: [...(options.jvmOptions ?? [])],
    classpath: [resolveBridgeJar(), h2Jar, ...(options.classpath ?? [])],
  }), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  const lines = createInterface({ input: child.stdout })
  const waiting = new Map<number, (reply: RawReply) => void>()
  const failed = new Map<number, (error: Error) => void>()
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8_000) })
  lines.on('line', (line) => {
    const frame = JSON.parse(line) as Record<string, unknown>
    const id = Number(frame['id'])
    const resolve = waiting.get(id)
    if (resolve === undefined) return
    waiting.delete(id)
    failed.delete(id)
    resolve({ frame, bytes: Buffer.byteLength(line, 'utf8') })
  })
  child.on('exit', (code) => {
    const error = new Error(`raw bridge exited with ${String(code)}: ${stderr}`)
    for (const reject of failed.values()) reject(error)
    waiting.clear()
    failed.clear()
  })
  let nextId = 1
  const send = (payload: Record<string, unknown>): { readonly id: number; readonly reply: Promise<RawReply> } => {
    const id = nextId++
    return {
      id,
      reply: new Promise<RawReply>((resolve, reject) => {
        waiting.set(id, resolve)
        failed.set(id, reject)
        child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`)
      }),
    }
  }
  const request = (payload: Record<string, unknown>): Promise<RawReply> => send(payload).reply
  return {
    request,
    send,
    async close() {
      await request({ kind: 'shutdown' }).catch(() => undefined)
      child.stdin.end()
      if (child.exitCode === null) await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { child.kill(); resolve() }, 3_000)
        child.once('exit', () => { clearTimeout(timer); resolve() })
      })
      lines.close()
    },
  }
}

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
    // Pages stay within the caller's row limit; the bridge carries its lookahead row in the cursor.
    const values = (page: { readonly rows: readonly (readonly unknown[])[] }): string[] => page.rows.map((row) => (row[0] as { value: string }).value)
    const page1 = await session.execute({ sql: 'SELECT id FROM bridge_t ORDER BY id', maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal: signal() })
    assert.deepEqual(page1.results[0]?.kind === 'rows' ? values(page1.results[0]) : [], ['1', '2'], 'the first page respects maxRows')
    assert.equal(page1.results[0]?.kind === 'rows' && page1.results[0].hasMore, true)
    const page2 = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: signal() })
    assert.deepEqual(values(page2), ['3', '4'], 'the second page starts with the bridge-held lookahead row')
    assert.equal(page2.hasMore, true)
    const page3 = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: signal() })
    assert.deepEqual(values(page3), ['5'], 'the tail')
    assert.equal(page3.hasMore, false)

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

test('the real bridge keeps every budgeted row and preserves BIGINT / DECIMAL boundaries on the wire', { timeout: 120_000 }, async (t) => {
  const jar = await ensureH2()
  if (jar === undefined) { t.skip('the H2 driver JAR could not be fetched'); return }
  const java = await detectJava({ mode: 'auto', maxHeapMb: 256, idleMinutes: 1 })
  if (!java.ok || java.javaHome === undefined) { t.skip(`no Java 11+ runtime: ${java.problem ?? java.source}`); return }
  const bridge = await rawBridge(java.javaHome, jar)
  try {
    const hello = await bridge.request({ kind: 'hello', driverClass: 'org.h2.Driver' })
    assert.equal(hello.frame['ok'], true, JSON.stringify(hello.frame))
    assert.equal((await bridge.request({ kind: 'open', sessionId: 'raw', url: 'jdbc:h2:mem:bridge_raw;DB_CLOSE_DELAY=-1', user: 'sa' })).frame['ok'], true)

    await bridge.request({ kind: 'execute', sessionId: 'raw', sql: 'CREATE TABLE page_t (id INT PRIMARY KEY, payload VARCHAR(2000))', params: [], maxRows: 1, fetchSize: 1, continuable: false })
    const values = Array.from({ length: 30 }, (_, index) => `(${index + 1}, 'row-${String(index + 1).padStart(2, '0')}-${'x'.repeat(180)}')`).join(',')
    const inserted = await bridge.request({ kind: 'execute', sessionId: 'raw', sql: `INSERT INTO page_t VALUES ${values}`, params: [], maxRows: 1, fetchSize: 1, continuable: false })
    assert.equal(inserted.frame['ok'], true, JSON.stringify(inserted.frame))

    const maxBytes = 1_100
    const pageIds: number[] = []
    let reply = await bridge.request({ kind: 'execute', sessionId: 'raw', sql: 'SELECT id, payload FROM page_t ORDER BY id', params: [], maxRows: 50, fetchSize: 50, maxBytes, continuable: true })
    assert.equal(reply.frame['ok'], true, JSON.stringify(reply.frame))
    const cursorId = reply.frame['cursorId']
    assert.equal(typeof cursorId, 'number')
    let pages = 0
    while (true) {
      assert.ok(reply.bytes <= maxBytes, `the complete response frame is ${reply.bytes} bytes, over ${maxBytes}`)
      const rows = (reply.frame['rows'] ?? (reply.frame['result'] as { readonly rows: unknown[] }).rows) as readonly (readonly [number, string])[]
      pages += 1
      assert.ok(rows.length > 0 && rows.length <= 50, `page ${pages} has ${rows.length} rows`)
      for (const row of rows) pageIds.push(row[0])
      if (reply.frame['hasMore'] !== true) break
      reply = await bridge.request({ kind: 'fetch', sessionId: 'raw', cursorId, maxRows: 50, fetchSize: 50, maxBytes })
    }
    assert.ok(pages > 1, 'the byte budget split the result into more than one frame')
    assert.deepEqual(pageIds, Array.from({ length: 30 }, (_, index) => index + 1), 'every row arrives once, in order')

    // pgjdbc-style cursor transaction: the bridge owns a read transaction while the cursor is
    // open, hides it from status, and commits / restores autocommit when the cursor ends.
    let wrapped = await bridge.request({
      kind: 'execute', sessionId: 'raw', sql: 'SELECT id FROM page_t ORDER BY id', params: [],
      maxRows: 5, fetchSize: 5, continuable: true, cursorTransaction: true,
    })
    assert.equal(wrapped.frame['ok'], true, JSON.stringify(wrapped.frame))
    const wrappedCursor = wrapped.frame['cursorId']
    assert.equal(typeof wrappedCursor, 'number')
    assert.equal((await bridge.request({ kind: 'status', sessionId: 'raw' })).frame['autoCommit'], true, 'the internal read transaction is invisible to the caller')
    while (wrapped.frame['hasMore'] === true) {
      wrapped = await bridge.request({ kind: 'fetch', sessionId: 'raw', cursorId: wrappedCursor, maxRows: 20, fetchSize: 20 })
      assert.equal(wrapped.frame['ok'], true, JSON.stringify(wrapped.frame))
    }
    assert.equal((await bridge.request({ kind: 'status', sessionId: 'raw' })).frame['autoCommit'], true, 'autocommit is restored after the cursor is exhausted')
    const early = await bridge.request({
      kind: 'execute', sessionId: 'raw', sql: 'SELECT id FROM page_t ORDER BY id', params: [],
      maxRows: 5, fetchSize: 5, continuable: true, cursorTransaction: true,
    })
    const earlyCursor = early.frame['cursorId']
    assert.equal(typeof earlyCursor, 'number')
    assert.equal((await bridge.request({ kind: 'cursorClose', sessionId: 'raw', cursorId: earlyCursor })).frame['ok'], true)
    assert.equal((await bridge.request({ kind: 'status', sessionId: 'raw' })).frame['autoCommit'], true, 'autocommit is restored after closing a cursor early')
    const stillUsable = await bridge.request({ kind: 'execute', sessionId: 'raw', sql: 'SELECT COUNT(*) AS n FROM page_t', params: [], maxRows: 1, fetchSize: 1, continuable: false })
    assert.equal(stillUsable.frame['ok'], true, `the session remains usable: ${JSON.stringify(stillUsable.frame)}`)

    const numbers = await bridge.request({
      kind: 'execute', sessionId: 'raw',
      sql: "SELECT CAST('-9223372036854775808' AS BIGINT), CAST('9223372036854775807' AS BIGINT), CAST('9007199254740992' AS BIGINT), CAST('100000000000000001' AS DECIMAL(38,0)), CAST('12.50' AS DECIMAL(20,2))",
      params: [], maxRows: 1, fetchSize: 1, continuable: false,
    })
    assert.equal(numbers.frame['ok'], true, JSON.stringify(numbers.frame))
    const numericRows = (numbers.frame['result'] as { readonly rows: readonly (readonly unknown[])[] }).rows
    assert.deepEqual(numericRows[0], [
      { $int64: '-9223372036854775808' },
      { $int64: '9223372036854775807' },
      { $int64: '9007199254740992' },
      { $decimal: '100000000000000001', scale: 0 },
      { $decimal: '12.50', scale: 2 },
    ])
  } finally {
    await bridge.close()
  }
})

test('a slow or cancelled JDBC connect runs off the reader thread and a late connection is closed unseen', { timeout: 120_000 }, async (t) => {
  const jar = await ensureH2()
  if (jar === undefined) { t.skip('the H2 driver JAR could not be fetched'); return }
  const java = await detectJava({ mode: 'auto', maxHeapMb: 256, idleMinutes: 1 })
  if (!java.ok || java.javaHome === undefined) { t.skip(`no Java 11+ runtime: ${java.problem ?? java.source}`); return }
  const javac = join(java.javaHome, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac')
  if (!existsSync(javac)) { t.skip('no javac to compile the slow-driver fixture'); return }
  const work = mkdtempSync(join(tmpdir(), 'dsh-dc-slow-driver-'))
  const classes = join(work, 'classes')
  mkdirSync(classes, { recursive: true })
  const source = fileURLToPathCompat(new URL('./fixtures/jdbc-slow-driver/dev/dsh/test/SlowDriver.java', import.meta.url))
  const compiled = spawnSync(javac, ['--release', '11', '-encoding', 'UTF-8', '-d', classes, source], { encoding: 'utf8', windowsHide: true })
  if (compiled.status !== 0) {
    rmSync(work, { recursive: true, force: true })
    t.skip(`could not compile the slow-driver fixture: ${compiled.stderr}`)
    return
  }
  const marker = join(work, 'late-closed.marker')
  const bridge = await rawBridge(java.javaHome, jar, {
    classpath: [classes],
    jvmOptions: [`-Ddc.slow.closeMarker=${marker}`],
  })
  try {
    assert.equal((await bridge.request({ kind: 'hello', driverClass: 'dev.dsh.test.SlowDriver' })).frame['ok'], true)
    const fast = await bridge.request({ kind: 'open', sessionId: 'fast-a', url: 'jdbc:slow:fast', user: 'sa' })
    assert.equal(fast.frame['ok'], true, JSON.stringify(fast.frame))

    // The connect ignores interrupts for 1.5 seconds. Other frames must still be served immediately.
    const late = bridge.send({ kind: 'open', sessionId: 'late-open', url: 'jdbc:slow:late:1500', user: 'sa' })
    const started = performance.now()
    const fastB = await bridge.request({ kind: 'open', sessionId: 'fast-b', url: 'jdbc:slow:fast', user: 'sa' })
    assert.equal(fastB.frame['ok'], true, JSON.stringify(fastB.frame))
    const quick = await bridge.request({
      kind: 'execute', sessionId: 'fast-b', sql: 'SELECT 1', params: [], maxRows: 1, fetchSize: 1, continuable: false,
    })
    assert.equal(quick.frame['ok'], true, JSON.stringify(quick.frame))
    assert.ok(performance.now() - started < 1_000, 'another session opened and executed while connect() was still blocked')

    const cancelled = await bridge.request({ kind: 'cancel', sessionId: 'late-open', opId: late.id })
    assert.equal(cancelled.frame['found'], true)
    const ping = await bridge.request({ kind: 'ping', sessionId: 'fast-b', timeoutMs: 1_000 })
    assert.equal(ping.frame['valid'], true, 'cancelling the slow connect does not occupy the reader thread')

    const lateReply = await late.reply
    assert.equal(lateReply.frame['ok'], false, 'the cancelled connect never becomes a live session')
    const deadline = Date.now() + 3_000
    while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(existsSync(marker), true, 'the connection that succeeded after cancellation was closed automatically')
    const unseen = await bridge.request({ kind: 'ping', sessionId: 'late-open' })
    assert.equal(unseen.frame['ok'], false, 'no half-open session was published under the cancelled id')
  } finally {
    await bridge.close()
    rmSync(work, { recursive: true, force: true })
  }
})

test('the real bridge exposes OceanBase Oracle types as typed values and resets connection options after every transaction', { timeout: 120_000 }, async (t) => {
  const java = await detectJava({ mode: 'auto', maxHeapMb: 256, idleMinutes: 1 })
  if (!java.ok || java.javaHome === undefined) { t.skip(`no Java 11+ runtime: ${java.problem ?? java.source}`); return }
  const javac = join(java.javaHome, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac')
  if (!existsSync(javac)) { t.skip('no javac to compile the JDBC contract-driver fixture'); return }
  const work = mkdtempSync(join(tmpdir(), 'dsh-dc-contract-driver-'))
  const classes = join(work, 'classes')
  mkdirSync(classes, { recursive: true })
  const source = fileURLToPathCompat(new URL('./fixtures/jdbc-contract-driver/dev/dsh/test/ContractDriver.java', import.meta.url))
  const compiled = spawnSync(javac, ['--release', '11', '-encoding', 'UTF-8', '-d', classes, source], { encoding: 'utf8', windowsHide: true })
  if (compiled.status !== 0) {
    rmSync(work, { recursive: true, force: true })
    t.skip(`could not compile the contract-driver fixture: ${compiled.stderr}`)
    return
  }
  const bridge = await rawBridge(java.javaHome, join(work, 'unused-h2.jar'), { classpath: [classes] })
  const ok = (reply: RawReply): Record<string, unknown> => {
    assert.equal(reply.frame['ok'], true, JSON.stringify(reply.frame))
    return reply.frame
  }
  try {
    assert.equal(ok(await bridge.request({ kind: 'hello', driverClass: 'dev.dsh.test.ContractDriver' }))['driverClass'], 'dev.dsh.test.ContractDriver')
    const opened = ok(await bridge.request({ kind: 'open', sessionId: 'normal', url: 'jdbc:contract:normal', user: 'app' }))
    assert.deepEqual(
      { autoCommit: opened['autoCommit'], isolation: opened['isolation'], readOnly: opened['readOnly'] },
      { autoCommit: true, isolation: 2, readOnly: false },
    )
    ok(await bridge.request({
      kind: 'query', sessionId: 'normal', sql: "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS'",
      params: [], command: true,
    }))

    const typed = ok(await bridge.request({
      kind: 'execute', sessionId: 'normal', sql: 'SELECT ORACLE_TYPES', params: [], maxRows: 10, fetchSize: 10, continuable: false,
    }))
    const result = typed['result'] as { readonly columns: readonly Record<string, unknown>[]; readonly rows: readonly unknown[][] }
    assert.deepEqual(
      result.columns.map((column) => [column['name'], column['nativeType'], column['logicalType']]),
      [
        ['BF', 'BINARY_FLOAT', 'number'],
        ['BD', 'BINARY_DOUBLE', 'number'],
        ['TSTZ', 'TIMESTAMP WITH TIME ZONE', 'timestamptz'],
        ['TSLTZ', 'TIMESTAMP WITH LOCAL TIME ZONE', 'timestamptz'],
        ['RID', 'ROWID', 'text'],
        ['BF_NAN', 'BINARY_FLOAT', 'number'],
        ['BD_INFINITY', 'BINARY_DOUBLE', 'number'],
      ],
    )
    assert.deepEqual(result.rows[0], [
      1.25,
      -2.5,
      { $temporal: 'timestamptz', value: '2025-01-02 03:04:05.123456 +08:00' },
      { $temporal: 'timestamptz', value: '2025-01-02 03:04:05.654321' },
      'AAJ+ContractRowId',
      { $float: 'NaN' },
      { $float: 'Infinity' },
    ])
    ok(await bridge.request({
      kind: 'execute', sessionId: 'normal', sql: 'INSERT TZ VALUES (?, ?, ?, ?)',
      params: [
        { $temporal: 'date', value: '2025-01-02 03:04:05' },
        { $temporal: 'timestamp', value: '2025-01-02T03:04:05.123' },
        { $temporal: 'timestamptz', value: '2025-01-02 03:04:05.123456 +08:00' },
        { $temporal: 'timestamptz', value: '2025-01-02 03:04:05 Asia/Shanghai' },
      ],
      maxRows: 1, fetchSize: 1, continuable: false,
    }))

    const begin = ok(await bridge.request({ kind: 'transaction', sessionId: 'normal', action: 'begin', isolation: 'serializable', readOnly: true }))
    assert.deepEqual({ autoCommit: begin['autoCommit'], isolation: begin['isolation'], readOnly: begin['readOnly'] }, { autoCommit: false, isolation: 8, readOnly: true })
    const again = await bridge.request({ kind: 'transaction', sessionId: 'normal', action: 'begin' })
    assert.equal(again.frame['ok'], false)
    assert.match(String((again.frame['error'] as { message?: string }).message), /already open/)
    const committed = ok(await bridge.request({ kind: 'transaction', sessionId: 'normal', action: 'commit' }))
    assert.deepEqual(
      { autoCommit: committed['autoCommit'], isolation: committed['isolation'], readOnly: committed['readOnly'], outcome: committed['outcome'] },
      { autoCommit: true, isolation: 2, readOnly: false, outcome: 'commit' },
    )

    const implicit = ok(await bridge.request({ kind: 'transaction', sessionId: 'normal', action: 'begin' }))
    assert.deepEqual({ autoCommit: implicit['autoCommit'], isolation: implicit['isolation'], readOnly: implicit['readOnly'] }, { autoCommit: false, isolation: 2, readOnly: false })
    const rolled = ok(await bridge.request({ kind: 'transaction', sessionId: 'normal', action: 'rollback' }))
    assert.deepEqual({ autoCommit: rolled['autoCommit'], isolation: rolled['isolation'], readOnly: rolled['readOnly'] }, { autoCommit: true, isolation: 2, readOnly: false })

    ok(await bridge.request({ kind: 'transaction', sessionId: 'normal', action: 'begin', isolation: 'serializable', readOnly: true }))
    const aborted = await bridge.request({ kind: 'execute', sessionId: 'normal', sql: 'ABORT', params: [], maxRows: 1, fetchSize: 1, continuable: false })
    assert.equal(aborted.frame['ok'], false)
    assert.equal((aborted.frame['error'] as Record<string, unknown>)['sqlState'], '25P02')
    assert.equal(ok(await bridge.request({ kind: 'status', sessionId: 'normal' }))['aborted'], true)
    const recovered = ok(await bridge.request({ kind: 'transaction', sessionId: 'normal', action: 'commit' }))
    assert.deepEqual(
      { autoCommit: recovered['autoCommit'], isolation: recovered['isolation'], readOnly: recovered['readOnly'], outcome: recovered['outcome'] },
      { autoCommit: true, isolation: 2, readOnly: false, outcome: 'rollback' },
    )

    // A strict driver throws when getMoreResults() is called after Statement.close() (Connector/J,
    // ojdbc and OceanBase Connector/J all do). Exhausting the final cursor page must leave the
    // statement alive for the Host's next-result probe, then the probe closes it.
    const first = ok(await bridge.request({
      kind: 'execute', sessionId: 'normal', sql: 'SELECT STRICT_PAGED', params: [], maxRows: 200, fetchSize: 200, continuable: true,
    }))
    const stmtId = first['stmtId']
    const cursorId = first['cursorId']
    assert.equal(typeof stmtId, 'number')
    assert.equal(typeof cursorId, 'number')
    const delivered: number[] = []
    const collect = (rows: readonly unknown[]): void => {
      for (const row of rows) delivered.push(Number((row as readonly unknown[])[0]))
    }
    collect((first['result'] as { readonly rows: readonly unknown[] }).rows)
    let page = first
    while (page['hasMore'] === true) {
      page = ok(await bridge.request({ kind: 'fetch', sessionId: 'normal', cursorId, maxRows: 200, fetchSize: 200 }))
      collect(page['rows'] as readonly unknown[])
    }
    assert.equal(delivered.length, 604)
    assert.deepEqual([delivered[0], delivered[599], delivered[600], delivered[603]], [1, 600, 601, 604])
    const exhausted = ok(await bridge.request({ kind: 'next', sessionId: 'normal', stmtId }))
    assert.equal(exhausted['result'], null, 'the final probe returns no result and closes the statement')

    // A completed first page also keeps the statement until next() confirms that no later set exists.
    const complete = ok(await bridge.request({
      kind: 'execute', sessionId: 'normal', sql: 'SELECT ORACLE_TYPES', params: [], maxRows: 10, fetchSize: 10, continuable: false,
    }))
    assert.equal(typeof complete['stmtId'], 'number')
    assert.equal(ok(await bridge.request({ kind: 'next', sessionId: 'normal', stmtId: complete['stmtId'] }))['result'], null)

    const readOnlyOpen = ok(await bridge.request({ kind: 'open', sessionId: 'readonly', url: 'jdbc:contract:normal', user: 'app', readOnly: true }))
    assert.equal(readOnlyOpen['readOnly'], true)
    const writable = ok(await bridge.request({ kind: 'transaction', sessionId: 'readonly', action: 'begin', readOnly: false }))
    assert.equal(writable['readOnly'], false)
    const restored = ok(await bridge.request({ kind: 'transaction', sessionId: 'readonly', action: 'commit' }))
    assert.equal(restored['readOnly'], true, 'commit restores the lease initial read-only state')
    const defaultMode = ok(await bridge.request({ kind: 'transaction', sessionId: 'readonly', action: 'begin' }))
    assert.equal(defaultMode['readOnly'], true, 'an omitted readOnly option uses the lease initial state')
    ok(await bridge.request({ kind: 'transaction', sessionId: 'readonly', action: 'rollback' }))
  } finally {
    await bridge.close()
    rmSync(work, { recursive: true, force: true })
  }
})
