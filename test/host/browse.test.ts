/**
 * Browsing (搴?/ 琛?/ 浼氳瘽) over BrowseConnections: connect / disconnect hold one connection per saved
 * record, reads without one use a transient connection, a broken connection is dropped, and the service
 * gates every browse entry behind the owner check. Deleting a connection also drops the browse
 * connection and the credential nobody else references.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DomainError } from '../../src/shared/index.ts'
import { BrowseConnections, ConnectionRegistry, callerFromAuthenticatedPeer, callerFromToolInvocation, deriveRowIdentity } from '../../src/host/domain/index.ts'
import { likePattern } from '../../src/host/ports/index.ts'
import { FAKE_BROWSE, FakeAdapter, FakeCredentials, InMemoryConnectionStore, TEST_INPUT, TEST_RECORD, makeHarness } from '../helpers/fakes.ts'

const OWNER = callerFromAuthenticatedPeer({ principal: { kind: 'owner' } })
const ORDERS = { database: 'app', table: 'orders' } as const

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try { await promise; return 'resolved' } catch (error) { return (error as DomainError).code ?? String(error) }
}

async function browseWith(adapter: FakeAdapter): Promise<BrowseConnections> {
  const store = new InMemoryConnectionStore()
  await store.put(TEST_RECORD)
  const registry = new ConnectionRegistry({ store, credentials: new FakeCredentials({ DC_DB_TEST_PASSWORD: 'x' }), adapters: { resolve: () => adapter } })
  return new BrowseConnections({ open: async (id) => registry.open(await registry.get(id)) })
}

test('browse: connect holds one connection with its serverInfo, reconnect reuses it, disconnect closes it', async () => {
  const adapter = new FakeAdapter([], {}, FAKE_BROWSE)
  const held = await browseWith(adapter)
  assert.deepEqual(held.state('c1'), { state: 'disconnected' })
  const state = await held.connect('c1')
  assert.equal(state.state, 'connected')
  assert.equal(state.info?.version, '8.4.13')
  assert.equal(state.info?.product, 'MySQL')
  assert.equal(adapter.connections.length, 1)
  await held.connect('c1')
  assert.equal(adapter.connections.length, 1, 'reconnect reuses the held connection')
  assert.deepEqual(held.states(), { c1: { state: 'connected', info: state.info } })
  await held.disconnect('c1')
  assert.equal(adapter.connections[0]?.closed, true)
  assert.deepEqual(held.state('c1'), { state: 'disconnected' })
  assert.deepEqual(held.states(), {})
})

test('browse: reads over a held connection reuse it; reads without one use a transient connection that is closed', async () => {
  const adapter = new FakeAdapter([], {}, FAKE_BROWSE)
  const held = await browseWith(adapter)
  const databases = await held.listDatabases('c1')
  assert.deepEqual(databases.map((database) => database.name), ['information_schema', 'mysql', 'app'])
  assert.equal(adapter.connections.length, 1)
  assert.equal(adapter.connections[0]?.closed, true, 'transient connection closed after the read')
  await held.connect('c1')
  assert.equal(adapter.connections.length, 2)
  assert.deepEqual(await held.listTables('c1', 'app'), FAKE_BROWSE.tables.app)
  assert.equal((await held.listSessions('c1')).length, 1)
  assert.equal(adapter.connections.length, 2, 'held connection reused')
  assert.equal(adapter.connections[1]?.closed, false)
  await held.shutdown()
  assert.equal(adapter.connections[1]?.closed, true)
})

test('browse: two gestures connecting the same row at once open one connection', async () => {
  const adapter = new FakeAdapter([], {}, FAKE_BROWSE)
  const held = await browseWith(adapter)
  const [first, second] = await Promise.all([held.connect('c1'), held.connect('c1')])
  assert.equal(first.state, 'connected')
  assert.equal(second.state, 'connected')
  assert.equal(adapter.connections.length, 1)
})

test('browse: a failed connect reports the error and leaks nothing; a broken held connection is dropped', async () => {
  const adapter = new FakeAdapter([], {}, { ...FAKE_BROWSE, databases: new DomainError('database/driver', 'lost', { code: 'PROTOCOL_CONNECTION_LOST' }) })
  const held = await browseWith(adapter)
  const failed = await held.connect('missing')
  assert.equal(failed.state, 'error')
  assert.equal(failed.error?.code, 'database/connection-not-found')
  assert.equal(adapter.connections.length, 0)
  await held.connect('c1')
  assert.equal(held.state('c1').state, 'connected')
  assert.equal(await codeOf(held.listDatabases('c1')), 'database/driver')
  assert.deepEqual(held.state('c1'), { state: 'disconnected' }, 'the broken connection is closed and forgotten')
  assert.equal(adapter.connections[0]?.closed, true)
  // A read error that says nothing about the connection keeps it held.
  const adapter2 = new FakeAdapter([], {}, { ...FAKE_BROWSE, sessions: new DomainError('database/permission-denied', 'no PROCESS', {}) })
  const held2 = await browseWith(adapter2)
  await held2.connect('c1')
  assert.equal(await codeOf(held2.listSessions('c1')), 'database/permission-denied')
  assert.equal(held2.state('c1').state, 'connected')
  assert.equal(adapter2.connections[0]?.closed, false)
})

test('browse: a product without the facet answers database/unsupported; an empty database name is invalid-request', async () => {
  const held = await browseWith(new FakeAdapter())
  assert.equal(await codeOf(held.listDatabases('c1')), 'database/unsupported')
  assert.equal(await codeOf(held.listSessions('c1')), 'database/unsupported')
  const withFacets = await browseWith(new FakeAdapter([], {}, FAKE_BROWSE))
  assert.equal(await codeOf(withFacets.listTables('c1', '  ')), 'database/invalid-request')
  assert.equal(await codeOf(withFacets.listTables('c1', 'nope')), 'database/invalid-request')
})

test('browse: describeTable adds the row-identity rule to the adapter facts, getDdl returns the server text; bad refs and unknown tables are rejected', async () => {
  const adapter = new FakeAdapter([], {}, FAKE_BROWSE)
  const held = await browseWith(adapter)
  const description = await held.describeTable('c1', ORDERS)
  assert.equal(description.columns.length, 3)
  assert.equal(description.columns[0]?.primaryKeyPosition, 1)
  assert.equal(description.columns[2]?.nullable, true)
  assert.equal(description.foreignKeys[0]?.referencesTable, 'customers')
  assert.equal(description.rowIdentity, 'primary-key')
  assert.equal(adapter.connections.length, 1)
  assert.equal(adapter.connections[0]?.closed, true, 'transient connection closed after the read')
  assert.match(await held.getDdl('c1', ORDERS), /^CREATE TABLE `orders`/)
  assert.equal(await codeOf(held.describeTable('c1', { database: 'app', table: 'nope' })), 'database/object-not-found')
  assert.equal(await codeOf(held.describeTable('c1', { database: ' ', table: 'orders' })), 'database/invalid-request')
  assert.equal(await codeOf(held.describeTable('c1', { database: 'app', table: '' })), 'database/invalid-request')
  assert.equal(await codeOf(held.describeTable('c1', null as never)), 'database/invalid-request')
  assert.equal(await codeOf(held.getDdl('c1', { database: '', table: 'orders' })), 'database/invalid-request')
  assert.equal(await codeOf((await browseWith(new FakeAdapter())).describeTable('c1', ORDERS)), 'database/unsupported')
  assert.equal(await codeOf((await browseWith(new FakeAdapter())).getDdl('c1', ORDERS)), 'database/unsupported')
  // A read that says the held connection is broken drops it, like the list reads do.
  const broken = await browseWith(new FakeAdapter([], {}, { ...FAKE_BROWSE, descriptions: { 'app.orders': new DomainError('database/driver', 'lost', { code: 'PROTOCOL_CONNECTION_LOST' }) } }))
  await broken.connect('c1')
  assert.equal(await codeOf(broken.describeTable('c1', ORDERS)), 'database/driver')
  assert.deepEqual(broken.state('c1'), { state: 'disconnected' })
})

test('deriveRowIdentity: only enforced NOT NULL keys locate rows; views and key-less tables are none', () => {
  const column = (name: string, nullable: boolean) => ({ name, ordinal: 1, type: 'int', nullable, defaultValue: null, extra: '', comment: '' })
  const index = (name: string, kind: 'primary' | 'unique', columns: string[]) => ({ name, kind, method: 'BTREE', columns, comment: '' })
  const base = { database: 'app', table: 't', kind: 'table' as const, comment: '', foreignKeys: [] }
  assert.equal(deriveRowIdentity({ ...base, columns: [], indexes: [] }), 'none')
  assert.equal(deriveRowIdentity({ ...base, columns: [column('a', true)], indexes: [index('uq', 'unique', ['a'])] }), 'none', 'nullable unique key repeats NULL')
  assert.equal(deriveRowIdentity({ ...base, columns: [column('a', false)], indexes: [index('uq', 'unique', ['a'])] }), 'unique-key')
  assert.equal(deriveRowIdentity({ ...base, columns: [column('a', false)], indexes: [index('PRIMARY', 'primary', ['a'])] }), 'primary-key')
  assert.equal(deriveRowIdentity({ ...base, columns: [column('a', false), column('b', true)], indexes: [index('uq', 'unique', ['a', 'b'])] }), 'none', 'one nullable member is enough to disqualify')
  assert.equal(deriveRowIdentity({ ...base, columns: [column('a', false)], indexes: [index('PRIMARY', 'primary', ['zzz'])] }), 'none', 'a key over unknown columns is no identity')
  assert.equal(deriveRowIdentity({ ...base, kind: 'view', columns: [column('a', false)], indexes: [index('PRIMARY', 'primary', ['a'])] }), 'none')
  assert.equal(deriveRowIdentity({ ...base, columns: [column('a', false)], indexes: [{ ...index('uq', 'unique', ['a']), partial: true }] }), 'none', 'a prefix / partial index is unique only within its part (M3)')
})

test('service: every browse entry is owner-only and reports the resulting state', async () => {
  const { service, adapter } = await makeHarness({ browse: FAKE_BROWSE })
  const forged = { kind: 'owner', principalId: 'owner' } as unknown as typeof OWNER
  for (const call of [
    () => service.connect(forged, 'c1'),
    () => service.disconnect(forged, 'c1'),
    () => service.connectionStates(forged),
    () => service.listDatabases(forged, 'c1'),
    () => service.listTables(forged, 'c1', 'app'),
    () => service.describeTable(forged, 'c1', ORDERS),
    () => service.getDdl(forged, 'c1', ORDERS),
    () => service.listDbSessions(forged, 'c1'),
  ]) assert.equal(await codeOf(call()), 'database/permission-denied')
  assert.equal(adapter.connections.length, 0, 'nothing opened for a forged caller')
  assert.equal((await service.connect(OWNER, 'c1')).state, 'connected')
  assert.deepEqual(await service.connectionStates(OWNER), { c1: { state: 'connected', info: (await service.connect(OWNER, 'c1')).info } })
  assert.deepEqual((await service.listDatabases(OWNER, 'c1')).length, 3)
  assert.equal((await service.listTables(OWNER, 'c1', 'app'))[0]?.name, 'orders')
  assert.equal((await service.describeTable(OWNER, 'c1', ORDERS)).rowIdentity, 'primary-key')
  assert.match(await service.getDdl(OWNER, 'c1', ORDERS), /^CREATE TABLE/)
  assert.equal((await service.listDbSessions(OWNER, 'c1'))[0]?.id, 7)
  assert.equal(adapter.connections.length, 1, 'all reads went over the held connection')
  await service.disconnect(OWNER, 'c1')
  assert.deepEqual(await service.connectionStates(OWNER), {})
  assert.equal(adapter.connections[0]?.closed, true)
})

test('service: deleting or editing a connection drops its browse connection; delete also removes an unshared credential', async () => {
  const { service, adapter, credentials } = await makeHarness({ browse: FAKE_BROWSE })
  await service.connect(OWNER, 'c1')
  await service.saveConnection(OWNER, { ...TEST_INPUT, id: 'c1', name: 'renamed' })
  assert.equal(adapter.connections[0]?.closed, true, 'editing drops the held connection')
  assert.deepEqual(await service.connectionStates(OWNER), {})
  await service.connect(OWNER, 'c1')
  assert.equal(adapter.connections.length, 2)
  await service.deleteConnection(OWNER, 'c1')
  assert.equal(adapter.connections[1]?.closed, true, 'deleting drops the held connection')
  assert.deepEqual(credentials.removed, ['DC_DB_TEST_PASSWORD'])
  assert.equal(credentials.values.has('DC_DB_TEST_PASSWORD'), false)
  assert.equal(await codeOf(service.connect(OWNER, 'c1')), 'resolved')
  assert.equal((await service.connect(OWNER, 'c1')).state, 'error')
})

test('registry: delete keeps a credential another connection still references, and never touches auth none', async () => {
  const store = new InMemoryConnectionStore()
  const credentials = new FakeCredentials({ DC_DB_SHARED_PASSWORD: 'x' })
  const registry = new ConnectionRegistry({ store, credentials, adapters: { resolve: () => new FakeAdapter() }, newId: () => Math.random().toString(36).slice(2) })
  const shared = { ...TEST_INPUT, auth: { kind: 'env' as const, passwordRef: 'DC_DB_SHARED_PASSWORD' } }
  const first = await registry.save({ ...shared, name: 'one' })
  await registry.save({ ...shared, name: 'two' })
  await registry.save({ ...TEST_INPUT, name: 'three', auth: { kind: 'none' } })
  await registry.delete(first.id)
  assert.deepEqual(credentials.removed, [], 'shared reference kept')
  const three = (await registry.list()).find((item) => item.name === 'three')
  assert.ok(three !== undefined)
  await registry.delete(three.id)
  assert.deepEqual(credentials.removed, [], 'auth none has nothing to remove')
  const two = (await registry.list()).find((item) => item.name === 'two')
  assert.ok(two !== undefined)
  await registry.delete(two.id)
  assert.deepEqual(credentials.removed, ['DC_DB_SHARED_PASSWORD'])
})

/* ---------- M4 round 6: object search (D28) ---------- */

