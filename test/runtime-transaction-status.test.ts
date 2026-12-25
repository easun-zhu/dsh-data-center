/**
 * Server truth after every statement of a managed transaction (design §3 "事务"): the driver's
 * `status()` decides whether the transaction is still open or aborted, a commit reports what the
 * server did, an implicit commit ends the transaction honestly, and savepoints / isolation /
 * read-only begin are gated by the product's declared limits. The fake driver's session exposes
 * `aborted` / `inTransaction`, so a test sets the server state the next status read should report.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import type { TransactionBeginOptions } from '@dsh-data-center/driver-sdk/runtime'
import { DatabaseRemoteBase } from '../packages/data-center/src/host/remote/base.ts'
import type { RemoteRoutes } from '../packages/data-center/src/host/remote/routes.ts'
import type { ApiFunctions } from '../packages/data-center/src/shared/api.ts'
import { createTestKernel, type TestKernel } from './helpers/kernel.ts'
import type { FakeSession } from './helpers/fake-driver.ts'
import type { IsolationLevel, TransactionEvent, TransactionView } from '../packages/data-center/src/shared/types.ts'

const owner = { kind: 'tab', id: 'tab-1' } as const
const featureUnavailable = (error: { code?: string; details?: { featureId?: string } }) => error.code === 'database/feature-unavailable' && error.details?.featureId === 'transaction.managed'
const badRequest = (error: { code?: string }) => error.code === 'database/bad-request'

async function connection(env: TestKernel) {
  return env.kernel.connectionService.save({ name: 'tx-status', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
}

/** Runs SQL inside the transaction (owner `tab-1`) and waits for the run's terminal snapshot. */
async function runIn(env: TestKernel, connectionId: string, transactionId: TransactionView['id'], sql: string, stopOnError?: boolean) {
  const started = await env.kernel.query.startRun({ target: { connectionId }, sql, transactionId, ...(stopOnError === undefined ? {} : { stopOnError }) }, owner)
  return env.kernel.supervisor.waitForTerminal(started.runId)
}

