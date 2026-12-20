import assert from 'node:assert/strict'
import test from 'node:test'
import {
  bindingKey,
  callerFromAuthenticatedPeer,
  callerFromToolInvocation,
  callerKey,
  keySegment,
  rejectCallerAndTargetFields,
  requireAgent,
  requireOwner,
  SessionBindings,
  type Caller,
} from '../../src/host/domain/authorization.ts'
import { DomainError } from '../../src/shared/index.ts'

const owner = () => callerFromAuthenticatedPeer({ principal: { kind: 'owner', id: 'local-user' } })
const agentFor = (id: string) => callerFromToolInvocation({ agent: { id } })

test('R1: only an authenticated owner peer can obtain an owner caller', () => {
  const caller = owner()
  assert.equal(requireOwner(caller).principalId, 'local-user')
  assert.equal(callerKey(caller), 'owner:local-user')
  assert.throws(
    () => callerFromAuthenticatedPeer({ principal: { kind: 'paired-browser' } }),
    (error: unknown) => error instanceof DomainError && error.code === 'database/permission-denied',
  )
})

test('R1: an Agent caller cannot impersonate the owner, and a plain object cannot forge a caller', () => {
  const agent = agentFor('session-1')
  assert.throws(() => requireOwner(agent), /restricted to the owner workbench/)
  assert.throws(() => requireAgent(owner()), /restricted to database tools/)
  const forged = { kind: 'owner', principalId: 'local-user' } as unknown as Caller
  assert.throws(() => requireOwner(forged), /restricted to the owner workbench/)
  assert.throws(() => callerKey(forged), /not issued by the Host/)
})

test('R1: Agent identity comes from ToolRunContext, never from tool arguments', () => {
  const agent = callerFromToolInvocation({ agent: { id: 'session-1' } })
  assert.equal(agent.agentId, 'session-1')
  assert.equal(agent.sessionId, 'session-1')
  assert.throws(() => callerFromToolInvocation({}), /Host-owned agent identity/)
  for (const field of ['origin', 'connectionId', 'sessionId', 'agentId', 'txId']) {
    assert.throws(
      () => rejectCallerAndTargetFields({ sql: 'SELECT 1', [field]: 'injected' }),
      (error: unknown) => error instanceof DomainError && error.code === 'database/invalid-request',
      field,
    )
  }
  assert.doesNotThrow(() => rejectCallerAndTargetFields({ sql: 'SELECT 1', maxRows: 20 }))
})

test('R1/P3: a conversation is bound to one connection and cannot be rebound', () => {
  const bindings = new SessionBindings()
  bindings.bind('session-1', 'conn-a')
  assert.equal(bindings.targetFor(agentFor('session-1')), 'conn-a')
  assert.equal(bindings.connectionOf('session-2'), undefined)
  assert.throws(() => bindings.bind('session-1', 'conn-b'), /cannot be rebound/)

  assert.throws(
    () => bindings.targetFor(agentFor('session-2')),
    (error: unknown) => error instanceof DomainError && error.code === 'database/connection-not-bound',
  )
  assert.throws(() => bindings.targetFor(owner()), /restricted to database tools/)

  bindings.bind('session-2', 'conn-b')
  assert.equal(bindings.targetFor(agentFor('session-1')), 'conn-a')
  assert.equal(bindings.targetFor(agentFor('session-2')), 'conn-b')
})

test('D21 (M3 finding 51): the binding key is a path-safe record key for any ids, one key per (session, connection)', () => {
  // DSH's per-record unit turns a key into `<key>.json` and refuses anything outside [a-zA-Z0-9_-]
  // (`@deepseek-ai/dsh-storage` backend contract). The ids DSH issues pass through unchanged.
  assert.equal(
    bindingKey('session-1b40d56d-3e9a-4986-9080-51b0f4b2ce8c', '94189eb6-fc38-4f93-9938-38a2ca78342f'),
    'session-1b40d56d-3e9a-4986-9080-51b0f4b2ce8c__94189eb6-fc38-4f93-9938-38a2ca78342f',
  )
  // Session ids are DSH's to shape (dash-less uuids, `webhook-…`, ACP agent ids…) and could be anything.
  const foreign = [
    'session-1', 'session1b40d56d3e9a4986908051b0f4b2ce8c', '1b40d56d-3e9a-4986-9080-51b0f4b2ce8c', 'webhook-1', 'cua-mcp-1',
    'main-session-1', 'a:b', 'x/y', '..', '.', '_', '__', '_5f', 'a_5f', '5f__b', '会话', 'é', '😀', 'a b', 'a\tb', '',
  ]
  const SAFE = /^[a-zA-Z0-9_-]+$/
  const keys = new Set<string>()
  for (const sessionId of foreign) {
    for (const connectionId of foreign) {
      const key = bindingKey(sessionId, connectionId)
      assert.match(key, SAFE, `unsafe key for ${JSON.stringify([sessionId, connectionId])}`)
      assert.ok(!keys.has(key), `collision: ${JSON.stringify([sessionId, connectionId])}`)
      keys.add(key)
    }
    // A pre-D21 row is keyed by the session id alone; an escaped id never grows the two-underscore separator.
    assert.notEqual(bindingKey(sessionId, 'c'), keySegment(sessionId))
  }
  assert.equal(keys.size, foreign.length * foreign.length)
  // Escapes are four hex digits of the UTF-16 code unit, so `_5f` in an id and an escaped underscore stay apart.
  assert.equal(keySegment('a_5f'), 'a_005f5f')
  assert.equal(keySegment('_'), '_005f')
  assert.equal(keySegment('a:b'), 'a_003ab')
})
