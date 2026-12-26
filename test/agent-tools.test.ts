import test from 'node:test'
import assert from 'node:assert/strict'
import type { PreToolDecision } from '@deepseek-ai/dsh-tools'
import { isJsonValue } from '@deepseek-ai/dsh-util-values'
import { AgentToolSet, clipCellForTool, type ToolExecLike } from '../packages/data-center/src/host/agent-tools.ts'
import type { TestKernel } from './helpers/kernel.ts'
import { activeCredentialKey } from './helpers/credential-util.ts'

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

test('db_read results are bounded for the model: maxRows is clamped and frozen, long cells are clipped', async () => {
  const { createTestKernel } = await import('./helpers/kernel.ts')
  const env = await createTestKernel({ behavior: { rows: 2_000 } })
  try {
    const saved = await env.kernel.connectionService.save({ name: '主库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    await env.kernel.bindings.bind({ sessionId: 'agent-1', connectionId: saved.id })
    const tools = new AgentToolSet({ kernel: () => Promise.resolve(env.kernel) })
    const exec = (name: string, args: Record<string, unknown>, callId: string): ToolExecLike =>
      ({ name, callId, agent: { id: 'agent-1' }, arguments: args, signal: new AbortController().signal })
    const definition = tools.definitions.find((candidate) => candidate.name === 'db_read')!
    const parameters = definition.parameters as { required?: string[]; properties: Record<string, { maximum?: number }> }
    assert.deepEqual(parameters.required, ['sql'])
    assert.equal(parameters.properties.maxRows?.maximum, 500)
    for (const name of ['db_inspect', 'db_explain', 'db_execute']) {
      assert.equal((tools.definitions.find((candidate) => candidate.name === name)!.parameters as { properties: Record<string, unknown> }).properties.maxRows, undefined, `${name} does not advertise maxRows`)
    }

    const capped = exec('db_read', { sql: 'SELECT MANY', maxRows: 5_000 }, 'capped')
    assert.equal((await tools.preExecute(capped, pass)).kind, 'allow')
    const result = await definition.execute(capped.arguments, capped as never) as { results: { rows: unknown[][]; hasMore: boolean; truncated: string[]; cellsClipped?: boolean }[] }
    assert.equal(result.results[0]!.rows.length, 500, 'above the cap the run returns the hard maximum')
    assert.equal(result.results[0]!.hasMore, true)

    const small = exec('db_read', { sql: 'SELECT MANY', maxRows: 5 }, 'small')
    await tools.preExecute(small, pass)
    const smallResult = await definition.execute(small.arguments, small as never) as { results: { rows: unknown[][] }[] }
    assert.equal(smallResult.results[0]!.rows.length, 5)

    const long = exec('db_read', { sql: 'SELECT LONGCELL' }, 'long')
    await tools.preExecute(long, pass)
    const longResult = await definition.execute(long.arguments, long as never) as { results: { rows: { kind: string; value?: string }[][]; cellsClipped?: boolean }[] }
    const cell = longResult.results[0]!.rows[0]![0]!
    assert.equal(cell.kind, 'text')
    assert.equal(cell.value!.length, 2049)
    assert.ok(cell.value!.endsWith('…'))
    assert.equal(longResult.results[0]!.cellsClipped, true)
    assert.equal(env.driver.runtime.opened.length > 0, true)
  } finally { await env.close() }
})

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

test('db_read results carry the statement facts the card shows: command tag, OUT parameters and server messages', async () => {
  const { env, tools, exec, definition } = await setup()
  try {
    const call = exec('db_read', { sql: 'SELECT MULTISETS' }, 'facts')
    assert.equal((await tools.preExecute(call, pass)).kind, 'allow')
    const result = await definition('db_read').execute(call.arguments, call as never) as {
      statements: { readonly commandTag?: string; readonly outParams?: Readonly<Record<string, unknown>>; readonly diagnostics?: readonly { readonly level: string; readonly message: string }[] }[]
    }
    assert.equal(result.statements[0]?.commandTag, 'CALL')
    assert.deepEqual(result.statements[0]?.outParams, { p1: { kind: 'int64', value: '7' } }, 'the model reads OUT parameters as typed cells')
    assert.deepEqual(result.statements[0]?.diagnostics, [{ level: 'notice', message: 'first result set' }])
    // The persisted card projection renders the same facts as display text.
    const meta = definition('db_read').output.presentationMeta!({}, result as never) as { statements: { outParams?: Record<string, string>; diagnostics?: { level: string; message: string }[] }[] }
    assert.deepEqual(meta.statements[0]?.outParams, { p1: '7' })
    assert.deepEqual(meta.statements[0]?.diagnostics, [{ level: 'notice', message: 'first result set' }])
  } finally { await env.close() }
})

test('db_read / db_execute values pass the DSH lossless-JSON snapshot: a rows set omits affectedRows instead of carrying undefined', async () => {
  const { env, tools, exec, definition } = await setup()
  try {
    // The DSH tool pipeline snapshots every tool value with the same rule as `isJsonValue`; one explicit
    // `undefined` key (a SELECT set has no affectedRows) rejected the whole result as "value is not lossless JSON".
    for (const [name, sql] of [['db_read', 'SELECT 1'], ['db_execute', 'DELETE FROM t WHERE id = 1']] as const) {
      const call = exec(name, { sql }, `lossless-${name}`)
      assert.notEqual((await tools.preExecute(call, pass)).kind, 'deny', name)
      const value = await definition(name).execute(call.arguments, call as never) as { results: Record<string, unknown>[] }
      assert.equal(isJsonValue(value), true, `${name}: the tool value must be lossless JSON`)
      for (const [index, set] of value.results.entries()) {
        assert.equal(Object.hasOwn(set, 'affectedRows') && set.affectedRows === undefined, false, `${name} results[${index}]: affectedRows must be omitted, not undefined`)
      }
    }
    // A write still reports its affected rows: the key is only dropped when there is nothing to report.
    const write = exec('db_execute', { sql: 'DELETE FROM t WHERE id = 1' }, 'lossless-write')
    await tools.preExecute(write, pass)
    const written = await definition('db_execute').execute(write.arguments, write as never) as { statements: { affectedRows?: number }[] }
    assert.equal(typeof written.statements[0]?.affectedRows, 'number')
  } finally { await env.close() }
})

test('clipCellForTool rewrites a negative zero to 0, so a DOUBLE / float8 -0 never fails the lossless-JSON snapshot', () => {
  const out = clipCellForTool({ kind: 'number', value: -0 })
  assert.ok(out.cell.kind === 'number')
  assert.equal(Object.is(out.cell.value, -0), false, 'the model must not receive -0')
  assert.equal(out.cell.value, 0)
  assert.equal(out.clipped, false, 'a normalized zero is not a clipped cell')
  assert.equal(isJsonValue(out.cell), true)
  const finite = clipCellForTool({ kind: 'number', value: 1.5 })
  assert.deepEqual(finite.cell, { kind: 'number', value: 1.5 })
  assert.deepEqual(clipCellForTool({ kind: 'float-special', value: 'NaN' }).cell, { kind: 'float-special', value: 'NaN' }, 'IEEE specials keep their float-special cell')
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

test('the approval card leads with the connection environment label', async () => {
  const { createTestKernel } = await import('./helpers/kernel.ts')
  const env = await createTestKernel()
  try {
    const saved = await env.kernel.connectionService.save({ name: '生产库', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, environment: 'prod' })
    await env.kernel.bindings.bind({ sessionId: 'agent-1', connectionId: saved.id })
    const tools = new AgentToolSet({ kernel: () => Promise.resolve(env.kernel) })
    const call: ToolExecLike = { name: 'db_execute', callId: 'env-1', agent: { id: 'agent-1' }, arguments: { sql: 'DELETE FROM t WHERE id = 1' }, signal: new AbortController().signal }
    const decision = await tools.preExecute(call, pass) as unknown as { kind: string; displayReason?: { en: string; zh: string } }
    assert.equal(decision.kind, 'ask')
    assert.equal(decision.displayReason?.en.startsWith('prod · '), true, decision.displayReason?.en)
    assert.equal(decision.displayReason?.zh.startsWith('prod · '), true, decision.displayReason?.zh)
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
    await env.kernel.policy.update({ confirmNoWhere: false }, (await env.kernel.policy.get()).revision)
    await assert.rejects(() => definition('db_execute').execute(policyCall.arguments, policyCall as never), (error: { code?: string }) => error.code === 'database/approval-stale')

    // 3. Credential drift: a new secret fingerprint changes the generation inside the digest.
    const credCall = exec('db_execute', { sql: 'DELETE FROM t WHERE id = 1' }, 'cred')
    assert.equal((await tools.preExecute(credCall, pass)).kind, 'ask')
    await env.kernel.connectionService.save({ id: saved.id, expectedRevision: saved.revision, name: '主库', driverId: 'fake', productId: 'fake', options: {}, secrets: { password: 'rotated' }, readOnly: false })
    await assert.rejects(() => definition('db_execute').execute(credCall.arguments, credCall as never), (error: { code?: string }) => error.code === 'database/approval-stale')

    // 4. Binding drift: unbinding the session removes the target.
    const bindCall = exec('db_execute', { sql: 'DELETE FROM t WHERE id = 1' }, 'bind')
    assert.equal((await tools.preExecute(bindCall, pass)).kind, 'ask')
    await env.kernel.bindings.remove('agent-1', saved.id)
    await assert.rejects(() => definition('db_execute').execute(bindCall.arguments, bindCall as never), (error: { code?: string }) => error.code === 'database/approval-stale')
  } finally { await env.close() }
})

test('Host execution guard closes the window after manifest consumption but before runtime admission', async () => {
  const { env, tools, exec, definition, saved } = await setup()
  const originalStart = env.kernel.query.startRun.bind(env.kernel.query)
  try {
    let mutate: (() => Promise<void>) | undefined
    env.kernel.query.startRun = async (request, actor, options) => {
      const action = mutate
      mutate = undefined
      if (action !== undefined) await action()
      return originalStart(request, actor, options)
    }

    const bindingCall = exec('db_read', { sql: 'SELECT 1' }, 'late-binding')
    assert.equal((await tools.preExecute(bindingCall, pass)).kind, 'allow')
    mutate = async () => { await env.kernel.bindings.remove('agent-1', saved.id) }
    await assert.rejects(
      () => definition('db_read').execute(bindingCall.arguments, bindingCall as never),
      (error: { code?: string }) => error.code === 'database/approval-stale',
    )
    assert.equal(env.driver.runtime.opened.every((session) => session.executed.length === 0), true, 'the rejected call never executed a statement')

    await env.kernel.bindings.bind({ sessionId: 'agent-1', connectionId: saved.id })
    const configuredRevision = env.kernel.records.get(saved.id)!.revision
    await env.kernel.connectionService.save({
      id: saved.id, expectedRevision: configuredRevision, name: saved.name, driverId: saved.driverId,
      productId: saved.productId, options: saved.options, readOnly: false, secrets: { password: 'before-consume' },
    })
    const credentialCall = exec('db_read', { sql: 'SELECT 1' }, 'late-credential')
    assert.equal((await tools.preExecute(credentialCall, pass)).kind, 'allow')
    mutate = async () => {
      const key = activeCredentialKey(env, saved.id, 'password')
      await env.credentials.modifyRecord(key, async () => ({ kind: 'api-key', key: 'changed-after-consume' }))
    }
    await assert.rejects(
      () => definition('db_read').execute(credentialCall.arguments, credentialCall as never),
      (error: { code?: string }) => error.code === 'database/approval-stale',
    )

    const policyCall = exec('db_read', { sql: 'SELECT 1' }, 'late-policy')
    assert.equal((await tools.preExecute(policyCall, pass)).kind, 'allow')
    mutate = async () => {
      await env.kernel.policy.update({ confirmBeforeRun: false }, (await env.kernel.policy.get()).revision)
    }
    await assert.rejects(
      () => definition('db_read').execute(policyCall.arguments, policyCall as never),
      (error: { code?: string }) => error.code === 'database/approval-stale',
    )

    const explainCall = exec('db_explain', { sql: 'SELECT 1' }, 'late-explain-binding')
    assert.equal((await tools.preExecute(explainCall, pass)).kind, 'allow')
    const originalExplain = env.kernel.explain.explain.bind(env.kernel.explain)
    env.kernel.explain.explain = async (request, options) => {
      await env.kernel.bindings.remove('agent-1', saved.id)
      return originalExplain(request, options)
    }
    await assert.rejects(
      () => definition('db_explain').execute(explainCall.arguments, explainCall as never),
      (error: { code?: string }) => error.code === 'database/approval-stale',
    )
  } finally {
    env.kernel.query.startRun = originalStart
    await env.close()
  }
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

test('db_inspect ignores a model-supplied namespace and keeps metadata inside the Host binding', async () => {
  const { env, tools, exec, definition } = await setup()
  try {
    const call = exec('db_inspect', { namespace: ['escaped_ns'] }, 'inspect-bound')
    assert.equal((await tools.preExecute(call, pass)).kind, 'allow')
    const result = await definition('db_inspect').execute(call.arguments, call as never) as {
      binding: { namespace: string[] }
      objects: { schema?: string }[]
    }
    assert.deepEqual(result.binding.namespace, ['bound_ns'])
    assert.deepEqual(result.objects.map((object) => object.schema), ['bound_ns'], 'the model argument never reaches catalog.objects')
  } finally { await env.close() }
})
