/**
 * S5 — MySQL driver smoke (mysql2) against real servers.
 * Targets (override with env):
 *   DC_MYSQL_URL    default mysql://root:root@127.0.0.1:3308/   (docker mysql:8.4, the supported path)
 *   DC_MYSQL57_URL  default mysql://root:root@127.0.0.1:3307/   (docker mysql:5.7, below the 8.0 floor → gate)
 *
 * Facts this spike records for the design:
 *  - MySQL 8.x authenticates with caching_sha2_password: TLS (or an explicit opt-in to RSA key
 *    retrieval) is a connection-form concern, not a driver detail.
 *  - With supportBigNumbers/bigNumberStrings every integer-typed column arrives as a string.
 *  - A cancelled statement does NOT always end in ER_QUERY_INTERRUPTED (SLEEP() returns 1,
 *    BENCHMARK() returns 0): "cancelled" must be the runner's own state, not a server error code.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import mysql from 'mysql2/promise'
import { isSupportedVersion, requireProduct } from '../../preflight/src/host/domain/product-profile.ts'
import { stringEscapesFromSqlMode } from './capability-probe.ts'
import { BOUNDARY_CASES, P0_COUNTEREXAMPLE, assertAgreement, split, type ServerVerdict } from './boundary-cases.ts'
import { env, outcome, parseTarget, skipUnless } from './helpers.ts'

interface Target {
  readonly label: string
  readonly url: string
  readonly supported: boolean
  readonly tls: boolean
}

const TARGETS: readonly Target[] = [
  { label: 'MySQL 8.4', url: env('DC_MYSQL_URL', 'mysql://root:root@127.0.0.1:3308/'), supported: true, tls: true },
  { label: 'MySQL 5.7 (below floor)', url: env('DC_MYSQL57_URL', 'mysql://root:root@127.0.0.1:3307/'), supported: false, tls: false },
]

/** mysql2 flags that keep values exact across the transport boundary. */
const FIDELITY_FLAGS = { supportBigNumbers: true, bigNumberStrings: true, dateStrings: true } as const

function connect(target: Target, extra: mysql.ConnectionOptions = {}): Promise<mysql.Connection> {
  return mysql.createConnection({
    uri: target.url,
    ...FIDELITY_FLAGS,
    ...(target.tls ? { ssl: { rejectUnauthorized: false } } : {}),
    ...extra,
  })
}

/** mysql2 with multipleStatements: row arrays for SELECTs, ResultSetHeader objects otherwise; one entry per statement. */
function countResults(rows: unknown): number {
  if (!Array.isArray(rows)) return 1
  const isResult = (entry: unknown): boolean => Array.isArray(entry) || (typeof entry === 'object' && entry !== null && 'affectedRows' in entry)
  const count = rows.filter(isResult).length
  return count === 0 ? 1 : count
}

async function wholeTextVerdict(conn: mysql.Connection, text: string): Promise<ServerVerdict> {
  // Production path: binary protocol (prepared statement). Every adapter statement must go through execute(),
  // never query(): on MySQL this is defense in depth, on OceanBase it is the only backstop.
  const result = await outcome(conn.execute(text))
  return result.ok ? { accepted: true, count: 1 } : { accepted: false, count: 0, error: (result.error as NodeJS.ErrnoException).code }
}

async function countedVerdict(conn: mysql.Connection, text: string): Promise<ServerVerdict> {
  const result = await outcome(conn.query(text))
  if (result.ok) return { accepted: true, count: countResults(result.value[0]) }
  const error = result.error as NodeJS.ErrnoException
  return { accepted: false, count: 0, error: error.code === 'ER_PARSE_ERROR' ? 'multi-statement' : error.code }
}

