import test from 'node:test'
import assert from 'node:assert/strict'
import { createConnectionsStore } from '../packages/data-center/src/client/store/connectionsStore.ts'
import type { ConnectionSessionView, ConnectionView } from '../packages/data-center/src/shared/types.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (cause: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const connection = (id: string): ConnectionView => ({
  id: id as ConnectionView['id'], name: `连接 ${id}`, driverId: 'drv', productId: 'prod', options: {}, secretStatus: [], readOnly: false, color: 'neutral',
  revision: 2, createdAt: 0, updatedAt: 0, driverInstalled: true,
})
const session = (id: string, generation = 'g1'): ConnectionSessionView => ({ connectionId: id as ConnectionView['id'], state: 'connected', generationId: generation, connectedAt: 1, lastUsedAt: 1, expiresAt: 9, busy: false })

function harness() {
  const pendingConnects = new Map<string, ReturnType<typeof deferred<ConnectionSessionView>>>()
  const disconnects: string[] = []
  const api = {
    bootstrap: async () => { throw new Error('unused') },
    listConnections: async () => [] as readonly ConnectionView[],
    listConnectionSessions: async () => [] as readonly ConnectionSessionView[],
    connectConnection: (id: string) => { const d = deferred<ConnectionSessionView>(); pendingConnects.set(id, d); return d.promise },
    disconnectConnection: async (id: string) => { disconnects.push(id) },
  }
  const ui = { confirm: async () => true, notify: () => undefined }
  const store = createConnectionsStore({ api: api as never, ui })
  store.store.set({ ...store.store.get(), connections: [connection('a'), connection('b')] })
  return { store, pendingConnects, disconnects }
}

test('a late connect response cannot resurrect a session that disconnect already removed', async () => {
  const { store, pendingConnects, disconnects } = harness()
  const connecting = store.connect('a')
  // A second connect while the first is in flight shares it instead of issuing another RPC.
  assert.equal(store.connect('a'), connecting)
  assert.equal(store.store.get().connecting['a'], true)
  const disconnecting = store.disconnect('a')
  await Promise.resolve()
  await Promise.resolve()
  pendingConnects.get('a')!.resolve(session('a'))
  assert.equal(await connecting, false)
  await disconnecting
  assert.deepEqual(disconnects, ['a'])
  assert.equal(store.sessionOf('a'), undefined)
  assert.equal(store.store.get().connecting['a'], undefined)
})

test('a connect that settles before disconnect is applied, and disconnect then clears it', async () => {
  const { store, pendingConnects } = harness()
  const connecting = store.connect('b')
  pendingConnects.get('b')!.resolve(session('b', 'g7'))
  assert.equal(await connecting, true)
  assert.equal(store.sessionOf('b')?.generationId, 'g7')
  await store.disconnect('b')
  assert.equal(store.sessionOf('b'), undefined)
  assert.equal(store.store.get().sessions['b'], undefined)
})

test('an unchanged session poll keeps the record identity; a changed one replaces only the changed entry', async () => {
  const { store } = harness()
  let items: readonly ConnectionSessionView[] = [session('a'), session('b')]
  const api = { listConnectionSessions: async () => items }
  const polled = createConnectionsStore({ api: { ...api, connectConnection: async () => { throw new Error('unused') } } as never, ui: { confirm: async () => true, notify: () => undefined } })
  await polled.refreshSessions()
  const first = polled.store.get().sessions
  const sessionA = first['a']
  await polled.refreshSessions()
  assert.equal(polled.store.get().sessions, first)
  assert.equal(polled.store.get().sessions['a'], sessionA)
  items = [session('a'), { ...session('b'), lastUsedAt: 2 }]
  await polled.refreshSessions()
  const third = polled.store.get().sessions
  assert.notEqual(third, first)
  assert.equal(third['a'], sessionA)
  assert.notEqual(third['b'], first['b'])
  void store
})

test('a connect failure is recorded on the connection and cleared by the next successful connect', async () => {
  const { store, pendingConnects } = harness()
  const failing = store.connect('a')
  pendingConnects.get('a')!.reject(Object.assign(new Error('口令错误'), { code: 'database/credentials-unavailable' }))
  assert.equal(await failing, false)
  assert.equal(store.store.get().errors['a']?.code, 'database/credentials-unavailable')
  const ok = store.connect('a')
  pendingConnects.get('a')!.resolve(session('a'))
  assert.equal(await ok, true)
  assert.equal(store.store.get().errors['a'], undefined)
})
