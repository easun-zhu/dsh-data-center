/**
 * The `@<connection>[/<database>]` composer source (D21): candidates per query shape (connections, then
 * databases after a drill), the pick's two effects (reference inserted + connection added to the
 * conversation on the Host), the drill text, what the model reads for a mention, and the lexicon.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { ConnectionView, SessionBinding } from '../../src/shared/index.ts'
import type { ClientSessionContext } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import {
  MENTION_SOURCE, connectionMentionCandidates, createConnectionMentionSource, mentionRef, mentionText, parseMentionQuery, parseMentionRef, serializeMention,
} from '../../src/client/stores/index.ts'

const CONNECTIONS: readonly ConnectionView[] = [
  { id: 'c1', name: 'local84', engine: 'mysql', flavor: 'native', host: '127.0.0.1', port: 3308, user: 'root', database: 'mysql', auth: { kind: 'env', passwordRef: 'DC_DB_LOCAL84_PASSWORD' }, credentialConfigured: true, tls: 'unverified', readOnly: false, revision: 1, environment: '', color: 'neutral' },
  { id: 'c2', name: 'uat pg', engine: 'postgres', flavor: 'native', host: '10.0.0.2', port: 5432, user: 'postgres', database: '', auth: { kind: 'none' }, credentialConfigured: false, tls: 'disabled', readOnly: false, revision: 1, environment: '', color: 'neutral' },
]
const t = (key: string, params?: Record<string, string | number>): string => (key === 'mention.section.database' ? `databases of ${params?.name ?? ''}` : key)
const SESSION = { sessionId: 'sess-1' } as unknown as ClientSessionContext

test('mention text, refs and queries round-trip; names with spaces use the quoted @ grammar', () => {
  assert.equal(mentionText('local84'), '@local84')
  assert.equal(mentionText('local84', 'app'), '@local84/app')
  assert.equal(mentionText('uat pg'), '@"uat pg')
  assert.equal(mentionText('uat pg', 'app'), '@"uat pg/app')
  assert.equal(mentionRef('c1'), 'c1')
  assert.equal(mentionRef('c1', 'app'), 'c1/app')
  assert.deepEqual(parseMentionRef('c1/app'), { connectionId: 'c1', database: 'app' })
  assert.deepEqual(parseMentionRef('c1'), { connectionId: 'c1', database: null })
  assert.deepEqual(parseMentionQuery('ua'), { name: 'ua', database: undefined })
  assert.deepEqual(parseMentionQuery('uat pg/ap'), { name: 'uat pg', database: 'ap' })
  assert.deepEqual(parseMentionQuery('"uat pg'), { name: '"uat pg', database: undefined })
})

test('candidates: connections while no database is typed (drillable, with their role), then the databases of the named connection', () => {
  const bindings: SessionBinding[] = [{ sessionId: 'sess-1', connectionId: 'c1', boundAt: 1, database: null, role: 'primary' }]
  const deps = {
    connections: CONNECTIONS,
    databasesOf: (id: string) => (id === 'c1' ? ['mysql', 'app', 'information_schema'] : null),
    bindingOf: (sessionId: string, connectionId: string) => bindings.find((binding) => binding.sessionId === sessionId && binding.connectionId === connectionId),
    t,
  }
  const all = connectionMentionCandidates(deps, 'sess-1', '')
  assert.deepEqual(all.map((candidate) => candidate.name), ['local84', 'uat pg'])
  assert.equal(all[0]?.drill, true)
  assert.equal(all[0]?.value, 'c1')
  assert.equal(all[0]?.label, '@local84')
  assert.equal(all[0]?.description, 'mysql 127.0.0.1:3308/mysql')
  assert.equal(all[0]?.hint, 'mention.role.primary')
  assert.equal(all[1]?.label, '@"uat pg')
  assert.equal(all[1]?.hint, undefined, 'an unbound connection carries no role hint')
  assert.deepEqual(connectionMentionCandidates(deps, 'sess-1', 'UAT').map((candidate) => candidate.name), ['uat pg'], 'the query is case-insensitive')
  assert.deepEqual(connectionMentionCandidates(deps, 'sess-1', 'zzz'), [])

  const databases = connectionMentionCandidates(deps, 'sess-1', 'local84/ap')
  assert.deepEqual(databases.map((candidate) => candidate.name), ['app'])
  assert.equal(databases[0]?.value, 'c1/app')
  assert.equal(databases[0]?.label, '@local84/app')
  assert.equal(databases[0]?.section, 'databases of local84')
  assert.equal(databases[0]?.hint, undefined)
  assert.deepEqual(connectionMentionCandidates(deps, 'sess-1', '"uat pg/x'), [], 'databases not loaded yet → nothing (the source loads them first)')
  bindings[0] = { sessionId: 'sess-1', connectionId: 'c1', boundAt: 1, database: 'app', role: 'primary' }
  assert.equal(connectionMentionCandidates(deps, 'sess-1', 'local84/app')[0]?.hint, 'mention.role.current')
})

test('the source: a settling pick inserts the reference and adds the connection to the conversation; a drill writes @name/', async () => {
  const added: unknown[] = []
  const reports: string[] = []
  let loaded = 0
  let listed: string[] | null = null
  const bindings: SessionBinding[] = []
  const source = createConnectionMentionSource({
    connections: () => CONNECTIONS,
    bindingOf: (sessionId, connectionId) => bindings.find((binding) => binding.sessionId === sessionId && binding.connectionId === connectionId),
    databasesOf: (id) => (id === 'c1' ? listed : null),
    ensureDatabases: async () => { loaded += 1; listed = ['mysql', 'app'] },
    addTarget: async (...args) => { added.push(args); return bindings[0] },
    report: (message) => { reports.push(message) },
    t,
  })
  assert.equal(source.trigger, '@')
  assert.equal(source.name, MENTION_SOURCE)
  assert.deepEqual(source.lexicon?.(SESSION), ['local84', 'uat pg'])

  const connections = await source.candidates(SESSION, { query: 'lo', position: 'inline', drilled: false, signal: new AbortController().signal })
  assert.deepEqual(connections.map((candidate) => candidate.name), ['local84'])
  const drill = source.onPick({ candidate: connections[0]!, session: SESSION, position: 'inline', via: 'menu', action: 'drill', span: { start: 0, end: 3, draftRev: 1 } })
  assert.deepEqual(drill, { text: '@local84/', continue: true })
  assert.deepEqual(added, [], 'a drill adds nothing')

  // After the drill the query names the connection: the source loads its databases once, then lists them.
  const databases = await source.candidates(SESSION, { query: 'local84/ap', position: 'inline', drilled: true, signal: new AbortController().signal })
  assert.equal(loaded, 1)
  assert.deepEqual(databases.map((candidate) => candidate.label), ['@local84/app'])
  assert.deepEqual(source.header?.(SESSION, { query: 'local84/ap', drilled: true }), [
    { label: 'mention.section', value: '' }, { label: 'local84', value: '', current: true },
  ])
  assert.equal(source.header?.(SESSION, { query: 'lo', drilled: false }), undefined)

  const pick = source.onPick({ candidate: databases[0]!, session: SESSION, position: 'inline', via: 'menu', action: 'pick', span: { start: 0, end: 12, draftRev: 2 } })
  assert.deepEqual(pick, { insert: { source: MENTION_SOURCE, ref: 'c1/app', label: '@local84/app', clipboardText: '@local84/app' } })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(added, [['sess-1', 'c1', 'app']])
  assert.deepEqual(reports, [])

  // A crumb pick (value '') returns to the connection list; an unknown value inserts nothing.
  assert.deepEqual(source.onPick({ candidate: { name: 'x', value: '' }, session: SESSION, position: 'inline', via: 'menu', action: 'drill', span: { start: 0, end: 3, draftRev: 3 } }), { text: '@', continue: true })
  assert.equal(source.onPick({ candidate: { name: 'x', value: 'nope' }, session: SESSION, position: 'inline', via: 'menu', action: 'pick', span: { start: 0, end: 3, draftRev: 3 } }), undefined)
})

test('the codec: the clipboard keeps the draft spelling; the model reads the mention with its coordinates', () => {
  const source = createConnectionMentionSource({
    connections: () => CONNECTIONS,
    bindingOf: () => undefined,
    databasesOf: () => null,
    ensureDatabases: async () => undefined,
    addTarget: async () => undefined,
    report: () => undefined,
    t,
  })
  assert.equal(source.codec?.clipboardText('c2'), '@"uat pg')
  assert.equal(source.codec?.clipboardText('c1/app'), '@local84/app')
  assert.equal(serializeMention(CONNECTIONS, 'c1/app'), '@local84/app — database connection "local84" (mysql 127.0.0.1:3308, database app). Use it through the database tools\' `target` argument.')
  assert.equal(serializeMention(CONNECTIONS, 'c2'), '@"uat pg — database connection "uat pg" (postgres 10.0.0.2:5432). Use it through the database tools\' `target` argument.')
  assert.equal(serializeMention(CONNECTIONS, 'zzz'), 'zzz', 'an unknown ref degrades to its id')
  assert.equal(serializeMention(CONNECTIONS, 'c1'), '@local84 — database connection "local84" (mysql 127.0.0.1:3308, database mysql). Use it through the database tools\' `target` argument.')
})
