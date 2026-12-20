/**
 * The transactions mirror (M3): the watch stream fills `byTab` from whole snapshots, the commit mode is
 * local state, manual mode opens a lease before a run, and a closing tab rolls its lease back.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { TxEvent, TxView } from '../../src/shared/index.ts'
import { createTransactionsStore, createWorkbench } from '../../src/client/stores/index.ts'
import type { DatabaseApi, RemoteResult } from '../../src/client/remote/index.ts'

const ok = <T>(value: T): RemoteResult<T> => ({ ok: true, value })

function tx(tabId: string, statements = 0, busy = false): TxView {
  return { tabId, connectionId: 'c1', database: 'app', startedAt: 1, statements, busy }
}

/**
 * A fake Remote with a hand-fed watch stream: `push` answers the open stream's pending `next()` with one
 * event, `endStream` answers it with done (what a Host reload looks like from here).
 */
function fakeTxApi(options: { beginError?: string; commitError?: string; transactions?: readonly TxView[] } = {}) {
  const calls: string[] = []
  let pending: ((result: IteratorResult<TxEvent>) => void) | undefined
  const fake = {
    calls,
    push(event: TxEvent) { const resolve = pending; pending = undefined; resolve?.({ value: event, done: false }) },
    endStream() { const resolve = pending; pending = undefined; resolve?.({ value: undefined as never, done: true }) },
    async beginTx(tabId: string, connectionId: string, database: string | null) {
      calls.push(`begin:${tabId}:${connectionId}:${database ?? ''}`)
      if (options.beginError !== undefined) return { ok: false, error: { code: options.beginError, message: 'no' } }
      return ok(tx(tabId))
    },
    async commitTx(tabId: string) {
      calls.push(`commit:${tabId}`)
      if (options.commitError !== undefined) return { ok: false, error: { code: options.commitError, message: 'no' } }
      return ok(undefined)
    },
    async rollbackTx(tabId: string) { calls.push(`rollback:${tabId}`); return ok(undefined) },
    async transactions() { return ok(options.transactions ?? []) },
    watch(signal: AbortSignal) {
      calls.push('watch')
      return {
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise<IteratorResult<TxEvent>>((resolve) => {
              pending = resolve
              signal.addEventListener('abort', () => { if (pending === resolve) resolve({ value: undefined as never, done: true }) }, { once: true })
            }),
            async return() { return { value: undefined as never, done: true } },
          }
        },
      }
    },
  }
  return { api: fake as unknown as DatabaseApi, fake }
}

/** Lets the store's stream loop apply what was pushed. */
async function settled(): Promise<void> { await new Promise((resolve) => setImmediate(resolve)) }

test('transactions: the watch stream replaces the mirror from each snapshot and records how a lease ended', async () => {
  const { api, fake } = fakeTxApi()
  const store = createTransactionsStore(api, { pause: async () => undefined, now: () => 42 })
  store.start()
  assert.equal(store.watching(), true)
  await settled()
  assert.ok(fake.calls.includes('watch'))
  assert.equal(store.of('tab-1'), undefined)
  fake.push({ type: 'tx/begun', tx: tx('tab-1'), snapshot: [tx('tab-1')] })
  await settled()
  assert.deepEqual(store.of('tab-1'), tx('tab-1'))
  fake.push({ type: 'tx/changed', tx: tx('tab-1', 1), snapshot: [tx('tab-1', 1)] })
  await settled()
  assert.equal(store.of('tab-1')!.statements, 1)
  fake.push({ type: 'tx/rolled-back', tabId: 'tab-1', connectionId: 'c1', snapshot: [] })
  await settled()
  assert.equal(store.of('tab-1'), undefined)
  assert.deepEqual(store.getSnapshot().outcomes['tab-1'], { kind: 'rolled-back', at: 42 })
  store.dispose()
  assert.equal(store.watching(), false)
})

