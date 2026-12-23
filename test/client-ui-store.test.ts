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
