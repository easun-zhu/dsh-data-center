import test from 'node:test'
import assert from 'node:assert/strict'
import { connectionOfActiveEditor, createEditorStore } from '../packages/data-center/src/client/store/editorStore.ts'
import { editorTabLabel, SQL_TAB_TITLE_MAX_CHARS, titleOf } from '../packages/data-center/src/client/workbench/helpers.ts'
import type { ConnectionView } from '../packages/data-center/src/shared/types.ts'

const connection = (id: string): ConnectionView => ({
  id: id as ConnectionView['id'], name: `连接 ${id}`, driverId: 'drv', productId: 'prod', options: {}, secretStatus: [], readOnly: false, color: 'neutral',
  revision: 1, createdAt: 0, updatedAt: 0, driverInstalled: true,
})
const EMPTY_DRIVERS = { apiVersion: 3 as const, packs: [] }

function harness(connections: readonly ConnectionView[]) {
  const connected: string[] = []
  const connectCalls: { readonly id: string; readonly revision?: number }[] = []
  const notices: string[] = []
  const store = createEditorStore({
    drivers: () => EMPTY_DRIVERS, connections: () => connections,
    connect: (id, revision) => { connected.push(id); connectCalls.push({ id, ...(revision === undefined ? {} : { revision }) }); return Promise.resolve(true) },
    ui: { notify: (message) => { notices.push(message) }, dismissNotice: () => undefined, setOverlay: () => undefined },
    persist: () => undefined,
  })
  return { store, connected, connectCalls, notices }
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

test('pickConnection: selecting a connection resumes its SQL tab without dialing; selectConnection also dials', () => {
  const live = [connection('a'), connection('b')]
  const { store, connected } = harness(live)
  const tabA = store.createTab(connection('a'))
  const tabB = store.createTab(connection('b'))
  connected.length = 0
  assert.equal(store.store.get().activeTabId, tabB)
  store.pickConnection('a')
  assert.equal(store.store.get().selectedConnectionId, 'a')
  assert.equal(store.store.get().activeTabId, tabA)
  assert.deepEqual(connected, [], 'picking a connection must not dial it')
  // The explicit select still dials, as the toolbar picker and context menu's "连接" rely on.
  store.selectConnection('b')
  assert.equal(store.store.get().selectedConnectionId, 'b')
  assert.equal(store.store.get().activeTabId, tabB)
  assert.deepEqual(connected, ['b'])
})

test('new SQL tabs are inserted first so each one opens on the first tab page', () => {
  const live = [connection('a')]
  const { store } = harness(live)
  const first = store.createTab(connection('a'))
  const second = store.createTab(connection('a'))
  assert.deepEqual(store.store.get().tabs.map((tab) => tab.id), [second, first])
  assert.equal(store.store.get().activeTabId, second)

  const fromScript = store.openSqlInTab('SELECT 1', 'opened.sql', 'a')
  assert.deepEqual(store.store.get().tabs.map((tab) => tab.id), [fromScript, second, first])
  assert.equal(store.store.get().activeTabId, fromScript)
  store.closeTab(fromScript)
  assert.equal(store.store.get().activeTabId, second, 'closing the leading new tab activates the tab next to it')
})

test('pickConnection: a connection without a SQL tab changes only the working connection; no tab is created or rebound', () => {
  const live = [connection('a'), connection('b')]
  const { store, connected } = harness(live)
  const tabA = store.createTab(connection('a'))
  connected.length = 0
  store.pickConnection('b')
  const state = store.store.get()
  assert.equal(state.selectedConnectionId, 'b')
  assert.equal(state.activeTabId, tabA)
  assert.equal(state.tabs.length, 1, 'switching does not create a tab')
  assert.equal(store.tabOf(tabA)?.targetRef?.connectionId, 'a', 'the active tab keeps its explicit target')
  assert.deepEqual(connected, [])
})

test('bindTarget: the SQL toolbar rebind updates the active tab, working connection, AI selection and dial target together', () => {
  const a = connection('a')
  const b = { ...connection('b'), revision: 2 }
  const live = [a, b]
  const { store, connected, connectCalls, notices } = harness(live)
  const tab = store.createTab(a)
  connected.length = 0
  connectCalls.length = 0
  store.bindTarget(tab, b)
  assert.equal(store.tabOf(tab)?.targetRef?.connectionId, 'b')
  assert.equal(store.tabOf(tab)?.targetRef?.expectedRevision, 2)
  assert.equal(store.store.get().selectedConnectionId, 'b', 'the toolbar picker and right-hand AI panel follow the rebind')
  assert.equal(store.bindingOf(tab).kind, 'bound')
  assert.deepEqual(connectCalls, [{ id: 'b', revision: 2 }], 'the selected connection revision is dialed once')
  assert.deepEqual(connected, ['b'])
  assert.deepEqual(notices, ['标签已重绑到「连接 b」rev 2。'])
})

test('switching connections resumes the last active SQL tab per connection and falls back after it closes', () => {
  const live = [connection('a'), connection('b')]
  const { store } = harness(live)
  const a1 = store.createTab(connection('a'))
  const a2 = store.createTab(connection('a'))
  const b1 = store.createTab(connection('b'))
  store.activateTab(a1)
  store.activateTab(b1)
  store.pickConnection('a')
  assert.equal(store.store.get().activeTabId, a1, 'the last active tab of a is resumed, not simply the rightmost one')
  store.activateTab(a2)
  store.pickConnection('b')
  assert.equal(store.store.get().activeTabId, b1)
  store.pickConnection('a')
  assert.equal(store.store.get().activeTabId, a2)
  store.closeTab(a2)
  store.pickConnection('b')
  store.pickConnection('a')
  assert.equal(store.store.get().activeTabId, a1, 'a closed remembered tab falls back to the remaining SQL tab')
})

test('restore: switching back to a connection resumes its restored active tab, or its rightmost restored SQL tab', () => {
  const live = [connection('a'), connection('b'), connection('c')]
  const { store } = harness(live)
  store.restore({
    schemaVersion: 1,
    tabs: [
      { id: 'a-1', title: 'A1', text: 'SELECT 1', targetRef: { connectionId: 'a' as ConnectionView['id'], expectedRevision: 1 }, createdAt: 0 },
      { id: 'a-2', title: 'A2', text: 'SELECT 2', targetRef: { connectionId: 'a' as ConnectionView['id'], expectedRevision: 1 }, createdAt: 0 },
      { id: 'b-1', title: 'B1', text: 'SELECT 3', targetRef: { connectionId: 'b' as ConnectionView['id'], expectedRevision: 1 }, createdAt: 0 },
      { id: 'c-1', title: 'C1', text: 'SELECT 4', targetRef: { connectionId: 'c' as ConnectionView['id'], expectedRevision: 1 }, createdAt: 0 },
      { id: 'c-2', title: 'C2', text: 'SELECT 5', targetRef: { connectionId: 'c' as ConnectionView['id'], expectedRevision: 1 }, createdAt: 0 },
    ],
    activeTabId: 'a-1', detailTabs: [], activeDetailId: null,
  }, live)
  assert.equal(store.store.get().selectedConnectionId, 'a')
  assert.equal(store.store.get().activeTabId, 'a-1')
  store.pickConnection('b')
  assert.equal(store.store.get().activeTabId, 'b-1')
  store.pickConnection('a')
  assert.equal(store.store.get().activeTabId, 'a-1', 'the restored active tab is remembered for its connection')
  store.pickConnection('c')
  assert.equal(store.store.get().activeTabId, 'c-2', 'a connection without a remembered tab uses its rightmost restored SQL tab')
})

test('connection detail activation stays on the detail tab instead of bouncing to that connection SQL tab', () => {
  const live = [connection('a')]
  const { store } = harness(live)
  store.createTab(connection('a'))
  store.openDetail('a')
  const detailId = store.store.get().activeDetailId
  assert.ok(detailId !== undefined)
  store.activateTab(store.store.get().tabs[0]!.id)
  store.activateDetail(detailId)
  assert.equal(store.store.get().activeDetailId, detailId)
  assert.equal(store.store.get().selectedConnectionId, 'a')
})

test('setScriptPath: binds the tab to its file and renames it; the binding reaches the persisted document', () => {
  const { store } = harness([connection('a')])
  const tab = store.createTab(connection('a'))
  store.setScriptPath(tab, 'reports/daily.sql', 'daily.sql')
  assert.equal(store.tabOf(tab)?.scriptPath, 'reports/daily.sql')
  assert.equal(store.tabOf(tab)?.title, 'daily.sql')
  assert.equal(store.tabOf(tab)?.dirty, false)
  assert.equal(store.document().tabs[0]?.scriptPath, 'reports/daily.sql')
  store.setScriptPath(tab, undefined)
  assert.equal(store.tabOf(tab)?.scriptPath, undefined)
  assert.equal(store.tabOf(tab)?.title, 'daily.sql', 'clearing the binding keeps the name')
})

test('generated SQL tab titles stop at the fixed character cap without splitting emoji', () => {
  const long = `SELECT ${'x'.repeat(100)}`
  assert.equal(titleOf(long, 'SQL 1'), `SELECT ${'x'.repeat(SQL_TAB_TITLE_MAX_CHARS - 'SELECT '.length)}`)
  assert.equal(Array.from(titleOf('😀'.repeat(80), 'SQL 1')).length, SQL_TAB_TITLE_MAX_CHARS)
  assert.equal(titleOf('   \n\t', 'SQL 7'), 'SQL 7')
})

test('a saved tab keeps its real file name and marks only real changes with a visible star', () => {
  const { store } = harness([connection('a')])
  const tab = store.createTab(connection('a'))
  store.setText(tab, 'SELECT 1')
  store.setScriptPath(tab, 'reports/daily.sql', 'daily.sql')
  assert.equal(editorTabLabel(store.tabOf(tab)!), 'daily.sql')

  store.setText(tab, 'SELECT 2 -- edited')
  assert.equal(store.tabOf(tab)?.title, 'daily.sql', 'editing SQL never replaces the bound file name')
  assert.equal(store.tabOf(tab)?.dirty, true)
  assert.equal(editorTabLabel(store.tabOf(tab)!), 'daily.sql*')

  store.setText(tab, 'SELECT 1')
  assert.equal(store.tabOf(tab)?.dirty, false, 'undoing back to the on-disk text clears the marker')

  // A save response that lands after another edit records the snapshot it wrote, leaving the newer text dirty.
  store.setText(tab, 'SELECT 3 -- still typing')
  store.setScriptPath(tab, 'reports/daily.sql', 'daily.sql', 'SELECT 2')
  assert.equal(store.tabOf(tab)?.dirty, true)
  assert.equal(editorTabLabel(store.tabOf(tab)!), 'daily.sql*')
})

test('restore derives saved tab names from scriptPath and preserves a persisted dirty marker', () => {
  const live = [connection('a')]
  const { store } = harness(live)
  store.restore({
    schemaVersion: 1,
    tabs: [
      { id: 'dirty', title: 'SELECT edited', text: 'SELECT edited', scriptPath: 'reports/monthly.sql', dirty: true, createdAt: 0 },
      { id: 'clean', title: 'SELECT original', text: 'SELECT original', scriptPath: 'daily.sql', dirty: false, createdAt: 0 },
    ],
    activeTabId: 'dirty',
  }, live)
  assert.equal(store.tabOf('dirty')?.title, 'monthly.sql')
  assert.equal(editorTabLabel(store.tabOf('dirty')!), 'monthly.sql*')
  assert.equal(store.tabOf('clean')?.title, 'daily.sql')
  assert.equal(store.tabOf('clean')?.dirty, false)
  store.setText('clean', 'SELECT changed')
  assert.equal(store.tabOf('clean')?.dirty, true)
  store.setText('clean', 'SELECT original')
  assert.equal(store.tabOf('clean')?.dirty, false, 'a clean restored tab retains its on-disk baseline')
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
