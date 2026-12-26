import test from 'node:test'
import assert from 'node:assert/strict'
import { agentToolsMount, presetOfAgent, type AgentLike } from '../packages/data-center/src/host/agent-tools-mount.ts'
import { DBA_PRESET } from '../packages/data-center/src/host/preset/persona.ts'
import * as toolsModule from '../packages/data-center/src/host/tools.ts'

/** A Host context double: listeners, the plugin's own effect disposers, and the agents each fake agent context mounts. */
function harness(presets: Record<string, unknown> | undefined) {
  const listeners = new Map<string, (payload: { agent: AgentLike }) => void>()
  const disposers: Array<() => void> = []
  const warnings: string[] = []
  const ctx = {
    on: (name: string, listener: (payload: { agent: AgentLike }) => void) => { listeners.set(name, listener) },
    get: (name: string) => (name === 'agentPresets' ? presets : undefined),
    effect: (register: () => () => void) => { disposers.push(register()) },
    logger: { warn: (message: string) => { warnings.push(message) } },
  }
  agentToolsMount.apply(ctx as never)
  const mounted: Array<{ agent: AgentLike; plugin: unknown }> = []
  const agent = (id: string, session: unknown = {}): { agent: AgentLike; disposed: () => number } => {
    const record = { count: 0 }
    const a: AgentLike = {
      id, session,
      ctx: { plugin: (plugin: unknown) => { mounted.push({ agent: a, plugin }); return { dispose: () => { record.count += 1 } } } },
    }
    return { agent: a, disposed: () => record.count }
  }
  const fire = (name: string, payload: { agent: AgentLike }): void => { listeners.get(name)?.(payload) }
  return { listeners, disposers, warnings, mounted, agent, fire }
}

test('the preset of an agent is its live preset binding, then the selection its session records', () => {
  const ctx = { plugin: () => ({ dispose: () => undefined }) }
  assert.equal(presetOfAgent({ composedPreset: () => 'standard', presetForSession: () => DBA_PRESET }, { ctx, session: {} }), 'standard')
  assert.equal(presetOfAgent({ composedPreset: () => undefined, presetForSession: () => DBA_PRESET }, { ctx, session: {} }), DBA_PRESET)
  assert.equal(presetOfAgent({ composedPreset: () => undefined, presetForSession: () => null }, { ctx, session: {} }), undefined)
  assert.equal(presetOfAgent(undefined, { ctx, session: {} }), undefined)
})

test('db_* tools mount only on agents composed under the DBA preset, as the tools module applied to the agent context', () => {
  const composed = new Map<unknown, string>()
  const h = harness({
    composedPreset: (agentCtx: unknown) => composed.get(agentCtx),
    presetForSession: (session: unknown) => (session as { preset?: string } | null)?.preset,
  })
  assert.equal(h.listeners.size, 2)
  const plain = h.agent('s-plain'); composed.set(plain.agent.ctx, 'standard')
  const dba = h.agent('s-dba'); composed.set(dba.agent.ctx, DBA_PRESET)
  // A live binding that is not readable yet falls back to the selection the session records.
  const recorded = h.agent('s-recorded', { preset: DBA_PRESET })
  const none = h.agent('s-none')
  for (const { agent } of [plain, dba, recorded, none]) h.fire('agent/created', { agent })
  assert.deepEqual(h.mounted.map((entry) => entry.agent.id), ['s-dba', 's-recorded'])
  assert.equal(h.mounted[0]?.plugin, toolsModule)
  assert.equal(h.mounted[1]?.plugin, toolsModule)
  assert.deepEqual(h.warnings, [])
})

test('a disposed agent drops its fiber without a second dispose; unloading the plugin disposes what it still holds', () => {
  const h = harness({ presetForSession: () => DBA_PRESET })
  const a = h.agent('a'); const b = h.agent('b')
  h.fire('agent/created', { agent: a.agent })
  h.fire('agent/created', { agent: b.agent })
  h.fire('agent/disposed', { agent: a.agent })
  assert.equal(a.disposed(), 0, 'the agent scope owns the disposal')
  for (const dispose of h.disposers) dispose()
  assert.equal(a.disposed(), 0, 'already handed back with its agent')
  assert.equal(b.disposed(), 1)
  for (const dispose of h.disposers) dispose()
  assert.equal(b.disposed(), 1, 'dispose runs once per fiber')
})

test('without the preset registry nothing mounts and the panel learns why', () => {
  const h = harness(undefined)
  const a = h.agent('a')
  h.fire('agent/created', { agent: a.agent })
  assert.deepEqual(h.mounted, [])
  assert.match(h.warnings[0] ?? '', /agentPresets service unavailable/)
})
