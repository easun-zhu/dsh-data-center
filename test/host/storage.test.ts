/**
 * The repositories under `host/storage/` over a fake storage domain that enforces DSH's per-record key
 * rule (M3 finding 51). Record keys become file names there and must match `/^[a-zA-Z0-9_-]+/`; the
 * `ai_sessions` key is derived from foreign ids — a session id DSH issued and a connection id we issued —
 * and the first D21 build keyed them `<sessionId>::<connectionId>`. The per-record unit refused the colons,
 * so no workbench session could be opened and 269 tests stayed green: every other test used the in-memory
 * binding store, which never meets that rule. These do.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_AI_POLICY, bindingKey, historyKey } from '../../src/host/domain/index.ts'
import { DomainError } from '../../src/shared/index.ts'
import { DomainConnectionStore, DomainHistoryStore, DomainPolicyRepository, DomainPreferences, DomainSessionBindingStore } from '../../src/host/storage/index.ts'
import { TEST_RECORD } from '../helpers/fakes.ts'
import { DSH_SAFE_KEY_RE, fakeDataCenterDomain } from '../helpers/fake-domain.ts'

/** The ids from the report: a session DSH opened and the connection the user had just created. */
const SESSION = 'session-1b40d56d-3e9a-4986-9080-51b0f4b2ce8c'
const CONNECTION = '94189eb6-fc38-4f93-9938-38a2ca78342f'

test('the fake meets the rule that rejected the first D21 key: `<sessionId>::<connectionId>` is refused on write and on delete', async () => {
  const domain = fakeDataCenterDomain()
  const table = domain.tables.ai_sessions
  await assert.rejects(table.put(`${SESSION}::${CONNECTION}`, { sessionId: SESSION, connectionId: CONNECTION, boundAt: 1, database: null, role: 'primary' }), /not path-safe/)
  await assert.rejects(table.delete(`${SESSION}::${CONNECTION}`), /not path-safe/)
})

test("ai_sessions: the row DSH's ids produce is accepted, read back with the pre-M3 defaults, and removed by the same pair", async () => {
  const domain = fakeDataCenterDomain()
  const store = new DomainSessionBindingStore(domain)
  await store.put({ sessionId: SESSION, connectionId: CONNECTION, boundAt: 1, database: null, role: 'primary' })
  assert.deepEqual([...domain.tables.ai_sessions.keys()], [`${SESSION}__${CONNECTION}`])
  assert.equal(bindingKey(SESSION, CONNECTION), `${SESSION}__${CONNECTION}`)
  assert.deepEqual(await store.list(), [{ sessionId: SESSION, connectionId: CONNECTION, boundAt: 1, database: null, role: 'primary' }])
  await store.remove(SESSION, CONNECTION)
  assert.equal(domain.tables.ai_sessions.size, 0)
  await store.remove(SESSION, CONNECTION) // absent: a no-op, as in the per-record unit
})

test('ai_sessions: ids the layout would refuse are escaped, distinct pairs keep distinct keys, and a pre-D21 row never collides', async () => {
  const domain = fakeDataCenterDomain()
  const store = new DomainSessionBindingStore(domain)
  const ids = ['a:b', 'x/y', '..', '_', '__', '_5f', '会话', 'é', '😀', '']
  for (const sessionId of ids) {
    for (const connectionId of ids) {
      await store.put({ sessionId, connectionId, boundAt: 1, database: null, role: 'comparison' })
    }
  }
  const keys = [...domain.tables.ai_sessions.keys()]
  assert.equal(keys.length, ids.length * ids.length)
  assert.ok(keys.every((key) => DSH_SAFE_KEY_RE.test(key)))
  // list() reads records, not keys; rows written before D21 (no database / role) read with the defaults.
  const legacy = { sessionId: 'session-legacy', connectionId: 'old', boundAt: 0 }
  domain.tables.ai_sessions.rows.set('session-legacy', legacy as never)
  assert.ok(!keys.includes('session-legacy'))
  await store.put({ sessionId: 'session-legacy', connectionId: 'old', boundAt: 2, database: 'app', role: 'primary' })
  assert.deepEqual([...domain.tables.ai_sessions.keys()].filter((key) => key.startsWith('session-legacy')), ['session-legacy', 'session-legacy__old'])
  const restored = (await store.list()).filter((record) => record.sessionId === 'session-legacy')
  assert.deepEqual(restored.map(({ database, role }) => ({ database, role })), [{ database: null, role: 'primary' }, { database: 'app', role: 'primary' }])
})

