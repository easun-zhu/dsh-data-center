/**
 * The AI pane's client half (design §5.2, §12 store `ai`): the bindings mirror, which conversation a
 * connection shows, and the session manager over fake DSH services — create under the DBA preset, bind
 * before showing, retain with the conversation facet, release on unmount.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { SessionBinding } from '../../src/shared/index.ts'
import { AiSessions, DBA_PRESET, RETAIN, createAiStore, createEditorStore } from '../../src/client/stores/index.ts'
import type { DatabaseApi, RemoteResult } from '../../src/client/remote/index.ts'

const ok = <T>(value: T): RemoteResult<T> => ({ ok: true, value })

function fakeApi(bindings: SessionBinding[], onCreateBind?: (sessionId: string) => SessionBinding | Error): DatabaseApi {
  return {
    sessionBindings: async () => ok(bindings),
    // Mirrors the real Gateway (dsh-api-gateway prepareInvocation): every declared parameter must be passed.
    bindSession: async (...args: unknown[]) => {
      if (args.length !== 3) return { ok: false, error: { code: 'remote/unknown', message: `client api: database/bindSession expected 3 argument(s), got ${args.length}` } }
      const [sessionId, connectionId] = args as [string, string]
      const outcome = onCreateBind?.(sessionId)
      if (outcome instanceof Error) return { ok: false, error: { code: 'database/internal', message: outcome.message } }
      return ok(outcome ?? { sessionId, connectionId, boundAt: 1000 + bindings.length, database: null })
    },
  } as unknown as DatabaseApi
}

function fakeServices(options: { readonly workspaceId?: string; readonly createFails?: boolean } = {}) {
  const created: { workspaceId?: string; agentPreset?: string }[] = []
  const retained: { sessionId: string; options: unknown }[] = []
  const released: string[] = []
  const opened: string[] = []
  let seq = 0
  const services = {
    sessions: {
      create: async (request: { workspaceId?: string; agentPreset?: string }) => {
        if (options.createFails) throw new Error('no workspace')
        created.push(request)
        return `s${++seq}`
      },
      retain: (sessionId: string, retainOptions: unknown) => {
        retained.push({ sessionId, options: retainOptions })
        return { sessionId, ready: Promise.resolve(undefined), release: () => { released.push(sessionId) } }
      },
    },
    uiWorkspace: { openSession: (sessionId: string) => { opened.push(sessionId) } },
    preferredWorkspaceId: () => options.workspaceId,
  }
  return { services, created, retained, released, opened }
}

test('the ai store mirrors the Host bindings and picks the latest conversation of a connection', async () => {
  const api = fakeApi([
    { sessionId: 'a', connectionId: 'c1', boundAt: 1, database: null, role: 'primary' as const },
    { sessionId: 'b', connectionId: 'c1', boundAt: 5, database: null, role: 'primary' as const },
    { sessionId: 'c', connectionId: 'c2', boundAt: 9, database: null, role: 'primary' as const },
  ])
  const store = createAiStore(api)
  assert.equal(store.getSnapshot().phase, 'idle')
  assert.equal(store.latestSession('c1'), undefined)
  await store.load()
  assert.equal(store.getSnapshot().phase, 'ready')
  assert.equal(store.latestSession('c1'), 'b')
  assert.equal(store.latestSession('c2'), 'c')
  assert.equal(store.latestSession('c3'), undefined)
  store.adopt({ sessionId: 'd', connectionId: 'c1', boundAt: 50, database: null, role: 'primary' })
  assert.equal(store.latestSession('c1'), 'd')
  store.adopt({ sessionId: 'd', connectionId: 'c1', boundAt: 51, database: null, role: 'primary' })
  assert.equal(store.getSnapshot().bindings.filter((binding) => binding.sessionId === 'd').length, 1)
  store.forget('d')
  assert.equal(store.latestSession('c1'), 'b')
  store.setWidth(100)
  assert.equal(store.getSnapshot().width, 320)
  store.setWidth(5000)
  assert.equal(store.getSnapshot().width, 880)
  store.setWidth(600)
  assert.equal(store.getSnapshot().width, 600)
  store.setCollapsed(true)
  assert.equal(store.getSnapshot().collapsed, true)
})

test('the ai store keeps comparison bindings (D21) apart: they never switch the pane and are listed per conversation', async () => {
  const api = fakeApi([
    { sessionId: 'a', connectionId: 'c1', boundAt: 1, database: null, role: 'primary' as const },
    { sessionId: 'a', connectionId: 'c2', boundAt: 2, database: 'app', role: 'comparison' as const },
  ])
  const store = createAiStore(api)
  await store.load()
  assert.equal(store.latestSession('c1'), 'a')
  assert.equal(store.latestSession('c2'), undefined, 'a comparison binding is no conversation of its own')
  assert.deepEqual(store.comparisonsOf('a').map((binding) => binding.connectionId), ['c2'])
  assert.deepEqual(store.comparisonsOf('zzz'), [])
  // Adopting the comparison row again (database narrowed) replaces that row only; the primary stays.
  store.adopt({ sessionId: 'a', connectionId: 'c2', boundAt: 2, database: 'mysql', role: 'comparison' })
  assert.equal(store.getSnapshot().bindings.length, 2)
  assert.equal(store.comparisonsOf('a')[0]?.database, 'mysql')
  store.forgetConnection('a', 'c2')
  assert.deepEqual(store.comparisonsOf('a'), [])
  assert.equal(store.latestSession('c1'), 'a')
})

test('the ai store reports a failed mirror as an error, not as "no bindings"', async () => {
  const store = createAiStore({ sessionBindings: async () => ({ ok: false, error: { code: 'database/permission-denied', message: 'no' } }) } as unknown as DatabaseApi)
  await store.load()
  assert.equal(store.getSnapshot().phase, 'error')
  assert.equal(store.getSnapshot().error?.code, 'database/permission-denied')
})

test('AiSessions: an existing binding is retained as is; a new conversation is created under the DBA preset and bound before it is shown', async () => {
  const services = fakeServices({ workspaceId: 'ws-1' })
  const store = createAiStore(fakeApi([{ sessionId: 'old', connectionId: 'c1', boundAt: 1, database: null, role: 'primary' as const }]))
  await store.load()
  const sessions = new AiSessions({ services: services.services, api: fakeApi([], (sessionId) => ({ sessionId, connectionId: 'c1', boundAt: Date.now(), database: null, role: 'primary' as const })), store })
  const existing = await sessions.open('c1')
  assert.equal(existing.sessionId, 'old')
  assert.deepEqual(services.created, [])
  assert.deepEqual(services.retained, [{ sessionId: 'old', options: RETAIN }])
  assert.equal(RETAIN.facets.conversation, true)

  const fresh = await sessions.open('c1', { fresh: true })
  assert.equal(fresh.sessionId, 's1')
  assert.deepEqual(services.created, [{ workspaceId: 'ws-1', agentPreset: DBA_PRESET }])
  assert.equal(store.latestSession('c1'), 's1')
  // Retaining the same conversation twice hands out one reference; releasing once drops it.
  assert.equal(sessions.retain('s1'), fresh)
  sessions.release('s1')
  sessions.release('s1')
  assert.deepEqual(services.released, ['s1'])

  // Without any binding, open() creates; without a workspace the request names none and the Host decides.
  services.created.length = 0
  services.services.preferredWorkspaceId = () => undefined
  const first = await sessions.open('c9')
  assert.equal(first.sessionId, 's2')
  assert.deepEqual(services.created, [{ agentPreset: DBA_PRESET }])
  sessions.openInMain(first.sessionId)
  assert.deepEqual(services.opened, ['s2'])

  // The pane's pinned Workspace (M4 round 13) reaches create; '' falls back to the main view's rule.
  services.services.preferredWorkspaceId = (pinned?: string) => pinned || 'ws-auto'
  services.created.length = 0
  await sessions.open('c1', { fresh: true, workspaceId: 'ws-9' })
  await sessions.open('c1', { fresh: true, workspaceId: '' })
  assert.deepEqual(services.created, [{ workspaceId: 'ws-9', agentPreset: DBA_PRESET }, { workspaceId: 'ws-auto', agentPreset: DBA_PRESET }])
  sessions.dispose()
  assert.ok(services.released.includes('s2'))
})

test('AiSessions: a failing create or bind surfaces as the rejection the pane shows; nothing is retained', async () => {
  const services = fakeServices({ workspaceId: 'ws-1', createFails: true })
  const sessions = new AiSessions({ services: services.services, api: fakeApi([]), store: createAiStore(fakeApi([])) })
  await assert.rejects(sessions.open('c1', { fresh: true }), /no workspace/)
  const refused = new AiSessions({ services: fakeServices({ workspaceId: 'ws-1' }).services, api: fakeApi([], () => new Error('already bound')), store: createAiStore(fakeApi([])) })
  await assert.rejects(refused.open('c1', { fresh: true }), { code: 'database/internal' })
  assert.deepEqual(services.retained, [])
})

test('editor.openSql fills the active empty SQL tab, otherwise opens a new one', () => {
  let n = 0
  const editor = createEditorStore(() => `t${++n}`)
  // An empty strip gets the SQL in a new tab.
  assert.equal(editor.openSql('SELECT 1'), 't1')
  assert.equal(textOf(editor), 'SELECT 1')
  editor.addTab()
  editor.setText('t2', '')
  assert.equal(editor.openSql('SELECT 2'), 't2')
  assert.equal(textOf(editor), 'SELECT 2')
  assert.equal(editor.getSnapshot().tabs.length, 2)
  editor.setActive('t1')
  assert.equal(editor.openSql('SELECT 3'), 't3', 'a tab with text is never overwritten')
  assert.equal(editor.getSnapshot().tabs.length, 3)
})

/** The active tab's SQL, as the editor shows it. */
function textOf(editor: ReturnType<typeof createEditorStore>): string | undefined {
  const tab = editor.active()
  return tab?.kind === 'sql' ? tab.text : undefined
}
