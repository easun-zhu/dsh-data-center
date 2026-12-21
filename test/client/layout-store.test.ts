/**
 * The layout store (M4 round 13): the connection list's width and collapse, the results pane's share of the
 * height — defaults, clamps, and that an unchanged value does not churn the snapshot.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { CONNECTIONS_WIDTH, RESULTS_SHARE, createLayoutStore } from '../../src/client/stores/layout.ts'

test('layout: the connection list width and the results share clamp to their ranges and keep their defaults', () => {
  const layout = createLayoutStore()
  const initial = layout.getSnapshot()
  assert.equal(initial.connectionsWidth, CONNECTIONS_WIDTH.default)
  assert.equal(initial.connectionsCollapsed, false)
  assert.equal(initial.resultsShare, RESULTS_SHARE.default)
  layout.setConnectionsWidth(9999)
  assert.equal(layout.getSnapshot().connectionsWidth, CONNECTIONS_WIDTH.max)
  layout.setConnectionsWidth(10)
  assert.equal(layout.getSnapshot().connectionsWidth, CONNECTIONS_WIDTH.min)
  layout.setConnectionsWidth(300.6)
  assert.equal(layout.getSnapshot().connectionsWidth, 301, 'rounded to whole pixels')
  const settled = layout.getSnapshot()
  layout.setConnectionsWidth(301)
  layout.setConnectionsCollapsed(false)
  assert.equal(layout.getSnapshot(), settled, 'a write that changes nothing keeps the snapshot identity')
  layout.setConnectionsWidth(Number.NaN)
  assert.equal(layout.getSnapshot(), settled, 'a non-number is ignored')
  layout.setConnectionsCollapsed(true)
  assert.equal(layout.getSnapshot().connectionsCollapsed, true)
  layout.setResultsShare(5)
  assert.equal(layout.getSnapshot().resultsShare, RESULTS_SHARE.max)
  layout.setResultsShare(0.01)
  assert.equal(layout.getSnapshot().resultsShare, RESULTS_SHARE.min)
  layout.setResultsShare(0.6)
  assert.equal(layout.getSnapshot().resultsShare, 0.6)
})
