/**
 * S5 — OceanBase CE 4.x, MySQL mode, through mysql2.
 *   DC_OB_URL  default mysql://root%40test@127.0.0.1:2881/oceanbase   (docker oceanbase/oceanbase-ce:latest, tenant `test` created by the image)
 *
 * OceanBase-Oracle stays deferred (no environment); it is not exercised here.
 * Facts this spike records: ob_version() vs the 5.7-looking version() prefix, which MySQL-8.0
 * features the capability table must switch off, and whether the tenant allows multi-statements.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import mysql from 'mysql2/promise'
import { isSupportedVersion, parseVersion, requireProduct } from '../../preflight/src/host/domain/product-profile.ts'
import { stringEscapesFromSqlMode } from './capability-probe.ts'
import { BOUNDARY_CASES, P0_COUNTEREXAMPLE, assertAgreement, split, type ServerVerdict } from './boundary-cases.ts'
import { env, outcome, parseTarget, skipUnless } from './helpers.ts'

const URL = env('DC_OB_URL', 'mysql://root%40test@127.0.0.1:2881/oceanbase')
const target = parseTarget(URL)
const PROFILE = requireProduct('mysql', 'oceanbase')
const PROBE_DATABASE = 'dc_s5'

const FIDELITY_FLAGS = { supportBigNumbers: true, bigNumberStrings: true, dateStrings: true } as const

function connect(extra: mysql.ConnectionOptions = {}): Promise<mysql.Connection> {
  return mysql.createConnection({ uri: URL, ...FIDELITY_FLAGS, ...extra })
}

function countResults(rows: unknown): number {
  if (!Array.isArray(rows)) return 1
  const isResult = (entry: unknown): boolean => Array.isArray(entry) || (typeof entry === 'object' && entry !== null && 'affectedRows' in entry)
  const count = rows.filter(isResult).length
  return count === 0 ? 1 : count
}

async function wholeTextVerdict(conn: mysql.Connection, text: string): Promise<ServerVerdict> {
  // Production path on OceanBase: binary protocol (prepared statement) — the text protocol executes
  // multi-statement text no matter what the client asks for (see the fact test below).
  const result = await outcome(conn.execute(text))
  return result.ok ? { accepted: true, count: 1 } : { accepted: false, count: 0, error: (result.error as NodeJS.ErrnoException).code }
}

test('OceanBase-MySQL: the text protocol runs multi-statement text regardless of the client flag; the binary protocol refuses it', async (t) => {
  if (await skipUnless(t, 'OceanBase', target.port, target.host)) return
  const conn = await connect()
  try {
    const text = await outcome(conn.query('SELECT 1 AS a; SELECT 2 AS b'))
    assert.equal(text.ok, true, 'OceanBase CE 4.4 accepts multi-statement text over the text protocol even with multipleStatements off')
    assert.equal(countResults(text.value[0]), 2)
    const binary = await outcome(conn.execute('SELECT 1 AS a; SELECT 2 AS b'))
    assert.equal(binary.ok, false, 'binary protocol must refuse multi-statement text')
    assert.equal((binary.error as NodeJS.ErrnoException).code, 'ER_NOT_SUPPORTED_YET')
    const control = await outcome(conn.query("SHOW VARIABLES LIKE 'ob_enable_multi_statement'"))
    t.diagnostic(`OceanBase CE ${''}: text protocol → ${countResults(text.value[0])} results for "SELECT 1; SELECT 2"; binary → ${(binary.error as Error).message}; server-side switch: ${control.ok && (control.value as mysql.RowDataPacket[][])[0].length === 0 ? 'none exposed' : 'see docs'}`)
  } finally {
    await conn.end()
  }
})

async function countedVerdict(conn: mysql.Connection, text: string): Promise<ServerVerdict> {
  const result = await outcome(conn.query(text))
  if (result.ok) return { accepted: true, count: countResults(result.value[0]) }
  const error = result.error as NodeJS.ErrnoException
  return { accepted: false, count: 0, error: error.code === 'ER_PARSE_ERROR' ? 'multi-statement' : error.code }
}

test('OceanBase-MySQL: connects, reports ob_version() ≥ 4.1, and the MySQL-compat version() prefix is a trap', async (t) => {
  if (await skipUnless(t, 'OceanBase', target.port, target.host)) return
  const conn = await connect()
  try {
    const [[one]] = await conn.query<mysql.RowDataPacket[]>('SELECT 1 AS one')
    assert.equal(Number(one.one), 1)
    const [[info]] = await conn.query<mysql.RowDataPacket[]>(
      'SELECT ob_version() AS ob, version() AS compat, @@sql_mode AS sqlMode, @@version_comment AS comment',
    )
    assert.equal(isSupportedVersion(PROFILE, String(info.ob)), true)
    // The compat string starts with "5.7.25-OceanBase_..."; parsing it as a version would put the server below the MySQL 8.0 floor.
    assert.ok(parseVersion(String(info.compat))[0] < 8, 'compat prefix looks like 5.7 — never feed version() into the gate')

    const escapes = stringEscapesFromSqlMode(String(info.sqlMode))
    const [[probe]] = await conn.query<mysql.RowDataPacket[]>("SELECT LENGTH('\\n') AS n")
    assert.equal(Number(probe.n), escapes === 'backslash' ? 1 : 2)

    // Tenant mode is what the user chose (MySQL); the adapter confirms it rather than guessing.
    const mode = await outcome(conn.query("SHOW VARIABLES LIKE 'ob_compatibility_mode'"))
    const modeValue = mode.ok ? String((mode.value as mysql.RowDataPacket[][])[0][0]?.Value) : `unavailable (${(mode.error as Error).message})`
    assert.equal(modeValue.toUpperCase(), 'MYSQL')
    t.diagnostic(`ob_version()=${info.ob} version()=${info.compat} comment="${info.comment}" sql_mode=${info.sqlMode} → stringEscapes=${escapes}; tenant mode=${modeValue}`)
  } finally {
    await conn.end()
  }
})

test('OceanBase-MySQL: own database, information_schema, EXPLAIN works; EXPLAIN ANALYZE and 8.0-only surfaces are unavailable', async (t) => {
  if (await skipUnless(t, 'OceanBase', target.port, target.host)) return
  const conn = await connect()
  try {
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${PROBE_DATABASE}\``)
    await conn.query(`USE \`${PROBE_DATABASE}\``)
    await conn.query('CREATE TABLE IF NOT EXISTS dc_s5_probe (id BIGINT PRIMARY KEY, v VARCHAR(32))')
    const [[meta]] = await conn.query<mysql.RowDataPacket[]>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? AND table_name = 'dc_s5_probe'",
      [PROBE_DATABASE],
    )
    assert.equal(meta.name, 'dc_s5_probe')

    const explain = await outcome(conn.query('EXPLAIN SELECT * FROM dc_s5_probe WHERE id = 1'))
    assert.equal(explain.ok, true, `EXPLAIN basic should work: ${explain.ok ? '' : String((explain.error as Error).message)}`)
    const analyze = await outcome(conn.query('EXPLAIN ANALYZE SELECT * FROM dc_s5_probe WHERE id = 1'))
    assert.equal(analyze.ok, false, 'EXPLAIN ANALYZE must be treated as unavailable on OceanBase-MySQL')

    for (const [label, sql] of [
      ['EXPLAIN FORMAT=JSON', 'EXPLAIN FORMAT=JSON SELECT * FROM dc_s5_probe WHERE id = 1'],
      ['SHOW FULL PROCESSLIST', 'SHOW FULL PROCESSLIST'],
      ['performance_schema.threads', 'SELECT COUNT(*) AS n FROM performance_schema.threads'],
      ['information_schema.processlist', 'SELECT COUNT(*) AS n FROM information_schema.processlist'],
      ['SHOW PROFILE', 'SHOW PROFILES'],
      ['mysql.show', 'SELECT 1 FROM oceanbase.GV$OB_SQL_AUDIT WHERE 1 = 0'],
    ] as const) {
      const result = await outcome(conn.query(sql))
      const error = result.error as NodeJS.ErrnoException | undefined
      t.diagnostic(`${label}: ${result.ok ? 'ok' : `unavailable (${error?.code ?? 'error'}: ${error?.message?.split('\n')[0]})`}`)
    }
  } finally {
    await conn.end().catch(() => undefined)
  }
})

test('OceanBase-MySQL: statement boundaries — splitter vs server (counting oracle over the text protocol, production path over the binary protocol)', async (t) => {
  if (await skipUnless(t, 'OceanBase', target.port, target.host)) return
  const conn = await connect()
  const counter = await connect({ multipleStatements: true })
  try {
    const [[info]] = await conn.query<mysql.RowDataPacket[]>('SELECT @@sql_mode AS sqlMode')
    const escapes = stringEscapesFromSqlMode(String(info.sqlMode))
    const multi = await outcome(counter.query('SELECT 1 AS a; SELECT 2 AS b'))
    const counting = multi.ok
    t.diagnostic(`OceanBase tenant ${target.user}: multipleStatements ${counting ? 'allowed (counting oracle active)' : `rejected (${(multi.error as Error).message.split('\n')[0]}) — backstop only`}`)
    for (const text of BOUNDARY_CASES) {
      assertAgreement(t, 'OceanBase-MySQL', text, split(text, 'mysql', escapes), await wholeTextVerdict(conn, text), counting ? await countedVerdict(counter, text) : undefined)
    }
    const p0 = split(P0_COUNTEREXAMPLE, 'mysql', escapes)
    t.diagnostic(`OceanBase-MySQL: P0 counterexample → ${p0.ok ? `${p0.count} statement(s)` : p0.code} under ${escapes}`)
  } finally {
    await conn.end()
    await counter.end()
  }
})

test('OceanBase-MySQL: KILL QUERY from a second connection stops a CPU-bound statement promptly', { timeout: 20_000 }, async (t) => {
  if (await skipUnless(t, 'OceanBase', target.port, target.host)) return
  const victim = await connect()
  const killer = await connect()
  try {
    const [[me]] = await victim.query<mysql.RowDataPacket[]>('SELECT CONNECTION_ID() AS id')
    const startedAt = Date.now()
    const running = outcome(victim.query("SELECT BENCHMARK(50000000, MD5('x')) AS z"))
    await new Promise((resolve) => setTimeout(resolve, 300))
    const killed = await outcome(killer.query('KILL QUERY ?', [me.id]))
    assert.equal(killed.ok, true, `KILL QUERY failed: ${killed.ok ? '' : String((killed.error as Error).message)}`)
    const result = await running
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed < 8000, `statement was not stopped (took ${elapsed}ms)`)
    const [[again]] = await victim.query<mysql.RowDataPacket[]>('SELECT 41 + 1 AS n')
    assert.equal(Number(again.n), 42)
    t.diagnostic(`stopped after ${elapsed}ms; server answered ${result.ok ? 'a result' : `error ${(result.error as NodeJS.ErrnoException).code}`}`)
  } finally {
    await victim.end().catch(() => undefined)
    await killer.end().catch(() => undefined)
  }
})
