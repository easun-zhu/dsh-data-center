/**
 * Editor persistence (design §12 store `editor`, M3 round 11) against a fake Remote: the saved strip is
 * restored once and only into an empty store, nothing is written before the restore lands (or the empty
 * starting state would overwrite what the user left), changes are saved after a quiet period, a detail
 * tab of a connection that no longer exists is dropped once the connection list is in, and a Host that
 * cannot be reached leaves the strip in memory only.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { ConnectionView, EditorLayout } from '../../src/shared/index.ts'
import type { DatabaseApi, RemoteResult } from '../../src/client/remote/index.ts'
import { attachEditorPersistence, createConnectionsStore, createEditorStore } from '../../src/client/stores/index.ts'

const ok = <T>(value: T): RemoteResult<T> => ({ ok: true, value })
const tick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const SQL: EditorLayout['tabs'][number] = { kind: 'sql', id: 's1', title: 'SQL 1', text: 'SELECT 1', database: null }
const connection = (id: string): ConnectionView => ({
  id, name: id, engine: 'mysql', flavor: 'native', host: 'h', port: 1, user: 'u', database: 'app', auth: { kind: 'none' }, credentialConfigured: true, tls: 'disabled', readOnly: false, revision: 1, environment: '', color: 'neutral',
})

function harness(options: { saved?: EditorLayout | null; unreachable?: boolean; connections?: ConnectionView[] } = {}) {
  const saves: EditorLayout[] = []
  const api = {
    async editorLayout() {
      if (options.unreachable) throw new Error('no transport')
      return ok(options.saved ?? null)
    },
    async saveEditorLayout(layout: EditorLayout) {
      saves.push(structuredClone(layout))
      return ok(undefined)
    },
    async listConnections() { return ok(options.connections ?? []) },
    async connectionStates() { return ok({}) },
  } as unknown as Pick<DatabaseApi, 'editorLayout' | 'saveEditorLayout'> & DatabaseApi
  const editor = createEditorStore()
  const connections = createConnectionsStore(api)
  const persistence = attachEditorPersistence(editor, api, connections, 1)
  return { editor, connections, persistence, saves }
}

test('the saved strip comes back on open; changes are saved after a quiet period, never before the restore', async () => {
  const saved: EditorLayout = { tabs: [SQL, { kind: 'connection', id: 'd', title: 'app', connectionId: 'c1' }], activeId: 's1' }
  const { editor, persistence, saves } = harness({ saved })
  assert.deepEqual(editor.getSnapshot(), { tabs: [], activeId: null }, 'empty until the Host answers')
  await tick()
  assert.deepEqual(editor.snapshot(), saved)
  assert.deepEqual(saves, [], 'restoring writes nothing')
  editor.setText('s1', 'SELECT 2')
  assert.deepEqual(saves, [], 'a change is not saved at once')
  await tick(10)
  assert.deepEqual(saves, [{ ...saved, tabs: [{ ...SQL, text: 'SELECT 2' }, saved.tabs[1]] }])
  editor.closeTab('d')
  persistence.dispose()
  await tick()
  assert.equal(saves.length, 2, 'dispose flushes what changed')
  assert.deepEqual(saves[1], { tabs: [{ ...SQL, text: 'SELECT 2' }], activeId: 's1' })
})

test('a tab the user opened before the restore landed is kept: the saved strip never overwrites it, and is saved over afterwards', async () => {
  const { editor, saves, persistence } = harness({ saved: { tabs: [SQL], activeId: 's1' } })
  const mine = editor.addTab()
  await tick()
  assert.deepEqual(editor.getSnapshot().tabs.map((tab) => tab.id), [mine])
  assert.deepEqual(saves, [])
  editor.setText(mine, 'SELECT 9')
  await tick(10)
  assert.deepEqual(saves, [{ tabs: [{ kind: 'sql', id: mine, title: 'SQL 1', text: 'SELECT 9', database: null }], activeId: mine }])
  persistence.dispose()
})

test('a detail tab whose connection no longer exists stays while the list loads and is dropped once it is in', async () => {
  const saved: EditorLayout = { tabs: [SQL, { kind: 'connection', id: 'd', title: 'old', connectionId: 'c-gone' }], activeId: 'd' }
  const { editor, connections, persistence } = harness({ saved, connections: [connection('c1')] })
  await tick()
  assert.deepEqual(editor.getSnapshot().tabs.map((tab) => tab.id), ['s1', 'd'], 'the list is not loaded yet')
  await connections.load()
  assert.deepEqual(editor.getSnapshot(), { tabs: [SQL], activeId: 's1' })
  persistence.dispose()
})

test('a Host that cannot be reached leaves the strip in memory and never throws into the workbench', async () => {
  const failing = harness({ unreachable: true })
  await tick()
  failing.editor.addTab()
  await tick(10)
  assert.equal(failing.editor.getSnapshot().tabs.length, 1)
  failing.persistence.dispose()
  await tick()
  assert.equal(failing.saves.length, 1, 'saving goes on regardless: the Host may be back')

  const editor = createEditorStore()
  const connections = createConnectionsStore({} as DatabaseApi)
  const bare = attachEditorPersistence(editor, {} as never, connections, 1)
  editor.addTab()
  editor.closeTab(editor.getSnapshot().tabs[0]!.id)
  await tick(10)
  assert.deepEqual(editor.getSnapshot(), { tabs: [], activeId: null }, 'an api without the methods is tolerated')
  bare.dispose()
})
