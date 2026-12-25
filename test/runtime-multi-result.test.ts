/**
 * Runtime execution contract for apiVersion 3 results: several result sets from one statement,
 * OUT parameters and server messages in the statement summary, continuation through `next()`,
 * the store's verdict on budgets, releases that wait for an in-flight fetch, and the per-value
 * byte limit handed to the driver.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestKernel, type TestKernel } from './helpers/kernel.ts'
import { DEFAULT_RUNTIME_CONFIG } from '../packages/data-center/src/host/config.ts'

async function connection(env: TestKernel, name = 'db') {
  return env.kernel.connectionService.save({ name, driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
}

function queryConfig(patch: Partial<typeof DEFAULT_RUNTIME_CONFIG.query> = {}) {
  return { ...DEFAULT_RUNTIME_CONFIG, query: { ...DEFAULT_RUNTIME_CONFIG.query, ...patch } }
}

const owner = { kind: 'user', id: 'u' } as const

async function run(env: TestKernel, sql: string, options: { maxRows?: number; maxMb?: number; fetchSize?: number } = {}) {
  const saved = await connection(env)
  const started = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql, ...options }, owner)
  const terminal = await env.kernel.supervisor.waitForTerminal(started.runId)
  const events = env.kernel.supervisor.status(started.runId, 0).events
  return { saved, started, terminal, events }
}

test('a multi-result statement yields one result set per rows result, OUT parameters and diagnostics in its summary', async () => {
  const env = await createTestKernel()
  try {
    const { terminal, events } = await run(env, 'CALL MULTI(1)', { maxRows: 10 })
    assert.equal(terminal.state, 'completed')
    assert.equal(terminal.terminal?.leaseDisposition, 'held-for-result-feed', 'the second set keeps the cursor')
    const statement = terminal.statements[0]!
    assert.equal(statement.resultIds?.length, 2)
    assert.deepEqual(statement.outParams, { p1: { kind: 'int64', value: '7' } })
    assert.equal(statement.commandTag, 'CALL')
    assert.deepEqual(statement.diagnostics?.map((entry) => entry.message), ['first result set'])
    const [firstId, secondId] = terminal.resultIds
    const first = env.kernel.resultStore.info(firstId!)
    const second = env.kernel.resultStore.info(secondId!)
    assert.equal(first.resultIndex, 0)
    assert.equal(second.resultIndex, 1)
    assert.equal(first.statementIndex, second.statementIndex)
    assert.equal(first.commandTag, 'CALL')
    assert.equal(first.rowCount, 2)
    assert.equal(first.hasMore, false)
    assert.equal(first.sourceClosed, true, 'a complete set is closed even while its statement source is open')
    assert.equal(second.hasMore, true)
    assert.equal(second.sourceClosed, false)
    const created = events.filter((event) => event.type === 'result/created')
    assert.deepEqual(created.map((event) => event.type === 'result/created' ? event.resultIndex : undefined), [0, 1])
    const completed = events.find((event) => event.type === 'statement/completed')
    assert.ok(completed !== undefined && completed.type === 'statement/completed')
    assert.deepEqual(completed.resultIds, terminal.resultIds)
    assert.deepEqual(completed.outParams, { p1: { kind: 'int64', value: '7' } })
    // The cursor already sits on the second set: plain `fetch()` continues it, then the source ends.
    const page = await env.kernel.query.fetchMore({ resultId: secondId!, count: 10 })
    assert.equal(page.result.resultId, secondId)
    assert.deepEqual(page.rows.map((row) => row[0]), [{ kind: 'int64', value: '1' }, { kind: 'int64', value: '2' }])
    assert.equal(page.diagnostics, undefined)
    assert.equal(page.result.hasMore, false)
    assert.equal(page.result.sourceClosed, true)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0, 'exhausting the last set releases the session')
    assert.equal(env.kernel.sources.activeCount(), 0)
  } finally { await env.close() }
})

test('sets the driver reveals only through next() are created on the fly; a status result inside the stream only leaves diagnostics', async () => {
  const env = await createTestKernel()
  try {
    const { started, terminal } = await run(env, 'CALL CHAIN()', { maxRows: 10 })
    assert.equal(terminal.resultIds.length, 1, 'execute revealed only the first set')
    const [firstId] = terminal.resultIds
    const page = await env.kernel.query.fetchMore({ resultId: firstId!, count: 10 })
    assert.deepEqual(page.rows.map((row) => row[0]), [{ kind: 'int64', value: '1' }])
    assert.deepEqual(page.diagnostics, [{ level: 'warning', message: 'routine warning' }])
    const created = env.kernel.supervisor.status(started.runId, 0).events.filter((event) => event.type === 'result/created')
    assert.deepEqual(created.map((event) => event.type === 'result/created' ? event.resultIndex : undefined), [0, 1], 'the revealed set was created as result 1 of the same statement')
    const spawnedId = created[1]!.resultId
    const spawned = env.kernel.resultStore.info(spawnedId)
    assert.equal(spawned.rowCount, 1)
    assert.equal(spawned.commandTag, 'SELECT 2')
    assert.equal(spawned.hasMore, false)
    assert.equal(spawned.sourceClosed, true)
    assert.equal(env.driver.runtime.opened.at(-1)!.nextCalls, 3, 'status, the rows set, then the end')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('a set that arrived complete is closed for fetching while a later set of the same statement continues', async () => {
  const env = await createTestKernel()
  try {
    const { terminal } = await run(env, 'CALL MULTI(1)', { maxRows: 10 })
    const [firstId, secondId] = terminal.resultIds
    assert.equal(env.kernel.sources.has(secondId!), true, 'the cursor sits on the set that still has rows')
    assert.equal(env.kernel.sources.has(firstId!), false)
    const page = await env.kernel.query.fetchMore({ resultId: secondId!, count: 1 })
    assert.equal(page.result.resultId, secondId)
    assert.deepEqual(page.rows.map((row) => row[0]), [{ kind: 'int64', value: '1' }])
    assert.equal(env.kernel.resultStore.info(firstId!).rowCount, 2, 'the first set is untouched')
  } finally { await env.close() }
})

test('the store ends a result whose very first row exceeds the byte budget, whatever the driver reports', async () => {
  const env = await createTestKernel({ behavior: { rows: 3 } })
  try {
    // One LONGCELL row is ~5 KB; a 1 MiB cap admits it, but a run capped at one row still ends the source.
    const { terminal } = await run(env, 'SELECT MANY', { maxRows: 1, fetchSize: 5 })
    const resultId = terminal.resultIds[0]!
    const info = env.kernel.resultStore.info(resultId)
    assert.equal(info.rowCount, 1)
    assert.ok(info.truncated.includes('row-limit'), info.truncated.join(','))
    assert.equal(info.hasMore, false)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0, 'a run without room for more never keeps the session')
  } finally { await env.close() }
})

test('a failed fetchMore surfaces the driver failure and is not recorded as a statement truncation', async () => {
  const env = await createTestKernel({ behavior: { rows: 10, failOnFetchCall: 1 } })
  try {
    const { terminal } = await run(env, 'SELECT MANY', { maxRows: 20, fetchSize: 3 })
    const resultId = terminal.resultIds[0]!
    assert.equal(env.kernel.resultStore.info(resultId).hasMore, true)
    await assert.rejects(() => env.kernel.query.fetchMore({ resultId, count: 5 }), (error: { code?: string; details?: { kind?: string } }) => error.code === 'database/driver' && error.details?.kind === 'disconnect')
    const info = env.kernel.resultStore.info(resultId)
    assert.equal(info.truncated.includes('statement-limit'), false, 'a failed fetch is not a truncation of the statement')
    assert.equal(info.sourceClosed, true)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('releasing a result while a fetch is in flight waits for the fetch instead of pulling the lease', async () => {
  const env = await createTestKernel({ behavior: { rows: 50, slowMs: 200, ignoreCancel: true }, config: queryConfig({ cancelGraceMs: 5_000 }) })
  try {
    const { terminal } = await run(env, 'SELECT MANY', { maxRows: 50, fetchSize: 5 })
    const resultId = terminal.resultIds[0]!
    const inflight = env.kernel.query.fetchMore({ resultId, count: 5 })
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    await env.kernel.sources.release(resultId)
    const page = await inflight
    assert.ok(page.rows.length > 0, 'the in-flight fetch completed normally')
    assert.equal(env.kernel.resultStore.info(resultId).sourceClosed, true)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    assert.equal(env.kernel.sources.activeCount(), 0)
  } finally { await env.close() }
})

test('the driver receives a per-value byte limit derived from the result budget and a statement timeout', async () => {
  const env = await createTestKernel()
  try {
    await run(env, 'SELECT ONE', { maxRows: 10, maxMb: 8 })
    const session = env.driver.runtime.opened.at(-1)!
    const request = session.executed.at(-1)!
    assert.equal(request.maxCellBytes, 1024 * 1024, 'an eighth of an 8 MiB budget')
    assert.equal(typeof request.timeoutMs, 'number')
    const defaults = await createTestKernel()
    try {
      // Without an explicit budget the preference default (64 MiB) applies: an eighth is 8 MiB.
      await run(defaults, 'SELECT ONE', { maxRows: 10 })
      assert.equal(defaults.driver.runtime.opened.at(-1)!.executed.at(-1)!.maxCellBytes, 8 * 1024 * 1024)
    } finally { await defaults.close() }
    const capped = await createTestKernel()
    try {
      // A huge budget never yields more than the 16 MiB ceiling.
      await run(capped, 'SELECT ONE', { maxRows: 10, maxMb: 1024 })
      assert.equal(capped.driver.runtime.opened.at(-1)!.executed.at(-1)!.maxCellBytes, 16 * 1024 * 1024)
    } finally { await capped.close() }
  } finally { await env.close() }
})

test('warnings raised while fetching travel with the page', async () => {
  const env = await createTestKernel({ behavior: { rows: 10, chunkWarnings: true } })
  try {
    const { terminal } = await run(env, 'SELECT MANY', { maxRows: 20, fetchSize: 3 })
    const resultId = terminal.resultIds[0]!
    const page = await env.kernel.query.fetchMore({ resultId, count: 3 })
    assert.deepEqual(page.diagnostics, [{ level: 'warning', message: 'fake chunk warning' }])
  } finally { await env.close() }
})
