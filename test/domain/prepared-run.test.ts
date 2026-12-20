import assert from 'node:assert/strict'
import test from 'node:test'
import { callerFromAuthenticatedPeer, callerFromToolInvocation } from '../../src/host/domain/authorization.ts'
import { DomainError } from '../../src/shared/index.ts'
import { DEFAULT_AI_POLICY, type AiPolicy } from '../../src/host/domain/policy.ts'
import {
  assertPreparedRunUnchanged,
  preparedRunDigest,
  prepareRun,
  requireConfirmable,
  settleApproval,
  type PreparedConnection,
  type PreparedStatementInput,
} from '../../src/host/domain/prepared-run.ts'

const agentA = callerFromToolInvocation({ agent: { id: 'session-a' } })
const owner = callerFromAuthenticatedPeer({ principal: { kind: 'owner', id: 'me' } })
const read: PreparedStatementInput = { rawSql: 'SELECT * FROM orders', categories: ['read'], noWhere: false }
const update: PreparedStatementInput = { rawSql: 'UPDATE orders SET state = 2 WHERE id = 1', categories: ['update'], noWhere: false }
const wipe: PreparedStatementInput = { rawSql: 'DELETE FROM orders', categories: ['delete'], noWhere: true }
const policy = (patch: Partial<AiPolicy> = {}): AiPolicy => ({ ...DEFAULT_AI_POLICY, ...patch })
const connection: PreparedConnection = { id: 'conn-a', displayName: 'Orders (prod)', revision: 3, readOnly: false, supported: true }
const facts = { connectionId: 'conn-a', connectionRevision: 3, policyRevision: 1 }

const errorCode = (code: string) => (error: unknown) => error instanceof DomainError && error.code === code

test('R2: only Agent callers prepare Agent runs; unsupported connections fail closed', () => {
  assert.throws(() => prepareRun(owner, { statements: [read] }, { policy: policy(), connection }), /restricted to database tools/)
  assert.throws(
    () => prepareRun(agentA, { statements: [read] }, { policy: policy(), connection: { ...connection, supported: false } }),
    errorCode('database/version-unsupported'),
  )
  const denied = prepareRun(agentA, { statements: [update] }, { policy: policy(), connection })
  assert.equal(denied.ok, false)
  assert.equal(denied.ok === false && denied.decision.outcome, 'deny')
})

test('R2: a read-only run is allowed and its manifest is frozen', () => {
  const result = prepareRun(agentA, { statements: [read] }, { policy: policy(), connection })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.prepared.decision.outcome, 'allow')
  assert.equal(result.prepared.connectionId, 'conn-a')
  assert.equal(result.prepared.statements[0].rawSql, read.rawSql)
  assert.match(result.prepared.digest, /^[0-9a-f]{64}$/)
  assert.ok(Object.isFrozen(result.prepared.statements[0]))
  assert.match(result.prepared.displayReason.zh, /Orders \(prod\)/)
  assert.match(result.prepared.displayReason.en, /Orders \(prod\)/)
})

test('R2: a write that needs confirmation gets a ONE-LINE reason (the approval card folds newlines) naming target, counts, risks, first write and why', () => {
  const result = prepareRun(
    agentA,
    { statements: [read, update, wipe] },
    { policy: policy({ allowUpdate: true, allowDelete: true }), connection },
  )
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.prepared.decision.outcome, 'ask')
  assert.equal(result.prepared.statements.length, 3)
  const { zh, en } = result.prepared.displayReason
  assert.ok(!zh.includes('\n') && !en.includes('\n'), 'displayReason must stay on one line')
  assert.match(zh, /Orders \(prod\)/)
  assert.match(zh, /3 条语句 · 2 条写 \[update,delete,no WHERE\]/)
  assert.match(zh, /首条写：UPDATE orders SET/)
  assert.match(zh, /需要确认：.*无 WHERE/)
  assert.match(en, /3 statement\(s\) · 2 write\(s\)/)
  assert.match(en, /first write: UPDATE orders SET/)
  assert.match(en, /Needs confirmation: .*without WHERE/)
  // The exact statement list still lives in the frozen manifest for the tool view.
  assert.equal(result.prepared.statements[2].rawSql, wipe.rawSql)
})

