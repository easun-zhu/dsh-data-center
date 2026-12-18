import assert from 'node:assert/strict'
import test from 'node:test'
import {
  callerFromAuthenticatedPeer,
  callerFromToolInvocation,
  callerKey,
  rejectCallerAndTargetFields,
  requireAgent,
  requireOwner,
  SessionBindings,
  type Caller,
} from '../../src/host/domain/authorization.ts'
import { DomainError } from '../../src/host/domain/errors.ts'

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
