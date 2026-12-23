import test from 'node:test'
import assert from 'node:assert/strict'
import { SCRIPTS_RATIO_STEP, scriptsRatioAfterDrag, scriptsRatioAfterStep } from '../packages/data-center/src/client/workbench/helpers.ts'

test('sidebar splitter: dragging down shrinks the script tree below it, dragging up grows it', () => {
  const start = 1 / 3
  assert.ok(scriptsRatioAfterDrag(start, 100, 600) < start, 'dragging the splitter down gives the script tree less room')
  assert.ok(scriptsRatioAfterDrag(start, -100, 600) > start, 'dragging it up gives the script tree more room')
  assert.equal(scriptsRatioAfterDrag(start, 0, 600), start, 'no movement, no change')
  // A body that has not been measured yet must not produce Infinity.
  assert.ok(Number.isFinite(scriptsRatioAfterDrag(start, 100, 0)))
})

test('sidebar splitter: ArrowDown moves the splitter down one notch and ArrowUp moves it up', () => {
  const ratio = 0.3
  assert.equal(scriptsRatioAfterStep(ratio, 1), ratio - SCRIPTS_RATIO_STEP, 'ArrowDown shrinks the area below the splitter')
  assert.equal(scriptsRatioAfterStep(ratio, -1), ratio + SCRIPTS_RATIO_STEP, 'ArrowUp grows it')
})
