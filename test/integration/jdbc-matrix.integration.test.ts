/**
 * Real JDBC matrix: the JDBC DriverPack driving MySQL / PostgreSQL / Oracle through the committed
 * Java bridge, the actual vendor JARs and real servers. Skipped with an explicit reason unless the
 * database URL and a JDBC driver JAR are available:
 *
 *   DC_MYSQL_URL=mysql://root:root@127.0.0.1:3308/dc_s4
 *   DC_PG17_URL=postgres://postgres:postgres@127.0.0.1:5433/postgres
 *   DC_ORACLE_URL=oracle://dc:dc@127.0.0.1:1521/FREEPDB1
 *   DC_JDBC_MYSQL_JAR  /  DC_JDBC_PG_JAR  /  DC_JDBC_ORACLE_JAR  (default: a JAR cached under
 *   node_modules/.cache/dsh-dc/)
 *
 * The JARs are not committed (licences); the default cache names are the versions the probes used:
 * mysql-connector-j-8.4.0.jar, postgresql-42.7.4.jar, ojdbc11-23.5.0.24.07.jar.
 *
 * Covered per server: connect + probe, bound parameters (including repeated PostgreSQL `$1`), a
 * multi-page cursor, early cursor close and reuse, rollback / savepoint / commit, classified
 * errors, the reused native catalog (namespaces, objects, describe, DDL, search, routines), the
 * planner (estimated + analyze), the sessions listing, the edit facet, and the SDK contract suite.
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runContractSuite } from '@dsh-data-center/driver-sdk/contract'
import type { DriverSession, ProductRuntime } from '@dsh-data-center/driver-sdk/runtime'
import type { CellValue, JdbcDriverConfig, JavaSettings, ResultSet } from '@dsh-data-center/driver-sdk/wire'
import { createJdbcProvider } from '../../packages/driver-jdbc/src/provider.ts'
import { JDBC_PRESETS } from '../../packages/driver-jdbc/src/presets.ts'

const CACHE_DIR = fileURLToPath(new URL('../../node_modules/.cache/dsh-dc/', import.meta.url))
const SETTINGS: JavaSettings = { mode: 'auto', maxHeapMb: 512, idleMinutes: 5 }
const context = { javaSettings: () => SETTINGS }
const provider = createJdbcProvider()
after(async () => { await provider.shutdown?.() })

interface Target {
  readonly kind: 'mysql' | 'postgresql' | 'oracle'
  readonly name: string
  readonly presetId: 'mysql' | 'postgresql' | 'oracle'
  readonly familyId: string
  readonly urlEnv: string
  readonly jarEnv: string
  readonly cachedJar: string
  readonly urlTemplate: string
  readonly longRead: string
  readonly one: string
  readonly longQuery: string
  readonly marker: string
}

const TARGETS: readonly Target[] = [
  {
    kind: 'mysql', name: 'MySQL', presetId: 'mysql', familyId: 'mysql', urlEnv: 'DC_MYSQL_URL', jarEnv: 'DC_JDBC_MYSQL_JAR',
    cachedJar: 'mysql-connector-j-8.4.0.jar', urlTemplate: 'jdbc:mysql://{host}:{port}/{database}',
    longRead: 'SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5',
    one: 'SELECT 1 AS n', longQuery: 'SELECT SLEEP(30) AS slept', marker: 'SLEEP(30)',
  },
  {
    kind: 'postgresql', name: 'PostgreSQL', presetId: 'postgresql', familyId: 'postgres', urlEnv: 'DC_PG17_URL', jarEnv: 'DC_JDBC_PG_JAR',
    cachedJar: 'postgresql-42.7.4.jar', urlTemplate: 'jdbc:postgresql://{host}:{port}/{database}',
    longRead: 'SELECT g AS n FROM generate_series(1, 5) AS g ORDER BY g',
    one: 'SELECT 1 AS n', longQuery: 'SELECT pg_sleep(30)', marker: 'pg_sleep(30)',
  },
  {
    kind: 'oracle', name: 'Oracle', presetId: 'oracle', familyId: 'oracle', urlEnv: 'DC_ORACLE_URL', jarEnv: 'DC_JDBC_ORACLE_JAR',
    cachedJar: 'ojdbc11-23.5.0.24.07.jar', urlTemplate: 'jdbc:oracle:thin:@//{host}:{port}/{service}',
    longRead: 'SELECT LEVEL AS n FROM dual CONNECT BY LEVEL <= 5 ORDER BY LEVEL',
    one: 'SELECT 1 AS n FROM dual', longQuery: 'SELECT COUNT(*) FROM sys.all_objects a, sys.all_objects b, sys.all_objects c', marker: 'ALL_OBJECTS',
  },
]

function jarOf(target: Target): string | undefined {
  const explicit = process.env[target.jarEnv]
  const path = explicit !== undefined && explicit !== '' ? explicit : `${CACHE_DIR}${target.cachedJar}`
  return existsSync(path) ? path : undefined
}

function skipOf(target: Target): string | false {
  if (process.env[target.urlEnv] === undefined || process.env[target.urlEnv] === '') return `${target.urlEnv} is not set`
  if (jarOf(target) === undefined) return `${target.jarEnv} is not set and ${target.cachedJar} is not cached under node_modules/.cache/dsh-dc`
  return false
}

function cellText(cell: CellValue | undefined): string {
  if (cell === undefined) return ''
  switch (cell.kind) {
    case 'number': case 'int64': case 'decimal': case 'text': return String(cell.value)
    case 'bool': return String(cell.value)
    case 'null': return 'NULL'
    default: return cell.kind
  }
}

function rowsOf(set: ResultSet | undefined): string[][] {
  if (set === undefined || set.kind !== 'rows') return []
  return set.rows.map((row) => row.map(cellText))
}

function firstRow(outcome: Awaited<ReturnType<DriverSession['execute']>>): string[] {
  return rowsOf(outcome.results[0])[0] ?? []
}

interface SessionEnv {
  readonly target: Target
  readonly config: JdbcDriverConfig
  readonly runtime: ProductRuntime
  connect(connectionId: string): Promise<DriverSession>
}

let connectionSeq = 0
async function sessionEnv(target: Target): Promise<SessionEnv> {
  const url = process.env[target.urlEnv]!
  const jar = jarOf(target)!
  const inspected = await provider.inspectJars([jar], target.presetId)
  const preset = JDBC_PRESETS[target.presetId]
  const config: JdbcDriverConfig = {
    id: `jdbc-it-${target.kind}`, familyId: target.familyId, presetId: target.presetId,
    driverClass: inspected.candidate.driverClass, driverVersion: inspected.candidate.driverVersion, driverTitle: inspected.candidate.title,
    jars: inspected.jars, urlTemplate: preset.urlTemplate, defaultPort: preset.defaultPort,
    // The local Docker fixtures use plaintext; the JDBC presets disable TLS by default.
    properties: { ...preset.propertyDefaults },
    jvmOptions: [], enabled: true, createdAt: 0,
  }
  const contribution = provider.createContribution(config, context)
  const runtime = await contribution.load(target.familyId) as ProductRuntime
  const parsed = new URL(url)
  const user = decodeURIComponent(parsed.username)
  const password = decodeURIComponent(parsed.password)
  const port = Number(parsed.port || (target.kind === 'mysql' ? 3306 : target.kind === 'postgresql' ? 5432 : 1521))
  const options: Record<string, string | number> = target.kind === 'oracle'
    ? { host: parsed.hostname, port, user, service: parsed.pathname.replace(/^\/+/, ''), schema: user.toUpperCase() }
    : {
        host: parsed.hostname, port, user, database: parsed.pathname.replace(/^\/+/, ''),
        ...(target.kind === 'postgresql' ? { schema: 'public' } : {}),
      }
  const runtimeForConnect = runtime
  return {
    target, config, runtime: runtimeForConnect,
    async connect(connectionId: string): Promise<DriverSession> {
      connectionSeq += 1
      return await runtimeForConnect.connect({
        connectionId: `${connectionId}-${connectionSeq}`, revision: 1, driverId: config.id as never, productId: config.familyId as never,
        options, secrets: password === '' ? {} : { password }, namespace: [], access: 'read-write',
        timeouts: { connectMs: 20_000, statementMs: 20_000 }, signal: new AbortController().signal,
      })
    },
  }
}

function tableFor(target: Target): string {
  const random = Math.random().toString(36).slice(2, 8)
  return target.kind === 'oracle' ? `DC_JI_${random.toUpperCase()}` : `dc_ji_${random}`
}

function sqlSignal(): AbortSignal { return new AbortController().signal }

function exec(session: DriverSession, sql: string, extra: Record<string, unknown> = {}): ReturnType<DriverSession['execute']> {
  return session.execute({ sql, maxRows: 100, fetchSize: 100, offset: 0, continuable: false, signal: sqlSignal(), ...extra } as never)
}

async function runMain(target: Target): Promise<void> {
  const env = await sessionEnv(target)
  const session = await env.connect('main')
  const table = tableFor(target)
  const ns = [...(target.kind === 'oracle' ? ['DC'] : target.kind === 'mysql' ? [new URL(process.env[target.urlEnv]!).pathname.replace(/^\/+/, '')] : ['public'])]
  let created = false
  try {
    const probe = await session.probe(sqlSignal())
    assert.ok(probe.serverVersion.length > 0)
    for (const feature of ['catalog.ddl', 'planner.estimated', 'session.list'] as const) {
      assert.ok(probe.features[feature] !== undefined && probe.features[feature].state === 'supported', `${target.name}: ${feature} is available through the native-pack reuse`)
    }

    assert.deepEqual(firstRow(await exec(session, target.one)), ['1'])

    const params: readonly CellValue[] = [{ kind: 'number', value: 7 }, { kind: 'text', value: 'hi' }]
    if (target.kind === 'postgresql') {
      const bound = await exec(session, 'SELECT $1::int AS n, $2::text AS s, $1::int AS again', { params })
      assert.deepEqual(firstRow(bound), ['7', 'hi', '7'], 'a repeated $1 binds the same value again')
      const swapped = await exec(session, 'SELECT $2::text AS s, $1::int AS n', { params })
      assert.deepEqual(firstRow(swapped), ['hi', '7'], 'parameters are reordered to match the ? positions')
    } else {
      const sql = target.kind === 'mysql' ? 'SELECT ? AS n, ? AS s' : 'SELECT :n AS n, :s AS s FROM dual'
      assert.deepEqual(firstRow(await exec(session, sql, { params })), ['7', 'hi'])
    }

    // Cursor: pages of 2, then an early close followed by a normal statement on the same connection.
    const cursor = await session.execute({ sql: target.longRead, maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal: sqlSignal() })
    const first = cursor.results[0]
    assert.equal(first?.kind, 'rows')
    const values = rowsOf(first).map((row) => row[0])
    let hasMore = first?.kind === 'rows' ? first.hasMore : false
    let pages = 1
    while (hasMore) {
      const chunk = await session.facets.continuation!.fetch({ maxRows: 2, fetchSize: 2, signal: sqlSignal() })
      values.push(...chunk.rows.map((row) => cellText(row[0])))
      hasMore = chunk.hasMore
      pages += 1
      assert.ok(pages < 10, 'cursor loop guard')
    }
    assert.equal(values.join(','), '1,2,3,4,5')
    assert.equal(await session.facets.continuation!.next!(sqlSignal()), undefined, `${target.name}: final-page probe closes an exhausted statement cleanly`)
    const early = await session.execute({ sql: target.longRead, maxRows: 2, fetchSize: 2, offset: 0, continuable: true, signal: sqlSignal() })
    assert.equal(early.results[0]?.kind === 'rows' && early.results[0].hasMore, true)
    await session.facets.continuation!.close(sqlSignal())
    assert.deepEqual(firstRow(await exec(session, target.one)), ['1'], 'the session works after closing a cursor early')

    try { await exec(session, `DROP TABLE ${table}`) } catch { /* absent on a fresh run */ }
    await exec(session, target.kind === 'oracle'
      ? `CREATE TABLE ${table} (id NUMBER(10) PRIMARY KEY, v VARCHAR2(40))`
      : `CREATE TABLE ${table} (id INT PRIMARY KEY, v VARCHAR(40))`)
    created = true

    const tx = session.facets.transaction!
    await tx.begin(sqlSignal())
    await exec(session, `INSERT INTO ${table} (id, v) VALUES (1, 'a')`)
    await tx.rollback(sqlSignal())
    assert.deepEqual(firstRow(await exec(session, `SELECT COUNT(*) AS n FROM ${table}`)), ['0'], 'rollback undoes the insert')
    await tx.begin(sqlSignal())
    await exec(session, `INSERT INTO ${table} (id, v) VALUES (1, 'a')`)
    await tx.savepoint!('sp1', sqlSignal())
    await exec(session, `INSERT INTO ${table} (id, v) VALUES (2, 'b')`)
    await tx.rollbackTo!('sp1', sqlSignal())
    assert.deepEqual(await tx.commit(sqlSignal()), { commandTag: 'COMMIT' })
    assert.deepEqual(firstRow(await exec(session, `SELECT COUNT(*) AS n FROM ${table}`)), ['1'], 'rollback to savepoint dropped only the second insert')
    await assert.rejects(() => exec(session, `INSERT INTO ${table} (id, v) VALUES (1, 'dup')`), (error: unknown) => env.runtime.classifyError(error).kind === 'constraint')
    await assert.rejects(() => exec(session, 'SELECT * FROM dc_missing_table_xyz'), (error: unknown) => env.runtime.classifyError(error).kind === 'not-found')
    await assert.rejects(() => exec(session, 'SELEC nope'), (error: unknown) => env.runtime.classifyError(error).kind === 'syntax')

    const namespaces = await session.facets.catalog!.namespaces(sqlSignal())
    assert.ok(namespaces.some((entry) => entry.path.join('.') === ns.join('.')), `${target.name}: namespace ${ns.join('.')} is listed`)
    const tables = await session.facets.catalog!.objects(ns, { kinds: ['table'] }, sqlSignal())
    assert.ok(tables.some((entry) => entry.name.toLowerCase() === table.toLowerCase()), `${target.name}: the new table is listed`)
    const ref = { namespace: ns, name: table, kind: 'table' as const }
    const description = await session.facets.catalog!.describe(ref, sqlSignal())
    assert.deepEqual(description.columns.map((column) => column.name.toLowerCase()), ['id', 'v'])
    assert.equal(description.rowIdentity.kind, 'primary-key')
    assert.deepEqual(description.rowIdentity.columns.map((name) => name.toLowerCase()), ['id'])
    assert.ok(description.indexes.some((index) => index.kind === 'primary'))
    const ddl = await session.facets.catalog!.ddl!(ref, sqlSignal())
    assert.match(ddl, /CREATE\s+TABLE/i)
    const hits = await session.facets.catalog!.search!(table.slice(0, 10), ns, 10, {}, sqlSignal())
    assert.ok(hits.some((hit) => hit.name.toLowerCase() === table.toLowerCase()), `${target.name}: catalog search finds the table`)
    assert.ok(Array.isArray(await session.facets.catalog!.routines!(ns, {}, sqlSignal())))

    const estimated = await session.facets.planner!.explain(`SELECT * FROM ${table}`, { analyze: false, signal: sqlSignal() })
    assert.ok(estimated.text.length > 0 && (estimated.tree?.nodes.length ?? 0) > 0, `${target.name}: estimated plan`)
    const analyzed = await session.facets.planner!.explain(`SELECT * FROM ${table}`, { analyze: true, signal: sqlSignal() })
    assert.ok(analyzed.text.length > 0 && (analyzed.tree?.nodes.length ?? 0) > 0, `${target.name}: analyze plan`)

    const sessions = await session.facets.sessions!.list(sqlSignal())
    assert.ok(sessions.some((entry) => entry.self === true), `${target.name}: the sessions list marks this connection as self`)

    const idName = description.columns[0]!.name
    const valueName = description.columns[1]!.name
    const edit = await session.facets.edit!.build({
      table: { namespace: ns, name: table }, columns: description.columns, rowIdentity: description.rowIdentity,
      operation: { kind: 'insert', values: { [idName]: { kind: 'int64', value: '50' }, [valueName]: { kind: 'text', value: 'edited' } } },
    })
    assert.ok(edit.statements.length === 1 && edit.statements[0]!.sql.startsWith('INSERT INTO'), `${target.name}: edit plan`)

    // CALL / OUT parameters and (MySQL) later result sets through next().
    const proc = table.replace(target.kind === 'oracle' ? 'DC_JI_' : 'dc_ji_', target.kind === 'oracle' ? 'DC_JP_' : 'dc_jp_')
    const dropProc = target.kind === 'mysql'
      ? `DROP PROCEDURE IF EXISTS ${proc}`
      : target.kind === 'postgresql'
        ? `DROP PROCEDURE IF EXISTS ${proc}(integer, integer)`
        : `BEGIN EXECUTE IMMEDIATE 'DROP PROCEDURE ${proc}'; EXCEPTION WHEN OTHERS THEN NULL; END;`
    try {
      await exec(session, dropProc).catch(() => undefined)
      if (target.kind === 'mysql') {
        await exec(session, `CREATE PROCEDURE ${proc}(IN a INT, OUT b INT) BEGIN SET b = a + 1; SELECT a AS first; SELECT a + 2 AS second; END`)
        const call = await exec(session, `CALL ${proc}(?, ?)`, { params: [{ kind: 'number', value: 5 }, { kind: 'null' }], paramModes: ['in', 'out'] })
        assert.deepEqual(rowsOf(call.results[0]), [['5']], 'CALL returns its first result set')
        assert.equal(cellText(call.outParams?.['p2']), '6', 'the OUT parameter arrives on the initial outcome')
        const second = await session.facets.continuation!.next!(sqlSignal())
        assert.deepEqual(second?.kind === 'rows' ? rowsOf(second) : [], [['7']], 'next() advances to the second result set')
        // Connector/J exposes the CALL's trailing zero update count after the SELECT sets.
        assert.deepEqual(await session.facets.continuation!.next!(sqlSignal()), { kind: 'status', commandTag: 'NEXT', affectedRows: 0, warnings: [] })
        assert.equal(await session.facets.continuation!.next!(sqlSignal()), undefined, 'next() past the last result is undefined')
      } else if (target.kind === 'postgresql') {
        await exec(session, `CREATE OR REPLACE PROCEDURE ${proc}(IN a integer, INOUT b integer) LANGUAGE plpgsql AS $$ BEGIN b := a + 1; END $$`)
        const call = await exec(session, `CALL ${proc}($1::int, $2::int)`, { params: [{ kind: 'number', value: 5 }, { kind: 'number', value: 10 }], paramModes: ['in', 'inout'] })
        assert.equal(call.results[0]?.kind, 'status')
        assert.equal(cellText(call.outParams?.['p2']), '6', 'the INOUT parameter is read after the CALL')
      } else {
        await exec(session, `CREATE OR REPLACE PROCEDURE ${proc}(a IN NUMBER, b OUT NUMBER, c IN OUT NUMBER) AS BEGIN b := a + 1; c := c + 2; END;`)
        const call = await exec(session, `BEGIN ${proc}(:a, :b, :c); END;`, {
          params: [{ kind: 'number', value: 5 }, { kind: 'null' }, { kind: 'number', value: 10 }], paramModes: ['in', 'out', 'inout'],
        })
        assert.equal(call.results[0]?.kind, 'status')
        assert.equal(cellText(call.outParams?.['p2']), '6', 'Oracle OUT scalars arrive as text (the driver cannot expose the PL/SQL parameter type)')
        assert.equal(cellText(call.outParams?.['p3']), '12', 'an Oracle numeric INOUT keeps its numeric type on the fallback registration')
      }
    } finally {
      await exec(session, dropProc).catch(() => undefined)
    }

    // The SDK contract suite over the real runtime: manifest / probe / facet presence.
    const contribution = provider.createContribution(env.config, context)
    const contracts = await runContractSuite(contribution, {
      connect: async (product) => await env.connect(`contract-${String(product.id)}`),
    })
    assert.equal(contracts[0]?.productId, target.familyId)
  } finally {
    if (created) await exec(session, `DROP TABLE ${table}`).catch(() => undefined)
    await session.close().catch(() => undefined)
  }
}

