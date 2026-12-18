/**
 * S5 — PostgreSQL driver smoke (pg) against real servers.
 *   DC_PG14_URL  default postgres://postgres:postgres@127.0.0.1:5432/postgres  (floor version)
 *   DC_PG17_URL  default postgres://postgres:postgres@127.0.0.1:5433/postgres
 *
 * Facts this spike records for the design:
 *  - pg's simple protocol (text without values) runs several statements per call; `values: []`
 *    does NOT switch to the extended protocol. Only `queryMode: 'extended'` (pg ≥ 8.11) or
 *    non-empty values do. The adapter must force the extended protocol for every user statement.
 *  - Dates/timestamps come back as exact server text when the OID type parsers are overridden.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import pg from 'pg'
import { isSupportedVersion, requireProduct } from '../../preflight/src/host/domain/product-profile.ts'
import { stringEscapesFromStandardConformingStrings } from './capability-probe.ts'
import { BOUNDARY_CASES, P0_COUNTEREXAMPLE, assertAgreement, split, type ServerVerdict } from './boundary-cases.ts'
import { env, outcome, parseTarget, skipUnless } from './helpers.ts'

interface Target {
  readonly label: string
  readonly url: string
}

const TARGETS: readonly Target[] = [
  { label: 'PostgreSQL 14 (floor)', url: env('DC_PG14_URL', 'postgres://postgres:postgres@127.0.0.1:5432/postgres') },
  { label: 'PostgreSQL 17', url: env('DC_PG17_URL', 'postgres://postgres:postgres@127.0.0.1:5433/postgres') },
]

const PG_CASES: readonly string[] = [...BOUNDARY_CASES, 'SELECT $$;$$ AS dollar; SELECT 2']

/** Keep timestamp/date/timetz as the exact server text; pg would otherwise rebuild a JS Date in local time. */
const EXACT_TEXT_TYPES = { 1082: 'date', 1114: 'timestamp', 1184: 'timestamptz' } as const
for (const oid of Object.keys(EXACT_TEXT_TYPES)) pg.types.setTypeParser(Number(oid), (text) => text)

function createClient(url: string): pg.Client {
  return new pg.Client({ connectionString: url })
}

async function connect(url: string): Promise<pg.Client> {
  const client = createClient(url)
  await client.connect()
  return client
}

/** The simple protocol returns one Result or an array of Results — the array length is the server's statement count. */
async function countedVerdict(client: pg.Client, text: string): Promise<ServerVerdict> {
  const result = await outcome(client.query(text))
  if (result.ok) return { accepted: true, count: Array.isArray(result.value) ? result.value.length : 1 }
  const error = result.error as { code?: string; message?: string }
  return { accepted: false, count: 0, error: error.code === '42601' ? 'multi-statement' : `${error.code ?? ''} ${error.message ?? ''}`.trim() }
}

async function extendedVerdict(client: pg.Client, text: string): Promise<ServerVerdict> {
  const result = await outcome(client.query({ text, queryMode: 'extended' }))
  if (result.ok) return { accepted: true, count: 1 }
  const error = result.error as { code?: string; message?: string }
  return { accepted: false, count: 0, error: error.code === '42601' ? 'multi-statement' : `${error.code ?? ''} ${error.message ?? ''}`.trim() }
}

