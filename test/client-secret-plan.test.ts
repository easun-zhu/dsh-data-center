import test from 'node:test'
import assert from 'node:assert/strict'
import {
  planSecrets, secretSlotIssues, secretSourceOf, type SecretDraft,
} from '../packages/data-center/src/client/workbench/helpers.ts'
import type { SecretSlotSpec } from '@dsh-data-center/driver-sdk/wire'
import type { SecretStatus } from '../packages/data-center/src/shared/types.ts'

const password: SecretSlotSpec = { key: 'password', label: '密码', required: true }
const token: SecretSlotSpec = { key: 'token', label: '令牌', required: false }
const slots = [password, token]

function draftOf(patch: Partial<SecretDraft> = {}): SecretDraft {
  return { source: {}, values: {}, refs: {}, none: {}, ...patch }
}

function issuesOf(draft: SecretDraft, existing: readonly SecretStatus[], fresh: boolean, endpointChanged = false): readonly string[] {
  const plan = planSecrets(slots, draft, existing, fresh, endpointChanged)
  return secretSlotIssues(slots, draft, existing, plan, fresh, endpointChanged).map((issue) => issue.field)
}

test('fresh connection: typed record values go through secrets and env refs through secretBindings', () => {
  const freshEmpty = draftOf({ values: { password: 'pw' } })
  const plan = planSecrets(slots, freshEmpty, [], true)
  assert.deepEqual(plan, { secrets: { password: 'pw' }, clearSecrets: [], lostEnvSlots: [] })
  assert.equal('secretBindings' in plan, false, 'no binding table is sent while no env binding is requested')
  assert.deepEqual(issuesOf(freshEmpty, [], true), [])

  const freshEnv = draftOf({ values: { password: 'pw' }, source: { token: 'env' }, refs: { token: 'API_TOKEN' } })
  const envPlan = planSecrets(slots, freshEnv, [], true)
  assert.deepEqual(envPlan, {
    secrets: { password: 'pw' },
    clearSecrets: [],
    lostEnvSlots: [],
    // The binding table is replaced wholesale, so the typed record slot has to travel with the new env binding.
    secretBindings: { password: { kind: 'record' }, token: { kind: 'env', ref: 'API_TOKEN' } },
  })
  assert.deepEqual(issuesOf(freshEnv, [], true), [])
})

test('fresh required slots must be filled, env names validated, and required slots cannot choose none', () => {
  assert.deepEqual(issuesOf(draftOf(), [], true), ['secret:password'])

  const missingRef = draftOf({ source: { token: 'env' } })
  assert.deepEqual(issuesOf(missingRef, [], true), ['secret:password', 'secret:token'])
  const plan = planSecrets(slots, missingRef, [], true)
  assert.equal(plan.secretBindings?.token, undefined)

  const badName = draftOf({ values: { password: 'pw' }, source: { token: 'env' }, refs: { token: '1-BAD NAME' } })
  assert.deepEqual(issuesOf(badName, [], true), ['secret:token'])

  const requiredNone = draftOf({ none: { password: true } })
  assert.deepEqual(issuesOf(requiredNone, [], true), ['secret:password'])

  const optionalNone = draftOf({ values: { password: 'pw' }, none: { token: true } })
  assert.deepEqual(issuesOf(optionalNone, [], true), [])
  assert.deepEqual(planSecrets(slots, optionalNone, [], true).clearSecrets, [], 'a fresh none slot has nothing to clear')
})

test('editing an env-bound connection without re-entering its ref keeps the binding out of secretBindings', () => {
  const existing: readonly SecretStatus[] = [
    { slot: 'password', configured: true, source: 'env', writable: false },
    { slot: 'token', configured: true, source: 'record', writable: true },
  ]
  // The user edits the record slot; the env slot keeps its source and leaves the ref field empty.
  const draft = draftOf({ source: { password: 'env', token: 'record' }, values: { token: 'new-token' } })
  const plan = planSecrets(slots, draft, existing, false)
  assert.deepEqual(plan, { secrets: { token: 'new-token' }, clearSecrets: [], lostEnvSlots: [] })
  assert.equal('secretBindings' in plan, false, 'omitting secretBindings makes the Host keep the stored env binding')
  assert.deepEqual(issuesOf(draft, existing, false), [])
})

