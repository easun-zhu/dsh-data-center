import test from 'node:test'
import assert from 'node:assert/strict'
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import type { ResultEditBinding } from '../packages/data-center/src/shared/types.ts'
import {
  addResultInsert, buildResultEditOperations, emptyResultEditDraft, identityColumnsOf, isResultEditColumnInsertable, originalValuesOf,
  removeResultInsert, resultRowKey, setExistingResultCell, setResultInsertCell, summarizeResultEdit,
  toggleResultRowDeleted,
} from '../packages/data-center/src/client/workbench/result-edit.ts'

const col = (name: string, logicalType: ColumnMetadata['logicalType'], extra: Partial<ColumnMetadata> = {}): ColumnMetadata => ({
  name, ordinal: 0, nativeType: logicalType.toUpperCase(), logicalType, nullable: true, editable: true, generated: false, identity: false, ...extra,
})
const binding: Extract<ResultEditBinding, { supported: true }> = {
  supported: true,
  object: { namespace: ['main'], name: 'items', kind: 'table' },
  columns: [
    { resultIndex: 0, resultName: 'ID', columnName: 'id' },
    { resultIndex: 1, resultName: 'NAME', columnName: 'name' },
    { resultIndex: 2, resultName: 'DOC', columnName: 'doc' },
  ],
  requiresIdentityConfirmation: false,
  description: {
    ref: { namespace: ['main'], name: 'items', kind: 'table' }, kind: 'table',
    columns: [
      col('id', 'integer', { editable: false, identity: true, nullable: false }), col('name', 'text'), col('doc', 'json'),
    ],
    indexes: [], foreignKeys: [], checkConstraints: [], triggers: [],
    rowIdentity: { kind: 'primary-key', columns: ['id'] },
  },
}
const text = (value: string): CellValue => ({ kind: 'text', value })
const int = (value: number): CellValue => ({ kind: 'int64', value: String(value) })
const row = (): readonly CellValue[] => [int(1), text('old'), { kind: 'json', raw: '{"a":1}' }]

test('result drafts diff only changed writable cells and keep the original typed identity and expected values', () => {
  let draft = emptyResultEditDraft()
  const original = originalValuesOf(binding, row())
  const key = resultRowKey(original, ['id'])!
  const writable = new Set(['name'])
  draft = setExistingResultCell(draft, key, original, 'name', text('new'), writable)
  assert.equal(summarizeResultEdit(binding, draft, ['id']).changed, 1)
  const built = buildResultEditOperations(binding, draft, ['id'])
  assert.equal(built.ok, true)
  if (!built.ok) return
  assert.deepEqual(built.operations, [{
    kind: 'update',
    key: { id: int(1) },
    values: { name: text('new') },
    expected: { id: int(1), name: text('old') },
  }])
  // Only writable mapped columns participate: attempting to edit JSON or the identity is ignored.
  draft = setExistingResultCell(draft, key, original, 'doc', text('x'), writable)
  draft = setExistingResultCell(draft, key, original, 'id', int(9), writable)
  assert.deepEqual(buildResultEditOperations(binding, draft, ['id']), built)
  // Returning to the original value removes the row from the draft entirely.
  draft = setExistingResultCell(draft, key, original, 'name', text('old'), writable)
  assert.deepEqual(draft.rows, {})
  assert.deepEqual(buildResultEditOperations(binding, draft, ['id']), { ok: false, reason: 'empty' })
})

