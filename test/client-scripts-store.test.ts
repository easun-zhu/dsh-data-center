import test from 'node:test'
import assert from 'node:assert/strict'
import { createEditorStore } from '../packages/data-center/src/client/store/editorStore.ts'
import type { PreferencesState } from '../packages/data-center/src/client/store/preferencesStore.ts'
import { createScriptsStore, scriptFileName } from '../packages/data-center/src/client/store/scriptsStore.ts'
import { createStateStore } from '../packages/data-center/src/client/store/store.ts'
import type { ConnectionView, PreferencesPatch, PreferencesView, ScriptFile, ScriptNode } from '../packages/data-center/src/shared/types.ts'

const connection = (id: string): ConnectionView => ({
  id: id as ConnectionView['id'], name: `连接 ${id}`, driverId: 'drv', productId: 'prod', options: {}, secretStatus: [], readOnly: false, color: 'neutral',
  revision: 1, createdAt: 0, updatedAt: 0, driverInstalled: true,
})
const EMPTY_DRIVERS = { apiVersion: 3 as const, packs: [] }

function harness(options: { folder?: string; entries?: ScriptNode[] } = {}) {
  const calls: string[] = []
  const notices: string[] = []
  const files = new Map<string, string>()
  let folder = options.folder
  const prefs = createStateStore<PreferencesState>({ prefs: undefined, policy: undefined, layout: {}, layoutReady: true, configError: undefined, saving: false })
  const applyFolder = (): void => { prefs.update((current) => ({ ...current, prefs: { preferences: { scriptsFolder: folder } } as unknown as PreferencesView })) }
  applyFolder()
  const api = {
    listScripts: async () => { calls.push('list'); return { ...(folder === undefined ? {} : { folder }), entries: options.entries ?? [] } },
    readScript: async (path: string): Promise<ScriptFile> => {
      calls.push(`read:${path}`)
      const content = files.get(path)
      if (content === undefined) throw new Error('missing')
      return { path, name: path.split('/').pop()!, content }
    },
    writeScript: async (path: string, content: string): Promise<ScriptFile> => { calls.push(`write:${path}`); files.set(path, content); return { path, name: path.split('/').pop()!, content } },
  }
  const ui = { notify: (message: string) => { notices.push(message) }, dismissNotice: () => undefined, setOverlay: () => undefined }
  const editor = createEditorStore({ drivers: () => EMPTY_DRIVERS, connections: () => [connection('a')], connect: () => Promise.resolve(true), ui, persist: () => undefined })
  const preferences = {
    store: prefs,
    savePatch: async (patch: PreferencesPatch) => {
      if (patch.scriptsFolder !== undefined) folder = patch.scriptsFolder ?? undefined
      applyFolder()
      return prefs.get().prefs
    },
  }
  const scripts = createScriptsStore({ api: api as never, editor, preferences, ui })
  return { scripts, editor, calls, notices, files, setPicker: (pick: () => Promise<string | null>) => { scripts.setFolderPicker(pick) } }
}

test('scripts: scriptFileName normalises separators, appends .sql and refuses escapes', () => {
  assert.equal(scriptFileName('daily'), 'daily.sql')
  assert.equal(scriptFileName(' reports\\weekly.SQL '), 'reports/weekly.SQL')
  assert.equal(scriptFileName('a/b/c.sql'), 'a/b/c.sql')
  assert.throws(() => scriptFileName('   '), /不能为空/)
  for (const bad of ['../x.sql', '/x.sql', 'a//b.sql', 'x.sql:ads', 'a\\..\\b.sql']) assert.throws(() => scriptFileName(bad), /不是脚本文件夹内的有效相对路径/, bad)
})

test('scripts: Ctrl+S on a tab without a script picks a folder first, then asks for a name and binds the file', async () => {
  const h = harness()
  let picked = 0
  h.setPicker(async () => { picked += 1; return 'D:/sql' })
  const tabId = h.editor.createTab(connection('a'))
  h.editor.setText(tabId, 'SELECT 1')
  await h.scripts.requestSave(tabId)
  assert.equal(picked, 1)
  assert.equal(h.scripts.folder(), 'D:/sql')
  assert.equal(h.scripts.store.get().pendingSave?.tabId, tabId)
  assert.equal(h.calls.some((call) => call.startsWith('write:')), false, 'nothing is written before the name is confirmed')
  await h.scripts.saveAs('daily')
  assert.equal(h.files.get('daily.sql'), 'SELECT 1')
  assert.equal(h.editor.tabOf(tabId)?.scriptPath, 'daily.sql')
  assert.equal(h.editor.tabOf(tabId)?.title, 'daily.sql')
  assert.equal(h.editor.tabOf(tabId)?.dirty, false)
  assert.equal(h.scripts.store.get().pendingSave, undefined)
  assert.ok(h.notices.some((notice) => notice.includes('daily.sql')))

  h.editor.setText(tabId, 'SELECT 2')
  assert.equal(h.editor.tabOf(tabId)?.title, 'daily.sql')
  assert.equal(h.editor.tabOf(tabId)?.dirty, true)
  await h.scripts.requestSave(tabId)
  assert.equal(h.files.get('daily.sql'), 'SELECT 2')
  assert.equal(h.editor.tabOf(tabId)?.dirty, false, 'a successful save clears the star')
})

