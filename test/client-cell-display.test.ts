/**
 * Grid cell and column presentation rules: display clipping (never touching the stored value),
 * truncation notices for values the driver cut, NaN / Infinity as text, JSON kept as the server's
 * text, and the column header's fact lines (comment, default, precision, source).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import type { ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { CELL_DISPLAY_LIMIT, CELL_TITLE_LIMIT, cellDisplay, clipText, columnDescription, columnFactLines, columnSize, columnTitle, truncatedNotice } from '../packages/data-center/src/client/workbench/cell-display.ts'

const column = (extra: Partial<ColumnMetadata>): ColumnMetadata => ({ name: 'c', ordinal: 0, nativeType: 'varchar', logicalType: 'text', nullable: true, editable: false, generated: false, identity: false, ...extra })

test('a long value is clipped for display with a surrogate-safe cut; copy and compare still see the whole cell', () => {
  const text = 'x'.repeat(CELL_DISPLAY_LIMIT + 40)
  const shown = cellDisplay({ kind: 'text', value: text })
  assert.equal(shown.clipped, true)
  assert.equal(shown.truncated, false)
  assert.equal(shown.text.length, CELL_DISPLAY_LIMIT + 1)
  assert.ok(shown.text.endsWith('…'))
  // A surrogate pair at the cut is not split in half.
  const pair = 'a'.repeat(CELL_DISPLAY_LIMIT - 1) + '😀' + 'tail'
  const cut = cellDisplay({ kind: 'text', value: pair })
  assert.equal(cut.text.endsWith('…'), true)
  assert.equal(/^[\u0000-\ud7ff\u0020-\u007f😀…]*$/.test(cut.text), true)
  assert.deepEqual(clipText('short', 10), { text: 'short', clipped: false })
})

test('special floats are text, JSON stays the server text, and a cut LOB is flagged with its original length', () => {
  assert.deepEqual(cellDisplay({ kind: 'float-special', value: 'NaN' }), { text: 'NaN', clipped: false, truncated: false, title: '非有限数值（IEEE 754 特殊值），按服务器原文显示\nNaN' })
  assert.equal(cellDisplay({ kind: 'float-special', value: '-Infinity' }).text, '-Infinity')
  const json = cellDisplay({ kind: 'json', raw: '{"b":2,"a":12345678901234567890}' })
  assert.equal(json.text, '{"b":2,"a":12345678901234567890}', 'never re-serialised: the big integer stays exact')
  assert.match(json.title, /^JSON 原文/)
  const cutText = cellDisplay({ kind: 'text', value: 'abc', truncated: true })
  assert.equal(cutText.truncated, true)
  assert.equal(truncatedNotice({ kind: 'text', value: 'abc', truncated: true }), '已截断：服务器值超过单值上限，只取回了前面的部分')
  assert.equal(truncatedNotice({ kind: 'opaque', typeName: 'CLOB', display: 'abc', reason: 'lob-truncated', fullLength: 123456 }), '已截断（原长 123456）')
  assert.equal(truncatedNotice({ kind: 'bytes', base64: 'AA==', length: 1 }), undefined)
  assert.equal(truncatedNotice({ kind: 'text', value: 'abc' }), undefined)
  assert.equal(cellDisplay({ kind: 'opaque', typeName: 'CLOB', display: 'abc', reason: 'lob-truncated', fullLength: 9 }).title.startsWith('已截断（原长 9）\n'), true)
  // The hover title is bounded too, but still far longer than the cell.
  const big = cellDisplay({ kind: 'text', value: 'y'.repeat(CELL_TITLE_LIMIT + 10) })
  assert.equal(big.title.length, CELL_TITLE_LIMIT + 1)
})

test('every other kind keeps its display text untouched', () => {
  assert.equal(cellDisplay({ kind: 'null' }).text, 'NULL')
  assert.equal(cellDisplay({ kind: 'int64', value: '9007199254740993' }).text, '9007199254740993')
  assert.equal(cellDisplay({ kind: 'bool', value: false }).text, 'false')
  assert.equal(cellDisplay({ kind: 'temporal', subtype: 'timestamptz', value: '2026-12-25 13:00:00+08:00' }).text, '2026-12-25 13:00:00+08:00')
  assert.equal(cellDisplay({ kind: 'bytes', base64: 'AAEC', length: 2, truncated: true }).truncated, true)
})

test('column headers describe size, precision, default, comment and source without inventing facts', () => {
  assert.equal(columnSize({}), '')
  assert.equal(columnSize({ precision: 10, scale: 2 }), '(10,2)')
  assert.equal(columnSize({ precision: 9 }), '(9)')
  assert.equal(columnSize({ length: 255 }), '(255)')
  assert.equal(columnSize({ length: 0 }), '', 'an unspecified length is not a fact')
  assert.deepEqual(columnFactLines(column({})), [])
  assert.deepEqual(columnFactLines(column({ precision: 20, scale: 4, unsigned: true })), ['精度 20 · 小数位 4 · 无符号'])
  assert.deepEqual(columnFactLines(column({ precision: 20, length: 40 })), ['精度 20'], 'precision wins over length')
  assert.deepEqual(columnFactLines(column({ length: 64 })), ['长度 64'])
  assert.deepEqual(columnFactLines(column({ comment: '订单编号', defaultValue: 'nextval(\'seq\')', source: { namespace: 'app', table: 'orders', column: 'no' } })), [
    '注释：订单编号',
    "默认值：nextval('seq')",
    '来源：app.orders.no',
  ])
  assert.deepEqual(columnFactLines(column({ source: { table: 'orders' } })), ['来源：orders.c'], 'a result column falls back to its own name')
  assert.deepEqual(columnFactLines(column({ comment: '' })), [], 'empty strings are not facts')
  const title = columnTitle(column({ name: 'amount', nativeType: 'numeric', logicalType: 'decimal', precision: 12, scale: 2, comment: '金额' }), '', 'HINT')
  assert.equal(title, 'amount\nnumeric(12,2) / decimal\n注释：金额\n精度 12 · 小数位 2\nHINT')
})

test('current-row descriptions keep the column comment and useful metadata even when no comment exists', () => {
  assert.deepEqual(columnDescription(column({
    name: 'no', comment: '  订单编号  ', nativeType: 'varchar', logicalType: 'text', nullable: false, length: 64,
    generated: true, identity: true, defaultValue: "'new'", source: { namespace: 'app', table: 'orders' },
  })), {
    comment: '订单编号',
    facts: ['varchar(64) / text', '非空', '生成列', '标识列', "默认值：'new'", '来源：app.orders.no'],
  })
  assert.deepEqual(columnDescription(column({})), { facts: ['varchar / text', '可空'] }, 'type and nullability still describe a plain result column')
  assert.deepEqual(columnDescription(column({ comment: '   ' })), { facts: ['varchar / text', '可空'] }, 'a blank comment is not displayed')
  assert.equal(columnDescription(column({ nativeType: 'VARCHAR(64)', length: 64 })).facts[0], 'VARCHAR(64) / text', 'a declared type that already carries its size is not suffixed twice')
})
