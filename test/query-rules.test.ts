import test from 'node:test'
import assert from 'node:assert/strict'
import { classifySql, policyDecision, splitSql } from '../packages/data-center/src/host/application/query-rules.ts'

// Build the profile without reaching into private manifest storage: read it from the contribution.
const authoring = (await (async () => { const { createFakeDriver } = await import('./helpers/fake-driver.ts'); return createFakeDriver().contribution.manifest.products[0]!.authoring })())

test('splitSql respects strings, comments, identifiers and statement offsets', () => {
  const sql = "SELECT 'a;b' AS x; -- trailing ;\nUPDATE t SET x = 'it''s'; /* ; */ DELETE FROM t WHERE id = 2"
  const slices = splitSql(sql, authoring)
  assert.deepEqual(slices.map((slice) => slice.category), ['read', 'update', 'delete'])
  assert.equal(slices[0]!.sql, "SELECT 'a;b' AS x")
  assert.equal(slices[0]!.start, 0)
  assert.equal(slices[1]!.sql.startsWith('-- trailing'), true, 'leading comment stays attached to the slice')
  assert.equal(classifySql(authoring, 'SELECT * FROM x FOR UPDATE').risk, 'write')
  assert.equal(classifySql(authoring, 'EXPLAIN ANALYZE UPDATE x').risk, 'write')
  assert.equal(classifySql(authoring, 'WITH x AS (SELECT 1) SELECT * FROM x').risk, 'unknown', 'core never assumes a CTE is read-only')
})

test('policy is data-driven and never allows an unknown/ungranted category silently', () => {
  const base = {
    allowInsert: true, allowUpdate: true, allowDelete: true, allowCreate: false, allowAlter: false, allowDrop: false,
    allowGrant: false, allowCall: false, allowMaintain: false, allowOther: false, confirmBeforeRun: false, confirmNoWhere: true,
  }
  assert.equal(policyDecision(splitSql('SELECT 1', authoring), base).allowed, true)
  assert.equal(policyDecision(splitSql('DELETE FROM t', authoring), base).allowed, true)
  assert.equal(policyDecision(splitSql('DELETE FROM t', authoring), base).noWhere, true)
  assert.equal(policyDecision(splitSql('DROP TABLE t', authoring), base).allowed, false)
  assert.equal(policyDecision(splitSql('MYSTERY x', authoring), base).allowed, false)
})

test('read-only connections reject writes and locking reads before opening a session', async () => {
  const { createTestKernel } = await import('./helpers/kernel.ts')
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '只读库', driverId: 'fake', productId: 'fake', options: {}, readOnly: true })
    const before = env.driver.runtime.opened.length
    await assert.rejects(() => env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'UPDATE t SET x=1' }, { kind: 'user', id: 'u' }), (error: { code?: string }) => error.code === 'database/permission-denied')
    await assert.rejects(() => env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'SELECT * FROM t FOR UPDATE' }, { kind: 'user', id: 'u' }), (error: { code?: string }) => error.code === 'database/permission-denied')
    assert.equal(env.driver.runtime.opened.length, before + 1, 'only the capability probe opened a session; no write executed')
    assert.equal(env.driver.runtime.opened.at(-1)?.request.access, 'read-only')
  } finally { await env.close() }
})