test('delete uses the exact original row locator and optimistic expected values; insert omits untouched defaults', () => {
  let draft = emptyResultEditDraft()
  const original = originalValuesOf(binding, row())
  const key = resultRowKey(original, ['id'])!
  const writable = new Set(['name'])
  draft = toggleResultRowDeleted(draft, key, original, writable)
  assert.equal(summarizeResultEdit(binding, draft, ['id']).deleted, 1)
  const added = addResultInsert(draft)
  draft = setResultInsertCell(added.draft, added.id, 'name', { kind: 'null' }, writable)
  draft = setResultInsertCell(draft, added.id, 'doc', text('ignored'), writable)
  assert.equal(summarizeResultEdit(binding, draft, ['id']).inserted, 1)
  const built = buildResultEditOperations(binding, draft, ['id'])
  assert.equal(built.ok, true)
  if (!built.ok) return
  assert.deepEqual(built.operations, [
    { kind: 'delete', key: { id: int(1) }, expected: { id: int(1), name: text('old') } },
    { kind: 'insert', values: { name: { kind: 'null' } } },
  ])
  draft = removeResultInsert(draft, added.id)
  draft = toggleResultRowDeleted(draft, key, original, writable)
  assert.deepEqual(draft.rows, {})
})

test('result row locators refuse null or truncated identities and unique keys require an explicit projected choice', () => {
  const original = { id: { kind: 'null' as const }, name: text('x') }
  assert.equal(resultRowKey(original, ['id']), undefined)
  assert.equal(resultRowKey({ id: { kind: 'text', value: 'abc', truncated: true } }, ['id']), undefined)
  const unique: Extract<ResultEditBinding, { supported: true }> = {
    ...binding,
    requiresIdentityConfirmation: true,
    description: {
      ...binding.description,
      rowIdentity: { kind: 'unique-key', columns: ['name'] },
      rowIdentityCandidates: [{ index: 'ux_items_name', columns: ['name'] }],
    },
  }
  assert.deepEqual(identityColumnsOf(unique, undefined), undefined)
  assert.deepEqual(identityColumnsOf(unique, ['name']), ['name'])
  assert.deepEqual(identityColumnsOf(unique, ['id']), undefined)
})

test('an insert draft with no explicitly filled writable column is rejected instead of emitting an empty INSERT', () => {
  let draft = emptyResultEditDraft()
  const added = addResultInsert(draft)
  draft = added.draft
  assert.deepEqual(buildResultEditOperations(binding, draft, ['id']), { ok: false, reason: 'empty-insert' })
})

test('a non-generated primary key stays locked for UPDATE but can be supplied explicitly on INSERT', () => {
  const manual: Extract<ResultEditBinding, { supported: true }> = {
    ...binding,
    columns: binding.columns.slice(0, 2),
    description: {
      ...binding.description,
      columns: [{ ...binding.description.columns[0]!, editable: true, identity: false }, binding.description.columns[1]!],
    },
  }
  const original = originalValuesOf(manual, [int(7), text('existing')])
  assert.equal(resultRowKey(original, ['id']) !== undefined, true)
  assert.equal(isResultEditColumnInsertable(manual.description.columns[0]), true)
  let draft = emptyResultEditDraft()
  const added = addResultInsert(draft)
  draft = setResultInsertCell(added.draft, added.id, 'id', int(8), new Set(['id', 'name']))
  draft = setResultInsertCell(draft, added.id, 'name', text('new'), new Set(['id', 'name']))
  const built = buildResultEditOperations(manual, draft, ['id'])
  assert.deepEqual(built, { ok: true, operations: [{ kind: 'insert', values: { id: int(8), name: text('new') } }] })
})

test('an inserted row can supply a writable table column that the SELECT did not project', () => {
  const wide: Extract<ResultEditBinding, { supported: true }> = {
    ...binding,
    columns: binding.columns.slice(0, 2),
    description: {
      ...binding.description,
      columns: [...binding.description.columns.slice(0, 2), col('note', 'text')],
    },
  }
  const added = addResultInsert(emptyResultEditDraft())
  let draft = setResultInsertCell(added.draft, added.id, 'name', text('new'), new Set(['name', 'note']))
  draft = setResultInsertCell(draft, added.id, 'note', text('unprojected note'), new Set(['name', 'note']))
  assert.deepEqual(buildResultEditOperations(wide, draft, []), {
    ok: true,
    operations: [{ kind: 'insert', values: { name: text('new'), note: text('unprojected note') } }],
  })
})
