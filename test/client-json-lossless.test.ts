import test from 'node:test'
import assert from 'node:assert/strict'
import { buildJsonTree, initialMode, previewValue } from '../packages/data-center/src/client/workbench/value-format.ts'
import { copyTextOf } from '../packages/data-center/src/client/workbench/copy-format.ts'

test('JSON cells keep large integers exact in the value-viewer tree and copy-as-JSON', () => {
  const raw = '{"id":9007199254740993,"big":12345678901234567890,"small":1.50,"ok":true}'
  const cell = { kind: 'json' as const, raw }
  const preview = previewValue(cell)
  assert.equal(preview.jsonAvailable, true)
  assert.equal(initialMode(preview), 'json')
  const tree = buildJsonTree(preview.jsonValue)
  assert.equal(tree.root?.type, 'object')
  assert.deepEqual(tree.root?.children.map((node) => [node.label, node.type, node.value]), [
    ['id', 'number', '9007199254740993'], ['big', 'number', '12345678901234567890'], ['small', 'number', '1.50'], ['ok', 'boolean', 'true'],
  ])
  const copied = copyTextOf('json', [{ name: 'payload' }], [[cell]])
  assert.ok(copied.includes('"payload": {"id":9007199254740993,"big":12345678901234567890,"small":1.50,"ok":true}'), copied)
  assert.equal(copied.includes('9007199254740992'), false)
})

test('JSON viewer falls back to text for invalid or primitive-root cells and copy keeps invalid text as a string', () => {
  const invalid = { kind: 'json' as const, raw: '{not json' }
  const preview = previewValue(invalid)
  assert.equal(preview.jsonAvailable, false)
  assert.equal(initialMode(preview), 'text')
  const copied = copyTextOf('json', [{ name: 'j' }], [[invalid]])
  assert.deepEqual(JSON.parse(copied), [{ j: '{not json' }])
  const primitive = previewValue({ kind: 'json', raw: '9007199254740993' })
  assert.equal(primitive.jsonAvailable, true)
  assert.equal(initialMode(primitive), 'text')
  assert.deepEqual(buildJsonTree(primitive.jsonValue).root?.children, [])
  assert.equal(buildJsonTree(primitive.jsonValue).root?.value, '9007199254740993')
})

test('nested JSON cells inside arrays keep their raw large integers when copying JSON', () => {
  const cell = { kind: 'array' as const, value: [{ kind: 'json' as const, raw: '{"n":9007199254740993}' }] }
  const copied = copyTextOf('json', [{ name: 'a' }], [[cell]])
  assert.ok(copied.includes('"a": [{"n":9007199254740993}]'), copied)
  assert.equal(copied.includes('9007199254740992'), false)
})