for (const target of TARGETS) {
  const { port } = parseTarget(target.url)

  test(`${target.label}: connect, SELECT 1, version floor, standard_conforming_strings → stringEscapes (behaviour cross-check)`, async (t) => {
    if (await skipUnless(t, target.label, port)) return
    const client = await connect(target.url)
    try {
      const one = await client.query<{ one: number }>('SELECT 1 AS one')
      assert.equal(one.rows[0].one, 1)

      const info = await client.query<{ version: string; num: string; scs: string }>(
        "SHOW server_version; SELECT current_setting('server_version_num') AS num, current_setting('standard_conforming_strings') AS scs",
      )
      // The simple query protocol happily runs several statements in one call — exactly why the adapter must not use it for user SQL.
      const version = info[0].rows[0].server_version as string
      const settings = info[1].rows[0]
      assert.equal(isSupportedVersion(requireProduct('postgres', 'native'), version), true)

      const escapes = stringEscapesFromStandardConformingStrings(settings.scs)
      assert.notEqual(escapes, 'unknown')
      const probe = await client.query<{ n: number }>("SELECT length('\\n') AS n")
      assert.equal(probe.rows[0].n, escapes === 'backslash' ? 1 : 2)
      t.diagnostic(`${target.label}: server_version=${version} server_version_num=${settings.num} scs=${settings.scs} → stringEscapes=${escapes}`)
    } finally {
      await client.end()
    }
  })

  test(`${target.label}: extended protocol rejects multi-statement text (values:[] does not); splitter boundaries agree with the server`, async (t) => {
    if (await skipUnless(t, target.label, port)) return
    const client = await connect(target.url)
    try {
      const settings = await client.query<{ scs: string }>("SELECT current_setting('standard_conforming_strings') AS scs")
      const escapes = stringEscapesFromStandardConformingStrings(settings.rows[0].scs)

      // Plain text without values → simple protocol → several statements run. Record it as a fact.
      const simple = await outcome(client.query('SELECT 1 AS a; SELECT 2 AS b'))
      assert.equal(simple.ok, true)
      assert.equal(Array.isArray(simple.value) ? simple.value.length : 1, 2)
      // Empty values still take the simple protocol — the trap the adapter must avoid.
      const emptyValues = await outcome(client.query({ text: 'SELECT 1 AS a; SELECT 2 AS b', values: [] }))
      t.diagnostic(`${target.label}: values:[] ${emptyValues.ok ? 'ACCEPTS' : 'rejects'} multi-statement text (simple protocol); queryMode:'extended' rejects`)

      for (const text of PG_CASES) {
        assertAgreement(t, target.label, text, split(text, 'postgres', escapes), await extendedVerdict(client, text), await countedVerdict(client, text))
      }
      const p0 = split(P0_COUNTEREXAMPLE, 'postgres', escapes)
      const p0Whole = await extendedVerdict(client, P0_COUNTEREXAMPLE)
      if (p0.ok && p0.count > 1) assert.equal(p0Whole.accepted, false)
      if (p0Whole.accepted) assert.equal(p0.count, 1)
      t.diagnostic(`${target.label}: P0 counterexample → ${p0.ok ? `${p0.count} statement(s)` : p0.code} under ${escapes}; extended protocol: ${p0Whole.accepted ? 'accepted' : p0Whole.error}`)
    } finally {
      await client.end()
    }
  })

  test(`${target.label}: bigint / numeric / bytea / timestamp keep their exact values`, async (t) => {
    if (await skipUnless(t, target.label, port)) return
    const client = await connect(target.url)
    try {
      const { rows } = await client.query(
        "SELECT 9007199254740993::bigint AS big, 1.5::numeric(10,2) AS dec, '\\x00ff'::bytea AS bin, '2026-12-31 23:59:59'::timestamp AS ts",
      )
      const [row] = rows
      assert.equal(typeof row.big, 'string')
      assert.equal(row.big, '9007199254740993')
      assert.equal(row.dec, '1.50')
      assert.ok(Buffer.isBuffer(row.bin))
      assert.deepEqual([...row.bin], [0, 255])
      assert.equal(row.ts, '2026-12-31 23:59:59')
    } finally {
      await client.end()
    }
  })

  test(`${target.label}: a running statement is cancelled from a second connection (pg_cancel_backend)`, async (t) => {
    if (await skipUnless(t, target.label, port)) return
    const victim = await connect(target.url)
    const killer = await connect(target.url)
    try {
      const me = await victim.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      const startedAt = Date.now()
      const running = outcome(victim.query('SELECT pg_sleep(5) AS z'))
      await new Promise((resolve) => setTimeout(resolve, 200))
      const cancelled = await killer.query<{ ok: boolean }>('SELECT pg_cancel_backend($1) AS ok', [me.rows[0].pid])
      assert.equal(cancelled.rows[0].ok, true)
      const result = await running
      assert.equal(result.ok, false, 'pg_sleep(5) must not complete')
      assert.equal((result.error as { code?: string }).code, '57014')
      assert.ok(Date.now() - startedAt < 4000, `cancel took ${Date.now() - startedAt}ms`)
      const again = await victim.query<{ n: number }>('SELECT 41 + 1 AS n')
      assert.equal(again.rows[0].n, 42)
      t.diagnostic(`${target.label}: cancelled after ${Date.now() - startedAt}ms with SQLSTATE 57014`)
    } finally {
      await victim.end().catch(() => undefined)
      await killer.end().catch(() => undefined)
    }
  })
}