test('search: the facet is optional — a product without it answers database/unsupported; a held connection is reused and a transient one closed', async () => {
  const adapter = new FakeAdapter([], {}, FAKE_BROWSE)
  const held = await browseWith(adapter)
  assert.equal(await codeOf((await browseWith(new FakeAdapter())).searchObjects('c1', 'ord', { limit: 200 })), 'database/unsupported')
  const hits = await held.searchObjects('c1', 'ord', { limit: 200 })
  assert.deepEqual(hits, FAKE_BROWSE.search!.ord)
  assert.equal(adapter.connections.length, 1)
  assert.equal(adapter.connections[0]?.closed, true, 'transient connection closed after the read')
  assert.equal(await codeOf(held.searchObjects('c1', '  ', { limit: 200 })), 'database/invalid-request')
  await held.connect('c1')
  await held.searchObjects('c1', 'ord', { limit: 1 })
  assert.equal(adapter.connections.length, 2, 'the held connection is reused')
  assert.deepEqual(adapter.connections[1]?.searchCalls, [{ text: 'ord', limit: 1 }], 'the adapter sees the text and the limit as given')
})

test('service.searchObjects: owner-only; text trimmed and 2–200 chars; limit validated, clamped to 200 and 200 by default; a broken connection is dropped', async () => {
  const { service, adapter } = await makeHarness({ browse: FAKE_BROWSE })
  const agent = callerFromToolInvocation({ agent: { id: 'session-1' } })
  assert.equal(await codeOf(service.searchObjects(agent, 'c1', { text: 'ord' })), 'database/permission-denied')
  assert.equal(adapter.connections.length, 0, 'nothing opened for an agent caller')
  for (const req of [{ text: '' }, { text: '  o  ' }, { text: 'x'.repeat(201) }, { text: 5 }, {}]) {
    assert.equal(await codeOf(service.searchObjects(OWNER, 'c1', req as never)), 'database/invalid-request', JSON.stringify(req))
  }
  assert.equal(await codeOf(service.searchObjects(OWNER, 'c1', null as never)), 'database/invalid-request')
  for (const limit of [0, -1, 1.5, '10']) {
    assert.equal(await codeOf(service.searchObjects(OWNER, 'c1', { text: 'ord', limit } as never)), 'database/invalid-request', `limit ${String(limit)}`)
  }
  assert.equal(await codeOf(service.searchObjects(OWNER, 'nope', { text: 'ord' })), 'database/connection-not-found')
  assert.equal(adapter.connections.length, 0, 'shape refusals happen before a dial')
  assert.deepEqual(await service.searchObjects(OWNER, 'c1', { text: '  ord  ', limit: 5 }), FAKE_BROWSE.search!.ord)
  assert.deepEqual(adapter.connections[0]?.searchCalls, [{ text: 'ord', limit: 5 }], 'trimmed, limit as given')
  await service.searchObjects(OWNER, 'c1', { text: 'ord', limit: 5_000 })
  assert.equal(adapter.connections[1]?.searchCalls[0]?.limit, 200, 'clamped to the cap')
  await service.searchObjects(OWNER, 'c1', { text: 'ord' })
  assert.equal(adapter.connections[2]?.searchCalls[0]?.limit, 200, 'the default is the cap')
  assert.deepEqual(await service.searchObjects(OWNER, 'c1', { text: 'nothing matches' }), [], 'no hit is an empty list, not an error')
  // A read that says the held connection is broken drops it, like the other list reads do.
  const broken = await makeHarness({ browse: { ...FAKE_BROWSE, search: { ord: new DomainError('database/driver', 'lost', { code: 'PROTOCOL_CONNECTION_LOST' }) } } })
  await broken.service.connect(OWNER, 'c1')
  assert.equal(await codeOf(broken.service.searchObjects(OWNER, 'c1', { text: 'ord' })), 'database/driver')
  assert.deepEqual(await broken.service.connectionStates(OWNER), {})
})

test('likePattern: a substring search with %, _ and the escape character itself made literal; the escape is the caller\'s', () => {
  assert.equal(likePattern('orders', '!'), '%orders%')
  assert.equal(likePattern('a_b', '!'), '%a!_b%')
  assert.equal(likePattern('50%', '\\'), '%50\\%%')
  assert.equal(likePattern('a!b', '!'), '%a!!b%', 'the escape character is escaped first')
  assert.equal(likePattern('a\\b', '\\'), '%a\\\\b%')
  assert.equal(likePattern('%%_!!', '!'), '%!%!%!_!!!!%', 'the escape character is doubled first, so nothing later can be mistaken for an escape')
  assert.equal(likePattern('', '!'), '%%', 'an empty text matches everything — which is why the Domain insists on two characters')
})
