/**
 * The value viewer's model (M4 round 7, D26): mode detection (JSON / hex / image magic / plain text),
 * UTF-8 ↔ bytes, the hex dump, the JSON tree with paths and limits, the clip rule, and the editor's
 * parse — which for text mode is the inline input's own rule, so both editors write the same value.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  bytesToUtf8, clipForView, editTextOf, hexDump, jsonTree, parseEditedValue, parseHexValue, parseJsonText, previewValue, sniffImage, utf8Bytes,
  JSON_TREE_MAX_DEPTH, JSON_TREE_MAX_NODES, VIEW_TEXT_RENDER_BYTES,
} from '../../src/client/views/value-model.ts'
import { parseCellInput } from '../../src/client/stores/table-edit.ts'

test('preview: plain text, numbers, NULL; JSON only for a valid document; hex: for tagged bytes; image magic wins over hex', () => {
  assert.equal(previewValue('hello').mode, 'text')
  assert.equal(previewValue('').mode, 'text')
  assert.equal(previewValue(null).mode, 'text')
  assert.equal(previewValue(42).mode, 'text', 'numbers render as their text')
  assert.equal(previewValue('{"a": [1, 2]}').mode, 'json')
  assert.equal(previewValue('  [1, "x", null] ').mode, 'json')
  assert.equal(previewValue('{not json').mode, 'text')
  assert.equal(previewValue('123').mode, 'text', 'a bare number is a number cell\'s text, not a JSON document to fold')
  assert.equal(previewValue('null').mode, 'text')
  assert.equal(previewValue('[1, 2]').mode, 'json')
  assert.equal(previewValue('{"a": 1').mode, 'text')
  const hex = previewValue('hex:00ff10')
  assert.equal(hex.mode, 'hex')
  assert.equal(hex.bytes, 3)
  assert.equal(hex.chars, 'hex:00ff10'.length)
  assert.deepEqual([...hex.binary!], [0x00, 0xff, 0x10])
  assert.equal(previewValue('hex:0ff').mode, 'text', 'an odd length is not binary')
  assert.equal(previewValue('hex:zz').mode, 'text')
  const png = previewValue(`hex:${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 2]).toString('hex')}`)
  assert.equal(png.mode, 'image')
  assert.deepEqual(png.image, { mime: 'image/png', width: 1, height: 2 })
  assert.equal(previewValue('hello').bytes, 5)
  assert.equal(previewValue('中文').bytes, 6, 'bytes, not characters')
})

test('parseHexValue and UTF-8 round-trip', () => {
  assert.deepEqual(parseHexValue('hex:'), new Uint8Array(0))
  assert.equal(parseHexValue('00ff'), null)
  assert.equal(parseHexValue(42), null)
  const text = 'a 中 😀 \n'
  const bytes = utf8Bytes(text)
  assert.equal(bytes.length, 12)
  assert.equal(bytesToUtf8(bytes), text)
  assert.equal(bytesToUtf8(new Uint8Array([0xff, 0xfe])), '\uFFFD\uFFFD', 'invalid bytes decode as replacement characters, never throw')
})

test('sniffImage: PNG, GIF, BMP, JPEG (SOF scan), WebP (VP8 / VP8L / VP8X); anything else is not an image', () => {
  const png = new Uint8Array(24); png.set([0x89, 0x50, 0x4e, 0x47]); new DataView(png.buffer).setUint32(16, 640); new DataView(png.buffer).setUint32(20, 480)
  assert.deepEqual(sniffImage(png), { mime: 'image/png', width: 640, height: 480 })
  const gif = new Uint8Array(10); gif.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  const gv = new DataView(gif.buffer); gv.setUint16(6, 320, true); gv.setUint16(8, 200, true)
  assert.deepEqual(sniffImage(gif), { mime: 'image/gif', width: 320, height: 200 })
  const bmp = new Uint8Array(26); bmp.set([0x42, 0x4d]); const bv = new DataView(bmp.buffer); bv.setInt32(18, 800, true); bv.setInt32(22, -600, true)
  assert.deepEqual(sniffImage(bmp), { mime: 'image/bmp', width: 800, height: 600 }, 'a negative BMP height means top-down, not a negative size')
  // JPEG: SOI, an APP0 segment, then SOF0 with height 120 and width 160.
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x78, 0x00, 0xa0, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
  assert.deepEqual(sniffImage(jpeg), { mime: 'image/jpeg', width: 160, height: 120 })
  const webp = (kind: string): Uint8Array => { const out = new Uint8Array(32); out.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]); out.set([...kind].map((c) => c.charCodeAt(0)), 12); return out }
  const vp8 = webp('VP8 '); new DataView(vp8.buffer).setUint16(26, 100 & 0x3fff, true); new DataView(vp8.buffer).setUint16(28, 50 & 0x3fff, true)
  assert.deepEqual(sniffImage(vp8), { mime: 'image/webp', width: 100, height: 50 })
  const vp8l = webp('VP8L'); new DataView(vp8l.buffer).setUint32(21, ((200 - 1) << 14) | (300 - 1), true)
  assert.deepEqual(sniffImage(vp8l), { mime: 'image/webp', width: 300, height: 200 })
  const vp8x = webp('VP8X'); vp8x[26] = 0x03; vp8x[27] = 0x01; vp8x[29] = 0x02
  assert.deepEqual(sniffImage(vp8x), { mime: 'image/webp', width: 260, height: 3 })
  assert.equal(sniffImage(new Uint8Array([0x89, 0x50, 0x4e])), null, 'too short to be a PNG header')
  assert.equal(sniffImage(utf8Bytes('hello world, this is not an image')), null)
})

test('hexDump: 16 bytes per row, zero-padded offsets, dots for control bytes, a row cap', () => {
  const rows = hexDump(utf8Bytes('Hello, 世界!\n\x00'), {})
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.offset, '00000000')
  assert.equal(rows[0]!.hex, '48 65 6c 6c 6f 2c 20 e4 b8 96 e7 95 8c 21 0a 00')
  assert.equal(rows[0]!.ascii, 'Hello, ······!··')
  const many = hexDump(new Uint8Array(40), { maxRows: 2 })
  assert.equal(many.length, 2)
  assert.equal(many[1]!.offset, '00000010')
  assert.deepEqual(hexDump(new Uint8Array(0)), [])
})

test('parseJsonText: a document or undefined; jsonTree: paths, labels, leaf values, depth and node limits', () => {
  assert.deepEqual(parseJsonText('{"a":1}'), { a: 1 })
  assert.deepEqual(parseJsonText(' {"a": 1} '), { a: 1 })
  assert.equal(parseJsonText('{'), undefined)
  assert.equal(parseJsonText(''), undefined)
  assert.equal(parseJsonText('abc'), undefined)
  const tree = jsonTree({ a: [1, 'two', { b: null, c: true }], d: 1.5 })
  assert.equal(tree.truncated, false)
  assert.equal(tree.root!.path, '$')
  assert.equal(tree.root!.type, 'object')
  const a = tree.root!.children[0]!
  assert.equal(a.path, '$.a')
  assert.equal(a.type, 'array')
  assert.equal(a.children[1]!.path, '$.a[1]')
  assert.equal(a.children[1]!.value, '"two"', 'strings are quoted like JSON')
  assert.equal(a.children[2]!.children[0]!.path, '$.a[2].b')
  assert.equal(a.children[2]!.children[0]!.value, 'null')
  assert.equal(tree.root!.children[1]!.value, '1.5')
  assert.equal(jsonTree(undefined).root, null)
  // Depth 65 folds the deepest level; 100 001 sibling nodes stop the walk and say so.
  let deep: unknown = 1
  for (let index = 0; index < JSON_TREE_MAX_DEPTH + 1; index += 1) deep = { n: deep }
  const deepTree = jsonTree(deep)
  assert.equal(deepTree.truncated, true)
  const wide = jsonTree(Array.from({ length: JSON_TREE_MAX_NODES + 10 }, () => 1))
  assert.equal(wide.truncated, true)
  assert.ok(wide.root!.children.length < JSON_TREE_MAX_NODES + 10)
})

test('clipForView: whole under the clip; over it the first 100 KB worth of characters, never splitting a surrogate pair', () => {
  assert.deepEqual(clipForView('short'), { text: 'short', clipped: false })
  const big = `${'x'.repeat(VIEW_TEXT_RENDER_BYTES)}${'😀'.repeat(200_000)}`
  const clipped = clipForView(big)
  assert.equal(clipped.clipped, true)
  assert.ok(clipped.text.length >= VIEW_TEXT_RENDER_BYTES - 2, 'ASCII up to the budget is kept whole')
  const last = clipped.text.charCodeAt(clipped.text.length - 1)
  assert.equal(last >= 0xd800 && last <= 0xdbff, false, 'no dangling high surrogate at the cut')
  const cjk = clipForView('中'.repeat(100_000))
  assert.equal(cjk.clipped, true)
  assert.ok(utf8Bytes(cjk.text).length <= VIEW_TEXT_RENDER_BYTES)
})

test('edit parse: text mode is the inline input\'s rule; JSON needs a valid document; hex needs whole bytes; editTextOf mirrors it', () => {
  for (const [text, current] of [['hello', 'old'], ['NULL', 'old'], ['line1\nline2', 'old'], ['12', 7], ['x', 7], ['', 7], ['yes', false], ['maybe', true], ['', 'old']] as const) {
    const inline = parseCellInput(text, current)
    const edited = parseEditedValue('text', text, current)
    assert.equal(edited.ok, inline.ok, `${JSON.stringify(text)} on ${JSON.stringify(current)}`)
    if (inline.ok && edited.ok) assert.equal(edited.value, inline.value)
  }
  assert.deepEqual(parseEditedValue('json', '{"b":2}', '{"a":1}'), { ok: true, value: '{"b":2}', changed: true })
  assert.deepEqual(parseEditedValue('json', '{bad', 'x'), { ok: false, error: 'json' })
  assert.deepEqual(parseEditedValue('hex', '00 FF', 'hex:00ff'), { ok: true, value: 'hex:00ff', changed: false })
  assert.deepEqual(parseEditedValue('hex', '00f', 'hex:00ff'), { ok: false, error: 'hex' })
  assert.deepEqual(parseEditedValue('hex', 'zz', null), { ok: false, error: 'hex' })
  assert.deepEqual(parseEditedValue('hex', '', 'hex:00ff'), { ok: true, value: null, changed: true })
  assert.equal(editTextOf('hex', 'hex:00ff'), '00ff')
  assert.equal(editTextOf('hex', null), '')
  assert.equal(editTextOf('json', '{"a":1}'), '{\n  "a": 1\n}')
  assert.equal(editTextOf('text', 'x\ny'), 'x\ny')
  assert.equal(editTextOf('text', 42), '42')
  assert.equal(editTextOf('text', null), '')
})