async function runCancel(target: Target): Promise<void> {
  const env = await sessionEnv(target)
  const session = await env.connect('cancel')
  try {
    const pending = session.execute({ sql: target.longQuery, maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: sqlSignal() })
    const settled = pending.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }))
    await new Promise((resolve) => setTimeout(resolve, 500))
    const started = Date.now()
    await session.cancel('user')
    const result = await settled
    assert.equal(result.ok, false, `${target.name}: the cancelled statement must not report success`)
    if (!result.ok) assert.equal(env.runtime.classifyError(result.error).kind, 'cancelled')
    assert.ok(Date.now() - started < 5_000, `${target.name}: cancel settles promptly`)
    let usable = true
    try { assert.deepEqual(firstRow(await exec(session, target.one)), ['1']) } catch { usable = false }
    if (target.kind === 'mysql') {
      // Connector/J closes its connection when a server-side fetch cursor is cancelled; the session
      // reports that honestly as disconnect and a new connection works at once.
      assert.equal(usable, false, 'Connector/J cursor cancel invalidates the connection (disconnect)')
      await assert.rejects(() => exec(session, target.one), (error: unknown) => env.runtime.classifyError(error).kind === 'disconnect')
      const fresh = await env.connect('after-cancel')
      try { assert.deepEqual(firstRow(await exec(fresh, target.one)), ['1']) } finally { await fresh.close() }
    } else {
      assert.equal(usable, true, `${target.name}: the session survives a confirmed cancel`)
    }
    await session.cancel('user') // idle cancel is a no-op
  } finally {
    await session.close().catch(() => undefined)
  }
}

