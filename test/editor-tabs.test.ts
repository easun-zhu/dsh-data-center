import test from 'node:test'
import assert from 'node:assert/strict'
import { MAX_VISIBLE_EDITOR_TABS, splitEditorTabs } from '../packages/data-center/src/client/workbench/editor-tabs.ts'

const tabs = Array.from({ length: 12 }, (_, index) => ({ id: `tab-${index + 1}` }))
const ids = (items: readonly { readonly id: string }[]): string[] => items.map((item) => item.id)

test('editor tabs: eight or fewer are all visible and nothing is hidden', () => {
  assert.equal(MAX_VISIBLE_EDITOR_TABS, 8)
  const split = splitEditorTabs(tabs.slice(0, 8), 'tab-8')
  assert.deepEqual(ids(split.visible), ids(tabs.slice(0, 8)))
  assert.deepEqual(split.hidden, [])
})

test('editor tabs: more than eight keep the active tab visible and hide the rest', () => {
  const early = splitEditorTabs(tabs, 'tab-3')
  assert.deepEqual(ids(early.visible), ids(tabs.slice(0, 8)))
  assert.deepEqual(ids(early.hidden), ids(tabs.slice(8)))

  const late = splitEditorTabs(tabs, 'tab-11')
  assert.deepEqual(ids(late.visible), ['tab-1', 'tab-2', 'tab-3', 'tab-4', 'tab-5', 'tab-6', 'tab-7', 'tab-11'])
  assert.deepEqual(ids(late.hidden), ['tab-8', 'tab-9', 'tab-10', 'tab-12'])
  assert.equal(late.visible.length + late.hidden.length, tabs.length, 'every tab is either visible or hidden exactly once')
})

test('editor tabs: a missing active id falls back to the first visible page and invalid caps are refused', () => {
  const split = splitEditorTabs(tabs, 'gone')
  assert.deepEqual(ids(split.visible), ids(tabs.slice(0, 8)))
  assert.deepEqual(ids(split.hidden), ids(tabs.slice(8)))
  assert.throws(() => splitEditorTabs(tabs, 'tab-1', 0), RangeError)
})
