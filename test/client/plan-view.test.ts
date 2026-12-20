/** Plan view helpers (M3 计划树): the raw plan text as shown, and the tree indentation. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { indentOf, prettyPlan } from '../../src/client/views/planFormat.ts'

test('plan view: JSON plans are pretty-printed, text plans and unparsable JSON stay verbatim', () => {
  assert.equal(prettyPlan('json', '{"a":{"b":1}}'), '{\n  "a": {\n    "b": 1\n  }\n}')
  assert.equal(prettyPlan('text', '-> Nested loop  (cost=1.00)\n'), '-> Nested loop  (cost=1.00)\n')
  assert.equal(prettyPlan('json', 'not json at all'), 'not json at all')
})

test('plan view: indentation is two spaces per level and never negative or absurdly wide', () => {
  assert.equal(indentOf(0), '')
  assert.equal(indentOf(3), '      ')
  assert.equal(indentOf(-2), '')
  assert.equal(indentOf(99).length, 32)
  assert.equal(indentOf(2.7), '    ')
})
