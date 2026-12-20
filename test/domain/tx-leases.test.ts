import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError } from '../../src/shared/index.ts'
import {
  TxManager,
  releaseAfterRun,
  type LeasedConnection,
  type TxConnectionProvider,
  type TxLeaseEvent,
  type TxOwner,
} from '../../src/host/domain/tx-leases.ts'

class FakeConnection implements LeasedConnection {
  inTx = false
  beginCount = 0
  commitCount = 0
  rollbackCount = 0
  failBegin = false
  failCommit = false
  failRollback = false
  leaveOpenAfterCommit = false
  leaveOpenAfterRollback = false
  delayCommit: Promise<void> | undefined

  async begin(): Promise<void> {
    this.beginCount += 1
    if (this.failBegin) throw new Error('begin failed')
    this.inTx = true
  }

  async commit(): Promise<void> {
    this.commitCount += 1
    if (this.failCommit) throw new Error('commit failed')
    if (this.delayCommit) await this.delayCommit
    if (!this.leaveOpenAfterCommit) this.inTx = false
  }

  async rollback(): Promise<void> {
    this.rollbackCount += 1
    if (this.failRollback) throw new Error('rollback failed')
    if (!this.leaveOpenAfterRollback) this.inTx = false
  }

  inTransaction(): boolean {
    return this.inTx
  }
}

class FakeProvider implements TxConnectionProvider {
  readonly created: FakeConnection[] = []
  readonly released: FakeConnection[] = []
  readonly destroyed: FakeConnection[] = []
  failAcquire = false

  async acquire(_connectionId: string): Promise<LeasedConnection> {
    if (this.failAcquire) throw new Error('pool exhausted')
    const connection = new FakeConnection()
    this.created.push(connection)
    return connection
  }

  release(connection: LeasedConnection): void {
    this.released.push(connection as FakeConnection)
  }

  destroy(connection: LeasedConnection): void {
    this.destroyed.push(connection as FakeConnection)
  }
}

