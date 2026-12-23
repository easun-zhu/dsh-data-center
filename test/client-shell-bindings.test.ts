import test from 'node:test'
import assert from 'node:assert/strict'
import { createShellBindings } from '../packages/data-center/src/client/shell-bindings.ts'
import { connectionTarget, type ContextMenusLike } from '../packages/data-center/src/client/workbench/context-menu.ts'
import type { WorkbenchStores } from '../packages/data-center/src/client/store/workbenchStores.ts'

test('workbench runtime bridge: SQL queued before the workbench mounts is drained when it provides its handler', () => {
  const { workbenchRuntime } = createShellBindings()
  const opened: string[] = []
  workbenchRuntime.openSql('SELECT 1')
  workbenchRuntime.openSql('   ')
  assert.equal(opened.length, 0, 'nothing to run yet')
  const dispose = workbenchRuntime.provide({ openSqlInTab: (sql) => { opened.push(sql) } })
  assert.deepEqual(opened, ['SELECT 1'], 'the queued SQL runs once the handler exists')
  workbenchRuntime.openSql('SELECT 2')
  assert.deepEqual(opened, ['SELECT 1', 'SELECT 2'])
  dispose()
  workbenchRuntime.openSql('SELECT 3')
  assert.deepEqual(opened, ['SELECT 1', 'SELECT 2'], 'after dispose the bridge only queues again')
  workbenchRuntime.provide({ openSqlInTab: (sql) => { opened.push(sql) } })
  assert.deepEqual(opened, ['SELECT 1', 'SELECT 2', 'SELECT 3'])
})

test('context menu bridge: the opener keeps the native menu until the service is mounted and subscribers learn when it is', () => {
  const { contextMenus, mountContextMenus } = createShellBindings()
  const calls: { target: unknown; point: { x: number; y: number } }[] = []
  const menus: ContextMenusLike = { register: () => () => undefined, open: (target, point) => { calls.push({ target, point }) }, notify: () => undefined }
  let notifications = 0
  const unsubscribe = contextMenus.subscribe(() => { notifications += 1 })
  assert.equal(contextMenus.get(), undefined)
  assert.equal(contextMenus.open(connectionTarget('c', 'n'), { x: 1, y: 2 }), false, 'no service: not handled')
  assert.deepEqual(calls, [])
  const unmount = mountContextMenus(menus)
  assert.equal(contextMenus.get(), menus)
  assert.equal(notifications, 1)
  assert.equal(contextMenus.open(connectionTarget('c', 'n'), { x: 1, y: 2 }), true)
  assert.equal(calls.length, 1)
  unmount()
  assert.equal(contextMenus.get(), undefined)
  assert.equal(notifications, 2)
  assert.equal(contextMenus.open(connectionTarget('c', 'n'), { x: 1, y: 2 }), false)
  unsubscribe()
})

test('workbench stores bridge: a published bundle is handed back to the next mount and disposed once at teardown', () => {
  const { workbenchStores, disposeWorkbenchStores } = createShellBindings()
  assert.equal(workbenchStores.get(), undefined, 'nothing is held before the first mount')
  let disposed = 0
  const bundle = { dispose: () => { disposed += 1 } } as unknown as WorkbenchStores
  workbenchStores.provide(bundle)
  workbenchStores.provide(bundle)
  assert.equal(workbenchStores.get(), bundle, 'idempotent publish keeps the same bundle')
  disposeWorkbenchStores()
  assert.equal(disposed, 1, 'the held bundle is disposed exactly once')
  assert.equal(workbenchStores.get(), undefined, 'and forgotten, so the next mount starts fresh')
  disposeWorkbenchStores()
  assert.equal(disposed, 1, 'a second teardown has nothing left to dispose')
})