test('changing another env slot wholesale requires re-entering the untouched stored env ref, never dropping it silently', () => {
  const existing: readonly SecretStatus[] = [
    { slot: 'password', configured: true, source: 'env', writable: false },
    { slot: 'token', configured: true, source: 'record', writable: true },
  ]
  const draft = draftOf({ source: { password: 'env', token: 'env' }, refs: { token: 'NEW_TOKEN' } })
  const plan = planSecrets(slots, draft, existing, false)
  assert.deepEqual(plan.lostEnvSlots, ['password'])
  assert.deepEqual(plan.secretBindings, { token: { kind: 'env', ref: 'NEW_TOKEN' } })
  assert.deepEqual(issuesOf(draft, existing, false), ['secret:password'])

  const filled = draftOf({ source: { password: 'env', token: 'env' }, refs: { password: 'DB_PASSWORD', token: 'NEW_TOKEN' } })
  const complete = planSecrets(slots, filled, existing, false)
  assert.deepEqual(complete.lostEnvSlots, [])
  assert.deepEqual(complete.secretBindings, {
    password: { kind: 'env', ref: 'DB_PASSWORD' },
    token: { kind: 'env', ref: 'NEW_TOKEN' },
  })
  assert.deepEqual(issuesOf(filled, existing, false), [])
})

test('choosing none sends clearSecrets: optional is allowed, required is an inline issue', () => {
  const existing: readonly SecretStatus[] = [
    { slot: 'password', configured: true, source: 'env', writable: false },
    { slot: 'token', configured: true, source: 'record', writable: true },
  ]
  const none = draftOf({ none: { password: true, token: true } })
  const plan = planSecrets(slots, none, existing, false)
  assert.deepEqual(plan, { secrets: {}, clearSecrets: ['password', 'token'], lostEnvSlots: [] })
  assert.deepEqual(issuesOf(none, existing, false), ['secret:password'])

  const optionalSlot = [token]
  const optionalExisting: readonly SecretStatus[] = [{ slot: 'token', configured: true, source: 'record', writable: true }]
  const optionalDraft = draftOf({ none: { token: true } })
  const optionalPlan = planSecrets(optionalSlot, optionalDraft, optionalExisting, false)
  assert.deepEqual(optionalPlan.clearSecrets, ['token'])
  assert.deepEqual(secretSlotIssues(optionalSlot, optionalDraft, optionalExisting, optionalPlan, false), [])
})

test('a required record slot may stay empty only when an existing record credential is kept', () => {
  const record: readonly SecretStatus[] = [{ slot: 'password', configured: true, source: 'record', writable: true }]
  const draft = draftOf({ source: { password: 'record' } })
  const kept = planSecrets([password], draft, record, false)
  assert.deepEqual(kept, { secrets: {}, clearSecrets: [], lostEnvSlots: [] })
  assert.deepEqual(issuesOf(draft, record, false), [])

  const unconfiguredRecord: readonly SecretStatus[] = [{ slot: 'password', configured: false, source: 'missing', writable: true }]
  assert.deepEqual(issuesOf(draft, unconfiguredRecord, false), ['secret:password'])

  const env: readonly SecretStatus[] = [{ slot: 'password', configured: true, source: 'env', writable: false }]
  const switchToRecord = draftOf({ source: { password: 'record' } })
  const switched = planSecrets([password], switchToRecord, env, false)
  assert.deepEqual(switched.clearSecrets, ['password'], 'switching env to an empty record drops the env binding instead of keeping it')
  assert.equal('secretBindings' in switched, false)
  assert.deepEqual(issuesOf(switchToRecord, env, false), ['secret:password'])

  const keepEnv = draftOf({ source: { password: 'env' } })
  const keptEnv = planSecrets([password], keepEnv, env, false)
  assert.equal('secretBindings' in keptEnv, false)
  assert.deepEqual(issuesOf(keepEnv, env, false), [])
})

