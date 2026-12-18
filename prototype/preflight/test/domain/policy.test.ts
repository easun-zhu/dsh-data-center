import assert from 'node:assert/strict'
import test from 'node:test'
import { callerFromAuthenticatedPeer, callerFromToolInvocation } from '../../src/host/domain/authorization.ts'
import {
  DEFAULT_AI_POLICY,
  PolicyService,
  decideAgent,
  decideManual,
  type AiPolicy,
  type PolicyDecision,
  type PolicyRepository,
} from '../../src/host/domain/policy.ts'

const owner = callerFromAuthenticatedPeer({ principal: { kind: 'owner', id: 'me' } })
const agent = callerFromToolInvocation({ agent: { id: 'session-1' } })
const policy = (patch: Partial<AiPolicy> = {}): AiPolicy => ({ ...DEFAULT_AI_POLICY, ...patch })
const statement = (categories: Parameters<typeof decideAgent>[0][number]['categories'], noWhere = false, locks = false) => ({
  categories,
  noWhere,
  locks,
})
const reasons = (decision: PolicyDecision) => decision.outcome === 'allow' ? [] : decision.reasons.map((r) => r.code)

test('R3: every AI write category is off by default; plain read is allowed', () => {
  for (const category of ['insert', 'update', 'delete', 'create', 'alter', 'drop', 'grant', 'call', 'maintain', 'other'] as const) {
    const decision = decideAgent([statement([category])], { readOnly: false }, policy())
    assert.equal(decision.outcome, 'deny', category)
  }
  assert.equal(decideAgent([statement(['read'])], { readOnly: true }, policy()).outcome, 'allow')
  assert.equal(decideAgent([statement([])], { readOnly: false }, policy()).outcome, 'deny')
  assert.equal(decideAgent([], { readOnly: false }, policy()).outcome, 'deny')
})

test('R1: enabled categories still ask when configured, and disabled categories reject the whole batch', () => {
  const allowed = policy({ allowUpdate: true })
  assert.equal(decideAgent([statement(['update'], false)], { readOnly: false }, allowed).outcome, 'ask')

  const auto = policy({ allowUpdate: true, confirmBeforeRun: false })
  assert.equal(decideAgent([statement(['update'], false)], { readOnly: false }, auto).outcome, 'allow')
  assert.deepEqual(reasons(decideAgent([statement(['update'], true)], { readOnly: false }, auto)), ['confirmation-no-where'])

  const autoNoWhereOff = policy({ allowUpdate: true, confirmBeforeRun: false, confirmNoWhere: false })
  assert.equal(decideAgent([statement(['update'], true)], { readOnly: false }, autoNoWhereOff).outcome, 'allow')

  const mixed = decideAgent([statement(['read']), statement(['delete'])], { readOnly: false }, allowed)
  assert.equal(mixed.outcome, 'deny')
  assert.ok(reasons(mixed).every((reason) => reason === 'switch-off'))

  const multiple = decideAgent([statement(['insert', 'update'])], { readOnly: false }, policy({ allowInsert: true }))
  assert.equal(multiple.outcome, 'deny')

  // REPLACE needs both switches.
  assert.equal(decideAgent([statement(['delete', 'insert'])], { readOnly: false }, policy({ allowDelete: true })).outcome, 'deny')
  assert.equal(decideAgent([statement(['delete', 'insert'])], { readOnly: false }, policy({ allowDelete: true, allowInsert: true })).outcome, 'ask')
})

test('R1: connection read-only outranks enabled switches; raw transaction control is always denied for agents', () => {
  const allowAll = policy({
    allowInsert: true, allowUpdate: true, allowDelete: true, allowCreate: true, allowAlter: true,
    allowDrop: true, allowGrant: true, allowCall: true, allowMaintain: true, allowOther: true,
    confirmBeforeRun: false,
  })
  const readOnly = decideAgent([statement(['update'])], { readOnly: true }, allowAll)
  assert.equal(readOnly.outcome, 'deny')
  assert.deepEqual(reasons(readOnly), ['connection-readonly'])
  assert.equal(decideAgent([statement(['transaction-control'])], { readOnly: false }, allowAll).outcome, 'deny')
})

test('locking reads are confirmed for agents without touching the write switches, and refused on read-only connections', () => {
  const locked = decideAgent([statement(['read'], false, true)], { readOnly: false }, policy())
  assert.equal(locked.outcome, 'ask')
  assert.deepEqual(reasons(locked), ['locking-read'])
  assert.equal(decideAgent([statement(['read'], false, true)], { readOnly: true }, policy()).outcome, 'deny')
  // confirmBeforeRun does not govern locks: they are confirmed regardless.
  assert.equal(decideAgent([statement(['read'], false, true)], { readOnly: false }, policy({ confirmBeforeRun: false })).outcome, 'ask')
})

test('R3/R5: manual execution bypasses AI switches; raw transaction control routes to a script lease instead of being refused', () => {
  assert.equal(decideManual([statement(['insert'])], { readOnly: false }).outcome, 'allow')
  assert.equal(decideManual([statement(['delete'])], { readOnly: false }).outcome, 'allow')
  assert.equal(decideManual([statement(['delete'])], { readOnly: true }).outcome, 'deny')
  assert.equal(decideManual([statement(['read'], false, true)], { readOnly: true }).outcome, 'deny')

  const migration = decideManual(
    [statement(['transaction-control']), statement(['update'], true), statement(['transaction-control'])],
    { readOnly: false },
  )
  assert.equal(migration.outcome, 'allow')
  assert.equal(migration.outcome === 'allow' && migration.requiresScriptLease, true)

  const plain = decideManual([statement(['update'], true)], { readOnly: false })
  assert.equal(plain.outcome, 'allow')
  assert.equal(plain.outcome === 'allow' && plain.requiresScriptLease, undefined)
})

test('R3: policy lives in a live service, only owner can update, revision increments synchronously with each accepted update', async () => {
  let persisted: AiPolicy[] = []
  const repository: PolicyRepository = { async save(next) { persisted.push(next) } }
  const service = new PolicyService(policy(), repository)

  await assert.rejects(service.update(agent, { allowUpdate: true }), /restricted to the owner workbench/)
  await assert.rejects(service.update(owner, { revision: 99 } as never), /Unknown or Host-owned policy field/)
  await assert.rejects(service.update(owner, { allowDelete: 'yes' } as never), /must be a boolean/)
  assert.equal(service.snapshot().revision, 1)

  const next = await service.update(owner, { allowUpdate: true })
  assert.equal(next.revision, 2)
  assert.equal(next.allowUpdate, true)
  assert.equal(service.snapshot(), next)
  assert.equal(persisted.length, 1)
  assert.equal(persisted[0], next)
  assert.equal(policy().allowUpdate, false, 'the previous snapshot is not mutated')
})

test('R3: a failed persistence write leaves the live policy unchanged', async () => {
  let fail = true
  const service = new PolicyService(policy(), {
    async save() { if (fail) throw new Error('disk full') },
  })
  await assert.rejects(service.update(owner, { allowDelete: true }), /disk full/)
  assert.equal(service.snapshot().revision, 1)
  assert.equal(service.snapshot().allowDelete, false)
  fail = false
  const next = await service.update(owner, { allowDelete: true })
  assert.equal(next.revision, 2)
  assert.equal(next.allowDelete, true)
})