test('connections, policy, preferences and the global slot round-trip; policy is updated in place after the controller seeds it', async () => {
  const domain = fakeDataCenterDomain()
  const connections = new DomainConnectionStore(domain)
  await connections.put(TEST_RECORD)
  assert.deepEqual(await connections.get('c1'), TEST_RECORD)
  assert.equal((await connections.list()).length, 1)
  assert.equal(await connections.get('nope'), undefined)
  assert.equal(await connections.delete('c1'), true)
  assert.equal(await connections.delete('c1'), false)

  const policy = new DomainPolicyRepository(domain)
  await assert.rejects(policy.save(DEFAULT_AI_POLICY), /missing-key/, 'the controller seeds `default` at open; update() refuses an absent key')
  await domain.tables.policy.put('default', DEFAULT_AI_POLICY)
  await policy.save({ ...DEFAULT_AI_POLICY, allowDrop: true })
  assert.deepEqual(domain.tables.policy.get('default'), { ...DEFAULT_AI_POLICY, allowDrop: true })

  const preferences = new DomainPreferences(domain)
  assert.deepEqual(await preferences.layout(), {})
  await domain.tables.preferences.put('default', { layout: { root: '300px' } })
  assert.deepEqual(await preferences.layout(), { root: '300px' })
  assert.equal(await preferences.lastConnectionId(), null)
  await preferences.setLastConnectionId('c1')
  assert.equal(await preferences.lastConnectionId(), 'c1')
})

test('preferences: the editor strip (M3 round 11) is saved into the record next to the layout, read back, and bounded', async () => {
  const domain = fakeDataCenterDomain()
  const preferences = new DomainPreferences(domain)
  assert.equal(await preferences.editorLayout(), null, 'nothing to restore before the first save')
  const layout = {
    tabs: [
      { kind: 'sql', id: 't1', title: 'SQL 1', text: 'SELECT 1', database: { connectionId: 'c1', name: 'app' } },
      { kind: 'connection', id: 't2', title: 'local84', connectionId: 'c1' },
    ] as const,
    activeId: 't2',
  }
  await preferences.saveEditorLayout(layout)
  assert.deepEqual(await preferences.editorLayout(), layout)
  await domain.tables.preferences.put('default', { layout: { root: '300px' }, editor: layout })
  await preferences.saveEditorLayout({ tabs: [], activeId: null })
  assert.deepEqual(domain.tables.preferences.get('default'), { layout: { root: '300px' }, editor: { tabs: [], activeId: null } }, 'the layout survives')
  assert.deepEqual(await preferences.editorLayout(), { tabs: [], activeId: null }, 'an emptied strip is a saved state, not "nothing"')
  // A record is one JSON document: an oversized strip is refused with a reason, before the storage domain sees it.
  const tooMany = { tabs: Array.from({ length: 101 }, (_, index) => ({ kind: 'sql', id: `t${index}`, title: 'SQL', text: '', database: null })), activeId: null }
  await assert.rejects(preferences.saveEditorLayout(tooMany as never), (error: unknown) => error instanceof DomainError && error.code === 'database/invalid-request' && JSON.stringify(error.details).includes('tabs'))
  assert.deepEqual(await preferences.editorLayout(), { tabs: [], activeId: null }, 'the refused save changed nothing')
})

test('history (M4 round 6): rows round-trip under path-safe keys, and preferences.history survives saving the editor strip and the format options', async () => {
  const domain = fakeDataCenterDomain()
  const store = new DomainHistoryStore(domain)
  const key = historyKey(1_763_000_000_000, 1)
  assert.match(key, DSH_SAFE_KEY_RE, 'the key is a file name in the per-record unit')
  await store.put(key, { at: 1_763_000_000_000, connectionId: 'c1', database: 'app', sql: 'SELECT 1', state: 'running', truncated: false })
  await store.put(key, { at: 1_763_000_000_000, connectionId: 'c1', database: 'app', sql: 'SELECT 1', state: 'completed', durationMs: 3, truncated: false })
  assert.deepEqual(domain.tables.history.get(key), { at: 1_763_000_000_000, connectionId: 'c1', database: 'app', sql: 'SELECT 1', state: 'completed', durationMs: 3, truncated: false })
  assert.deepEqual(await store.list({ connectionId: 'c1', limit: 10 }), [{ key, at: 1_763_000_000_000, connectionId: 'c1', database: 'app', sql: 'SELECT 1', state: 'completed', durationMs: 3, truncated: false }])
  await assert.rejects(domain.tables.history.put('a:key', domain.tables.history.get(key)!), /not path-safe/, 'the fake meets the unit\'s rule for this table too')

  const preferences = new DomainPreferences(domain)
  assert.equal(await preferences.historyOptions(), null, 'never saved: enabled, the default')
  await assert.rejects(
    preferences.saveHistoryOptions({ enabled: 'yes' } as never),
    (error: unknown) => error instanceof DomainError && error.code === 'database/invalid-request' && JSON.stringify(error.details).includes('enabled'),
  )
  assert.equal(await preferences.historyOptions(), null, 'the refused save changed nothing')
  await preferences.saveHistoryOptions({ enabled: false })
  assert.deepEqual(await preferences.historyOptions(), { enabled: false })
  // M4 finding 33: the other two saves keep the switch, and the switch's save keeps them.
  await preferences.saveEditorLayout({ tabs: [], activeId: null })
  await preferences.saveFormatOptions({ keywordCase: 'upper', indent: 2 })
  assert.deepEqual(await preferences.historyOptions(), { enabled: false }, 'saving the strip and the options kept the switch')
  await preferences.saveHistoryOptions({ enabled: true })
  assert.deepEqual(domain.tables.preferences.get('default'), {
    layout: {}, editor: { tabs: [], activeId: null }, format: { keywordCase: 'upper', indent: 2 }, history: { enabled: true },
  }, 'saving the switch kept the strip and the options')
  // A record written before D29 has no `history`: it is not invented, and reads as the default.
  await domain.tables.preferences.put('default', { layout: { root: '300px' }, editor: null, format: null })
  await preferences.saveEditorLayout({ tabs: [], activeId: null })
  assert.deepEqual(domain.tables.preferences.get('default'), { layout: { root: '300px' }, editor: { tabs: [], activeId: null }, format: null })
  assert.equal(await preferences.historyOptions(), null)
  await store.clear()
  assert.equal(domain.tables.history.size, 0)
})