async function runSessionKill(target: Target): Promise<void> {
  const env = await sessionEnv(target)
  const owner = await env.connect('kill-owner')
  const peer = await env.connect('kill-peer')
  try {
    const pending = peer.execute({ sql: target.longQuery, maxRows: 10, fetchSize: 10, offset: 0, continuable: false, signal: sqlSignal() })
    const settled = pending.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }))
    await new Promise((resolve) => setTimeout(resolve, 800))
    const list = await owner.facets.sessions!.list(sqlSignal())
    const victim = list.find((entry) => entry.self !== true && (entry.statement ?? '').toUpperCase().includes(target.marker.toUpperCase()))
    assert.ok(victim !== undefined, `${target.name}: the peer statement is listed: ${JSON.stringify(list)}`)
    await owner.facets.sessions!.kill(victim.id, { mode: 'cancel' }, sqlSignal())
    const result = await settled
    assert.equal(result.ok, false)
    if (!result.ok) assert.equal(env.runtime.classifyError(result.error).kind, 'cancelled')
  } finally {
    await peer.close().catch(() => undefined)
    await owner.close().catch(() => undefined)
  }
}

for (const target of TARGETS) {
  test(`real JDBC matrix: ${target.name} — execute, binds, cursor, transactions, catalog, planner, contract`, { skip: skipOf(target), timeout: 180_000 }, async () => { await runMain(target) })
  test(`real JDBC cancel: ${target.name}`, { skip: skipOf(target), timeout: 60_000 }, async () => { await runCancel(target) })
  test(`real JDBC session administration: ${target.name}`, { skip: skipOf(target) || (target.kind === 'oracle' ? 'the local Oracle test user lacks ALTER SYSTEM (session kill requires DBA)' : false), timeout: 60_000 }, async () => { await runSessionKill(target) })
}

