import test from 'node:test'
import assert from 'node:assert/strict'
import { PRESET_CAPABILITIES_DEFAULTS, PRESET_CAPABILITY_GROUPS, presetCapabilityOf } from '../packages/data-center/src/shared/preset-capabilities.ts'
import type { AiPolicy, PresetCapabilities } from '../packages/data-center/src/shared/types.ts'
import { buildPresetDefinition, standardRowsFor } from '../packages/data-center/src/host/preset/capabilities.ts'
import { DBA_PERSONA_ROW } from '../packages/data-center/src/host/preset/persona.ts'
import { registerFromPolicy, type RegistrarLifecycle, type RegistrarScope } from '../packages/data-center/src/host/preset/registrar.ts'
import { STANDARD_ROWS } from '../packages/data-center/src/host/preset/standard-template.ts'
import { PolicyService } from '../packages/data-center/src/host/application/policy.ts'
import { DEFAULT_AI_POLICY, normalizeAiPolicy } from '../packages/data-center/src/host/storage/repositories.ts'

const ids = (rows: readonly { readonly id: string }[]): string[] => rows.map((row) => row.id)
const off = (...keys: Array<keyof PresetCapabilities>): PresetCapabilities => ({ ...PRESET_CAPABILITIES_DEFAULTS, ...Object.fromEntries(keys.map((key) => [key, false])) })

test('every Standard row is owned by exactly one switch, and every switch names rows the template still has', () => {
  const templateIds = new Set(STANDARD_ROWS.map((row) => row.id))
  assert.equal(templateIds.size, STANDARD_ROWS.length, 'template rows are unique')
  assert.ok(!templateIds.has('persona'), 'the DBA persona replaces Standard\'s')
  for (const row of STANDARD_ROWS) assert.ok(presetCapabilityOf(row.id) !== undefined, `"${row.id}" has no switch`)
  const seen = new Map<string, string>()
  for (const group of PRESET_CAPABILITY_GROUPS) for (const rowId of group.rows) {
    assert.ok(templateIds.has(rowId), `switch "${group.key}" names a missing row "${rowId}"`)
    assert.equal(seen.get(rowId), undefined, `"${rowId}" is switched twice`)
    seen.set(rowId, group.key)
  }
  assert.deepEqual(Object.keys(PRESET_CAPABILITIES_DEFAULTS).sort(), PRESET_CAPABILITY_GROUPS.map((group) => group.key).sort())
})

test('the mounted Standard rows follow the switches in template order, and rows in no group would always stay', () => {
  assert.deepEqual(ids(standardRowsFor(PRESET_CAPABILITIES_DEFAULTS)), ids(STANDARD_ROWS))
  assert.equal(standardRowsFor(PRESET_CAPABILITIES_DEFAULTS)[0], STANDARD_ROWS[0], 'rows are the template objects, not copies')
  assert.deepEqual(ids(standardRowsFor(off('shell'))), ids(STANDARD_ROWS).filter((id) => id !== 'tool-bash' && id !== 'tool-pwsh'))
  assert.deepEqual(
    ids(standardRowsFor(off('subagents', 'planMode', 'compaction'))),
    ids(STANDARD_ROWS).filter((id) => !['tool-subagent-control', 'tool-subagent', 'tool-subagent-fork', 'planning', 'compaction'].includes(id)),
  )
  assert.deepEqual(standardRowsFor(off(...(Object.keys(PRESET_CAPABILITIES_DEFAULTS) as Array<keyof PresetCapabilities>))), [])
})

test('the preset definition starts with the DBA persona and names the switched-off groups in its description', () => {
  const full = buildPresetDefinition(PRESET_CAPABILITIES_DEFAULTS)
  assert.equal(full.id, 'database-dba')
  assert.equal(full.plugins[0], DBA_PERSONA_ROW)
  assert.equal(full.plugins.length, STANDARD_ROWS.length + 1)
  assert.match(full.description ?? '', /^Standard mode, plus the database workbench tools/)
  const trimmed = buildPresetDefinition(off('shell', 'web'))
  assert.equal(trimmed.plugins.length, STANDARD_ROWS.length + 1 - 3)
  assert.match(trimmed.description ?? '', /^Standard mode without shell, web, plus the database workbench tools/)
})

test('a policy persisted before the switches existed reads with every switch on; a partial one is completed', () => {
  const legacy = { schemaVersion: 1, revision: 3, updatedAt: 0, ...DEFAULT_AI_POLICY, presetCapabilities: undefined } as unknown as AiPolicy
  assert.deepEqual(normalizeAiPolicy(legacy).presetCapabilities, PRESET_CAPABILITIES_DEFAULTS)
  const partial = { ...legacy, presetCapabilities: { shell: false } } as unknown as AiPolicy
  assert.deepEqual(normalizeAiPolicy(partial).presetCapabilities, { ...PRESET_CAPABILITIES_DEFAULTS, shell: false })
  const complete = { ...legacy, presetCapabilities: off('web') } as AiPolicy
  assert.equal(normalizeAiPolicy(complete), complete, 'a complete policy is handed back as is')
  assert.deepEqual(DEFAULT_AI_POLICY.presetCapabilities, PRESET_CAPABILITIES_DEFAULTS)
})