test('preferences.ai (M4 round 13): the AI pane\'s Workspace choice round-trips, is validated, and survives the other saves', async () => {
  const domain = fakeDataCenterDomain()
  const preferences = new DomainPreferences(domain)
  assert.equal(await preferences.aiOptions(), null, 'never saved: follow the main view, the default')
  await assert.rejects(
    preferences.saveAiOptions({ workspaceId: 7 } as never),
    (error: unknown) => error instanceof DomainError && error.code === 'database/invalid-request' && JSON.stringify(error.details).includes('workspaceId'),
  )
  assert.equal(await preferences.aiOptions(), null, 'the refused save changed nothing')
  await preferences.saveAiOptions({ workspaceId: '' })
  assert.deepEqual(await preferences.aiOptions(), { workspaceId: '' }, "'' is a saved choice (follow), not nothing")
  await preferences.saveAiOptions({ workspaceId: 'ws-9' })
  // The other saves keep the choice; its save keeps them (M4 finding 33).
  await preferences.saveFormatOptions({ keywordCase: 'lower', indent: 4 })
  await preferences.saveHistoryOptions({ enabled: false })
  assert.deepEqual(await preferences.aiOptions(), { workspaceId: 'ws-9' })
  await preferences.saveAiOptions({ workspaceId: 'ws-1' })
  assert.deepEqual(domain.tables.preferences.get('default'), {
    layout: {}, editor: null, format: { keywordCase: 'lower', indent: 4 }, history: { enabled: false }, ai: { workspaceId: 'ws-1' },
  }, 'saving the choice kept the options and the switch')
  // A record written before M4 round 13 has no `ai`: it is not invented, and reads as the default.
  await domain.tables.preferences.put('default', { layout: {}, editor: null })
  await preferences.saveFormatOptions({ keywordCase: 'upper', indent: 2 })
  assert.deepEqual(domain.tables.preferences.get('default'), { layout: {}, editor: null, format: { keywordCase: 'upper', indent: 2 } })
  assert.equal(await preferences.aiOptions(), null)
})

test('preferences.results (M4 round 14): 每次取回 and the budget round-trip, are validated against their ranges, and survive the other saves', async () => {
  const domain = fakeDataCenterDomain()
  const preferences = new DomainPreferences(domain)
  assert.equal(await preferences.resultsOptions(), null, 'never saved: the defaults')
  await assert.rejects(
    preferences.saveResultsOptions({ fetchSize: 10, maxRows: 100_000, maxMb: 64 }),
    (error: unknown) => error instanceof DomainError && error.code === 'database/invalid-request' && JSON.stringify(error.details).includes('fetchSize'),
    'a fetch size under 50 is refused',
  )
  await assert.rejects(
    preferences.saveResultsOptions({ fetchSize: 200, maxRows: 2_000_000, maxMb: 64 }),
    (error: unknown) => error instanceof DomainError && error.code === 'database/invalid-request' && JSON.stringify(error.details).includes('maxRows'),
    'a row budget over a million is refused',
  )
  assert.equal(await preferences.resultsOptions(), null, 'the refused saves changed nothing')
  await preferences.saveResultsOptions({ fetchSize: 500, maxRows: 50_000, maxMb: 32 })
  await preferences.saveAiOptions({ workspaceId: 'ws-9' })
  await preferences.saveFormatOptions({ keywordCase: 'lower', indent: 'tab' })
  assert.deepEqual(await preferences.resultsOptions(), { fetchSize: 500, maxRows: 50_000, maxMb: 32 }, 'the other saves kept it')
  await preferences.saveResultsOptions({ fetchSize: 200, maxRows: 100_000, maxMb: 64 })
  assert.deepEqual(domain.tables.preferences.get('default'), {
    layout: {}, editor: null, format: { keywordCase: 'lower', indent: 'tab' }, ai: { workspaceId: 'ws-9' }, results: { fetchSize: 200, maxRows: 100_000, maxMb: 64 },
  }, 'its save kept the other sections')
})