const tabA: TxOwner = { kind: 'editor-tab', tabId: 'tab-a' }
const tabB: TxOwner = { kind: 'editor-tab', tabId: 'tab-b' }
const errorCode = (code: string) => (error: unknown) => error instanceof DomainError && error.code === code
const make = (options: { now?: () => number; idleMs?: number } = {}) => {
  let ids = 0
  const provider = new FakeProvider()
  const manager = new TxManager(provider, { ...options, newId: () => `tx-${++ids}` })
  return { provider, manager }
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

test('R5: a lease pins one connection; commit releases it only after it is no longer in a transaction', async () => {
  const { provider, manager } = make()
  const txId = await manager.begin(tabA, 'conn-a')
  const connection = provider.created[0]
  assert.equal(connection.inTx, true)
  assert.equal(await manager.withLease(txId, tabA, async (c) => (c as FakeConnection).inTransaction()), true)
  await manager.commit(txId, tabA)
  assert.equal(connection.commitCount, 1)
  assert.equal(connection.inTransaction(), false)
  assert.deepEqual(provider.released, [connection])
  assert.equal(provider.destroyed.length, 0)
  await assert.rejects(manager.commit(txId, tabA), errorCode('database/tx-not-found'))
  await assert.rejects(manager.rollback(txId, tabA), errorCode('database/tx-not-found'))
})

test('R5: another tab cannot commit or roll back someone else\'s lease', async () => {
  const { provider, manager } = make()
  const txId = await manager.begin(tabA, 'conn-a')
  await assert.rejects(manager.commit(txId, tabB), errorCode('database/tx-not-owner'))
  await assert.rejects(manager.rollback(txId, tabB), errorCode('database/tx-not-owner'))
  await assert.rejects(manager.withLease(txId, tabB, async () => undefined), errorCode('database/tx-not-owner'))
  const connection = provider.created[0]
  assert.equal(connection.commitCount, 0)
  assert.equal(connection.rollbackCount, 0)
  assert.equal(connection.inTx, true)
  await manager.rollback(txId, tabA)
  assert.equal(connection.rollbackCount, 1)
  assert.equal(provider.released[0], connection)
})

test('R5: closing a tab or reaching the idle deadline rolls back and releases every owned lease', async () => {
  const clock = { now: 1_000 }
  const { provider, manager } = make({ now: () => clock.now, idleMs: 100 })
  const first = await manager.begin(tabA, 'conn-a')
  const second = await manager.begin(tabA, 'conn-a')
  const other = await manager.begin(tabB, 'conn-b')

  clock.now += 99
  assert.equal(await manager.sweepIdle(), 0)
  clock.now += 1
  assert.equal(await manager.sweepIdle(), 3)
  assert.deepEqual(provider.created.map((c) => c.rollbackCount), [1, 1, 1])
  assert.equal(provider.released.length, 3)
  await assert.rejects(manager.commit(first, tabA), errorCode('database/tx-not-found'))
  await assert.rejects(manager.rollback(second, tabA), errorCode('database/tx-not-found'))
  await assert.rejects(manager.rollback(other, tabB), errorCode('database/tx-not-found'))
})

test('R5: closeOwner only touches that tab\'s transactions', async () => {
  const { provider, manager } = make()
  await manager.begin(tabA, 'conn-a')
  await manager.begin(tabB, 'conn-b')
  await manager.closeOwner(tabA)
  assert.equal(provider.created[0].rollbackCount, 1)
  assert.equal(provider.created[1].rollbackCount, 0)
  assert.equal(provider.created[1].inTx, true)
  assert.equal(provider.released.length, 1)
})

test('R5: closeOwner waits for a running statement before rolling back, and one failing rollback does not stop the others', async () => {
  const { provider, manager } = make()
  const busy = await manager.begin(tabA, 'conn-a')
  const idle = await manager.begin(tabA, 'conn-a')
  const [busyConnection, idleConnection] = provider.created

  let finishStatement!: () => void
  const statementStarted = new Promise<void>((resolve) => {
    void manager.withLease(busy, tabA, async () => {
      resolve()
      await new Promise<void>((done) => { finishStatement = done })
    })
  })
  await statementStarted

  let closed = false
  const closing = manager.closeOwner(tabA).then(() => { closed = true })
  await tick()
  // The idle lease is rolled back right away; the busy one keeps its connection until the statement ends.
  assert.equal(idleConnection.rollbackCount, 1)
  assert.equal(busyConnection.rollbackCount, 0)
  assert.equal(closed, false)

  finishStatement()
  await closing
  assert.equal(busyConnection.rollbackCount, 1)
  assert.deepEqual(provider.released.sort(), [busyConnection, idleConnection].sort())

  // A rollback that cannot be confirmed destroys that connection, and the next lease is still processed.
  const { provider: p2, manager: m2 } = make()
  const broken = await m2.begin(tabA, 'conn-a')
  const healthy = await m2.begin(tabA, 'conn-a')
  p2.created[0].failRollback = true
  await assert.rejects(m2.closeOwner(tabA), /rollback failed/)
  assert.deepEqual(p2.destroyed, [p2.created[0]])
  assert.equal(p2.created[1].rollbackCount, 1)
  await assert.rejects(m2.rollback(healthy, tabA), errorCode('database/tx-not-found'))
  assert.equal(p2.destroyed.length, 1, 'the broken lease stays out of the pool and is not finalized twice')
  void broken
})

test('R5: failed begin/commit/rollback or an unclean driver state never returns the connection to the pool', async () => {
  {
    const { provider, manager } = make()
    provider.failAcquire = true
    await assert.rejects(manager.begin(tabA, 'conn-a'), /pool exhausted/)
  }
  {
    const { provider, manager } = make()
    const originalAcquire = provider.acquire.bind(provider)
    provider.acquire = async () => {
      const connection = await originalAcquire('conn-a') as FakeConnection
      connection.failBegin = true
      return connection
    }
    await assert.rejects(manager.begin(tabA, 'conn-a'), /begin failed/)
    assert.equal(provider.released.length, 0)
    assert.equal(provider.destroyed.length, 1)
  }
  {
    const { provider, manager } = make()
    const txId = await manager.begin(tabA, 'conn-a')
    provider.created[0].failCommit = true
    await assert.rejects(manager.commit(txId, tabA), /commit failed/)
    assert.equal(provider.released.length, 0)
    assert.equal(provider.destroyed.length, 1)
    await assert.rejects(manager.rollback(txId, tabA), errorCode('database/tx-not-found'))
  }
  {
    const { provider, manager } = make()
    const txId = await manager.begin(tabA, 'conn-a')
    provider.created[0].leaveOpenAfterRollback = true
    await assert.rejects(manager.rollback(txId, tabA), errorCode('database/tx-uncertain'))
    assert.equal(provider.released.length, 0)
    assert.equal(provider.destroyed.length, 1)
  }
})

test('R5: a second finalize cannot race an in-flight commit; the connection is released exactly once', async () => {
  const { provider, manager } = make()
  const txId = await manager.begin(tabA, 'conn-a')
  const connection = provider.created[0]
  let finishCommit!: () => void
  connection.delayCommit = new Promise<void>((resolve) => { finishCommit = resolve })
  const commit = manager.commit(txId, tabA)
  await assert.rejects(manager.commit(txId, tabA), errorCode('database/tx-busy'))
  await assert.rejects(manager.rollback(txId, tabA), errorCode('database/tx-busy'))
  finishCommit()
  await commit
  assert.equal(provider.released.length, 1)
  assert.equal(provider.destroyed.length, 0)
  assert.equal(connection.commitCount, 1)
})

test('R5: idle expiry and finalization do not pull the connection out from under a running statement', async () => {
  const clock = { now: 1_000 }
  const { provider, manager } = make({ now: () => clock.now, idleMs: 100 })
  const txId = await manager.begin(tabA, 'conn-a')
  let finishStatement!: () => void
  const statementStarted = new Promise<void>((resolve) => {
    const running = manager.withLease(txId, tabA, async () => {
      resolve()
      await new Promise<void>((done) => { finishStatement = done })
    })
    void running
  })
  await statementStarted
  clock.now += 1_000

  assert.equal(await manager.sweepIdle(), 0)
  await assert.rejects(manager.commit(txId, tabA), errorCode('database/tx-busy'))
  await assert.rejects(manager.rollback(txId, tabA), errorCode('database/tx-busy'))
  assert.equal(provider.created[0].inTx, true)
  assert.equal(provider.released.length, 0)

  // Completion refreshes activity; the next sweep can now cleanly roll back.
  finishStatement()
  await tick()
  clock.now += 100
  assert.equal(await manager.sweepIdle(), 1)
  assert.equal(provider.created[0].rollbackCount, 1)
  assert.equal(provider.released.length, 1)
})

test('R5: statements on one lease run one after another instead of interleaving on the pinned connection', async () => {
  const { manager } = make()
  const txId = await manager.begin(tabA, 'conn-a')
  const order: string[] = []
  let releaseFirst!: () => void
  const first = manager.withLease(txId, tabA, async () => {
    order.push('first:start')
    await new Promise<void>((done) => { releaseFirst = done })
    order.push('first:end')
  })
  const second = manager.withLease(txId, tabA, async () => { order.push('second') })
  await tick()
  assert.deepEqual(order, ['first:start'])
  releaseFirst()
  await Promise.all([first, second])
  assert.deepEqual(order, ['first:start', 'first:end', 'second'])
})

test('R5/script lease: a script with raw transaction control runs on one pinned connection and leaves no transaction behind', async () => {
  const { provider, manager } = make()
  const { result, release } = await manager.runScript(tabA, 'conn-a', async (connection) => {
    const fake = connection as FakeConnection
    await connection.begin()
    assert.equal(connection.inTransaction(), true, 'BEGIN went to the driver natively')
    await connection.commit()
    return { result: 'done', completion: 'clean' as const }
  })
  assert.equal(result, 'done')
  assert.equal(release, 'released')
  const connection = provider.created[0]
  assert.equal(connection.beginCount, 1)
  assert.equal(connection.commitCount, 1)
  assert.equal(connection.inTransaction(), false)
  assert.deepEqual(provider.released, [connection])
  assert.deepEqual(manager.scriptsOf(tabA), [], 'the script lease is gone once the script returns')
})

test('R5/script lease: a script that forgets COMMIT is rolled back on release; a crashing script destroys its connection', async () => {
  {
    const { provider, manager } = make()
    const { release } = await manager.runScript(tabA, 'conn-a', async (connection) => {
      await connection.begin()
      return { result: 1, completion: 'clean' as const }
    })
    assert.equal(release, 'rolled-back')
    assert.equal(provider.created[0].rollbackCount, 1)
    assert.deepEqual(provider.released, [provider.created[0]])
    assert.equal(provider.destroyed.length, 0)
  }
  {
    const { provider, manager } = make()
    await assert.rejects(
      manager.runScript(tabA, 'conn-a', async () => { throw new Error('statement failed') }),
      /statement failed/,
    )
    assert.equal(provider.released.length, 0)
    assert.deepEqual(provider.destroyed, [provider.created[0]])
  }
  {
    const { provider, manager } = make()
    const { release } = await manager.runScript(tabA, 'conn-a', async () => ({ result: undefined, completion: 'unknown' as const }))
    assert.equal(release, 'destroyed')
    assert.deepEqual(provider.destroyed, [provider.created[0]])
  }
})

test('R5/script lease: tab close and tx sweeps leave scripts alone; shutdown waits for them and refuses new work', async () => {
  const { provider, manager } = make()
  let finishScript!: () => void
  const scriptStarted = new Promise<void>((resolve) => {
    void manager.runScript(tabA, 'conn-a', async (connection) => {
      resolve()
      await new Promise<void>((done) => { finishScript = done })
      await connection.begin()
      await connection.commit()
      return { result: 'ok', completion: 'clean' as const }
    })
  })
  await scriptStarted
  assert.equal(manager.scriptsOf(tabA).length, 1)
  await manager.closeOwner(tabA)
  assert.equal(await manager.sweepIdle(), 0)
  assert.equal(provider.released.length, 0, 'the script connection is still pinned')

  let shut = false
  const shutdown = manager.shutdown().then(() => { shut = true })
  await tick()
  assert.equal(shut, false, 'shutdown waits for the in-flight script')
  await assert.rejects(manager.begin(tabA, 'conn-a'), errorCode('database/tx-busy'))
  await assert.rejects(manager.runScript(tabA, 'conn-a', async () => ({ result: 1, completion: 'clean' as const })), errorCode('database/tx-busy'))

  finishScript()
  await shutdown
  assert.deepEqual(provider.released, [provider.created[0]])
})

test('R5: auto-commit release rolls back a missed BEGIN; unknown state or failed cleanup destroys the connection', async () => {
  {
    const provider = new FakeProvider()
    const c = new FakeConnection()
    assert.equal(await releaseAfterRun(provider, c, 'clean'), 'released')
    assert.deepEqual(provider.released, [c])
    assert.equal(c.rollbackCount, 0)
  }
  {
    const provider = new FakeProvider()
    const c = new FakeConnection()
    c.inTx = true
    assert.equal(await releaseAfterRun(provider, c, 'clean'), 'rolled-back')
    assert.equal(c.rollbackCount, 1)
    assert.equal(c.inTx, false)
    assert.deepEqual(provider.released, [c])
    assert.equal(provider.destroyed.length, 0)
  }
  {
    const provider = new FakeProvider()
    const c = new FakeConnection()
    c.inTx = true
    assert.equal(await releaseAfterRun(provider, c, 'unknown'), 'destroyed')
    assert.equal(provider.released.length, 0)
    assert.deepEqual(provider.destroyed, [c])
  }
  {
    const provider = new FakeProvider()
    const c = new FakeConnection()
    c.inTx = true
    c.failRollback = true
    assert.equal(await releaseAfterRun(provider, c, 'dirty'), 'destroyed')
    assert.equal(provider.released.length, 0)
    assert.deepEqual(provider.destroyed, [c])
  }
})

/* ---------- M3 round 4: what the workbench's 提交 / 回滚 need — lookup by tab, streaming use, discard, events ---------- */

test('M3: txOf / list find a tab\'s lease with its database and statement count; other owners and kinds stay apart', async () => {
  const { manager } = make()
  assert.equal(manager.txOf(tabA), undefined)
  assert.deepEqual(manager.list(), [])
  const first = await manager.begin(tabA, 'conn-a', 'app')
  const edit: TxOwner = { kind: 'table-edit', editId: 'edit-1' }
  await manager.begin(edit, 'conn-a')
  const view = manager.txOf(tabA)!
  assert.equal(view.id, first)
  assert.equal(view.database, 'app')
  assert.equal(view.statements, 0)
  assert.equal(view.busy, false)
  assert.equal(manager.txOf(tabB), undefined)
  assert.equal(manager.txOf(edit)!.owner.kind, 'table-edit')
  assert.equal(manager.list().length, 2)
  assert.equal(await manager.begin(tabA, 'conn-a', 'other').then(() => 'second lease allowed', (error: DomainError) => error.code), 'second lease allowed', 'the one-per-tab rule lives in the service, not here')
})

test('M3: withLeaseIterable streams while the lease is busy, counts the run, and keeps a second run waiting', async () => {
  const { manager } = make()
  const txId = await manager.begin(tabA, 'conn-a')
  const events: TxLeaseEvent[] = []
  manager.onEvent((event) => events.push(event))
  const seen: string[] = []
  /** A run that yields once, waits on its gate, then yields again; `seen` records what the lease looked like when it entered. */
  async function* work(label: string, gate?: Promise<void>): AsyncIterable<string> {
    seen.push(`${label}:busy=${manager.txOf(tabA)!.busy}`)
    yield label
    if (gate !== undefined) await gate
    yield `${label}-2`
  }
  for await (const item of manager.withLeaseIterable(txId, tabA, () => work('one'))) seen.push(item)
  assert.deepEqual(seen, ['one:busy=true', 'one', 'one-2'])
  assert.equal(manager.txOf(tabA)!.statements, 1)
  assert.equal(manager.txOf(tabA)!.busy, false)
  // Two runs at once: the second waits for the first instead of interleaving on the pinned connection.
  const a: string[] = []
  const b: string[] = []
  let openGate: (() => void) | undefined
  const gate = new Promise<void>((resolve) => { openGate = resolve })
  const runA = (async () => { for await (const item of manager.withLeaseIterable(txId, tabA, () => work('a', gate))) a.push(item) })()
  await tick()
  assert.deepEqual(a, ['a'], 'the first run has yielded once and is parked on its gate, holding the lease')
  assert.equal(manager.txOf(tabA)!.busy, true)
  const runB = (async () => { for await (const item of manager.withLeaseIterable(txId, tabA, () => work('b'))) b.push(item) })()
  await tick()
  assert.deepEqual(b, [], 'the second run is parked while the first is busy')
  assert.equal(seen.includes('b:busy=true'), false, 'the second run has not entered the lease yet')
  openGate!()
  await runA
  await runB
  assert.deepEqual(b, ['b', 'b-2'])
  assert.equal(seen.includes('b:busy=true'), true, 'the second run entered after the first left')
  assert.equal(manager.txOf(tabA)!.statements, 3)
  // Lifecycle as observed (the listener was attached after begin): changed on every enter and leave — three runs.
  assert.deepEqual(events.map((event) => event.type), Array<string>(6).fill('changed'))
  await manager.commit(txId, tabA)
  assert.equal(events.at(-1)!.type, 'committed')
  assert.equal(manager.txOf(tabA), undefined)
  assert.deepEqual(manager.list(), [])
})

test('M3: discard rolls back if it can and destroys the connection regardless; the lease is gone and reported', async () => {
  const { provider, manager } = make()
  const events: TxLeaseEvent[] = []
  manager.onEvent((event) => events.push(event))
  const txId = await manager.begin(tabA, 'conn-a')
  const connection = provider.created[0]!
  await manager.discard(txId, tabA)
  assert.equal(connection.rollbackCount, 1)
  assert.equal(provider.released.length, 0)
  assert.deepEqual(provider.destroyed, [connection])
  assert.equal(manager.txOf(tabA), undefined)
  assert.equal(events.at(-1)!.type, 'destroyed')
  await assert.rejects(manager.discard(txId, tabA), errorCode('database/tx-not-found'))
  // A failing rollback still destroys; a busy lease is refused by name.
  const second = await manager.begin(tabB, 'conn-b')
  provider.created[1]!.failRollback = true
  await manager.discard(second, tabB)
  assert.deepEqual(provider.destroyed, [connection, provider.created[1]!])
  const third = await manager.begin(tabA, 'conn-a')
  const busy = manager.withLease(third, tabA, () => new Promise<void>(() => undefined))
  await tick()
  await assert.rejects(manager.discard(third, tabA), errorCode('database/tx-busy'))
  void busy
})

test('M3: a failed commit or rollback reports destroyed; the idle sweep reports rolled-back', async () => {
  const { provider, manager } = make({ idleMs: 10 })
  const events: TxLeaseEvent[] = []
  manager.onEvent((event) => events.push(event))
  const failing = await manager.begin(tabA, 'conn-a')
  provider.created[0]!.failCommit = true
  await assert.rejects(manager.commit(failing, tabA))
  assert.equal(events.at(-1)!.type, 'destroyed')
  let clock = 0
  const timed = new TxManager(new FakeProvider(), { idleMs: 10, now: () => clock, newId: () => 'timed' })
  const timedEvents: TxLeaseEvent[] = []
  timed.onEvent((event) => timedEvents.push(event))
  await timed.begin(tabB, 'conn-b')
  clock = 11
  assert.equal(await timed.sweepIdle(), 1)
  assert.equal(timedEvents.at(-1)!.type, 'rolled-back')
})
