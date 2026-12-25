/**
 * Object browser rules for every catalog kind: labels and glyphs cover the whole SDK vocabulary,
 * the one-line facts come only from the driver's `details` (sequences, triggers, synonyms), the
 * type chips stack with the text filter, a synonym row leads to its target, and the session panel
 * offers exactly the `session.kill` modes the product supports.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { OBJECT_KINDS } from '@dsh-data-center/driver-sdk/wire'
import type { FeatureState, JsonValue, ObjectInfo, ObjectKind } from '@dsh-data-center/driver-sdk/wire'
import { EN_TEXT_A } from '../packages/data-center/src/client/i18n-text-a.ts'
import {
  filterObjects, objectFactText, objectKindsIn, objectKindGlyph, objectKindHasColumns, objectKindLabel, OBJECT_KIND_ORDER, sessionKillModesOf, synonymJumpOf,
} from '../packages/data-center/src/client/workbench/helpers.ts'

const LABELS: Readonly<Record<ObjectKind, string>> = {
  table: '表', view: '视图', 'materialized-view': '物化视图', 'foreign-table': '外部表', sequence: '序列', trigger: '触发器', type: '类型', synonym: '同义词',
  procedure: '存储过程', function: '函数', package: '包', 'package-body': '包体', other: '其他',
}
const GLYPHS: Readonly<Record<ObjectKind, string>> = {
  table: 'T', view: 'V', 'materialized-view': 'M', 'foreign-table': 'X', sequence: 'S', trigger: 'G', type: 'Y', synonym: 'N',
  procedure: 'P', function: 'F', package: 'K', 'package-body': 'B', other: 'O',
}

const object = (kind: ObjectInfo['kind'], name: string, extra: Partial<ObjectInfo> = {}): ObjectInfo => ({ kind, name, ...extra })

test('object kinds: the local order mirrors the SDK vocabulary and every kind has its Chinese label', () => {
  assert.deepEqual([...OBJECT_KIND_ORDER], [...OBJECT_KINDS])
  for (const kind of OBJECT_KINDS) assert.equal(objectKindLabel(kind), LABELS[kind], kind)
  assert.equal(objectKindLabel('bogus'), 'bogus', 'an unknown kind keeps its raw name')
  assert.equal(objectKindLabel('table'), '表')
})

test('object kinds: every kind has its own one-letter glyph and the existing letters are kept', () => {
  for (const kind of OBJECT_KINDS) {
    assert.equal(objectKindGlyph(kind), GLYPHS[kind], kind)
    assert.match(objectKindGlyph(kind), /^[A-Z]$/, `${kind} glyph is one uppercase letter`)
  }
  assert.equal(new Set(OBJECT_KINDS.map((kind) => objectKindGlyph(kind))).size, OBJECT_KINDS.length, 'glyphs are unique')
  assert.equal(objectKindGlyph('bogus'), '?', 'an unknown kind never borrows the glyph of "other"')
})

test('object kinds: only tables and views describe with columns', () => {
  for (const kind of ['table', 'view', 'materialized-view', 'foreign-table']) assert.equal(objectKindHasColumns(kind), true, kind)
  for (const kind of ['sequence', 'trigger', 'type', 'synonym', 'procedure', 'function', 'package', 'package-body', 'other']) assert.equal(objectKindHasColumns(kind), false, kind)
})

test('object facts: sequences spell start / step / min / max / cycle from whichever keys the driver used', () => {
  // The numeric shape (start, increment) …
  assert.equal(objectFactText(object('sequence', 'orders_seq', { details: { start: 1, increment: 1, minValue: 1, maxValue: 1000, cycle: false } })), 'start 1 · step 1 · min 1 · max 1000 · nocycle')
  // … and the string shape without a start (incrementBy): no start is invented, cache / last number stay out of the line.
  assert.equal(objectFactText(object('sequence', 'ORDERS_SEQ', { details: { minValue: '1', maxValue: '999999999999999999999999', incrementBy: '10', cycle: true, order: false, cacheSize: 20, lastNumber: '30' } })), 'step 10 · min 1 · max 999999999999999999999999 · cycle')
  assert.equal(objectFactText(object('sequence', 'bare', { details: { cycle: true } })), 'cycle')
  assert.equal(objectFactText(object('sequence', 'nothing')), undefined, 'a sequence without details has no facts')
})

test('object facts: triggers read BEFORE INSERT ON t, and a trigger that only knows its table reads ON t', () => {
  assert.equal(objectFactText(object('trigger', 'orders_bi', { details: { timing: 'BEFORE', event: 'INSERT, UPDATE', table: 'ORDERS', status: 'ENABLED' } })), 'BEFORE INSERT, UPDATE ON ORDERS')
  assert.equal(objectFactText(object('trigger', 'users_ai', { details: { table: 'users' } })), 'ON users')
  assert.equal(objectFactText(object('trigger', 'schema_level', { details: { timing: 'AFTER', event: 'LOGON', table: '' } })), 'AFTER LOGON', 'an empty table is not a fact')
  assert.equal(objectFactText(object('trigger', 'nothing', { details: {} })), undefined)
})

test('object facts: synonyms point at SCHEMA.NAME, followed by @dbLink when they cross a database link', () => {
  assert.equal(objectFactText(object('synonym', 'ORDERS', { details: { target: { schema: 'APP', name: 'ORDERS' } } })), '→ APP.ORDERS')
  assert.equal(objectFactText(object('synonym', 'REMOTE_ORDERS', { details: { target: { schema: 'APP', name: 'ORDERS', dbLink: 'REPORT' } } })), '→ APP.ORDERS@REPORT')
  assert.equal(objectFactText(object('synonym', 'NO_SCHEMA', { details: { target: { name: 'ORDERS' } } })), '→ ORDERS', 'a target without a schema is shown by name only')
  assert.equal(objectFactText(object('synonym', 'broken', { details: { target: 'APP.ORDERS' } })), undefined, 'a malformed target is not a fact')
})

test('object facts: tables, views and the like never produce a fact line', () => {
  assert.equal(objectFactText(object('table', 'orders', { details: { table: 'orders', start: 1 }, comment: 'orders', rowsEstimate: 10 })), undefined)
  assert.equal(objectFactText(object('view', 'v', { details: { timing: 'BEFORE', event: 'INSERT', table: 't' } })), undefined)
  assert.equal(objectFactText(object('type', 't', { details: { hasBody: true } })), undefined)
})

test('filter objects: the type chips narrow the list first, then the text filter runs over what is left', () => {
  const items = [
    object('table', 'orders', { schema: 'app' }), object('view', 'orders_view', { schema: 'app' }), object('sequence', 'orders_seq', { schema: 'app' }),
    object('trigger', 'orders_bi', { schema: 'app' }), object('synonym', 'ORD', { schema: 'app', details: { target: { schema: 'app', name: 'orders' } } }),
  ]
  assert.deepEqual(filterObjects(items, ''), items, 'no query and no kinds leaves the list as it is')
  assert.deepEqual(filterObjects(items, '', []), items, 'an empty kind selection is no filter')
  assert.deepEqual(filterObjects(items, '', ['table', 'view']), [items[0], items[1]])
  assert.deepEqual(filterObjects(items, 'orders', ['sequence']), [items[2]], 'the text filter stacks on the kind filter')
  assert.deepEqual(filterObjects(items, '序列'), [items[2]], 'the Chinese type label is searchable')
  assert.deepEqual(filterObjects(items, 'view', ['table']), [], 'a kind chip and a text that only matches other kinds leave nothing')
})

test('object kinds in a listing: present kinds only, in declaration order, without duplicates', () => {
  assert.deepEqual(objectKindsIn([]), [])
  const items = [object('synonym', 's'), object('table', 'a'), object('table', 'b'), object('sequence', 'q'), object('view', 'v')]
  assert.deepEqual(objectKindsIn(items), ['table', 'view', 'sequence', 'synonym'])
})

test('synonym jump: a synonym row opens the listed target with its real kind, or a table reference, or nothing over a database link', () => {
  const items = [object('view', 'ORDERS', { schema: 'APP' }), object('table', 'customers', { schema: 'APP' })]
  assert.deepEqual(synonymJumpOf(object('synonym', 'ORD', { schema: 'APP', details: { target: { schema: 'app', name: 'orders' } } }), items), { kind: 'object', object: items[0] }, 'matched case-insensitively, keeping the view kind')
  assert.deepEqual(
    synonymJumpOf(object('synonym', 'CUST', { details: { target: { schema: 'OTHER', name: 'CUSTOMERS' } } }), items),
    { kind: 'object', object: { kind: 'table', name: 'CUSTOMERS', schema: 'OTHER' } }, 'a target outside the listing is described as a table reference',
  )
  assert.deepEqual(synonymJumpOf(object('synonym', 'R', { details: { target: { schema: 'APP', name: 'ORDERS', dbLink: 'REPORT' } } }), items), { kind: 'dblink' })
  assert.equal(synonymJumpOf(object('synonym', 'broken', { details: { target: 'APP.ORDERS' } }), items), undefined)
  assert.equal(synonymJumpOf(object('table', 'orders'), items), undefined, 'only synonyms jump')
})

test('session kill modes: the legal entries of a supported feature, undefined when unknown', () => {
  const supported = (limits: JsonValue): FeatureState => ({ state: 'supported', limits })
  assert.deepEqual(sessionKillModesOf(supported({ modes: ['cancel', 'terminate'] })), ['cancel', 'terminate'])
  assert.deepEqual(sessionKillModesOf(supported({ modes: ['terminate', 'bogus'] })), ['terminate'], 'unknown modes are dropped, order kept')
  assert.deepEqual(sessionKillModesOf(supported({ modes: ['cancel'] })), ['cancel'])
  assert.equal(sessionKillModesOf(supported({ modes: ['bogus'] })), undefined, 'nothing legal left is unknown')
  assert.equal(sessionKillModesOf(supported({ modes: 'cancel' })), undefined, 'limits without a modes array')
  assert.equal(sessionKillModesOf(supported({ other: 1 })), undefined)
  assert.equal(sessionKillModesOf(supported('cancel')), undefined)
  assert.equal(sessionKillModesOf({ state: 'supported' }), undefined, 'supported without limits is unknown')
  assert.equal(sessionKillModesOf({ state: 'unavailable', reason: 'privilege' }), undefined)
  assert.equal(sessionKillModesOf({ state: 'unknown' }), undefined)
  assert.equal(sessionKillModesOf(undefined), undefined)
})

test('object kinds: every new label and sentence has an English entry in the A table', () => {
  for (const kind of ['foreign-table', 'sequence', 'trigger', 'synonym', 'package', 'package-body', 'other'] as const) {
    assert.equal(EN_TEXT_A[LABELS[kind]] !== undefined, true, `${kind} label "${LABELS[kind]}"`)
  }
  for (const text of ['说明', '全部', '该命名空间没有对象。', '指向数据库链路，无法跳转', '等待', '被阻塞', '取消查询', '断开会话', '只中断这条会话正在执行的语句，会话保留。', '结束会话，未提交事务回滚，不可撤销。',
    '取消会话 {id} 的查询？', '断开会话 {id}？', '已取消会话 {id} 正在执行的查询。', '取消 {user}{host} 的服务器会话（Id {id}）正在执行的查询？']) {
    assert.ok(EN_TEXT_A[text] !== undefined && EN_TEXT_A[text] !== text, `missing English for ${text}`)
  }
})
