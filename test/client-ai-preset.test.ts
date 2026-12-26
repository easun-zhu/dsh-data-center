import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DBA_PRESET, decideSessionPreset, settleSessionPreset, watchSessionPreset,
  type PresetServices, type SessionPresetView,
} from '../packages/data-center/src/client/workbench/ai-preset.ts'

const view = (agentPreset: string | null, selectable: boolean): SessionPresetView => ({ agentPreset, selectable })

/** A session services double: `current` is what the list answers, `selects` records every switch the panel asked for. */
function servicesFor(current: SessionPresetView | undefined, options: { refuse?: boolean; omit?: Array<'selectPreset' | 'presetOf' | 'refreshProjections'> } = {}) {
  const state = { current, selects: [] as Array<[string, string]>, refreshes: [] as string[], reported: [] as string[] }
  const services: PresetServices = {}
  if (options.omit?.includes('presetOf') !== true) services.presetOf = () => state.current
  if (options.omit?.includes('selectPreset') !== true) {
    services.selectPreset = async (sessionId, agentPreset) => {
      state.selects.push([sessionId, agentPreset])
      if (options.refuse === true) throw new Error('agent preset refused')
      state.current = view(agentPreset, true)
    }
  }
  if (options.omit?.includes('refreshProjections') !== true) {
    services.refreshProjections = async (sessionId) => { state.refreshes.push(sessionId) }
  }
  return { state, services }
}

function deferred<T = void>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

test('a session serves the workbench only under the DBA preset: blank enough to switch back is reselected, a started turn under another preset is replaced', () => {
  assert.equal(DBA_PRESET, 'database-dba')
  assert.equal(decideSessionPreset(view(DBA_PRESET, true)), 'reuse')
  assert.equal(decideSessionPreset(view(DBA_PRESET, false)), 'reuse')
  assert.equal(decideSessionPreset(view('standard', true)), 'reselect')
  // A session that records no preset yet can still take the DBA one.
  assert.equal(decideSessionPreset(view(null, true)), 'reselect')
  assert.equal(decideSessionPreset(view('standard', false)), 'replace')
  assert.equal(decideSessionPreset(view(null, false)), 'replace')
  // A stale hint that the list does not carry cannot be judged, so it is never bound.
  assert.equal(decideSessionPreset(undefined), 'replace')
})

test('settling a remembered session re-reads its projections first, then reuses, switches back or gives it up', async () => {
  const reused = servicesFor(view(DBA_PRESET, false))
  assert.equal(await settleSessionPreset(reused.services, 's-reuse'), 's-reuse')
  assert.deepEqual(reused.state.refreshes, ['s-reuse'])
  assert.deepEqual(reused.state.selects, [])

  const switched = servicesFor(view('standard', true))
  assert.equal(await settleSessionPreset(switched.services, 's-switch'), 's-switch')
  assert.deepEqual(switched.state.selects, [['s-switch', DBA_PRESET]])
  assert.deepEqual(switched.state.current, view(DBA_PRESET, true))

  const started = servicesFor(view('standard', false))
  assert.equal(await settleSessionPreset(started.services, 's-started'), undefined)
  assert.deepEqual(started.state.selects, [])

  const unlisted = servicesFor(undefined)
  assert.equal(await settleSessionPreset(unlisted.services, 's-stale'), undefined)
  assert.deepEqual(unlisted.state.selects, [])
})

test('a refused switch gives the session up rather than binding a conversation without the DBA tools', async () => {
  const refused = servicesFor(view('standard', true), { refuse: true })
  assert.equal(await settleSessionPreset(refused.services, 's-refused'), undefined)
  assert.deepEqual(refused.state.selects, [['s-refused', DBA_PRESET]])
  // Without a switch service a drifted session is not trusted either.
  const bare = servicesFor(view('standard', true), { omit: ['selectPreset'] })
  assert.equal(await settleSessionPreset(bare.services, 's-bare'), undefined)
  assert.deepEqual(bare.state.selects, [])
})

test('the watch switches a held blank session back once per drifted state, never retries a refusal, and stops when disposed', async () => {
  const gate = deferred()
  const { state, services } = servicesFor(view('standard', true))
  const original = services.selectPreset!
  let pending = 0
  services.selectPreset = async (sessionId, agentPreset) => { pending += 1; await gate.promise; await original(sessionId, agentPreset) }
  const listeners = new Set<() => void>()
  let unsubscribed = 0
  const dispose = watchSessionPreset(services, 's-held', (listener) => { listeners.add(listener); return () => { unsubscribed += 1; listeners.delete(listener) } }, (message) => { state.reported.push(message) })
  // The initial check asked for one switch and is still waiting on the Host.
  assert.equal(pending, 1)
  // A list change that still shows the same drift while the switch is pending asks nothing more.
  for (const listener of listeners) listener()
  assert.equal(pending, 1)
  gate.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(state.current, view(DBA_PRESET, true))
  // The session is under the DBA preset now: later list changes are noise.
  for (const listener of listeners) listener()
  assert.equal(pending, 1)

  // Drift again to another preset: one more attempt, and a refusal is reported but not retried.
  const refusing = servicesFor(view('chat', true), { refuse: true })
  const listeners2 = new Set<() => void>()
  let unsubscribed2 = 0
  const dispose2 = watchSessionPreset(refusing.services, 's-held', (listener) => { listeners2.add(listener); return () => { unsubscribed2 += 1; listeners2.delete(listener) } }, (message) => { refusing.state.reported.push(message) })
  assert.deepEqual(refusing.state.selects, [['s-held', DBA_PRESET]])
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(refusing.state.reported, ['agent preset refused'])
  for (const listener of listeners2) listener()
  assert.equal(refusing.state.selects.length, 1)
  refusing.state.current = view('standard', true)
  for (const listener of listeners2) listener()
  assert.equal(refusing.state.selects.length, 2)

  // A turn that already started under another preset is fixed: nothing is attempted.
  const locked = servicesFor(view('standard', false))
  const dispose3 = watchSessionPreset(locked.services, 's-locked', () => () => undefined, () => undefined)
  assert.deepEqual(locked.state.selects, [])

  dispose(); dispose2(); dispose3()
  assert.equal(unsubscribed, 1)
  assert.equal(unsubscribed2, 1)
})
