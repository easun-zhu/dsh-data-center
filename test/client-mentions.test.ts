import test from 'node:test'
import assert from 'node:assert/strict'
import { createConnectionMentionSource, mentionRef, mentionText, parseMentionQuery, parseMentionRef, serializeMention } from '../packages/data-center/src/client/workbench/mentions.ts'
import type { ConnectionView, SessionBindingInput, SessionBindingRecord, TargetSnapshot } from '../packages/data-center/src/shared/types.ts'

const connection = {
  id: 'conn-1', name: '演示 库', revision: 3, productId: 'sqlite', driverId: 'sqlite', options: { path: '/tmp/demo.sqlite' },
  readOnly: false, color: 'neutral', secretStatus: [], driverInstalled: true, createdAt: 0, updatedAt: 0,
} as unknown as ConnectionView

test('connection mention text/ref grammar round-trips and model serialization carries target coordinates', () => {
  assert.equal(mentionText('演示 库'), '@"演示 库')
  assert.equal(mentionText('演示 库', 'main'), '@"演示 库/main')
  assert.equal(mentionRef('conn-1', null), 'conn-1')
  assert.deepEqual(parseMentionRef('conn-1/main'), { connectionId: 'conn-1', database: 'main' })
  assert.deepEqual(parseMentionQuery('演示 库/main'), { name: '演示 库', database: 'main' })
  assert.match(serializeMention([connection], 'conn-1/main'), /database connection "演示 库".*sqlite \/tmp\/demo\.sqlite, database main.*target/s)
})

test('@connection source filters connections, drills namespaces, and binds the picked target through v2', async () => {
  const bindings: SessionBindingRecord[] = []
  const inputs: SessionBindingInput[] = []
  const api = {
    listConnections: async () => [connection],
    listSessionBindings: async (sessionId: string) => bindings.filter((binding) => binding.sessionId === sessionId),
    // Namespace drill-down goes through the catalog store: a target snapshot first, then the (cached) list.
    getTargetSnapshot: async () => snapshot,
    listNamespaces: async () => ({ items: ['main', 'analytics'] }),
    listObjects: async () => ({ items: [] }),
    describeObject: async () => { throw new Error('unused') },
    listDrivers: async () => ({ apiVersion: 2, packs: [] }),
    bindSession: async (input: SessionBindingInput) => {
      inputs.push(input)
      const record: SessionBindingRecord = { schemaVersion: 1, sessionId: input.sessionId, connectionId: input.connectionId, namespace: input.namespace ?? [], role: input.role ?? (bindings.some((b) => b.role === 'primary') ? 'comparison' : 'primary'), boundAt: 1 }
      bindings.push(record); return record
    },
  }
  const source = createConnectionMentionSource({ api: api as never })
  const signal = new AbortController().signal
  const session = { sessionId: 'session-1' }
  source.warm(session); await Promise.resolve()
  const connections = await source.candidates(session, { query: '演示', signal })
  assert.equal(connections.length, 1)
  assert.equal(connections[0]?.value, 'conn-1')
  assert.equal(connections[0]?.drill, true)
  assert.deepEqual(source.onPick({ candidate: connections[0]!, session, action: 'drill' }), { text: '@"演示 库/', continue: true })
  const databases = await source.candidates(session, { query: '演示 库/an', signal })
  assert.deepEqual(databases.map((item) => item.name), ['analytics'])
  assert.equal(databases[0]?.value, 'conn-1/analytics')
  const outcome = source.onPick({ candidate: databases[0]!, session, action: 'pick' })
  assert.deepEqual(outcome?.insert, { source: 'dsh-data-center', ref: 'conn-1/analytics', label: '@"演示 库/analytics', clipboardText: '@"演示 库/analytics' })
  await Promise.resolve()
  assert.deepEqual(inputs, [{ sessionId: 'session-1', connectionId: 'conn-1', namespace: ['analytics'] }])
  const picked = await source.candidates(session, { query: '', signal })
  assert.equal(picked[0]?.hint, '主连接')
  assert.match(picked[0]?.description ?? '', /sqlite · \/tmp\/demo\.sqlite$/, 'addresses come from the manifest role hints (path role), not option key names')
  assert.match(await source.codec.serialize('conn-1/analytics', signal), /database analytics/)
})

const snapshot = {
  scope: { connectionId: 'conn-1', connectionRevision: 3, driverId: 'sqlite', productId: 'sqlite', driverVersion: '', namespace: [], access: 'read-write' },
  generationId: 'g1', connectionName: '演示 库', capabilities: {}, catalogEpoch: 1,
} as unknown as TargetSnapshot