test('real JDBC MySQL: an omitted database connects at server level; the picked namespace opens that database', { skip: skipOf(TARGETS[0]!), timeout: 60_000 }, async () => {
  const target = TARGETS[0]!
  const env = await sessionEnv(target)
  const parsed = new URL(process.env[target.urlEnv]!)
  const user = decodeURIComponent(parsed.username)
  const password = decodeURIComponent(parsed.password)
  const database = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''))
  const options = { host: parsed.hostname, port: Number(parsed.port || 3306), user }
  const connect = (connectionId: string, namespace: readonly string[]): Promise<DriverSession> => env.runtime.connect({
    connectionId, revision: 1, driverId: env.config.id as never, productId: env.config.familyId as never,
    options, secrets: password === '' ? {} : { password }, namespace, access: 'read-write',
    timeouts: { connectMs: 20_000, statementMs: 20_000 }, signal: sqlSignal(),
  })
  const bare = await connect('mysql-empty-database', [])
  try {
    assert.ok((await bare.probe(sqlSignal())).serverVersion.length > 0)
    assert.deepEqual(firstRow(await exec(bare, 'SELECT DATABASE() AS db')), ['NULL'], 'no database is opened yet')
  } finally { await bare.close() }
  const picked = await connect('mysql-picked-namespace', [database])
  try {
    assert.deepEqual(firstRow(await exec(picked, 'SELECT DATABASE() AS db')), [database], 'the namespace picked for the target is the database the JDBC session opens')
  } finally { await picked.close() }
})