test('scripts: Ctrl+S on a bound tab writes straight back without a dialog', async () => {
  const h = harness({ folder: 'D:/sql' })
  const tabId = h.editor.createTab(connection('a'))
  h.editor.setScriptPath(tabId, 'bound.sql', 'bound.sql')
  h.editor.setText(tabId, 'SELECT 2')
  assert.equal(h.editor.tabOf(tabId)?.dirty, true)
  await h.scripts.requestSave(tabId)
  assert.equal(h.files.get('bound.sql'), 'SELECT 2')
  assert.equal(h.editor.tabOf(tabId)?.title, 'bound.sql')
  assert.equal(h.editor.tabOf(tabId)?.dirty, false)
  assert.equal(h.scripts.store.get().pendingSave, undefined)
  assert.deepEqual(h.calls.filter((call) => call.startsWith('write:')), ['write:bound.sql'])
})

test('scripts: no folder chooser, or a cancelled one, saves nothing and opens no dialog', async () => {
  const h = harness()
  const tabId = h.editor.createTab(connection('a'))
  await h.scripts.requestSave(tabId)
  assert.equal(h.scripts.store.get().pendingSave, undefined)
  assert.ok(h.notices.some((notice) => notice.includes('目录选择器不可用')))
  h.setPicker(async () => null)
  await h.scripts.requestSave(tabId)
  assert.equal(h.scripts.store.get().pendingSave, undefined)
  assert.equal(h.scripts.folder(), undefined)
})

test('scripts: an invalid name in the dialog is reported inline and keeps the dialog open', async () => {
  const h = harness({ folder: 'D:/sql' })
  const tabId = h.editor.createTab(connection('a'))
  await h.scripts.requestSave(tabId)
  await h.scripts.saveAs('../escape.sql')
  assert.ok(h.scripts.store.get().saveError !== undefined)
  assert.equal(h.scripts.store.get().pendingSave?.tabId, tabId)
  assert.equal(h.files.size, 0)
  h.scripts.cancelSave()
  assert.equal(h.scripts.store.get().pendingSave, undefined)
  assert.equal(h.scripts.store.get().saveError, undefined)
})

test('scripts: opening a tree file creates a bound tab once and activates it afterwards', async () => {
  const h = harness({ folder: 'D:/sql' })
  h.files.set('a.sql', 'SELECT 1')
  await h.scripts.open('a.sql')
  const first = h.editor.store.get().tabs.find((tab) => tab.scriptPath === 'a.sql')
  assert.ok(first !== undefined)
  assert.equal(first.text, 'SELECT 1')
  assert.equal(first.title, 'a.sql')
  assert.equal(first.dirty, false)
  h.editor.createTab(connection('a'))
  assert.notEqual(h.editor.store.get().activeTabId, first.id)
  await h.scripts.open('a.sql')
  assert.equal(h.editor.store.get().tabs.filter((tab) => tab.scriptPath === 'a.sql').length, 1)
  assert.equal(h.editor.store.get().activeTabId, first.id)
})

test('scripts: collapsed folders survive a reload and a folder that vanished is dropped from the set', async () => {
  const entries: ScriptNode[] = [
    { name: 'reports', path: 'reports', kind: 'folder', children: [{ name: 'old', path: 'reports/old', kind: 'folder' }] },
  ]
  const h = harness({ folder: 'D:/sql', entries })
  await h.scripts.reload()
  h.scripts.toggleFolder('reports')
  h.scripts.toggleFolder('reports/old')
  assert.deepEqual([...h.scripts.store.get().collapsed].sort(), ['reports', 'reports/old'])
  await h.scripts.reload()
  assert.deepEqual([...h.scripts.store.get().collapsed].sort(), ['reports', 'reports/old'], 'a reload of the same tree keeps the user\'s collapses')
  // `reports/old` is renamed away on disk: the next reload no longer lists it.
  entries[0] = { name: 'reports', path: 'reports', kind: 'folder', children: [] }
  await h.scripts.reload()
  assert.deepEqual([...h.scripts.store.get().collapsed], ['reports'], 'the vanished folder is dropped from the collapsed set')
})
