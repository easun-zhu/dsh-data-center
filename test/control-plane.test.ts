import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntimeEnvironment } from '../packages/data-center/src/host/runtime/environment.ts'
import {
  PolicyRepository, createControlOutbox, createControlUnitOfWork, createWorkspaceOutbox,
  createWorkspaceUnitOfWork,
} from '../packages/data-center/src/host/storage/repositories.ts'
import { openDataCenterDomains } from '../packages/data-center/src/host/storage/spec.ts'
import { TerminalProcessor, type TerminalHandlers } from '../packages/data-center/src/host/terminal-processor.ts'
import type { SessionBindingRecord } from '../packages/data-center/src/shared/types.ts'
import { workspacePreferencesSchema } from '../packages/data-center/src/shared/schemas/workspace.ts'
import { createTestKernel } from './helpers/kernel.ts'
import { MemoryStorageDomain } from './helpers/memory-storage.ts'

const conflict = (error: { code?: string }): boolean => error.code === 'database/revision-conflict'

test('connection writes are whole-record CAS: two edits from one revision cannot both commit', async () => {
  const env = await createTestKernel()
  try {
    const created = await env.kernel.connectionService.save({
      name: 'cas-original', driverId: 'fake', productId: 'fake', options: {}, readOnly: false,
    })
    const base = {
      id: created.id, expectedRevision: created.revision, driverId: 'fake', productId: 'fake', options: {}, readOnly: false,
    }
    const outcomes = await Promise.allSettled([
      env.kernel.connectionService.save({ ...base, name: 'cas-a' }),
      env.kernel.connectionService.save({ ...base, name: 'cas-b' }),
    ])
    assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1)
    const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
    assert.ok(rejected !== undefined)
    assert.equal(conflict(rejected.reason), true)
    const saved = env.kernel.records.get(created.id)!
    assert.equal(saved.revision, 2)
    assert.equal(env.kernel.controlOutbox.size(), 0, 'the save barrier drained its atomic aggregate + outbox commit')
  } finally { await env.close() }
})

test('a rejected stale edit cannot overwrite credentials belonging to the winning revision', async () => {
  const env = await createTestKernel()
  try {
    const created = await env.kernel.connectionService.save({
      name: 'credential-cas', driverId: 'fake', productId: 'fake', options: {}, readOnly: false, secrets: { password: 'initial' },
    })
    const outcomes = await Promise.allSettled([
      env.kernel.connectionService.save({
        id: created.id, expectedRevision: created.revision, name: 'credential-cas-a',
        driverId: 'fake', productId: 'fake', options: {}, readOnly: false, secrets: { password: 'winner-a' },
      }),
      env.kernel.connectionService.save({
        id: created.id, expectedRevision: created.revision, name: 'credential-cas-b',
        driverId: 'fake', productId: 'fake', options: {}, readOnly: false, secrets: { password: 'winner-b' },
      }),
    ])
    assert.equal(outcomes[0]?.status, 'fulfilled')
    const rejected = outcomes[1]
    assert.equal(rejected?.status, 'rejected')
    if (rejected?.status === 'rejected') assert.equal(conflict(rejected.reason), true)
    const definition = await env.kernel.resolver.resolve({ connectionId: created.id })
    assert.equal(definition.secrets.password, 'winner-a')
  } finally { await env.close() }
})

test('policy and workspace aggregates use CAS and emit one ordered outbox event per winning commit', async () => {
  const env = await createTestKernel()
  try {
    const policy = await Promise.allSettled([
      env.kernel.policy.update({ allowDrop: true }, 0),
      env.kernel.policy.update({ allowCall: false }, 0),
    ])
    assert.equal(policy.filter((result) => result.status === 'fulfilled').length, 1)
    assert.equal(policy.some((result) => result.status === 'rejected' && conflict(result.reason)), true)

    const current = env.kernel.workspaceRepo.preferences()
    const workspace = await Promise.allSettled([
      env.kernel.workspaceRepo.update({ preferences: { expectedRevision: 0, value: { ...current, layout: { a: '1' } } } }),
      env.kernel.workspaceRepo.update({ preferences: { expectedRevision: 0, value: { ...current, layout: { a: '2' } } } }),
    ])
    assert.equal(workspace.filter((result) => result.status === 'fulfilled').length, 1)
    assert.equal(workspace.some((result) => result.status === 'rejected' && conflict(result.reason)), true)

    await env.kernel.terminalProcessor.drain()
    assert.equal(env.kernel.controlOutbox.size(), 0)
    assert.equal(env.kernel.workspaceOutbox.size(), 0)
    const kinds = env.kernel.terminalProcessor.status(0).events.map((event) => event.kind)
    assert.equal(kinds.filter((kind) => kind === 'policy').length, 1)
    assert.equal(kinds.filter((kind) => kind === 'workspace').length, 1)
  } finally { await env.close() }
})