test('real JDBC PostgreSQL: an omitted database uses the user-named database; a picked schema sets current_schema()', { skip: skipOf(TARGETS[1]!), timeout: 60_000 }, async () => {
  const target = TARGETS[1]!
  const env = await sessionEnv(target)
  const parsed = new URL(process.env[target.urlEnv]!)
  const user = decodeURIComponent(parsed.username)
  const password = decodeURIComponent(parsed.password)
  const options = { host: parsed.hostname, port: Number(parsed.port || 5432), user, database: '' }
  const connect = (connectionId: string, namespace: readonly string[]): Promise<DriverSession> => env.runtime.connect({
    connectionId, revision: 1, driverId: env.config.id as never, productId: env.config.familyId as never,
    options, secrets: password === '' ? {} : { password }, namespace, access: 'read-write',
    timeouts: { connectMs: 20_000, statementMs: 20_000 }, signal: sqlSignal(),
  })
  const admin = await connect('pg-empty-database', [])
  const schema = `dc_ji_s_${Math.random().toString(36).slice(2, 8)}`
  try {
    assert.deepEqual(firstRow(await exec(admin, 'SELECT current_database()')), [user], 'pgjdbc defaults to the database named after the user')
    await exec(admin, `CREATE SCHEMA ${schema}`)
    const picked = await connect('pg-picked-schema', [schema])
    try {
      assert.deepEqual(firstRow(await exec(picked, 'SELECT current_schema()')), [schema], 'the selected schema is the session search_path')
    } finally { await picked.close() }
  } finally {
    await exec(admin, `DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined)
    await admin.close().catch(() => undefined)
  }
})
