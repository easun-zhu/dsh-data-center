import test from 'node:test'
import assert from 'node:assert/strict'
import { createPreferencesStore, type PreferencesStore } from '../packages/data-center/src/client/store/preferencesStore.ts'
import type { PreferencesView, RuntimeLimitsPatch, RuntimeLimitsView } from '../packages/data-center/src/shared/types.ts'

const RUNTIME: RuntimeLimitsView = {
  limits: { 'query.statementTimeoutMs': 60_000, 'query.runTimeoutMs': 300_000 },
  ranges: {
    'query.statementTimeoutMs': { min: 100, max: 3_600_000, defaultValue: 60_000 },
    'query.runTimeoutMs': { min: 1_000, max: 3_600_000, defaultValue: 300_000 },
  },
  settings: { values: {}, source: 'config' },
  source: 'config',
}

function harness(options: { loaded?: boolean; reject?: Error } = {}) {
  const calls: RuntimeLimitsPatch[] = []
  const localWorkspace = { schemaVersion: 1, tabs: [], activeTabId: null }
  const prefs = { preferences: {}, runtime: RUNTIME, workspace: { schemaVersion: 1, tabs: [], activeTabId: 'stale' } } as unknown as PreferencesView
  const api = {
    getPreferences: async () => prefs,
    aiPolicy: async () => { throw new Error('not used') },
    savePreferences: async () => prefs,
    updateAiPolicy: async () => { throw new Error('not used') },
    updateRuntimeLimits: async (patch: RuntimeLimitsPatch): Promise<RuntimeLimitsView> => {
      calls.push(patch)
      if (options.reject !== undefined) throw options.reject
      const numeric: Record<string, number> = {}
      for (const [key, value] of Object.entries(patch)) if (typeof value === 'number') numeric[key] = value
      return { ...RUNTIME, limits: { ...RUNTIME.limits, ...numeric } }
    },
    clearHistory: async () => undefined,
  }
  const store = createPreferencesStore({ api, workspace: () => localWorkspace as never })
  if (options.loaded !== false) store.apply(prefs, undefined)
  return { store, calls, localWorkspace }
}

test('preferences: saveRuntimeLimits sends the patch through the Host and replaces prefs.runtime with the answered limits', async () => {
  const { store, calls, localWorkspace } = harness()
  const answered = await store.saveRuntimeLimits({ 'query.statementTimeoutMs': 900_000 })
  assert.deepEqual(calls, [{ 'query.statementTimeoutMs': 900_000 }])
  assert.equal(answered?.limits['query.statementTimeoutMs'], 900_000)
  const state = store.store.get()
  assert.equal(state.prefs?.runtime.limits['query.statementTimeoutMs'], 900_000, 'the settings table re-renders from the Host answer')
  assert.equal(state.prefs?.runtime.limits['query.runTimeoutMs'], 300_000, 'limits the patch did not name keep their values')
  assert.equal(state.prefs?.workspace, localWorkspace, "the editor's newer workspace document is not clobbered by the save")
  assert.equal(state.configError, undefined)
  assert.equal(state.saving, false, 'the write queue settles')
})

test('preferences: a refused runtime limit save is reported through configError and leaves the shown limits unchanged', async () => {
  const { store } = harness({ reject: new Error('Configuration for "database" is overridden by a home patch or command-line overlay') })
  const answered = await store.saveRuntimeLimits({ 'query.statementTimeoutMs': 1_000 })
  assert.equal(answered, undefined)
  const state = store.store.get()
  assert.equal(state.prefs?.runtime.limits['query.statementTimeoutMs'], 60_000)
  assert.equal(state.configError, '运行限制保存失败：Configuration for "database" is overridden by a home patch or command-line overlay')
  assert.equal(state.saving, false)
})

test('preferences: a runtime limit save before the settings were loaded writes without inventing a PreferencesView, and later writes share one queue', async () => {
  const { store, calls } = harness({ loaded: false })
  const runtime = await store.saveRuntimeLimits({ 'query.runTimeoutMs': 600_000 })
  assert.equal(runtime?.limits['query.runTimeoutMs'], 600_000)
  assert.equal(store.store.get().prefs, undefined)
  assert.equal(store.pendingWrites(), 0)
  await Promise.all([store.saveRuntimeLimits({ 'query.runTimeoutMs': 100_000 }), store.saveRuntimeLimits({ 'query.statementTimeoutMs': 120_000 })])
  assert.equal(calls.length, 3)
  assert.equal(store.store.get().saving, false)
})

test('preferences: RuntimeLimitsPatch keys travel unchanged so the Host can validate each one', async () => {
  const { store, calls } = harness()
  await store.saveRuntimeLimits({ 'query.statementTimeoutMs': 900_000, 'query.runTimeoutMs': 1_800_000 })
  assert.deepEqual(Object.keys(calls[0]!).sort(), ['query.runTimeoutMs', 'query.statementTimeoutMs'])
})

test('preferences: saved result display options reach another mounted preferences store immediately', async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { value: new EventTarget(), configurable: true })
  try {
    const workspace = { schemaVersion: 1 as const, tabs: [] as const, activeTabId: null }
    const base = {
      workspace, runtime: RUNTIME,
      preferences: {
        schemaVersion: 1, format: { keywordCase: 'upper', indent: 2 },
        results: { fetchSize: 200, maxRows: 100_000, maxMb: 64, gridStyle: 'grid', zebraStripes: false, fieldAlignment: 'center' },
        historyEnabled: true, language: 'zh', layout: {},
      },
    } as unknown as PreferencesView
    const savePreferences = async (patch: Parameters<PreferencesStore['savePatch']>[0]): Promise<PreferencesView> => ({
      ...base,
      preferences: {
        ...base.preferences,
        results: { ...base.preferences.results, ...(patch.results ?? {}) },
      },
    })
    const api = { savePreferences } as unknown as Parameters<typeof createPreferencesStore>[0]['api']
    const settings = createPreferencesStore({ api, workspace: () => workspace })
    const workbench = createPreferencesStore({ api, workspace: () => workspace })
    settings.apply(base, undefined)
    workbench.apply(base, undefined)
    try {
      await settings.savePatch({ results: { gridStyle: 'compact', zebraStripes: true, fieldAlignment: 'right' } })
      assert.deepEqual(
        {
          gridStyle: workbench.store.get().prefs?.preferences.results.gridStyle,
          zebraStripes: workbench.store.get().prefs?.preferences.results.zebraStripes,
          fieldAlignment: workbench.store.get().prefs?.preferences.results.fieldAlignment,
        },
        { gridStyle: 'compact', zebraStripes: true, fieldAlignment: 'right' },
        'the open workbench store applies the saved display options without a reload',
      )
    } finally {
      settings.dispose()
      workbench.dispose()
    }
  } finally {
    if (previousWindow === undefined) Reflect.deleteProperty(globalThis, 'window')
    else Object.defineProperty(globalThis, 'window', previousWindow)
  }
})