test('workspace preferences default, migrate and persist result-grid display options', async () => {
  const migrated = workspacePreferencesSchema.parse({
    schemaVersion: 1, format: { keywordCase: 'upper', indent: 2 }, results: { fetchSize: 200, maxRows: 100_000, maxMb: 64 },
    historyEnabled: true, language: 'zh', layout: {},
  })
  assert.equal(migrated.results.gridStyle, 'grid', 'pre-records without a grid style migrate to the bordered default')
  assert.equal(migrated.results.zebraStripes, true, 'pre-records without an explicit stripe choice migrate to the checked default')
  const optedOut = workspacePreferencesSchema.parse({
    schemaVersion: 1, format: { keywordCase: 'upper', indent: 2 },
    results: { fetchSize: 200, maxRows: 100_000, maxMb: 64, gridStyle: 'grid', zebraStripes: false },
    historyEnabled: true, language: 'zh', layout: {},
  })
  assert.equal(optedOut.results.zebraStripes, false, 'an explicit opt-out stays unchecked')
  assert.equal(migrated.results.fieldAlignment, 'center', 'pre-records without field alignment migrate to the centered default')
  const legacyStriped = workspacePreferencesSchema.parse({
    schemaVersion: 1, format: { keywordCase: 'upper', indent: 2 },
    results: { fetchSize: 200, maxRows: 100_000, maxMb: 64, gridStyle: 'striped' },
    historyEnabled: true, language: 'zh', layout: {},
  })
  assert.deepEqual(
    { gridStyle: legacyStriped.results.gridStyle, zebraStripes: legacyStriped.results.zebraStripes },
    { gridStyle: 'clean', zebraStripes: true },
    'the former exclusive striped style becomes clean layout plus independent zebra shading',
  )

  const env = await createTestKernel()
  try {
    assert.equal(env.kernel.preferences.get().preferences.results.gridStyle, 'grid')
    assert.equal(env.kernel.preferences.get().preferences.results.zebraStripes, true)
    assert.equal(env.kernel.preferences.get().preferences.results.fieldAlignment, 'center')
    const saved = await env.kernel.preferences.save({ results: { gridStyle: 'compact', zebraStripes: false, fieldAlignment: 'right' } })
    assert.equal(saved.preferences.results.gridStyle, 'compact')
    assert.equal(saved.preferences.results.zebraStripes, false)
    assert.equal(saved.preferences.results.fieldAlignment, 'right')
    assert.equal(env.kernel.workspaceRepo.preferences().results.gridStyle, 'compact')
    assert.equal(env.kernel.workspaceRepo.preferences().results.fieldAlignment, 'right')
  } finally { await env.close() }
})

