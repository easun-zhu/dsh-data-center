import test from 'node:test'
import assert from 'node:assert/strict'
import type { PreToolDecision } from '@deepseek-ai/dsh-tools'
import { AgentToolSet, type ToolExecLike } from '../packages/data-center/src/host/agent-tools.ts'
import type { TestKernel } from './helpers/kernel.ts'

const pass = async (): Promise<PreToolDecision> => ({ kind: 'allow' })

async function setup() {
  const { createTestKernel } = await import('./helpers/kernel.ts')
  const env: TestKernel = await createTestKernel()
  const saved = await env.kernel.connectionService.save({ name: '主库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
  await env.kernel.bindings.bind({ sessionId: 'agent-1', connectionId: saved.id, namespace: ['bound_ns'] })
  const tools = new AgentToolSet({ kernel: () => Promise.resolve(env.kernel) })
  const exec = (name: string, args: Record<string, unknown>, callId = 'call-1'): ToolExecLike =>
    ({ name, callId, agent: { id: 'agent-1' }, arguments: args, signal: new AbortController().signal })
  const definition = (name: string) => tools.definitions.find((candidate) => candidate.name === name)!
  return { env, saved, tools, exec, definition }
}

test('db_read refuses every executing EXPLAIN spelling before any session executes a statement', async () => {
  const { env, tools, exec } = await setup()
  try {
    for (const sql of ['EXPLAIN ANALYSE DELETE FROM t', 'EXPLAIN (ANALYSE, BUFFERS) SELECT 1', 'EXPLAIN ANALYZE SELECT 1']) {
      const decision = await tools.preExecute(exec('db_read', { sql }), pass)
      assert.equal(decision.kind, 'deny', sql)
      assert.equal((decision as { info?: { code?: string } }).info?.code, 'database/policy-denied', sql)
    }
    assert.equal(env.driver.runtime.opened.every((session) => session.executed.length === 0), true, 'a denied read never executes a statement')
    assert.equal((await tools.preExecute(exec('db_read', { sql: 'SELECT 1' }), pass)).kind, 'allow')
    // The explain category has no policy switch at all: db_execute cannot run it either.
    assert.equal((await tools.preExecute(exec('db_execute', { sql: 'EXPLAIN ANALYZE SELECT 1' }), pass)).kind, 'deny')
  } finally { await env.close() }
})

test('a write asks once, the body consumes the manifest once, and a replay is approval-required', async () => {
  const { env, tools, exec, definition } = await setup()
  try {
    const call = exec('db_execute', { sql: 'DELETE FROM t WHERE id = 1' })
    assert.equal((await tools.preExecute(call, pass)).kind, 'ask')
    const result = await definition('db_execute').execute(call.arguments, call as never) as { state: string; statements: { status: string }[] }
    assert.equal(result.state, 'completed')
    assert.equal(result.statements[0]?.status, 'completed')
    await assert.rejects(() => definition('db_execute').execute(call.arguments, call as never), (error: { code?: string }) => error.code === 'database/approval-required')
    // A body call without a prepared manifest is refused outright.
    await assert.rejects(() => definition('db_execute').execute({ sql: 'DELETE FROM t WHERE id = 1' }, exec('db_execute', {}, 'never-prepared') as never), (error: { code?: string }) => error.code === 'database/approval-required')
  } finally { await env.close() }
})

test('approval-stale: SQL, policy, credential and binding drift after preparation all refuse to execute', async () => {
  const { env, tools, exec, definition, saved } = await setup()
  try {
    // 1. SQL drift: the body executes only the frozen text, whatever arguments it is handed.
    const sqlCall = exec('db_execute', { sql: 'DELETE FROM t WHERE id = 1' }, 'sql')
    assert.equal((await tools.preExecute(sqlCall, pass)).kind, 'ask')
    const frozen = await definition('db_execute').execute({ sql: 'DELETE FROM t' }, sqlCall as never) as { statements: { sql: string }[] }
    assert.equal(frozen.statements[0]?.sql, 'DELETE FROM t WHERE id = 1', 'the unapproved text never runs')

    // 2. Policy drift: the revision is part of the digest.
    const policyCall = exec('db_execute', { sql: 'DELETE FROM t WHERE id = 1' }, 'policy')
    assert.equal((await tools.preExecute(policyCall, pass)).kind, 'ask')
    await env.kernel.policy.update({ confirmNoWhere: false })
    await assert.rejects(() => definition('db_execute').execute(policyCall.arguments, policyCall as never), (error: { code?: string }) => error.code === 'database/approval-stale')

    // 3. Credential drift: a new secret fingerprint changes the generation inside the digest.
    const credCall = exec('db_execute', { sql: 'DELETE FROM t WHERE id = 1' }, 'cred')
    assert.equal((await tools.preExecute(credCall, pass)).kind, 'ask')
    await env.kernel.connectionService.save({ id: saved.id, name: '主库', driverId: 'fake', productId: 'fake', options: {}, secrets: { password: 'rotated' }, readOnly: false })
    await assert.rejects(() => definition('db_execute').execute(credCall.arguments, credCall as never), (error: { code?: string }) => error.code === 'database/approval-stale')

    // 4. Binding drift: unbinding the session removes the target.
    const bindCall = exec('db_execute', { sql: 'DELETE FROM t WHERE id = 1' }, 'bind')
    assert.equal((await tools.preExecute(bindCall, pass)).kind, 'ask')
    await env.kernel.bindings.remove('agent-1', saved.id)
    await assert.rejects(() => definition('db_execute').execute(bindCall.arguments, bindCall as never), (error: { code?: string }) => error.code === 'database/approval-stale')
  } finally { await env.close() }
})

test('the model cannot narrow the target namespace; only the Host binding decides it', async () => {
  const { env, tools, exec, definition } = await setup()
  try {
    const call = exec('db_read', { sql: 'SELECT 1', target: '主库/other_ns' })
    assert.equal((await tools.preExecute(call, pass)).kind, 'deny', 'a model-supplied path is not a bound connection name')
    const plain = exec('db_read', { sql: 'SELECT 1', target: '主库' }, 'plain')
    assert.equal((await tools.preExecute(plain, pass)).kind, 'allow')
    await definition('db_read').execute(plain.arguments, plain as never)
    const opened = env.driver.runtime.opened.filter((session) => session.request.namespace.length > 0)
    assert.deepEqual(opened.at(-1)?.request.namespace, ['bound_ns'], 'the run opened on the bound namespace')
  } finally { await env.close() }
})