async function until(predicate: () => boolean, label: string, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** Counts catalog invalidations the transaction manager publishes (one per real commit). */
function spyCatalogInvalidation(env: TestKernel): () => number {
  let count = 0
  const publish = env.kernel.terminalProcessor.publishCatalogInvalidated.bind(env.kernel.terminalProcessor)
  env.kernel.terminalProcessor.publishCatalogInvalidated = async (connectionId: string) => { count += 1; await publish(connectionId) }
  return () => count
}

function eventsOf(env: TestKernel, transactionId: TransactionView['id']): TransactionEvent[] {
  return env.kernel.transactionsManager.status(0).events.filter((event) => event.transactionId === transactionId)
}

test('a healthy commit reports COMMIT; an aborted block is flagged in the view and its commit reports the server ROLLBACK', async () => {
  const env = await createTestKernel()
  try {
    const saved = await connection(env)
    const target = { connectionId: saved.id }
    const invalidated = spyCatalogInvalidation(env)

    const healthy = await env.kernel.transactions.begin(target, owner)
    assert.equal(healthy.aborted, false)
    assert.deepEqual(healthy.savepoints, [])
    assert.equal(healthy.isolation, undefined, 'the fake driver reports no level and none was asked for')
    assert.equal(eventsOf(env, healthy.id)[0]?.aborted, false, 'every event carries the flag')
    await runIn(env, saved.id, healthy.id, 'SELECT ONE')
    const committed = await env.kernel.transactions.commit(healthy.id, owner)
    assert.equal(committed.state, 'disposed')
    assert.equal(committed.outcome, 'COMMIT')
    await until(() => invalidated() === 1, 'the catalog invalidation of a real commit')

    const tx = await env.kernel.transactions.begin(target, owner)
    const session = env.driver.runtime.opened.at(-1) as FakeSession
    await runIn(env, saved.id, tx.id, 'SELECT ONE')
    let view = env.kernel.transactionsManager.get(tx.id)!
    assert.equal(view.statementCount, 1)
    assert.equal(view.aborted, false)
    assert.equal(view.state, 'active')

    // The server now refuses everything but ROLLBACK (a statement failed inside the block): the
    // status read after the next statement carries it into the view and the journal.
    session.aborted = true
    const seen: TransactionEvent[] = []
    const controller = new AbortController()
    const watching = (async () => { for await (const event of env.kernel.transactions.watch(0, controller.signal, owner)) seen.push(event) })()
    await runIn(env, saved.id, tx.id, 'SELECT ONE')
    view = env.kernel.transactionsManager.get(tx.id)!
    assert.equal(view.aborted, true)
    assert.equal(view.statementCount, 2, 'a statement that completes in an aborted block still counts')
    assert.equal(view.state, 'active', 'an aborted block stays open until the user ends it')
    assert.equal(view.busy, false)
    await until(() => seen.some((event) => event.action === 'aborted'), 'the aborted event')
    controller.abort()
    await watching
    const aborted = seen.find((event) => event.action === 'aborted' && event.transactionId === tx.id)!
    assert.equal(aborted.state, 'active')
    assert.equal(aborted.aborted, true)
    assert.equal(eventsOf(env, tx.id).map((event) => event.action).join(), 'begin,aborted')

    // Commit anyway: the server decides, answers ROLLBACK, and nothing changed in the catalog.
    const settled = await env.kernel.transactions.commit(tx.id, owner)
    assert.equal(settled.state, 'disposed')
    assert.equal(settled.outcome, 'ROLLBACK')
    assert.equal(session.commitCalls, 1, 'the COMMIT was sent')
    const commitEvent = eventsOf(env, tx.id).find((event) => event.action === 'commit')!
    assert.equal(commitEvent.outcome, 'ROLLBACK')
    assert.equal(commitEvent.aborted, true)
    assert.equal(invalidated(), 1, 'a commit the server rolled back does not invalidate the catalog')
    assert.equal(env.kernel.transactionsManager.get(tx.id), undefined)
    assert.equal(env.kernel.transactions.list(owner).length, 0)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('a failed statement is followed by a status read, so an aborted block shows with and without stopOnError', async () => {
  const env = await createTestKernel({ behavior: { failOnExecuteCall: 1, failWithCode: '42601' } })
  try {
    const saved = await connection(env)
    const definition = await env.kernel.resolver.resolve({ connectionId: saved.id })

    // Default: the failed statement ends the run; the transaction stays and is flagged aborted.
    const first = await env.kernel.transactionsManager.begin(definition, owner)
    const firstSession = env.driver.runtime.opened.at(-1) as FakeSession
    firstSession.aborted = true // the server's reaction to the failure, visible to the status read
    const stopped = await runIn(env, saved.id, first.id, 'SELECT ONE')
    assert.equal(stopped.state, 'failed')
    assert.equal(stopped.statements[0]?.error?.code, 'database/driver')
    assert.equal(env.kernel.transactionsManager.get(first.id)?.aborted, true)
    assert.equal(env.kernel.transactionsManager.get(first.id)?.state, 'active', 'a statement failure alone does not lose the transaction')
    assert.equal(eventsOf(env, first.id).map((event) => event.action).join(), 'begin,aborted')
    await env.kernel.transactionsManager.rollback(first.id)

    // stopOnError=false: the failure is recorded, the batch continues, and the flag is set in between.
    const second = await env.kernel.transactionsManager.begin(definition, owner)
    const secondSession = env.driver.runtime.opened.at(-1) as FakeSession
    secondSession.aborted = true
    const continued = await runIn(env, saved.id, second.id, 'SELECT ONE; SELECT ONE', false)
    assert.equal(continued.state, 'completed')
    assert.deepEqual(continued.statements.map((statement) => statement.status), ['failed', 'completed'])
    assert.equal(env.kernel.transactionsManager.get(second.id)?.aborted, true)
    assert.equal(env.kernel.transactionsManager.get(second.id)?.statementCount, 1, 'only the statement that completed counts')
    assert.equal(eventsOf(env, second.id).map((event) => event.action).join(), 'begin,aborted')
    await env.kernel.transactionsManager.rollback(second.id)
  } finally { await env.close() }
})

test('a statement that ended the transaction on the server disposes it as implicit-commit; the run keeps the lease in autocommit', async () => {
  const env = await createTestKernel()
  try {
    const saved = await connection(env)
    const invalidated = spyCatalogInvalidation(env)
    const tx = await env.kernel.transactions.begin({ connectionId: saved.id }, owner)
    const session = env.driver.runtime.opened.at(-1) as FakeSession
    const opened = env.driver.runtime.opened.length
    // The DDL below commits implicitly on the server: from then on the session is out of a transaction.
    session.inTransaction = false
    const terminal = await runIn(env, saved.id, tx.id, 'CREATE TABLE t (id int); SELECT ONE')
    assert.equal(terminal.state, 'completed')
    assert.deepEqual(terminal.statements.map((statement) => statement.status), ['completed', 'completed'])
    assert.equal(terminal.terminal?.leaseDisposition, 'released', 'the run released the lease it inherited')
    assert.equal(session.executeCalls, 2, 'the rest of the batch ran on the same lease')
    assert.equal(env.driver.runtime.opened.length, opened, 'no second session was opened for the remainder')
    assert.equal(env.kernel.transactionsManager.get(tx.id), undefined, 'the transaction is gone')
    const events = eventsOf(env, tx.id)
    assert.deepEqual(events.map((event) => event.action), ['begin', 'implicit-commit'])
    assert.equal(events[1]?.state, 'disposed')
    assert.equal(events[1]?.outcome, 'COMMIT')
    assert.equal(events[1]?.aborted, false)
    assert.equal(invalidated(), 1, 'the implicit commit changed the catalog like any commit')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    assert.equal(env.kernel.transactions.list(owner).length, 0)
    await assert.rejects(() => env.kernel.transactionsManager.commit(tx.id), (error: { code?: string }) => error.code === 'database/not-found')
    // The owner may open a new transaction at once.
    const next = await env.kernel.transactions.begin({ connectionId: saved.id }, owner)
    assert.equal(next.state, 'active')
    await env.kernel.transactionsManager.rollback(next.id)
  } finally { await env.close() }
})

test('after an implicit commit a cancel fences the lease the run now holds', async () => {
  const env = await createTestKernel({ behavior: { slowMs: 5_000 } })
  try {
    const saved = await connection(env)
    const tx = await env.kernel.transactions.begin({ connectionId: saved.id }, owner)
    const session = env.driver.runtime.opened.at(-1) as FakeSession
    session.inTransaction = false
    const started = await env.kernel.query.startRun({ target: { connectionId: saved.id }, sql: 'CREATE TABLE t (id int); SELECT SLOW', transactionId: tx.id }, owner)
    await until(() => env.kernel.transactionsManager.get(tx.id) === undefined, 'the implicit commit')
    await until(() => session.executed.length === 2, 'the slow statement on the inherited lease')
    env.kernel.query.cancel(started.runId)
    const terminal = await env.kernel.supervisor.waitForTerminal(started.runId)
    assert.equal(terminal.state, 'cancelled')
    assert.deepEqual(terminal.statements.map((statement) => statement.status), ['completed', 'failed'])
    assert.ok(session.cancelCalls >= 1, 'the lease was fenced, so the driver was told to cancel')
    assert.equal(session.closed, true)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('savepoint and rollbackTo need the facet and the declared limit; names are validated first', async () => {
  const env = await createTestKernel()
  try {
    const saved = await connection(env)
    const target = { connectionId: saved.id }
    const tx = await env.kernel.transactions.begin(target, owner)
    const manager = env.kernel.transactionsManager
    for (const bad of ['1abc', 'a-b', 'a b', 'a.b', 'sp; drop', '', 'x'.repeat(65)]) {
      await assert.rejects(() => manager.savepoint(tx.id, bad), badRequest, `manager rejects ${JSON.stringify(bad)}`)
      await assert.rejects(() => manager.rollbackTo(tx.id, bad), badRequest, `manager rejects ${JSON.stringify(bad)}`)
      await assert.rejects(() => env.kernel.transactions.savepoint({ target, transactionId: tx.id, name: bad }, owner), badRequest, `service rejects ${JSON.stringify(bad)}`)
      await assert.rejects(() => env.kernel.transactions.rollbackTo({ target, transactionId: tx.id, name: bad }, owner), badRequest, `service rejects ${JSON.stringify(bad)}`)
    }
    // The fake declares `savepoints: false` and its facet has no savepoint methods.
    await assert.rejects(() => manager.savepoint(tx.id, 'sp1'), featureUnavailable)
    await assert.rejects(() => manager.rollbackTo(tx.id, 'sp1'), featureUnavailable)
    await assert.rejects(() => env.kernel.transactions.savepoint({ target, transactionId: tx.id, name: 'sp1' }, owner), featureUnavailable)
    await assert.rejects(() => env.kernel.transactions.rollbackTo({ target, transactionId: tx.id, name: 'sp1' }, owner), featureUnavailable)
    assert.deepEqual(manager.get(tx.id)?.savepoints, [])
    assert.equal(manager.get(tx.id)?.state, 'active', 'a refused command leaves the transaction untouched')
    assert.equal(manager.get(tx.id)?.busy, false)
    assert.equal(eventsOf(env, tx.id).map((event) => event.action).join(), 'begin')
    // Another owner may not touch it.
    await assert.rejects(() => manager.savepoint(tx.id, 'sp1', { kind: 'tab', id: 'elsewhere' }), (error: { code?: string }) => error.code === 'database/permission-denied')
    await manager.rollback(tx.id)
  } finally { await env.close() }
})

test('with a savepoint-capable driver: savepoints are listed, rollbackTo drops the later ones and clears aborted, a busy transaction is tx-busy', async () => {
  const env = await createTestKernel({ behavior: { slowMs: 150 } })
  try {
    const saved = await connection(env)
    const target = { connectionId: saved.id }
    // Make the fake look like a product with savepoints: the facet learns the two methods and the
    // manifest (re-registered) and the probe say so. ROLLBACK TO recovers from an aborted block, as
    // real servers do.
    const limits = { isolations: ['read-committed'], savepoints: true, readOnlyBegin: true }
    const originalConnect = env.driver.runtime.connect.bind(env.driver.runtime)
    env.driver.runtime.connect = async (request) => {
      const session = await originalConnect(request) as FakeSession
      session.transaction.savepoint = async () => undefined
      session.transaction.rollbackTo = async () => { session.aborted = false }
      const originalProbe = session.probe.bind(session)
      session.probe = async (signal) => {
        const probe = await originalProbe(signal)
        return { ...probe, features: { ...probe.features, 'transaction.managed': { state: 'supported' as const, limits } } }
      }
      return session
    }
    await env.catalog.unregister('fake')
    const [product] = env.driver.contribution.manifest.products
    await env.catalog.register({
      manifest: { ...env.driver.contribution.manifest, products: [{ ...product!, features: { ...product!.features, 'transaction.managed': { available: true, limits } } }] },
      load: (id: string) => env.driver.contribution.load(id),
    })
    const manager = env.kernel.transactionsManager
    const tx = await env.kernel.transactions.begin(target, owner)
    const session = env.driver.runtime.opened.at(-1) as FakeSession
    assert.deepEqual(tx.savepoints, [])

    const sp1 = await env.kernel.transactions.savepoint({ target, transactionId: tx.id, name: 'sp_1' }, owner)
    assert.deepEqual(sp1.savepoints, ['sp_1'])
    assert.equal(sp1.state, 'active')
    await manager.savepoint(tx.id, 'sp2')
    await manager.savepoint(tx.id, 'sp3')
    assert.deepEqual(manager.get(tx.id)?.savepoints, ['sp_1', 'sp2', 'sp3'])
    // Re-using a name moves that savepoint to the current position.
    await manager.savepoint(tx.id, 'sp2')
    assert.deepEqual(manager.get(tx.id)?.savepoints, ['sp_1', 'sp3', 'sp2'])

    session.aborted = true
    await runIn(env, saved.id, tx.id, 'SELECT ONE')
    assert.equal(manager.get(tx.id)?.aborted, true)
    const rolled = await env.kernel.transactions.rollbackTo({ target, transactionId: tx.id, name: 'sp_1' }, owner)
    assert.deepEqual(rolled.savepoints, ['sp_1'], 'rolling back to sp_1 drops every later savepoint')
    assert.equal(rolled.aborted, false, 'ROLLBACK TO recovered the aborted block')
    const events = eventsOf(env, tx.id)
    assert.deepEqual(events.map((event) => event.action), ['begin', 'savepoint', 'savepoint', 'savepoint', 'savepoint', 'aborted', 'rollback-to'])
    assert.equal(events.at(-1)?.savepoint, 'sp_1')
    assert.equal(events.at(-1)?.aborted, false)
    assert.equal(events[1]?.savepoint, 'sp_1')
    // Rolling back to a name that is not listed keeps it as the only savepoint.
    const unknown = await manager.rollbackTo(tx.id, 'never_there')
    assert.deepEqual(unknown.savepoints, ['never_there'])

    // While a run holds the lease the savepoint commands are busy, not queued behind the statement.
    // (Cancelling a run inside a managed transaction loses it, so the slow statement is left to finish.)
    const started = await env.kernel.query.startRun({ target, sql: 'SELECT SLOW', transactionId: tx.id, maxRows: 1 }, owner)
    await until(() => session.executed.length === 2, 'the slow statement to start')
    await assert.rejects(() => manager.savepoint(tx.id, 'busy'), (error: { code?: string }) => error.code === 'database/tx-busy')
    await assert.rejects(() => manager.rollbackTo(tx.id, 'sp_1'), (error: { code?: string }) => error.code === 'database/tx-busy')
    const slowTerminal = await env.kernel.supervisor.waitForTerminal(started.runId)
    assert.equal(slowTerminal.state, 'completed')
    assert.equal(manager.get(tx.id)?.state, 'active')
    assert.equal(manager.get(tx.id)?.busy, false)
    assert.deepEqual(manager.get(tx.id)?.savepoints, ['never_there'], 'a refused command changed nothing')
    const committed = await manager.commit(tx.id)
    assert.equal(committed.outcome, 'COMMIT')
    assert.deepEqual(committed.savepoints, [], 'a settled transaction has no savepoints left')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('begin forwards isolation and read-only, refuses what the product does not declare, and prefers the level the driver reports', async () => {
  const env = await createTestKernel()
  try {
    const saved = await connection(env)
    const target = { connectionId: saved.id }
    const definition = await env.kernel.resolver.resolve(target)
    const seen: (TransactionBeginOptions | undefined)[] = []
    let reported: IsolationLevel | undefined
    const originalConnect = env.driver.runtime.connect.bind(env.driver.runtime)
    env.driver.runtime.connect = async (request) => {
      const session = await originalConnect(request) as FakeSession
      const originalBegin = session.transaction.begin
      session.transaction.begin = async (signal, options) => { seen.push(options); await originalBegin(signal, options) }
      const originalStatus = session.transaction.status
      session.transaction.status = async () => ({ ...(await originalStatus()), ...(reported === undefined ? {} : { isolation: reported }) })
      return session
    }
    // The fake declares isolations ['read-committed'] and readOnlyBegin: false.
    await assert.rejects(() => env.kernel.transactions.begin(target, owner, { isolation: 'serializable' }), featureUnavailable)
    await assert.rejects(() => env.kernel.transactions.begin(target, owner, { readOnly: true }), featureUnavailable)
    await assert.rejects(() => env.kernel.transactionsManager.begin(definition, owner, { isolation: 'serializable' }), featureUnavailable)
    assert.deepEqual(seen, [], 'a refused begin never reaches a driver')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)

    const tx = await env.kernel.transactions.begin(target, owner, { isolation: 'read-committed' })
    assert.deepEqual(seen, [{ isolation: 'read-committed' }])
    assert.equal(tx.isolation, 'read-committed', 'without a driver report the requested level is shown')
    assert.equal(tx.readOnly, undefined)
    await env.kernel.transactionsManager.commit(tx.id)

    reported = 'repeatable-read'
    const reportedTx = await env.kernel.transactions.begin(target, owner, { isolation: 'read-committed' })
    assert.equal(reportedTx.isolation, 'repeatable-read', 'what the driver reports after BEGIN wins')
    assert.equal(reportedTx.aborted, false)
    await env.kernel.transactionsManager.rollback(reportedTx.id)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

/** The three transaction routes through the real Remote layer: request validation, result validation, audit. */
class TransactionRemote extends DatabaseRemoteBase {
  beginTransaction(req: Parameters<ApiFunctions['beginTransaction']>[0]): ReturnType<ApiFunctions['beginTransaction']> {
    return this.unaryRoute('beginTransaction', [req]) as ReturnType<ApiFunctions['beginTransaction']>
  }
  savepointTransaction(req: Parameters<ApiFunctions['savepointTransaction']>[0]): ReturnType<ApiFunctions['savepointTransaction']> {
    return this.unaryRoute('savepointTransaction', [req]) as ReturnType<ApiFunctions['savepointTransaction']>
  }
  commitTransaction(ref: Parameters<ApiFunctions['commitTransaction']>[0]): ReturnType<ApiFunctions['commitTransaction']> {
    return this.unaryRoute('commitTransaction', [ref]) as ReturnType<ApiFunctions['commitTransaction']>
  }
}

test('the transaction RPCs carry isolation, the new view fields and the commit outcome through the Remote layer', async () => {
  const env = await createTestKernel()
  try {
    const saved = await connection(env)
    const routes = {
      beginTransaction: (caller: Parameters<typeof env.kernel.transactions.begin>[1], req: Parameters<ApiFunctions['beginTransaction']>[0]) =>
        env.kernel.transactions.begin(req.target, caller, { ...(req.isolation === undefined ? {} : { isolation: req.isolation }), ...(req.readOnly === undefined ? {} : { readOnly: req.readOnly }) }),
      savepointTransaction: (caller: Parameters<typeof env.kernel.transactions.savepoint>[1], req: Parameters<ApiFunctions['savepointTransaction']>[0]) => env.kernel.transactions.savepoint(req, caller),
      commitTransaction: (caller: Parameters<typeof env.kernel.transactions.commit>[1], ref: Parameters<ApiFunctions['commitTransaction']>[0]) => env.kernel.transactions.commit(ref.transactionId, caller),
      shutdown: async () => undefined,
      kernel: env.kernel,
    } as unknown as RemoteRoutes
    const remote = Object.assign(Object.create(TransactionRemote.prototype), {
      ctx: { invocation: { peer: { principal: { kind: 'owner' } } } } as unknown as Context,
      routes: Promise.resolve(routes),
    }) as TransactionRemote

    const tx = await remote.beginTransaction({ target: { connectionId: saved.id }, isolation: 'read-committed' })
    assert.equal(tx.state, 'active')
    assert.equal(tx.aborted, false)
    assert.deepEqual(tx.savepoints, [])
    assert.equal(tx.isolation, 'read-committed')
    // The request schema refuses a level outside the SDK vocabulary before any handler runs.
    await assert.rejects(() => remote.beginTransaction({ target: { connectionId: saved.id }, isolation: 'made-up' as never }), (error: { code?: string }) => error.code === 'database/bad-request')
    await assert.rejects(() => remote.savepointTransaction({ target: { connectionId: saved.id }, transactionId: tx.id, name: 'sp1' }), (error: { code?: string }) => error.code === 'database/feature-unavailable')

    const session = env.driver.runtime.opened.at(-1) as FakeSession
    session.aborted = true
    const settled = await remote.commitTransaction({ transactionId: tx.id })
    assert.equal(settled.state, 'disposed')
    assert.equal(settled.outcome, 'ROLLBACK', 'the outcome survives the result schema')
    assert.deepEqual(settled.savepoints, [])
  } finally { await env.close() }
})

test('a status with open=false and aborted=true ends as ROLLBACK, never as an implicit COMMIT', async () => {
  const env = await createTestKernel()
  try {
    const saved = await connection(env)
    const invalidated = spyCatalogInvalidation(env)
    const tx = await env.kernel.transactions.begin({ connectionId: saved.id }, owner)
    const session = env.driver.runtime.opened.at(-1) as FakeSession
    // SQLite reports an automatic rollback (OR ROLLBACK / RAISE(ROLLBACK)) as open=false, aborted=true.
    session.aborted = true
    session.inTransaction = false
    const terminal = await runIn(env, saved.id, tx.id, 'SELECT ONE; SELECT ONE')
    assert.equal(terminal.state, 'completed')
    assert.deepEqual(terminal.statements.map((statement) => statement.status), ['completed', 'completed'])
    assert.equal(terminal.terminal?.leaseDisposition, 'released')
    assert.equal(session.executeCalls, 2, 'the rest of the batch runs autocommit on the same lease')
    assert.equal(env.kernel.transactionsManager.get(tx.id), undefined, 'the transaction is gone')
    const events = eventsOf(env, tx.id)
    assert.deepEqual(events.map((event) => event.action), ['begin', 'rollback'])
    const ended = events[1]!
    assert.equal(ended.state, 'disposed')
    assert.equal(ended.outcome, 'ROLLBACK')
    assert.equal(ended.aborted, true)
    assert.equal(events.some((event) => event.action === 'implicit-commit'), false)
    assert.equal(invalidated(), 0, 'a rollback never invalidates the catalog')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
    const next = await env.kernel.transactions.begin({ connectionId: saved.id }, owner)
    assert.equal(next.state, 'active', 'the owner may open a new transaction at once')
    await env.kernel.transactionsManager.rollback(next.id)
  } finally { await env.close() }
})

test('a failed savepoint command refreshes aborted from status(); a sibling target cannot authorize the transaction', async () => {
  const env = await createTestKernel()
  try {
    const saved = await connection(env)
    const other = await env.kernel.connectionService.save({ name: 'tx-status-other', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const target = { connectionId: saved.id }
    const limits = { isolations: ['read-committed'], savepoints: true, readOnlyBegin: true }
    const originalConnect = env.driver.runtime.connect.bind(env.driver.runtime)
    env.driver.runtime.connect = async (request) => {
      const session = await originalConnect(request) as FakeSession
      session.transaction.savepoint = async () => undefined
      session.transaction.rollbackTo = async () => { session.aborted = false }
      const originalProbe = session.probe.bind(session)
      session.probe = async (signal) => {
        const probe = await originalProbe(signal)
        return { ...probe, features: { ...probe.features, 'transaction.managed': { state: 'supported' as const, limits } } }
      }
      return session
    }
    await env.catalog.unregister('fake')
    const [product] = env.driver.contribution.manifest.products
    await env.catalog.register({
      manifest: { ...env.driver.contribution.manifest, products: [{ ...product!, features: { ...product!.features, 'transaction.managed': { available: true, limits } } }] },
      load: (id: string) => env.driver.contribution.load(id),
    })
    const manager = env.kernel.transactionsManager
    const tx = await env.kernel.transactions.begin(target, owner)
    const session = env.driver.runtime.opened.at(-1) as FakeSession
    await manager.savepoint(tx.id, 'sp1')
    assert.deepEqual(manager.get(tx.id)?.savepoints, ['sp1'])

    // Both targets declare savepoints, but the capability gate was evaluated for the other one:
    // the runtime refuses a target that is not the transaction's own generation.
    await assert.rejects(
      () => env.kernel.transactions.savepoint({ target: { connectionId: other.id }, transactionId: tx.id, name: 'sp2' }, owner),
      (error: { code?: string }) => error.code === 'database/target-stale',
    )
    assert.deepEqual(manager.get(tx.id)?.savepoints, ['sp1'], 'the refused command changed nothing')
    assert.equal(manager.get(tx.id)?.state, 'active')

    // A failed ROLLBACK TO can leave the server block aborted (PG): the view must re-read status().
    session.transaction.rollbackTo = async () => {
      session.aborted = true
      throw Object.assign(new Error('no such savepoint'), { code: '3B001' })
    }
    await assert.rejects(() => manager.rollbackTo(tx.id, 'sp1'), (error: { code?: string }) => error.code === 'database/driver')
    assert.equal(manager.get(tx.id)?.aborted, true, 'a failed savepoint command must refresh aborted from status()')
    assert.equal(manager.get(tx.id)?.state, 'active')
    const events = eventsOf(env, tx.id)
    assert.equal(events.at(-1)?.action, 'aborted')
    assert.equal(events.at(-1)?.aborted, true)
    await manager.rollback(tx.id)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('a deadlock disposition is journaled as ROLLBACK and is never mistaken for an implicit commit', async () => {
  const env = await createTestKernel()
  try {
    const saved = await connection(env)
    const tx = await env.kernel.transactions.begin({ connectionId: saved.id }, owner)
    const session = env.driver.runtime.opened.at(-1) as FakeSession
    session.execute = async () => {
      session.inTransaction = false
      session.transactionDisposition = 'error-rollback'
      throw Object.assign(new Error('Deadlock found'), { code: 'ER_LOCK_DEADLOCK', errno: 1213 })
    }
    const started = await env.kernel.query.startRun({ target: { connectionId: saved.id }, transactionId: tx.id, sql: 'SELECT DEADLOCK' }, owner)
    const terminal = await env.kernel.supervisor.waitForTerminal(started.runId)
    assert.equal(terminal.state, 'failed')
    assert.equal(env.kernel.transactionsManager.get(tx.id), undefined)
    const actions = eventsOf(env, tx.id)
    assert.equal(actions.some((event) => event.action === 'implicit-commit' || event.action === 'commit'), false)
    const rollback = actions.find((event) => event.action === 'rollback')
    assert.equal(rollback?.outcome, 'ROLLBACK')
    assert.equal(rollback?.state, 'disposed')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('an unknown transaction outcome loses the transaction and destroys the session without guessing', async () => {
  const env = await createTestKernel()
  try {
    const saved = await connection(env)
    const tx = await env.kernel.transactions.begin({ connectionId: saved.id }, owner)
    const session = env.driver.runtime.opened.at(-1) as FakeSession
    session.execute = async () => {
      session.inTransaction = false
      session.transactionDisposition = 'unknown'
      throw new Error('connection dropped after write')
    }
    const started = await env.kernel.query.startRun({ target: { connectionId: saved.id }, transactionId: tx.id, sql: 'SELECT UNKNOWN_END' }, owner)
    const terminal = await env.kernel.supervisor.waitForTerminal(started.runId)
    assert.equal(terminal.state, 'failed')
    assert.equal(env.kernel.transactionsManager.get(tx.id), undefined)
    assert.equal(eventsOf(env, tx.id).at(-1)?.action, 'lost')
    assert.equal(eventsOf(env, tx.id).some((event) => event.action === 'commit' || event.action === 'implicit-commit'), false)
    assert.equal(session.closed, true)
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})

test('a failed post-statement status read is fail-closed, including with stopOnError', async () => {
  const env = await createTestKernel()
  try {
    const saved = await connection(env)
    const tx = await env.kernel.transactions.begin({ connectionId: saved.id }, owner)
    const session = env.driver.runtime.opened.at(-1) as FakeSession
    const healthyStatus = session.transaction.status.bind(session.transaction)
    let statementFailed = false
    session.transaction.status = async () => {
      if (statementFailed) throw new Error('cannot read transaction state')
      return await healthyStatus()
    }
    session.execute = async () => {
      statementFailed = true
      throw Object.assign(new Error('duplicate key'), { code: '23505' })
    }
    const started = await env.kernel.query.startRun({ target: { connectionId: saved.id }, transactionId: tx.id, sql: 'INSERT DUP' }, owner)
    const terminal = await env.kernel.supervisor.waitForTerminal(started.runId)
    assert.equal(terminal.state, 'failed')
    assert.equal(env.kernel.transactionsManager.get(tx.id), undefined)
    assert.equal(eventsOf(env, tx.id).at(-1)?.action, 'lost')
    assert.equal(session.closed, true, 'status failure destroys the physical session rather than keeping an unknown transaction')
    assert.equal(env.kernel.sessionRuntime.metrics().openSessions, 0)
  } finally { await env.close() }
})