test('deleting a connection cascades its binding sets in the same atomic mutation', async () => {
  const env = await createTestKernel()
  try {
    const first = await env.kernel.connectionService.save({ name: 'bind-a', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const second = await env.kernel.connectionService.save({ name: 'bind-b', driverId: 'fake', productId: 'fake', options: {}, readOnly: false })
    const binding = (connectionId: string, role: 'primary' | 'comparison'): SessionBindingRecord => ({
      schemaVersion: 1, sessionId: 'session-cas', connectionId, namespace: [], role, boundAt: 1,
    })
    const attempts = await Promise.allSettled([
      env.kernel.bindingsRepo.replace('session-cas', 0, [binding(first.id, 'primary')], first.id),
      env.kernel.bindingsRepo.replace('session-cas', 0, [binding(second.id, 'primary')], second.id),
    ])
    assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1)
    assert.equal(attempts.some((result) => result.status === 'rejected' && conflict(result.reason)), true)
    const winner = env.kernel.bindingsRepo.snapshot('session-cas')
    const boundConnectionId = winner.bindings[0]!.connectionId
    const record = env.kernel.records.get(boundConnectionId)!

    await env.kernel.connectionService.delete(boundConnectionId, record.revision)
    assert.equal(env.kernel.records.get(boundConnectionId), undefined)
    assert.deepEqual(env.kernel.bindingsRepo.listSession('session-cas'), [])
    assert.equal(env.kernel.controlOutbox.size(), 0)
  } finally { await env.close() }
})

test('a committed aggregate and outbox survive close and are delivered after restart', async () => {
  const storage = new MemoryStorageDomain()
  const environment = createRuntimeEnvironment()
  let stores = await openDataCenterDomains(storage)
  const control = createControlUnitOfWork(stores)
  const outbox = createControlOutbox(control, () => environment.clock.now())
  const policies = new PolicyRepository(control, () => environment.clock.now())
  await policies.update({ allowDrop: true }, 0, 100)
  assert.equal(outbox.size(), 1)

  await stores.close()
  stores = await openDataCenterDomains(storage)
  const reopenedControl = createControlUnitOfWork(stores)
  const reopenedOutbox = createControlOutbox(reopenedControl, () => environment.clock.now())
  const workspace = createWorkspaceUnitOfWork(stores)
  const workspaceOutbox = createWorkspaceOutbox(workspace, () => environment.clock.now())
  assert.equal(new PolicyRepository(reopenedControl).current().revision, 1)
  assert.equal(reopenedOutbox.size(), 1, 'the outbox record committed with the aggregate')

  const handled: number[] = []
  const noop = async (): Promise<void> => undefined
  const handlers: TerminalHandlers = {
    connectionSaved: noop, connectionDeleted: noop, credentialChanged: noop, bindingChanged: noop,
    policyChanged: async (revision) => { handled.push(revision) }, catalogInvalidated: noop,
    workspaceChanged: noop, runTerminal: noop, taskTerminal: noop,
  }
  const processor = new TerminalProcessor({
    control: reopenedOutbox, workspace: workspaceOutbox, handlers, environment, maxJournalEntries: 32,
  })
  await processor.start()
  assert.deepEqual(handled, [1])
  assert.equal(reopenedOutbox.size(), 0, 'recovery acknowledges the record only after its handler succeeds')
  assert.equal(processor.status(0).events[0]?.kind, 'policy')
  await processor.shutdown()
  await stores.close()
  environment.dispose()
})

test('the terminal processor preserves order and retries a failed head before touching later records', async () => {
  const storage = new MemoryStorageDomain()
  let now = 0
  const environment = createRuntimeEnvironment({ clock: { now: () => now } })
  const stores = await openDataCenterDomains(storage)
  const control = createControlUnitOfWork(stores)
  const outbox = createControlOutbox(control, () => now)
  await outbox.append({ type: 'binding.changed', sessionId: 'ordered', revision: 1 }, 10)
  await outbox.append({ type: 'binding.changed', sessionId: 'ordered', revision: 2 }, 20)

  const calls: number[] = []
  let failOnce = true
  const noop = async (): Promise<void> => undefined
  const handlers: TerminalHandlers = {
    connectionSaved: noop, connectionDeleted: noop, credentialChanged: noop,
    bindingChanged: async (_sessionId, revision) => {
      calls.push(revision)
      if (revision === 1 && failOnce) { failOnce = false; throw new Error('transient') }
    },
    policyChanged: noop, catalogInvalidated: noop, workspaceChanged: noop, runTerminal: noop, taskTerminal: noop,
  }
  const processor = new TerminalProcessor({
    control: outbox, workspace: createWorkspaceOutbox(createWorkspaceUnitOfWork(stores), () => now),
    handlers, environment, maxJournalEntries: 32,
  })
  await processor.start()
  assert.deepEqual(calls, [1], 'the later record waits behind the failed head')
  assert.equal(outbox.size(), 2)
  assert.equal(processor.metrics().failedAttempts, 1)

  now = 1_000
  await processor.drain()
  assert.deepEqual(calls, [1, 1, 2], 'the failed record is retried once, then order resumes')
  assert.equal(outbox.size(), 0)
  assert.equal(processor.metrics().delivered, 2)
  await processor.shutdown()
  environment.dispose()
})