test('changing the endpoint requires new record credentials and never emits a keyless record placeholder', () => {
  const existing: readonly SecretStatus[] = [
    { slot: 'password', configured: true, source: 'record', writable: true },
    { slot: 'token', configured: true, source: 'env', writable: false },
  ]
  const missingPassword = draftOf({ source: { password: 'record', token: 'env' }, refs: { token: 'NEW_TOKEN' } })
  const incomplete = planSecrets(slots, missingPassword, existing, false, true)
  assert.deepEqual(incomplete, {
    secrets: {}, clearSecrets: [], lostEnvSlots: [],
    secretBindings: { token: { kind: 'env', ref: 'NEW_TOKEN' } },
  })
  assert.deepEqual(issuesOf(missingPassword, existing, false, true), ['secret:password'])

  const filled = draftOf({
    source: { password: 'record', token: 'env' }, values: { password: 'new-password' }, refs: { token: 'NEW_TOKEN' },
  })
  const complete = planSecrets(slots, filled, existing, false, true)
  assert.deepEqual(complete.secrets, { password: 'new-password' })
  assert.deepEqual(complete.secretBindings, {
    password: { kind: 'record' }, token: { kind: 'env', ref: 'NEW_TOKEN' },
  })
  assert.deepEqual(issuesOf(filled, existing, false, true), [])
})

test('switching an optional env slot to an empty record clears it without forcing other env refs to be resent', () => {
  const existing: readonly SecretStatus[] = [
    { slot: 'password', configured: true, source: 'env', writable: false },
    { slot: 'token', configured: true, source: 'env', writable: false },
  ]
  const draft = draftOf({ source: { password: 'env', token: 'record' } })
  const plan = planSecrets(slots, draft, existing, false)
  assert.deepEqual(plan, { secrets: {}, clearSecrets: ['token'], lostEnvSlots: [] })
  assert.equal('secretBindings' in plan, false)
  assert.deepEqual(issuesOf(draft, existing, false), [])
})

test('an existing env binding whose value is currently missing stays an env slot and is not dropped by unrelated edits', () => {
  const missingEnv: SecretStatus = { slot: 'password', configured: false, source: 'missing', writable: false }
  const existing: readonly SecretStatus[] = [
    missingEnv,
    { slot: 'token', configured: true, source: 'record', writable: true },
  ]
  assert.equal(secretSourceOf(missingEnv), 'env')
  const draft = draftOf({ source: { password: 'env', token: 'record' }, values: { token: 'new-token' } })
  const plan = planSecrets(slots, draft, existing, false)
  assert.deepEqual(plan, { secrets: { token: 'new-token' }, clearSecrets: [], lostEnvSlots: [] })
  assert.equal('secretBindings' in plan, false)
  assert.deepEqual(issuesOf(draft, existing, false), [])

  const changeAnotherEnv = draftOf({ source: { password: 'env', token: 'env' }, refs: { token: 'NEW_TOKEN' } })
  const lost = planSecrets(slots, changeAnotherEnv, existing, false)
  assert.deepEqual(lost.lostEnvSlots, ['password'])
  assert.deepEqual(lost.secretBindings, { token: { kind: 'env', ref: 'NEW_TOKEN' } })
  assert.deepEqual(issuesOf(changeAnotherEnv, existing, false), ['secret:password'])
})

test('secretSourceOf maps env bindings (configured or unresolved) to env and everything else to record', () => {
  assert.equal(secretSourceOf(undefined), 'record')
  assert.equal(secretSourceOf({ slot: 'password', configured: true, source: 'record', writable: true }), 'record')
  assert.equal(secretSourceOf({ slot: 'password', configured: true, source: 'env', writable: false }), 'env')
  assert.equal(secretSourceOf({ slot: 'password', configured: false, source: 'missing', writable: true }), 'record')
  assert.equal(secretSourceOf({ slot: 'password', configured: false, source: 'missing', writable: false }), 'env')
})
