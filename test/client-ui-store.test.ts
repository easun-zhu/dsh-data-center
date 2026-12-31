import test from 'node:test'
import assert from 'node:assert/strict'
import { createUiStore, NOTICE_TTL_MS } from '../packages/data-center/src/client/store/uiStore.ts'

test('ui notice: fades after the TTL, a sticky notice stays, and a newer notice re-arms the fade', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const ui = createUiStore()
  ui.notify('已保存到 a.sql')
  assert.equal(ui.store.get().notice, '已保存到 a.sql')
  context.mock.timers.tick(NOTICE_TTL_MS - 1)
  assert.equal(ui.store.get().notice, '已保存到 a.sql', 'still visible one tick before the TTL')
  context.mock.timers.tick(1)
  assert.equal(ui.store.get().notice, '', 'faded at the TTL')

  ui.notify('保存失败', { sticky: true })
  context.mock.timers.tick(NOTICE_TTL_MS * 10)
  assert.equal(ui.store.get().notice, '保存失败', 'a sticky notice never fades on its own')

  ui.notify('first')
  ui.notify('second')
  context.mock.timers.tick(NOTICE_TTL_MS - 1)
  assert.equal(ui.store.get().notice, 'second', 'the latest notice wins')
  context.mock.timers.tick(1)
  assert.equal(ui.store.get().notice, '', 'the first notice timer did not cut the second one short')

  ui.notify('dismissed by hand')
  ui.dismissNotice()
  context.mock.timers.tick(NOTICE_TTL_MS * 2)
  assert.equal(ui.store.get().notice, '')

  ui.setSidebarQuery('prod')
  assert.equal(ui.store.get().sidebarQuery, 'prod', 'the sidebar filter lives in the store, so a remount keeps it')
})

test('ui overlay: a closed history / tasks tab stays closed until a button selects it again', () => {
  const ui = createUiStore()
  ui.closeView('history')
  ui.closeView('history')
  assert.deepEqual(ui.store.get().closedViews, ['history'], 'closing twice is remembered once')
  ui.closeView('tasks')
  assert.deepEqual(ui.store.get().closedViews, ['history', 'tasks'])

  // The header button: a press lists and selects the tab, a second press only collapses it.
  ui.toggleOverlay('tasks')
  assert.equal(ui.store.get().overlay, 'tasks')
  assert.deepEqual(ui.store.get().closedViews, ['history'], 'selecting a view lists its tab again')
  ui.toggleOverlay('tasks')
  assert.equal(ui.store.get().overlay, undefined)
  assert.deepEqual(ui.store.get().closedViews, ['history'], 'collapsing keeps the tab listed')

  ui.setOverlay('history')
  assert.deepEqual(ui.store.get().closedViews, [], 'setOverlay also re-lists the tab it selects')
  ui.setOverlay(undefined)
  assert.equal(ui.store.get().overlay, undefined)
})

test('a structured error notice keeps its driver facts next to the text and clears them on dismiss', () => {
  const ui = createUiStore()
  ui.notifyError({ code: 'database/driver', message: 'duplicate key', kind: 'constraint', driverCode: '23505', sqlState: '23505', details: { constraint: 'orders_pkey', table: 'orders' } }, { sticky: true })
  assert.equal(ui.store.get().notice, 'duplicate key')
  assert.deepEqual(ui.store.get().noticeError, {
    code: 'database/driver', message: 'duplicate key', kind: 'constraint', driverCode: '23505', sqlState: '23505', details: { constraint: 'orders_pkey', table: 'orders' },
  })
  ui.notify('saved')
  assert.equal(ui.store.get().noticeError, undefined, 'a plain notice clears the previous error facts')
  ui.notifyError({ code: 'database/timeout', message: 'timed out', kind: 'timeout' }, { sticky: true })
  ui.dismissNotice()
  assert.equal(ui.store.get().notice, '')
  assert.equal(ui.store.get().noticeError, undefined)
})

test('ui settings: one dialog section at a time; the header entry of the open dialog closes it', () => {
  const ui = createUiStore()
  assert.equal(ui.store.get().settings, undefined, 'no settings dialog is open on a fresh workbench')
  ui.openSettings('advanced')
  assert.equal(ui.store.get().settings, 'advanced')
  ui.openSettings('advanced')
  assert.equal(ui.store.get().settings, 'advanced', 'opening the open section is a no-op')
  ui.openSettings('drivers')
  assert.equal(ui.store.get().settings, 'drivers', 'a second entry replaces the open dialog')
  ui.closeSettings()
  assert.equal(ui.store.get().settings, undefined)
  ui.closeSettings()
  assert.equal(ui.store.get().settings, undefined, 'closing twice is harmless')
})

test('ui operation log records ordered stages and cannot be dismissed while still running', () => {
  const ui = createUiStore()
  const id = ui.beginOperation('编辑当前行 · 执行日志', 'tab-1')
  assert.equal(ui.store.get().operation?.status, 'running')
  ui.addOperationStep(id, {
    key: 'preview', startedAt: 100, runningText: '正在生成修改预览…', completedText: '修改预览已生成',
    failedText: '修改预览失败', cancelledText: '修改预览已取消',
  })
  ui.addOperationStep(id, {
    key: 'modify', startedAt: 110, runningText: '修改语句执行中…', completedText: '修改语句执行完成',
    failedText: '修改语句执行失败', cancelledText: '修改语句已取消',
  })
  ui.dismissOperation(id)
  assert.equal(ui.store.get().operation?.id, id, 'a running operation stays visible')
  ui.finishOperationStep(id, 'preview', { status: 'completed', durationMs: 10, detail: '1 条语句' })
  ui.finishOperationStep(id, 'modify', { status: 'completed', durationMs: 25, detail: '影响 1 行' })
  assert.deepEqual(ui.store.get().operation?.steps.map((step) => [step.key, step.status, step.durationMs, step.detail]), [
    ['preview', 'completed', 10, '1 条语句'], ['modify', 'completed', 25, '影响 1 行'],
  ])
  ui.finishOperation(id, 'completed')
  assert.equal(ui.store.get().operation?.status, 'completed')
  assert.ok((ui.store.get().operation?.finishedAt ?? 0) >= (ui.store.get().operation?.startedAt ?? 0))
  ui.dismissOperation(id + 1)
  assert.equal(ui.store.get().operation?.id, id, 'a stale dismiss cannot remove another operation')
  ui.dismissOperation(id)
  assert.equal(ui.store.get().operation, undefined)
})
