import test from 'node:test'
import assert from 'node:assert/strict'
import { buildJsonTree, clipForView, copyPayload, hexDump, initialMode, prettyJson, previewValue, sniffImageMime } from '../packages/data-center/src/client/workbench/value-format.ts'
import type { CellValue } from '@dsh-data-center/driver-sdk/wire'

test('restored value viewer detects JSON and image modes and keeps byte/text copies distinct', () => {
  const json: CellValue = { kind: 'text', value: '{"a":[1,true,null],"b":"文字"}' }
  const preview = previewValue(json)
  assert.equal(preview.jsonAvailable, true)
  assert.equal(initialMode(preview), 'json')
  assert.match(prettyJson(preview.jsonValue), /"a": \[/)
  const tree = buildJsonTree(preview.jsonValue)
  assert.equal(tree.root?.type, 'object')
  assert.equal(tree.root?.children.length, 2)
  assert.deepEqual(tree.root?.children.find((node) => node.label === 'a')?.children.map((node) => node.value), ['1', 'true', 'null'])
  assert.equal(copyPayload(json, 'value'), json.value)
  assert.equal(copyPayload(json, 'json'), JSON.stringify(json.value))
  const binary: CellValue = { kind: 'bytes', base64: 'iVBORw0KGgo=', length: 8 }
  const image = previewValue(binary)
  assert.equal(image.imageMime, 'image/png')
  assert.equal(initialMode(image), 'image')
  assert.equal(copyPayload(binary, 'hex'), '89504e470d0a1a0a')
  assert.equal(sniffImageMime(new Uint8Array([1, 2, 3])), undefined)
})

test('restored hex dump and text clipping stay bounded and UTF-16-safe', () => {
  const rows = hexDump(new Uint8Array([0x41, 0x20, 0xff, 0x00, 0x7a]), 2)
  assert.equal(rows[0]?.offset, '00000000')
  assert.equal(rows[0]?.hex, '41 20 ff 00 7a')
  assert.equal(rows[0]?.ascii, 'A ..z'.padEnd(16, ' '))
  assert.equal(rows.length, 1)
  const clipped = clipForView(`ab😀cd`, 3)
  assert.equal(clipped.clipped, true)
  assert.equal(clipped.text, 'ab')
})
