import test from 'node:test'
import assert from 'node:assert/strict'
import { connectionOfActiveEditor, createEditorStore } from '../packages/data-center/src/client/store/editorStore.ts'
import type { ConnectionView } from '../packages/data-center/src/shared/types.ts'

const connection = (id: string): ConnectionView => ({
  id: id as ConnectionView['id'], name: `连接 ${id}`, driverId: 'drv', productId: 'prod', options: {}, secretStatus: [], readOnly: false, color: 'neutral',
  revision: 1, createdAt: 0, updatedAt: 0, driverInstalled: true,
})
const EMPTY_DRIVERS = { apiVersion: 3 as const, packs: [] }

function harness(connections: readonly ConnectionView[]) {
  const connected: string[] = []
  const store = createEditorStore({
    drivers: () => EMPTY_DRIVERS, connections: () => connections,
    connect: (id) => { connected.push(id); return Promise.resolve(true) },
    ui: { notify: () => undefined, dismissNotice: () => undefined, setOverlay: () => undefined },
    persist: () => undefined,
  })
  return { store, connected }
}

test('restore: the toolbar picker shows the connection of the active editor instead of staying empty', () => {
  const live = [connection('a'), connection('b')]
  const { store } = harness(live)
  store.restore({
    schemaVersion: 1,
    tabs: [
      { id: 'tab-1', title: 'SELECT 1', text: 'SELECT 1', createdAt: 0 },
      { id: 'tab-2', title: 'SELECT 2', text: 'SELECT 2', targetRef: { connectionId: 'b' as ConnectionView['id'], expectedRevision: 1, namespace: ['dc_s5'] }, createdAt: 0 },
    ],
    activeTabId: 'tab-2', detailTabs: [], activeDetailId: null,
  }, live)
  // The restored tab keeps its explicit target and can execute; the picker must name that connection.
  assert.equal(store.store.get().selectedConnectionId, 'b')
  assert.deepEqual(connectionOfActiveEditor(store.store.get(), live), 'b')
  // A detail tab in front wins, like activateDetail does.
  store.openDetail('a')
  assert.equal(store.store.get().selectedConnectionId, 'a')
  // No active detail again: the SQL tab in front owns the picker again.
  store.closeDetail(store.store.get().activeDetailId!)
  assert.equal(store.store.get().selectedConnectionId, 'b')
})

test('restore: an unbound or dead active tab leaves the picker empty', () => {
  const live = [connection('a')]
  const { store } = harness(live)
  store.restore({
    schemaVersion: 1,
    tabs: [{ id: 'tab-1', title: 'SELECT 1', text: 'SELECT 1', targetRef: { connectionId: 'gone' as ConnectionView['id'], expectedRevision: 1 }, createdAt: 0 }],
    activeTabId: 'tab-1', detailTabs: [], activeDetailId: null,
  }, live)
  assert.equal(store.store.get().selectedConnectionId, '', 'a dead target is reported by bindingOf, never guessed')
  assert.equal(store.bindingOf('tab-1').kind, 'missing')
})

test('removeConnections: deleting the picked connection falls back to the active editor target', () => {
  const live = [connection('a'), connection('b')]
  const { store } = harness(live)
  const tab = store.createTab(connection('b'))
  assert.equal(store.store.get().selectedConnectionId, 'b')
  store.selectConnection('a')
  assert.equal(store.store.get().selectedConnectionId, 'a')
  // `a` is deleted; the connections store already dropped it before notifying.
  const removed = store.removeConnections([connection('a')])
  assert.deepEqual(removed, [])
  assert.equal(store.store.get().selectedConnectionId, 'b', 'the tab bound to b stays executable and the picker says so')
  assert.equal(store.tabOf(tab)?.targetRef?.connectionId, 'b')
  // Deleting the connection the active tab targets closes that tab and clears the picker.
  const doomed = store.removeConnections([connection('b')])
  assert.deepEqual(doomed, [tab])
  assert.equal(store.store.get().selectedConnectionId, '')
})

test('pickConnection: selecting a row only highlights it; the dial waits for an explicit action', () => {
  const live = [connection('a'), connection('b')]
  const { store, connected } = harness(live)
  store.pickConnection('a')
  assert.equal(store.store.get().selectedConnectionId, 'a')
  assert.deepEqual(connected, [], 'picking a connection must not dial it')
  // The explicit select still dials, as the context menu's "连接" relies on.
  store.selectConnection('a')
  assert.deepEqual(connected, ['a'])
})

test('setScriptPath: binds the tab to its file and renames it; the binding reaches the persisted document', () => {
  const { store } = harness([connection('a')])
  const tab = store.createTab(connection('a'))
  store.setScriptPath(tab, 'reports/daily.sql', 'daily.sql')
  assert.equal(store.tabOf(tab)?.scriptPath, 'reports/daily.sql')
  assert.equal(store.tabOf(tab)?.title, 'daily.sql')
  assert.equal(store.document().tabs[0]?.scriptPath, 'reports/daily.sql')
  store.setScriptPath(tab, undefined)
  assert.equal(store.tabOf(tab)?.scriptPath, undefined)
  assert.equal(store.tabOf(tab)?.title, 'daily.sql', 'clearing the binding keeps the name')
})

test('saveViewState: a tab resumes its editor view after a switch and the view is dropped with the tab', () => {
  const { store } = harness([connection('a')])
  const tab = store.createTab(connection('a'))
  assert.equal(store.viewStateOf(tab), undefined)
  const view = { json: { doc: 'SELECT 1', selection: { anchor: 8 } }, scrollTop: 120, scrollLeft: 0 }
  store.saveViewState(tab, view)
  assert.equal(store.viewStateOf(tab), view, 'handed back by identity so the editor restores it on mount')
  store.closeTab(tab)
  assert.equal(store.viewStateOf(tab), undefined, 'a closed tab takes its view with it')
})
