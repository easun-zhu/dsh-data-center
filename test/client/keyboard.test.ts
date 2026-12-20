/**
 * Keyboard roaming arithmetic (M4 round 9, D34): the one pure function behind the roving tab stops of
 * tab lists, list boxes and the grid, plus the grid's page-wise stepping and the modifier guard.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { gridFocusStep, isPlainKey, rovingIndex } from '../../src/client/views/keyboard.ts'

test('rovingIndex: horizontal by default, wraps only when asked, clamps otherwise, Home / End jump, other keys are null', () => {
  assert.equal(rovingIndex('ArrowRight', 0, 3), 1)
  assert.equal(rovingIndex('ArrowRight', 2, 3), 2, 'clamped at the end by default (a grid does not wrap)')
  assert.equal(rovingIndex('ArrowRight', 2, 3, { loop: true }), 0, 'a tab list wraps (DSH SegmentedTabs)')
  assert.equal(rovingIndex('ArrowLeft', 0, 3, { loop: true }), 2)
  assert.equal(rovingIndex('ArrowLeft', 0, 3), 0)
  assert.equal(rovingIndex('Home', 2, 3), 0)
  assert.equal(rovingIndex('End', 0, 3), 2)
  assert.equal(rovingIndex('ArrowDown', 0, 3), null, 'vertical keys are not horizontal keys')
  assert.equal(rovingIndex('Enter', 0, 3), null)
  assert.equal(rovingIndex('ArrowRight', 0, 0), null, 'an empty widget has no stops')
})

test('rovingIndex: vertical lists answer ArrowUp / ArrowDown', () => {
  assert.equal(rovingIndex('ArrowDown', 1, 5, { axis: 'vertical', loop: true }), 2)
  assert.equal(rovingIndex('ArrowUp', 0, 5, { axis: 'vertical', loop: true }), 4)
  assert.equal(rovingIndex('ArrowRight', 1, 5, { axis: 'vertical' }), null)
  assert.equal(rovingIndex('End', 1, 5, { axis: 'vertical' }), 4)
})

test('isPlainKey: no modifier, no composition — on DOM and React keyboard events alike', () => {
  const plain = { ctrlKey: false, altKey: false, metaKey: false, shiftKey: false }
  assert.equal(isPlainKey(plain), true)
  assert.equal(isPlainKey({ ...plain, shiftKey: true }), true, 'Shift alone is the user\'s (Shift+F10, Shift+Tab)')
  assert.equal(isPlainKey({ ...plain, ctrlKey: true }), false)
  assert.equal(isPlainKey({ ...plain, altKey: true }), false)
  assert.equal(isPlainKey({ ...plain, metaKey: true }), false)
  assert.equal(isPlainKey({ ...plain, isComposing: true }), false, 'a DOM event mid-composition')
  assert.equal(isPlainKey({ ...plain, nativeEvent: { isComposing: true } }), false, 'a React event mid-composition')
})

test('gridFocusStep: arrows step one, PageUp / PageDown a window, Home / End the row, with Ctrl the corners; always inside the grid', () => {
  const plain = { ctrlKey: false, metaKey: false }
  const rows = 10, cols = 4, page = 3
  assert.deepEqual(gridFocusStep('ArrowDown', { row: 0, col: 1 }, rows, cols, page, plain), { row: 1, col: 1 })
  assert.deepEqual(gridFocusStep('ArrowUp', { row: 0, col: 1 }, rows, cols, page, plain), { row: 0, col: 1 }, 'clamped at the top')
  assert.deepEqual(gridFocusStep('ArrowLeft', { row: 2, col: 0 }, rows, cols, page, plain), { row: 2, col: 0 }, 'the row header is the first stop')
  assert.deepEqual(gridFocusStep('ArrowRight', { row: 2, col: cols - 1 }, rows, cols, page, plain), { row: 2, col: cols - 1 })
  assert.deepEqual(gridFocusStep('PageDown', { row: 1, col: 2 }, rows, cols, page, plain), { row: 4, col: 2 })
  assert.deepEqual(gridFocusStep('PageUp', { row: 2, col: 2 }, rows, cols, page, plain), { row: 0, col: 2 })
  assert.deepEqual(gridFocusStep('Home', { row: 5, col: 3 }, rows, cols, page, plain), { row: 5, col: 0 })
  assert.deepEqual(gridFocusStep('End', { row: 5, col: 3 }, rows, cols, page, plain), { row: 5, col: cols - 1 })
  assert.deepEqual(gridFocusStep('Home', { row: 5, col: 3 }, rows, cols, page, { ctrlKey: true, metaKey: false }), { row: 0, col: 0 })
  assert.deepEqual(gridFocusStep('End', { row: 5, col: 3 }, rows, cols, page, { ctrlKey: false, metaKey: true }), { row: rows - 1, col: cols - 1 }, 'Cmd on macOS')
  // A stop left over from a longer result is pulled back before it moves.
  assert.deepEqual(gridFocusStep('ArrowDown', { row: 50, col: 9 }, rows, cols, page, plain), { row: 9, col: 3 })
  assert.equal(gridFocusStep('Enter', { row: 1, col: 1 }, rows, cols, page, plain), null)
  assert.equal(gridFocusStep('c', { row: 1, col: 1 }, rows, cols, page, plain), null, 'Ctrl+C is a copy, not a roam')
})
