/**
 * S5 — node:sqlite inside a child process: version floor, exact integers, timeout/cancel, recovery.
 *
 * Finding: worker_threads are NOT enough. node:sqlite runs a statement inside a C++ loop, so
 * Worker.terminate() only completes after the statement ends (measured: 3.2 s for a query that
 * takes 3.5 s). The runner is therefore a killable child process.
 */
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { DomainError } from '../../preflight/src/host/domain/errors.ts'
import { isSupportedVersion, requireProduct } from '../../preflight/src/host/domain/product-profile.ts'
import { SqliteProcessClient } from './sqlite/sqlite-process-client.ts'

function tempDatabase(): string {
  return join(tmpdir(), `dc-s5-sqlite-${process.pid}-${Date.now()}.sqlite`)
}

test('sqlite: bundled SQLite meets the 3.45 floor; a file DB answers through the runner with exact BIGINTs and bound params', { timeout: 20_000 }, async (t) => {
  const path = tempDatabase()
  const direct = new DatabaseSync(path)
  const version = String(direct.prepare('SELECT sqlite_version() AS v').get().v)
  direct.close()
  assert.equal(isSupportedVersion(requireProduct('sqlite', 'native'), version), true)

  const client = new SqliteProcessClient(path)
  try {
    await client.query('CREATE TABLE t (id INTEGER PRIMARY KEY, big BIGINT, name TEXT)')
    await client.query('INSERT INTO t (big, name) VALUES (?, ?)', { params: [9007199254740993n, 'row'] })
    const rows = await client.query('SELECT id, big, name FROM t')
    assert.equal(rows.length, 1)
    assert.equal(typeof rows[0].big, 'bigint')
    assert.equal(rows[0].big, 9007199254740993n)
    assert.equal(rows[0].name, 'row')

    // An expression without a declared type comes back as a plain number: BigInt-ness follows the column type,
    // so the grid must read column metadata instead of sniffing typeof.
    const bound = await client.query('SELECT ? AS n', { params: [41] })
    assert.equal(Number(bound[0].n), 41)

    await assert.rejects(
      client.query('SELECT * FROM no_such_table'),
      (error: unknown) => error instanceof DomainError && error.code === 'database/sql-error' && error.details.errcode === 1,
    )
    t.diagnostic(`sqlite_version=${version} runtime node=${process.versions.node}; runner startup ${client.startupMs}ms`)
  } finally {
    await client.close()
    rmSync(path, { force: true })
  }
})

test('sqlite: a long-running statement is cancelled by killing the runner inside the timeout, then the client recovers', { timeout: 20_000 }, async (t) => {
  const path = tempDatabase()
  const client = new SqliteProcessClient(path)
  try {
    await client.query('CREATE TABLE keep (id INTEGER PRIMARY KEY, v TEXT)')
    await client.query("INSERT INTO keep (v) VALUES ('survives')")
    const generationBefore = client.generation

    const startedAt = Date.now()
    await assert.rejects(
      client.query('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 200000000) SELECT count(*) AS n FROM c', { timeoutMs: 200 }),
      (error: unknown) => error instanceof DomainError && error.code === 'database/cancelled',
    )
    const elapsed = Date.now() - startedAt
    assert.ok(elapsed < 1500, `cancel took ${elapsed}ms`)

    // A fresh runner reopens the same file; committed data is still there.
    const rows = await client.query('SELECT v FROM keep')
    assert.equal(rows[0].v, 'survives')
    assert.equal(client.generation, generationBefore + 1, 'the next query must have forked a replacement runner')
    t.diagnostic(`cancel after ${elapsed}ms (the query itself needs ~35 s); runner generation ${generationBefore} → ${client.generation}, restart ${client.startupMs}ms`)
  } finally {
    await client.close()
    rmSync(path, { force: true })
  }
})

test('sqlite: a statement without a timeout runs to completion and does not block the main thread', { timeout: 20_000 }, async () => {
  const client = new SqliteProcessClient(':memory:')
  try {
    let ticks = 0
    const counter = setInterval(() => { ticks += 1 }, 5)
    const rows = await client.query('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 200000) SELECT count(*) AS n FROM c')
    clearInterval(counter)
    assert.equal(rows[0].n, 200000n)
    assert.ok(ticks > 0, 'main thread event loop kept running while the runner computed')
  } finally {
    await client.close()
  }
})