function policyHarness(initial: AiPolicy) {
  let current = initial
  const service = new PolicyService({ get: async () => current, update: async (patch: Partial<AiPolicy>, revision: number) => { current = { ...current, ...patch, revision: revision + 1 }; return current } } as never)
  return { service, read: () => current }
}

test('policy writes reach every subscriber after they are durable, and a throwing listener does not fail the write', async () => {
  const h = policyHarness({ schemaVersion: 1, revision: 0, updatedAt: 0, ...DEFAULT_AI_POLICY })
  const seen: number[] = []
  const stop = h.service.subscribe((policy) => { seen.push(policy.revision); throw new Error('listener failed') })
  const next = await h.service.update({ allowInsert: false }, 0)
  assert.equal(next.revision, 1)
  assert.deepEqual(seen, [1])
  stop()
  await h.service.update({ allowInsert: true }, 1)
  assert.deepEqual(seen, [1])
  assert.equal(h.read().revision, 2)
})

/** A registrar scope double: a recording registry, a kernel whose policy is the real PolicyService, and the plugin's own effect disposer. */
function registrarHarness(initial: AiPolicy) {
  const policies = policyHarness(initial)
  const registrations: Array<{ definition: { plugins: readonly { readonly id: string }[] }; disposed: number }> = []
  const scope: RegistrarScope & { effects: Array<() => void> } = {
    effects: [],
    get: (name: string) => (name === 'agentPresets'
      ? { register: async (definition: { plugins: readonly { readonly id: string }[] }) => { const entry = { definition, disposed: 0 }; registrations.push(entry); return async () => { entry.disposed += 1 } } }
      : name === 'database' ? { kernel: Promise.resolve({ policy: policies.service }) } : undefined),
    effect: (register: () => () => void) => { scope.effects.push(register()) },
  }
  const lifecycle: RegistrarLifecycle = { disposed: false }
  scope.effect(() => () => { lifecycle.disposed = true; lifecycle.stop?.(); void lifecycle.drain?.() })
  return { scope, lifecycle, policies, registrations, settle: () => lifecycle.settled!() }
}

const legacyPolicy = (capabilities?: PresetCapabilities): AiPolicy => ({ schemaVersion: 1, revision: 0, updatedAt: 0, ...DEFAULT_AI_POLICY, ...(capabilities === undefined ? {} : { presetCapabilities: capabilities }) })

test('the registrar registers the preset from the saved switches and replaces it only when the mounted rows would change', async () => {
  const h = registrarHarness(legacyPolicy(off('shell')))
  await registerFromPolicy(h.scope, h.lifecycle)
  await h.settle()
  assert.equal(h.registrations.length, 1)
  assert.equal(h.registrations[0]?.definition.plugins.length, STANDARD_ROWS.length + 1 - 2)
  assert.equal(h.registrations[0]?.disposed, 0)
  // An unrelated policy write keeps the registration.
  await h.policies.service.update({ allowDrop: true }, h.policies.read().revision)
  await h.settle()
  assert.equal(h.registrations.length, 1)
  // Turning the shell back on replaces the generation: the old one is released first, so the id is free.
  await h.policies.service.update({ presetCapabilities: PRESET_CAPABILITIES_DEFAULTS }, h.policies.read().revision)
  await h.settle()
  assert.equal(h.registrations.length, 2)
  assert.equal(h.registrations[0]?.disposed, 1)
  assert.equal(h.registrations[1]?.definition.plugins.length, STANDARD_ROWS.length + 1)
  // Unloading the plugin releases the live registration exactly once.
  for (const dispose of h.scope.effects) dispose()
  await h.settle()
  await h.lifecycle.drain?.()
  assert.equal(h.registrations[1]?.disposed, 1)
})

test('a plugin disposed before its kernel is ready registers nothing', async () => {
  let release!: (kernel: unknown) => void
  const scope: RegistrarScope = {
    get: (name: string) => (name === 'agentPresets' ? { register: async () => { assert.fail('must not register'); return async () => undefined } } : { kernel: new Promise((resolve) => { release = resolve }) }),
    effect: () => undefined,
  }
  const lifecycle: RegistrarLifecycle = { disposed: false }
  const pending = registerFromPolicy(scope, lifecycle)
  lifecycle.disposed = true
  release({ policy: policyHarness(legacyPolicy()).service })
  await pending
  await lifecycle.settled?.()
  await lifecycle.drain?.()
})