for (const target of TARGETS) {
  const { port } = parseTarget(target.url)

  test(`${target.label}: connect, SELECT 1, version floor, @@sql_mode → stringEscapes (behaviour cross-check)`, async (t) => {
    if (await skipUnless(t, target.label, port)) return
    const conn = await connect(target)
    try {
      const [[one]] = await conn.query<mysql.RowDataPacket[]>('SELECT 1 AS one')
      assert.equal(Number(one.one), 1)
      assert.equal(typeof one.one, 'string', 'integer-typed columns arrive as strings under fidelity flags')

      const [[info]] = await conn.query<mysql.RowDataPacket[]>('SELECT VERSION() AS version, @@sql_mode AS sqlMode, @@version_comment AS comment')
      assert.equal(isSupportedVersion(requireProduct('mysql', 'native'), String(info.version)), target.supported)

      const escapes = stringEscapesFromSqlMode(String(info.sqlMode))
      // Behavioural probe: under backslash semantics '\n' is one character, otherwise two.
      const [[probe]] = await conn.query<mysql.RowDataPacket[]>("SELECT LENGTH('\\n') AS n")
      assert.equal(Number(probe.n), escapes === 'backslash' ? 1 : 2)
      const cipher = await outcome(conn.query("SHOW STATUS LIKE 'Ssl_cipher'"))
      t.diagnostic(`${target.label}: version=${info.version} comment="${info.comment}" sql_mode=${info.sqlMode} → stringEscapes=${escapes}; TLS=${cipher.ok ? JSON.stringify((cipher.value as mysql.RowDataPacket[][])[0][0]) : 'n/a'}`)
    } finally {
      await conn.end()
    }
  })

  test(`${target.label}: statement boundaries — splitter vs server (multipleStatements off on the wire, on only for counting)`, async (t) => {
    if (await skipUnless(t, target.label, port)) return
    const conn = await connect(target)
    const counter = await connect(target, { multipleStatements: true })
    try {
      const [[info]] = await conn.query<mysql.RowDataPacket[]>('SELECT @@sql_mode AS sqlMode')
      const escapes = stringEscapesFromSqlMode(String(info.sqlMode))
      for (const text of BOUNDARY_CASES) {
        assertAgreement(t, target.label, text, split(text, 'mysql', escapes), await wholeTextVerdict(conn, text), await countedVerdict(counter, text))
      }
      const p0 = split(P0_COUNTEREXAMPLE, 'mysql', escapes)
      const p0Whole = await wholeTextVerdict(conn, P0_COUNTEREXAMPLE)
      if (p0.ok && p0.count > 1) assert.equal(p0Whole.accepted, false)
      if (p0Whole.accepted) assert.equal(p0.count, 1)
      // Text protocol with multipleStatements off (CLIENT_MULTI_STATEMENTS not set): the native server refuses too.
      const textWhole = await outcome(conn.query('SELECT 1; SELECT 2'))
      assert.equal(textWhole.ok, false, 'native MySQL must reject multi-statement text over the text protocol when the client flag is off')
      t.diagnostic(`${target.label}: P0 counterexample → ${p0.ok ? `${p0.count} statement(s)` : p0.code} under ${escapes}; binary protocol whole: ${p0Whole.accepted ? 'accepted' : p0Whole.error}; text protocol multi-statement: rejected (${(textWhole.error as NodeJS.ErrnoException).code})`)
    } finally {
      await conn.end()
      await counter.end()
    }
  })

  test(`${target.label}: BIGINT / DECIMAL / BINARY / DATETIME keep their exact values with fidelity flags`, async (t) => {
    if (await skipUnless(t, target.label, port)) return
    const conn = await connect(target)
    try {
      const [[row]] = await conn.query<mysql.RowDataPacket[]>(
        "SELECT CAST(9007199254740993 AS SIGNED) AS big, CAST(1.5 AS DECIMAL(10,2)) AS decv, UNHEX('00FF') AS bin, CAST('2026-12-31 23:59:59' AS DATETIME) AS ts",
      )
      assert.equal(typeof row.big, 'string')
      assert.equal(row.big, '9007199254740993')
      assert.equal(row.decv, '1.50')
      assert.ok(Buffer.isBuffer(row.bin))
      assert.deepEqual([...(row.bin as Buffer)], [0, 255])
      assert.equal(row.ts, '2026-12-31 23:59:59')
    } finally {
      await conn.end()
    }
  })

  test(`${target.label}: KILL QUERY from a second connection stops a CPU-bound statement promptly; the connection stays usable`, { timeout: 20_000 }, async (t) => {
    if (await skipUnless(t, target.label, port)) return
    const victim = await connect(target)
    const killer = await connect(target)
    try {
      const [[me]] = await victim.query<mysql.RowDataPacket[]>('SELECT CONNECTION_ID() AS id')
      const startedAt = Date.now()
      const running = outcome(victim.query("SELECT BENCHMARK(50000000, MD5('x')) AS z"))
      await new Promise((resolve) => setTimeout(resolve, 300))
      await killer.query('KILL QUERY ?', [me.id])
      const result = await running
      const elapsed = Date.now() - startedAt
      assert.ok(elapsed < 4000, `statement was not stopped (took ${elapsed}ms)`)
      const error = result.ok ? undefined : (result.error as NodeJS.ErrnoException).code
      // Either an error or a fast "success" with a partial value — never trust the absence of an error.
      const [[again]] = await victim.query<mysql.RowDataPacket[]>('SELECT 41 + 1 AS n')
      assert.equal(Number(again.n), 42)
      t.diagnostic(`${target.label}: stopped after ${elapsed}ms; server answered ${result.ok ? `a result (${JSON.stringify(result.value[0])})` : `error ${error}`}`)
    } finally {
      await victim.end().catch(() => undefined)
      await killer.end().catch(() => undefined)
    }
  })
}