test('transactions: manual mode opens the lease before a run; the run then carries the tab id', async () => {
  const { api, fake } = fakeTxApi()
  let runRequest: { tabId?: string } | undefined
  const workbenchApi = {
    ...api,
    async listConnections() { return ok([{ id: 'c1', name: 'test', engine: 'mysql', flavor: 'native', host: 'h', port: 1, user: 'u', database: 'app', auth: { kind: 'none' }, credentialConfigured: true, tls: 'disabled', readOnly: false, revision: 1 }]) },
    async connect() { return ok({ state: 'connected', info: { product: 'MySQL', version: '8.4.0', flavor: 'native', supported: true, minimumVersion: '8.0', stringEscapes: 'backslash' } }) },
    async connectionStates() { return ok({}) },
    async disconnect() { return ok(undefined) },
    run(req: { tabId?: string }) {
      runRequest = req
      return { [Symbol.asyncIterator]: () => ({ next: async () => ({ value: undefined as never, done: true }) }) }
    },
  } as unknown as DatabaseApi
  const workbench = createWorkbench(workbenchApi)
  await workbench.connections.load()
  await workbench.connections.select('c1')
  const tabId = workbench.editor.addTab()
  assert.equal(workbench.transactions.isManual(tabId), false)
  await workbench.runSql('c1', 'SELECT 1', tabId, 'app')
  assert.equal(fake.calls.some((call) => call.startsWith('begin:')), false, 'auto-commit: no lease')
  assert.equal(runRequest!.tabId, tabId)
  await workbench.transactions.setAutoCommit(tabId, false)
  assert.equal(workbench.transactions.isManual(tabId), true)
  await workbench.runSql('c1', 'UPDATE t SET x = 1', tabId, 'app')
  assert.ok(fake.calls.includes(`begin:${tabId}:c1:app`), 'manual mode opens the lease first')
  assert.equal(workbench.transactions.of(tabId)?.tabId, tabId)
  await workbench.runSql('c1', 'SELECT 2', tabId, 'app')
  assert.equal(fake.calls.filter((call) => call.startsWith('begin:')).length, 1, 'a held lease is reused, not begun again')
  // Closing the tab rolls its transaction back and forgets the mode.
  await workbench.closeTab(tabId)
  assert.ok(fake.calls.includes(`rollback:${tabId}`))
  assert.equal(workbench.transactions.of(tabId), undefined)
  assert.equal(workbench.transactions.isManual(tabId), false)
  assert.equal(workbench.editor.getSnapshot().tabs.some((tab) => tab.id === tabId), false)
  workbench.dispose()
})

test('transactions: a begin that fails records the error; a failed commit keeps the lease and the manual mode', async () => {
  const { api } = fakeTxApi({ beginError: 'database/tx-busy' })
  const store = createTransactionsStore(api, { pause: async () => undefined })
  assert.equal(await store.begin('tab-1', 'c1', 'app'), undefined)
  assert.equal(store.getSnapshot().error?.code, 'database/tx-busy')
  store.dispose()
  const failing = fakeTxApi({ commitError: 'database/tx-uncertain' })
  const second = createTransactionsStore(failing.api, { pause: async () => undefined })
  await second.begin('tab-1', 'c1', null)
  await second.setAutoCommit('tab-1', false)
  await second.setAutoCommit('tab-1', true)
  assert.equal(second.getSnapshot().error?.code, 'database/tx-uncertain')
  assert.equal(second.of('tab-1')?.tabId, 'tab-1', 'the lease is still held after a failed commit')
  assert.equal(second.isManual('tab-1'), true, 'the mode stays manual so the user can retry or roll back')
  second.dispose()
})

test('transactions: a stream that ends is reopened after the pause, and the mirror catches up from transactions()', async () => {
  const { api, fake } = fakeTxApi({ transactions: [tx('tab-9', 3)] })
  let pauses = 0
  const store = createTransactionsStore(api, { pause: async () => { pauses += 1 } })
  store.start()
  await settled()
  assert.deepEqual(store.of('tab-9'), tx('tab-9', 3), 'the initial list fills the mirror')
  fake.endStream()
  await settled()
  await settled()
  assert.equal(pauses, 1, 'the store waited once before reopening')
  assert.equal(fake.calls.filter((call) => call === 'watch').length, 2, 'the stream was reopened')
  fake.push({ type: 'tx/begun', tx: tx('tab-1'), snapshot: [tx('tab-1')] })
  await settled()
  assert.equal(store.of('tab-1')?.tabId, 'tab-1')
  assert.equal(store.of('tab-9'), undefined, 'a snapshot replaces the mirror')
  store.dispose()
})
