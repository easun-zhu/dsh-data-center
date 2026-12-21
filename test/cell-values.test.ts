import test from 'node:test'
import assert from 'node:assert/strict'
import { bytesCell, clipboardValue, compareCells, compareDecimals, displayValue, encodedBytes, parseEditText, rowBytes, sortRows } from '@dsh-data-center/driver-sdk/cells'

test('CellValues: text that looks like hex is text; bytes carry length and base64', () => {
  const text = { kind: 'text' as const, value: 'hex:ab' }
  assert.equal(displayValue(text), 'hex:ab')
  assert.equal(clipboardValue(text), 'hex:ab')
  const bytes = bytesCell(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))
  assert.equal(bytes.kind, 'bytes')
  if (bytes.kind === 'bytes') {
    assert.equal(bytes.length, 4)
    assert.equal(bytes.base64, '3q2+7w==')
    assert.equal(clipboardValue(bytes), 'deadbeef')
    assert.equal(encodedBytes(bytes), 4, 'budget counts decoded bytes, not base64 text')
  }
})

test('CellValues: arbitrary precision ordering, temporal/null ordering, editing parser', () => {
  assert.equal(compareDecimals('9007199254740993', '9007199254740992'), 1)
  assert.equal(compareDecimals('-1.20', '-1.2'), 0)
  assert.equal(compareDecimals('0.1', '0.10'), 0)
  assert.equal(compareCells({ kind: 'int64', value: '9007199254740993' }, { kind: 'number', value: 9007199254740992 }) > 0, true)
  const rows = [
    [{ kind: 'text' as const, value: 'b' }, { kind: 'null' as const }],
    [{ kind: 'text' as const, value: 'a' }, { kind: 'int64' as const, value: '1' }],
  ]
  assert.equal(sortRows(rows, 0, 'asc')[0]?.[0]?.kind, 'text')
  assert.deepEqual(parseEditText('42', { logicalType: 'integer' }), { kind: 'int64', value: '42' })
  assert.deepEqual(parseEditText('NULL', { logicalType: 'text' }), { kind: 'null' })
  assert.deepEqual(parseEditText('true', { logicalType: 'bool' }), { kind: 'bool', value: true })
  assert.equal(parseEditText('anything', { logicalType: 'unknown' }), undefined)
  assert.ok(rowBytes(rows[1]!) > encodedBytes(rows[1]![0]!))
})