test('R2: a labelled connection leads the approval line with its environment (M4 round 5, D27) — prod reads before the name does', () => {
  const result = prepareRun(agentA, { statements: [update] }, { policy: policy({ allowUpdate: true }), connection: { ...connection, displayName: 'orders', environment: 'prod' } })
  assert.equal(result.ok, true)
  if (!result.ok) return
  const { zh, en } = result.prepared.displayReason
  assert.ok(zh.startsWith('prod · orders · 1 条语句 · 1 条写'), zh)
  assert.ok(en.startsWith('prod · orders · 1 statement(s) · 1 write(s)'), en)
  // Without a label the line is exactly what it was; an empty label counts as none.
  const plain = prepareRun(agentA, { statements: [update] }, { policy: policy({ allowUpdate: true }), connection: { ...connection, displayName: 'orders', environment: '' } })
  assert.equal(plain.ok, true)
  if (plain.ok) assert.ok(plain.prepared.displayReason.zh.startsWith('orders · 1 条语句'), plain.prepared.displayReason.zh)
})

test('R2: a session whose approval policy is never cannot ask, and says so instead of reading as a rejection', () => {
  const result = prepareRun(agentA, { statements: [update] }, { policy: policy({ allowUpdate: true }), connection })
  assert.equal(result.ok, true)
  if (!result.ok) return

  assert.throws(() => requireConfirmable(result.prepared, 'never'), errorCode('database/approval-policy-never'))
  assert.doesNotThrow(() => requireConfirmable(result.prepared, 'ask'))

  const allowed = prepareRun(agentA, { statements: [read] }, { policy: policy(), connection })
  assert.equal(allowed.ok, true)
  if (allowed.ok) assert.doesNotThrow(() => requireConfirmable(allowed.prepared, 'never'))
})

test('R2: only allowed-once settles a confirmation; the other DSH outcomes are reported as what they were', () => {
  const result = prepareRun(agentA, { statements: [update] }, { policy: policy({ allowUpdate: true }), connection })
  assert.equal(result.ok, true)
  if (!result.ok) return

  for (const [outcome, pattern] of [
    ['rejected', /rejected/],
    ['cancelled', /cancelled/],
    ['unavailable', /failed closed/],
  ] as const) {
    assert.throws(() => settleApproval(result.prepared, outcome), (error: unknown) =>
      error instanceof DomainError && error.code === 'database/approval-required' && pattern.test(error.message), outcome)
  }
  assert.doesNotThrow(() => settleApproval(result.prepared, 'allowed-once'))

  const auto = prepareRun(agentA, { statements: [update] }, { policy: policy({ allowUpdate: true, confirmBeforeRun: false }), connection })
  assert.equal(auto.ok, true)
  if (auto.ok) assert.doesNotThrow(() => settleApproval(auto.prepared, 'rejected'), 'no confirmation was needed')
})

test('R2: execute re-checks the facts and the digest; any drift is stale', () => {
  const result = prepareRun(agentA, { statements: [read] }, { policy: policy(), connection })
  assert.equal(result.ok, true)
  if (!result.ok) return

  assert.doesNotThrow(() => assertPreparedRunUnchanged(result.prepared, facts))
  for (const current of [
    { ...facts, policyRevision: 2 },
    { ...facts, connectionRevision: 4 },
    { ...facts, connectionId: 'conn-b' },
  ]) {
    assert.throws(() => assertPreparedRunUnchanged(result.prepared, current), errorCode('database/approval-stale'))
  }

  // A rebuilt manifest from other statements carries another digest, so it can never pass for the approved one.
  const other = prepareRun(agentA, { statements: [update] }, { policy: policy({ allowUpdate: true }), connection })
  assert.equal(other.ok, true)
  if (other.ok) assert.notEqual(preparedRunDigest(other.prepared), result.prepared.digest)
})

test('R2: the request is a frozen snapshot; mutating the caller objects cannot change what will be approved', () => {
  const categories: string[] = ['read']
  const input = { rawSql: 'SELECT 1', categories: categories as never, noWhere: false }
  const result = prepareRun(agentA, { statements: [input] }, { policy: policy(), connection })
  assert.equal(result.ok, true)
  if (!result.ok) return
  input.rawSql = 'DROP TABLE orders'
  categories.push('drop')

  assert.equal(result.prepared.statements[0].rawSql, 'SELECT 1')
  assert.deepEqual(result.prepared.statements[0].categories, ['read'])
  assert.throws(() => {
    ;(result.prepared.statements[0] as { rawSql: string }).rawSql = 'DROP TABLE orders'
  }, TypeError)
  assert.doesNotThrow(() => assertPreparedRunUnchanged(result.prepared, facts))
})

test('R2: a manifest cannot be forged', () => {
  const result = prepareRun(agentA, { statements: [read] }, { policy: policy(), connection })
  assert.equal(result.ok, true)
  if (!result.ok) return
  const forged = { ...result.prepared, statements: [{ ...result.prepared.statements[0], rawSql: 'DROP TABLE orders' }] }
  assert.throws(() => assertPreparedRunUnchanged(frozen(forged), facts), errorCode('database/approval-stale'))
})

function frozen<T extends object>(value: T): T {
  return Object.freeze(value)
}
