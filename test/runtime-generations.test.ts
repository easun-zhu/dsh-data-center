import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestKernel } from './helpers/kernel.ts'

const outcome = <T,>(p: Promise<T>) => p.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, code: (e as { code?: string }).code, message: (e as Error).message }))

/** A connection without a default database: its browse pin targets namespace [], a SQL tab may target one database. */
async function withLocalConnection(env: Awaited<ReturnType<typeof createTestKernel>>) {
  return env.kernel.connectionService.save({ name: 'local', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, secrets: {} })
}

test('generations of one connection that differ only by namespace coexist; the browse pin is never fenced by a tab snapshot', async () => {
  const env = await createTestKernel()
  try {
    const saved = await withLocalConnection(env)
    const def = { connectionId: saved.id, expectedRevision: saved.revision }
    const tab = { ...def, namespace: ['dc_s5'] }
    const states = () => env.kernel.sessionRuntime.metrics().generations.map((g) => `${g.id}:${g.state}`).sort()
    // Page load: the restored tab's snapshot probes the dc_s5 target.
    const tabSnapshot = await env.kernel.query.getTargetSnapshot(tab)
    // Click: the sidebar connects the default target (browse pin, namespace []).
    const pin = await env.kernel.connectionSessions.connect(saved.id, saved.revision)
    assert.notEqual(pin.generationId, tabSnapshot.generationId)
    assert.deepEqual(states(), [pin.generationId, tabSnapshot.generationId].map((id) => `${id}:active`).sort())
    // The toolbar re-reads the tab snapshot after the session generation changed, then the sidebar
    // reads the default target again, then a run executes in dc_s5.
    const tabAgain = await env.kernel.query.getTargetSnapshot(tab)
    assert.equal(tabAgain.generationId, tabSnapshot.generationId, 'the tab generation is not drained and re-identified')
    assert.equal((await env.kernel.query.getTargetSnapshot(def)).generationId, pin.generationId)
    const run = await outcome(env.kernel.query.startRun({ target: tab, sql: 'SELECT 1' }, { kind: 'user', id: 'owner' }))
    assert.equal(run.ok, true, run.ok ? '' : run.message)
    try { env.kernel.queryRuntime.cancel(run.v.runId, { kind: 'user', id: 'owner' }) } catch { /* the fake run may already be terminal */ }
    assert.deepEqual(states(), [pin.generationId, tabSnapshot.generationId].map((id) => `${id}:active`).sort(), 'both namespaces stay live')
    const sessions = await env.kernel.connectionSessions.list()
    assert.deepEqual(sessions.map((s) => s.generationId), [pin.generationId], 'the browse pin is still a connected session')
  } finally { await env.close() }
})

test('a changed connection definition still fences the connection older generations', async () => {
  const env = await createTestKernel()
  try {
    const saved = await withLocalConnection(env)
    const def = { connectionId: saved.id, expectedRevision: saved.revision }
    const tab = { ...def, namespace: ['dc_s5'] }
    const before = await env.kernel.query.getTargetSnapshot(def)
    const tabBefore = await env.kernel.query.getTargetSnapshot(tab)
    const edited = await env.kernel.connectionService.save({ id: saved.id, expectedRevision: saved.revision, name: saved.name, driverId: saved.driverId, productId: saved.productId, options: { host: 'other' }, readOnly: false, secrets: {} })
    assert.ok(edited.revision > saved.revision)
    const next = await env.kernel.query.getTargetSnapshot({ connectionId: saved.id, expectedRevision: edited.revision })
    assert.equal((await outcome(env.kernel.query.getTargetSnapshot(def))).ok, false, 'the stale revision is refused')
    await new Promise((resolve) => setTimeout(resolve, 20))
    const live = env.kernel.sessionRuntime.metrics().generations.map((g) => g.id)
    assert.ok(!live.includes(before.generationId) && !live.includes(tabBefore.generationId), 'old generations are gone')
    assert.ok(live.includes(next.generationId))
  } finally { await env.close() }
})
