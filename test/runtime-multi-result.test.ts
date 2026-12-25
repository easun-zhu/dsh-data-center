/**
 * Runtime execution contract for apiVersion 3 results: several result sets from one statement,
 * OUT parameters and server messages in the statement summary, continuation through `next()`,
 * the store's verdict on budgets, releases that wait for an in-flight fetch, and the per-value
 * byte limit handed to the driver.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createTestKernel, type TestKernel } from './helpers/kernel.ts'
import type { FakeSession } from './helpers/fake-driver.ts'
import type { ResultPage } from '../packages/data-center/src/shared/types.ts'
import { DEFAULT_RUNTIME_CONFIG } from '../packages/data-center/src/host/config.ts'

async function connection(env: TestKernel, name = 'db') {
  return env.kernel.connectionService.save({ name, driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
}

function queryConfig(patch: Partial<typeof DEFAULT_RUNTIME_CONFIG.query> = {}) {
  return { ...DEFAULT_RUNTIME_CONFIG, query: { ...DEFAULT_RUNTIME_CONFIG.query, ...patch } }
}

const owner = { kind: 'user', id: 'u' } as const

/** Fail fast when a promise that should settle hangs (a regression to the old close/fetch cycle). */
async function within<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms: ${label}`)), ms) }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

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

test('sets the driver reveals only through next() are created on the fly, including status results with their own diagnostics', async () => {
  const env = await createTestKernel()
  try {
    const { started, terminal } = await run(env, 'CALL CHAIN()', { maxRows: 10 })
    assert.equal(terminal.resultIds.length, 1, 'execute revealed only the first set')
    const [firstId] = terminal.resultIds
    const page = await env.kernel.query.fetchMore({ resultId: firstId!, count: 10 })
    assert.deepEqual(page.rows.map((row) => row[0]), [{ kind: 'int64', value: '1' }])
    assert.equal(page.diagnostics, undefined, 'a warning from a later result is not copied onto the requested page')
    const created = env.kernel.supervisor.status(started.runId, 0).events.filter((event) => event.type === 'result/created')
    assert.deepEqual(created.map((event) => event.type === 'result/created' ? event.resultIndex : undefined), [0, 1, 2], 'the status and rows sets become children of the same statement')
    const statusId = created[1]!.resultId
    const spawnedId = created[2]!.resultId
    const spawned = env.kernel.resultStore.info(spawnedId)
    assert.equal(spawned.rowCount, 1)
    assert.equal(spawned.commandTag, 'SELECT 2')
    assert.equal(spawned.hasMore, false)
    assert.equal(spawned.sourceClosed, true)
    // The spawned set is invisible to a watcher that stopped at the terminal event, so the same
    // fetchMore response carries it as a related page (current info + the rows it was born with).
    const related = (page as ResultPage & { readonly related?: readonly ResultPage[] }).related
    assert.equal(related?.length, 2)
    assert.equal(related![0]!.result.resultId, statusId)
    assert.equal(related![0]!.result.commandTag, 'INSERT 0 1')
    assert.equal(related![0]!.result.affectedRows, 1)
    assert.equal(related![0]!.result.rowCount, 0)
    assert.equal(related![0]!.diagnostics?.[0]?.message, 'routine warning')
    assert.match(related![0]!.diagnostics![0]!.eventId, /^res_.+:d0$/)
    assert.equal(related![1]!.result.resultId, spawnedId)
    assert.deepEqual(related![1]!.rows.map((row) => row[0]), [{ kind: 'int64', value: '10' }])
    assert.equal(related![1]!.offset, 0)
    assert.equal(related![1]!.result.rowCount, 1)
    assert.equal(related![1]!.result.hasMore, false)
    assert.equal(related![1]!.result.sourceClosed, true)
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
    assert.equal(page.diagnostics?.length, 1)
    assert.equal(page.diagnostics![0]!.message, 'fake chunk warning')
    assert.match(page.diagnostics![0]!.eventId, /^res_.+:d0$/)
  } finally { await env.close() }
})

test('releasing while the final page is in flight waits, then closes — no close/fetch cycle', async () => {
  const env = await createTestKernel({ behavior: { rows: 10, slowMs: 120, ignoreCancel: true }, config: queryConfig({ cancelGraceMs: 5_000 }) })
  try {
    const { terminal } = await run(env, 'SELECT MANY', { maxRows: 20, fetchSize: 5 })
    const resultId = terminal.resultIds[0]!
    const inflight = env.kernel.query.fetchMore({ resultId, count: 5 })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const releasing = env.kernel.sources.release(resultId)
    const [page] = await within(Promise.all([inflight, releasing]), 3_000, 'fetch/release of the final page')
    assert.equal(page!.rows.length, 5)
    assert.equal(page!.result.hasMore, false)
    assert.equal(env.kernel.resultStore.info(resultId).sourceClosed, true)
    assert.equal(env.kernel.sources.activeCount(), 0)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('a release whose grace expires aborts the final fetch and still closes the source', async () => {
  const env = await createTestKernel({ behavior: { rows: 10, slowMs: 300, ignoreCancel: true }, config: queryConfig({ cancelGraceMs: 50 }) })
  try {
    const { terminal } = await run(env, 'SELECT MANY', { maxRows: 20, fetchSize: 5 })
    const resultId = terminal.resultIds[0]!
    const inflight = env.kernel.query.fetchMore({ resultId, count: 5 }).then(() => 'fulfilled', (error: { code?: string }) => `rejected:${error.code}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const releasing = env.kernel.sources.release(resultId)
    const [fetched] = await within(Promise.all([inflight, releasing]), 3_000, 'grace-expired release')
    assert.equal(fetched, 'rejected:database/cancelled')
    assert.equal(env.kernel.resultStore.info(resultId).sourceClosed, true)
    assert.equal(env.kernel.sources.activeCount(), 0)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('a failing fetch being released settles instead of deadlocking in the catch/close cycle', async () => {
  const env = await createTestKernel()
  try {
    const originalConnect = env.driver.runtime.connect.bind(env.driver.runtime)
    env.driver.runtime.connect = async (request) => {
      const session = await originalConnect(request) as FakeSession
      session.continuation.fetch = async () => {
        await new Promise((resolve) => setTimeout(resolve, 40))
        throw Object.assign(new Error('fake fetch failed'), { code: '08006' })
      }
      return session
    }
    const { terminal } = await run(env, 'SELECT MANY', { maxRows: 20, fetchSize: 3 })
    const resultId = terminal.resultIds[0]!
    const inflight = env.kernel.query.fetchMore({ resultId, count: 3 }).then(() => 'fulfilled', (error: { code?: string; details?: { kind?: string } }) => `rejected:${error.code}:${error.details?.kind}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
    const releasing = env.kernel.sources.release(resultId)
    const [fetched] = await within(Promise.all([inflight, releasing]), 3_000, 'failing fetch + release')
    assert.equal(fetched, 'rejected:database/driver:disconnect')
    assert.equal(env.kernel.resultStore.info(resultId).sourceClosed, true)
    assert.equal(env.kernel.sources.activeCount(), 0)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('shutdown during a final fetch completes instead of hanging', async () => {
  const env = await createTestKernel({ behavior: { rows: 10, slowMs: 120, ignoreCancel: true }, config: queryConfig({ cancelGraceMs: 5_000 }) })
  try {
    const { terminal } = await run(env, 'SELECT MANY', { maxRows: 20, fetchSize: 5 })
    const resultId = terminal.resultIds[0]!
    const inflight = env.kernel.query.fetchMore({ resultId, count: 5 }).then(() => 'fulfilled', (error: { code?: string }) => `rejected:${error.code}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await within(env.kernel.sources.shutdown(), 3_000, 'sources.shutdown during fetch')
    await within(inflight, 3_000, 'the in-flight fetch after shutdown')
    assert.equal(env.kernel.sources.activeCount(), 0)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('a hanging next() is bounded by the run deadline, not the longer statement timeout', async () => {
  const env = await createTestKernel({ config: queryConfig({ statementTimeoutMs: 5_000, runTimeoutMs: 800, cancelGraceMs: 30 }) })
  try {
    const originalConnect = env.driver.runtime.connect.bind(env.driver.runtime)
    env.driver.runtime.connect = async (request) => {
      const session = await originalConnect(request) as FakeSession
      session.continuation.next = () => new Promise(() => undefined)
      return session
    }
    const { terminal } = await run(env, 'CALL CHAIN()', { maxRows: 20, fetchSize: 1 })
    const firstId = terminal.resultIds[0]!
    const started = Date.now()
    const failure = await within(
      env.kernel.query.fetchMore({ resultId: firstId, count: 1 }).then(() => undefined, (error: { code?: string }) => error),
      2_500, 'a hanging next()',
    )
    assert.equal(failure?.code, 'database/timeout')
    assert.ok(Date.now() - started < 2_000, 'next() must not wait for the statement timeout')
    assert.equal(env.kernel.sources.activeCount(), 0)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('releasing while next() is pending cancels the wait and closes both sides', async () => {
  const env = await createTestKernel({ config: queryConfig({ statementTimeoutMs: 400, runTimeoutMs: 5_000, cancelGraceMs: 20 }) })
  try {
    let resolveNextStarted!: () => void
    const nextStarted = new Promise<void>((resolve) => { resolveNextStarted = resolve })
    const originalConnect = env.driver.runtime.connect.bind(env.driver.runtime)
    env.driver.runtime.connect = async (request) => {
      const session = await originalConnect(request) as FakeSession
      session.continuation.next = () => { resolveNextStarted(); return new Promise(() => undefined) }
      return session
    }
    const { terminal } = await run(env, 'CALL CHAIN()', { maxRows: 20, fetchSize: 1 })
    const firstId = terminal.resultIds[0]!
    const inflight = env.kernel.query.fetchMore({ resultId: firstId, count: 1 }).then(() => 'fulfilled', (error: { code?: string }) => `rejected:${error.code}`)
    await within(nextStarted, 2_000, 'next() to start')
    const releasing = env.kernel.sources.release(firstId)
    const [fetched] = await within(Promise.all([inflight, releasing]), 2_000, 'release while next() is pending')
    assert.equal(fetched, 'rejected:database/cancelled')
    assert.equal(env.kernel.sources.activeCount(), 0)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('a queued set reports real continuation state through related; sibling fetches never advance the cursor', async () => {
  const env = await createTestKernel()
  try {
    let nextCalls = 0
    let fetches = 0
    const originalConnect = env.driver.runtime.connect.bind(env.driver.runtime)
    env.driver.runtime.connect = async (request) => {
      const session = await originalConnect(request) as FakeSession
      const oldExecute = session.execute.bind(session)
      const column = (name: string) => ({ name, ordinal: 0, nativeType: 'INTEGER', logicalType: 'integer' as const, nullable: false, editable: false, generated: false, identity: false })
      const cell = (value: string) => [{ kind: 'int64' as const, value }]
      session.execute = async (req) => {
        if (req.sql.trim() !== 'CALL MIXED') return oldExecute(req)
        return { results: [
          { kind: 'rows' as const, columns: [column('a')], rows: [cell('1')], hasMore: true, commandTag: 'CALL', warnings: [] },
          { kind: 'rows' as const, columns: [column('b')], rows: [cell('10')], hasMore: true, commandTag: 'CALL', warnings: [] },
        ] }
      }
      session.continuation.fetch = async () => {
        fetches += 1
        return fetches === 1
          ? { rows: [cell('2')], hasMore: false, warnings: [] }
          : { rows: [cell('12')], hasMore: false, warnings: [] }
      }
      session.continuation.next = async () => {
        nextCalls += 1
        if (nextCalls === 1) {
          return {
            kind: 'rows' as const, columns: [column('b')], rows: [cell('11')], hasMore: true, commandTag: 'CALL',
            warnings: [{ level: 'warning' as const, message: 'second page warning' }],
          }
        }
        return undefined
      }
      return session
    }
    const { terminal } = await run(env, 'CALL MIXED', { maxRows: 20, fetchSize: 1 })
    const [a, b] = terminal.resultIds
    assert.equal(terminal.resultIds.length, 2)
    assert.equal(env.kernel.resultStore.info(a!).hasMore, true)
    assert.equal(env.kernel.resultStore.info(b!).hasMore, false, 'a queued set does not advertise continuation until the cursor reaches it')
    await assert.rejects(() => env.kernel.query.fetchMore({ resultId: b!, count: 1 }), (error: { code?: string }) => error.code === 'database/result-busy')
    assert.equal(nextCalls, 0, 'a sibling fetch never advances the cursor')
    assert.equal(env.kernel.resultStore.info(a!).rowCount, 1)

    const pageA = await env.kernel.query.fetchMore({ resultId: a!, count: 1 })
    assert.deepEqual(pageA.rows.map((row) => row[0]), [{ kind: 'int64', value: '2' }])
    assert.equal(pageA.result.hasMore, false)
    const related = (pageA as ResultPage & { readonly related?: readonly ResultPage[] }).related
    assert.equal(related?.length, 1)
    assert.equal(related![0]!.result.resultId, b)
    assert.deepEqual(related![0]!.rows.map((row) => row[0]), [{ kind: 'int64', value: '11' }])
    assert.equal(related![0]!.offset, 1)
    assert.equal(related![0]!.result.rowCount, 2)
    assert.equal(related![0]!.result.hasMore, true)
    assert.equal(related![0]!.result.sourceClosed, false)
    assert.deepEqual(related![0]!.diagnostics?.map((entry) => entry.message), ['second page warning'])
    await assert.rejects(() => env.kernel.query.fetchMore({ resultId: a!, count: 1 }), (error: { code?: string }) => error.code === 'database/result-busy')
    assert.equal(nextCalls, 1)

    const pageB = await env.kernel.query.fetchMore({ resultId: b!, count: 1 })
    assert.deepEqual(pageB.rows.map((row) => row[0]), [{ kind: 'int64', value: '12' }])
    assert.equal(pageB.result.rowCount, 3)
    assert.equal(pageB.result.hasMore, false)
    assert.equal(pageB.result.sourceClosed, true)
    assert.equal(env.kernel.resultStore.info(a!).sourceClosed, true, 'closing the source covers every child result')
    assert.equal(env.kernel.sources.activeCount(), 0)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    assert.equal(nextCalls, 2)
  } finally { await env.close() }
})
