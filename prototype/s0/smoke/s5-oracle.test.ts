/**
 * S5 — Oracle via node-oracledb Thin mode.
 *   DC_ORACLE_URL  default oracle://dc:dc@127.0.0.1:1521/FREEPDB1  (docker gvenzl/oracle-free:23-slim)
 *
 * This file is run twice: once with the system Node and once with DSH's own Electron
 * binary in Node mode (scripts/electron-node.ps1), because the Host process is that
 * runtime and the question is whether Thin mode cares about ABI 149 at all.
 *
 * Facts recorded:
 *  - Thin mode never touches the native binary (it is only loaded by initOracleClient), so ABI is irrelevant.
 *  - One execute = one statement; the splitter must hand over the slice without its terminator.
 *  - NUMBER is lossy as a JS number; exact via fetchInfo per column or the module-level fetchAsString.
 *  - Cancel = connection.break() on the busy connection (ORA-01013 within ~300 ms for a long SELECT);
 *    another connection's break() does nothing, and a PL/SQL sleep only sees the break when it returns.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import oracledb from 'oracledb'
import { analyzeSql } from '../../preflight/src/host/domain/sql-risk.ts'
import { isSupportedVersion, requireProduct } from '../../preflight/src/host/domain/product-profile.ts'
import { env, outcome, parseTarget, skipUnless } from './helpers.ts'

const URL = env('DC_ORACLE_URL', 'oracle://dc:dc@127.0.0.1:1521/FREEPDB1')
const target = parseTarget(URL)
const connectionString = `${target.host}:${target.port}/${target.database}`
const credentials = { user: target.user, password: target.password }

const RUNTIME = `node=${process.versions.node} electron=${process.versions.electron ?? '-'} modules=${process.versions.modules} napi=${process.versions.napi}`

const P0_COUNTEREXAMPLE = "SELECT 'C:\\'; DROP TABLE t; SELECT 'a' --'"
const MULTI: readonly string[] = [P0_COUNTEREXAMPLE, 'SELECT 1; SELECT 2', "SELECT 'a; b'; SELECT 3"]
const SINGLE: readonly string[] = ["SELECT 'a; b' AS v FROM dual", "SELECT 'it''s' AS v FROM dual", "SELECT q'[a; b]' AS v FROM dual"]

test('oracle: oracledb loads in Thin mode (no native binary) and connects', async (t) => {
  if (await skipUnless(t, 'Oracle', target.port, target.host)) return
  t.diagnostic(`runtime ${RUNTIME}; oracledb ${oracledb.versionString} thin=${oracledb.thin}`)
  assert.equal(oracledb.thin, true, 'Thick mode would need the native binary; the adapter must never initOracleClient()')

  const conn = await oracledb.getConnection({ ...credentials, connectionString })
  try {
    const one = await conn.execute<{ ONE: number }>('SELECT 1 AS one FROM dual', [], { outFormat: oracledb.OUT_FORMAT_OBJECT })
    assert.equal(one.rows[0].ONE, 1)

    const banner = await conn.execute<{ BANNER_FULL: string }>('SELECT banner_full FROM v$version', [], { outFormat: oracledb.OUT_FORMAT_OBJECT })
    const version = banner.rows[0].BANNER_FULL
    assert.equal(isSupportedVersion(requireProduct('oracle', 'native'), version), true)

    // Oracle has no backslash escapes in ordinary literals: '\n' is two characters.
    const probe = await conn.execute<{ N: number }>("SELECT LENGTH('\\n') AS n FROM dual", [], { outFormat: oracledb.OUT_FORMAT_OBJECT })
    assert.equal(probe.rows[0].N, 2)

    const components = await conn.execute<{ VERSION: string; STATUS: string }>('SELECT version, status FROM product_component_version', [], { outFormat: oracledb.OUT_FORMAT_OBJECT })
    t.diagnostic(`banner="${version.split('\n')[0]}"; product_component_version=${JSON.stringify(components.rows)}`)
  } finally {
    await conn.close()
  }
})

test('oracle: one execute = one statement; the splitter hands over exactly one statement without its terminator', async (t) => {
  if (await skipUnless(t, 'Oracle', target.port, target.host)) return
  const conn = await oracledb.getConnection({ ...credentials, connectionString })
  try {
    for (const text of MULTI) {
      const statements = analyzeSql(text, 'oracle', { stringEscapes: 'standard' })
      const accepted = (await outcome(conn.execute(text))).ok
      assert.equal(statements.length === 1, accepted, `splitter saw ${statements.length} but server ${accepted ? 'accepted' : 'rejected'}: ${text}`)
    }
    for (const text of SINGLE) {
      const statements = analyzeSql(text, 'oracle', { stringEscapes: 'standard' })
      assert.equal(statements.length, 1, `expected one statement: ${text}`)
      assert.equal(statements[0].rawSql.endsWith(';'), false, `rawSql must exclude the terminator: ${statements[0].rawSql}`)
      const result = await outcome(conn.execute(statements[0].rawSql))
      assert.equal(result.ok, true, `rawSql slice should execute: ${statements[0].rawSql} → ${result.ok ? '' : String((result.error as Error).message)}`)
    }
    t.diagnostic(`P0 counterexample → ${analyzeSql(P0_COUNTEREXAMPLE, 'oracle', { stringEscapes: 'standard' }).length} statement(s) under standard semantics; the server refuses multi-statement text`)
  } finally {
    await conn.close()
  }
})

test('oracle: NUMBER beyond 2^53 is rounded by default; global fetchAsString / per-column fetchInfo return exact text', async (t) => {
  if (await skipUnless(t, 'Oracle', target.port, target.host)) return
  const conn = await oracledb.getConnection({ ...credentials, connectionString })
  try {
    const lossy = await conn.execute<[number]>('SELECT 9007199254740993 AS big FROM dual')
    assert.equal(lossy.rows[0][0], 9007199254740992, 'JS number path is lossy — adapter must opt out')
    const byColumn = await conn.execute<[string]>('SELECT 9007199254740993 AS big FROM dual', [], { fetchInfo: { BIG: { type: oracledb.STRING } } })
    assert.equal(byColumn.rows[0][0], '9007199254740993')
    // The module-level switch covers every column of every connection; the connection-level fetchAsString did not take effect in 26.1.0.
    oracledb.fetchAsString = [oracledb.NUMBER]
    const global = await conn.execute<[string, string]>('SELECT 9007199254740993 AS big, 1.5 AS dec FROM dual')
    assert.equal(global.rows[0][0], '9007199254740993')
    assert.equal(global.rows[0][1], '1.5')
    const binary = await conn.execute<[Buffer]>("SELECT HEXTORAW('00FF') AS bin FROM dual")
    assert.ok(Buffer.isBuffer(binary.rows[0][0]))
    assert.deepEqual([...binary.rows[0][0]], [0, 255])
    const ts = await conn.execute<[string]>("SELECT TO_CHAR(TIMESTAMP '2026-12-31 23:59:59', 'YYYY-MM-DD HH24:MI:SS') AS ts FROM dual")
    assert.equal(ts.rows[0][0], '2026-12-31 23:59:59')
    t.diagnostic('NUMBER: default → rounded number; fetchInfo (per column) and oracledb.fetchAsString=[NUMBER] → exact strings')
  } finally {
    await conn.close()
  }
})

test('oracle: connection.break() on the busy connection stops a long SELECT promptly (ORA-01013)', { timeout: 30_000 }, async (t) => {
  if (await skipUnless(t, 'Oracle', target.port, target.host)) return
  const victim = await oracledb.getConnection({ ...credentials, connectionString })
  try {
    // ~22 s on this container. Not DBMS_SESSION.SLEEP: a PL/SQL sleep only notices the break when it returns.
    const startedAt = Date.now()
    const running = outcome(victim.execute('SELECT COUNT(*) FROM all_objects a, all_objects b, all_objects c WHERE rownum <= 1000000000'))
    await new Promise((resolve) => setTimeout(resolve, 300))
    await victim.break()
    const result = await running
    assert.equal(result.ok, false, 'the query must not complete')
    assert.match(String((result.error as Error).message), /ORA-01013/)
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed < 4000, `break took ${elapsed}ms`)
    // A second connection's break() does NOT touch this statement — only the busy connection's own break() does.
    // (Numbers are strings now because the previous test switched on fetchAsString.)
    const again = await victim.execute<[string]>('SELECT 41 + 1 AS n FROM dual')
    assert.equal(again.rows[0][0], '42')
    t.diagnostic(`break() after ${elapsed}ms; connection still usable`)
  } finally {
    await victim.close().catch(() => undefined)
  }
})
