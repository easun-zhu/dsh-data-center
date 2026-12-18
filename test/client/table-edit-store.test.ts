/**
 * The table-edit store (M3 round 2) against a fake Remote: rows come back as objects, cell edits /
 * delete marks / inserted rows become the operations the Host expects, the preview and apply carry
 * exactly those, a conflict keeps the pending changes, and nothing editable is decided on the client
 * beyond what describeTable says.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { EditRow, TableDescription, TableEditPreview, TableEditRequest, TableRef, TableRowPage } from '../../src/shared/index.ts'
import type { DatabaseApi, RemoteResult } from '../../src/client/remote/index.ts'
import {
  cellText, changedRowCount, createTableEditStore, isCellEditable, operationsOf, parseCellInput, rowLocatorOf, tableKey,
} from '../../src/client/stores/index.ts'

const ok = <T>(value: T): RemoteResult<T> => ({ ok: true, value })
const REF = { database: 'app', table: 'orders' }
const KEY = tableKey(REF)

const DESCRIPTION: TableDescription = {
  database: 'app', table: 'orders', kind: 'table', comment: '',
  columns: [
    { name: 'id', ordinal: 1, type: 'int', nullable: false, defaultValue: null, extra: 'auto_increment', comment: '', primaryKeyPosition: 1 },
    { name: 'email', ordinal: 2, type: 'varchar(255)', nullable: false, defaultValue: null, extra: '', comment: '' },
    { name: 'amount', ordinal: 3, type: 'int', nullable: true, defaultValue: null, extra: '', comment: '' },
    { name: 'flag', ordinal: 4, type: 'boolean', nullable: true, defaultValue: null, extra: '', comment: '' },
    { name: 'total', ordinal: 5, type: 'decimal(10,2)', nullable: true, defaultValue: null, extra: 'STORED GENERATED', comment: '' },
  ],
  indexes: [{ name: 'PRIMARY', kind: 'primary', method: 'BTREE', columns: ['id'], comment: '' }],
  foreignKeys: [],
  rowIdentity: 'primary-key',
}
const ROWS: EditRow[] = [
  { id: 1, email: 'a@b', amount: 3, flag: true, total: '9.50' },
  { id: 2, email: 'c@d', amount: null, flag: null, total: '1.00' },
]

interface FakeCalls { reads: unknown[]; previews: unknown[]; applies: unknown[] }

function fakeApi(options: { rows?: EditRow[]; applyError?: string; previewDigest?: string } = {}): DatabaseApi & FakeCalls {
  const calls: FakeCalls = { reads: [], previews: [], applies: [] }
  let read = 0
  return {
    ...calls,
    async readTableRows(connectionId: string, ref: TableRef, limit?: number) {
      calls.reads.push({ connectionId, ref, limit })
      read += 1
      return ok<TableRowPage>({ columns: DESCRIPTION.columns.map((column) => ({ name: column.name, type: column.type })), rows: read === 1 ? (options.rows ?? ROWS) : (options.rows ?? ROWS).slice(0, 1), truncated: false, durationMs: 1 })
    },
    async previewTableEdit(req: TableEditRequest) {
      calls.previews.push(req)
      return ok<TableEditPreview>({ connectionId: 'c1', engine: 'mysql', table: { schema: 'app', table: 'orders' }, key: { kind: 'primary-key', columns: ['id'] }, statements: [{ operation: 'update', sql: 'UPDATE 1', params: [], expectedRows: 1, optimisticConcurrency: true }], digest: options.previewDigest ?? 'digest-1' })
    },
    async applyTableEdit(req: TableEditRequest) {
      calls.applies.push(req)
      if (options.applyError !== undefined) return { ok: false, error: { code: options.applyError, message: 'boom', details: { index: 0 } } }
      return ok({ affectedRows: req.operations.map(() => 1) })
    },
  } as unknown as DatabaseApi & FakeCalls
}

test('rowLocatorOf: primary key first, else unique keys offered for confirmation, partial / nullable / view → none', () => {
  assert.deepEqual(rowLocatorOf(DESCRIPTION, null), { kind: 'primary-key', columns: ['id'] })
  const noPrimary: TableDescription = { ...DESCRIPTION, indexes: [
    { name: 'ux_prefix', kind: 'unique', method: 'BTREE', columns: ['email'], comment: '', partial: true },
    { name: 'ux_email', kind: 'unique', method: 'BTREE', columns: ['email'], comment: '' },
    { name: 'ux_amount', kind: 'unique', method: 'BTREE', columns: ['amount'], comment: '' },
  ] }
  assert.deepEqual(rowLocatorOf(noPrimary, null), { kind: 'unconfirmed', candidates: [['email']] }, 'prefix and nullable candidates are skipped')
  assert.deepEqual(rowLocatorOf(noPrimary, ['email']), { kind: 'confirmed-unique', columns: ['email'] })
  assert.deepEqual(rowLocatorOf({ ...noPrimary, kind: 'view' }, ['email']), { kind: 'none' })
  assert.deepEqual(rowLocatorOf({ ...DESCRIPTION, indexes: [] }, null), { kind: 'none' })
})

test('parseCellInput: typed like the value it replaces; NULL (or empty for a non-string) is null', () => {
  assert.deepEqual(parseCellInput('x', null), { ok: true, value: 'x' })
  assert.deepEqual(parseCellInput('  keep  ', 'old'), { ok: true, value: '  keep  ' }, 'strings keep their spaces')
  assert.deepEqual(parseCellInput('NULL', 'old'), { ok: true, value: null })
  assert.deepEqual(parseCellInput('42', 3), { ok: true, value: 42 })
  assert.deepEqual(parseCellInput('', 3), { ok: true, value: null })
  assert.deepEqual(parseCellInput('4.5.6', 3), { ok: false, reason: 'not-a-number' })
  assert.deepEqual(parseCellInput('false', true), { ok: true, value: false })
  assert.deepEqual(parseCellInput('YES', false), { ok: true, value: true })
  assert.deepEqual(parseCellInput('', false), { ok: true, value: null })
  assert.deepEqual(parseCellInput('maybe', false), { ok: false, reason: 'not-a-boolean' })
  assert.equal(cellText(null), 'NULL')
  assert.equal(cellText(true), 'true')
  assert.equal(cellText('9.50'), '9.50')
})

test('table-edit store: open, edit, delete, insert → the operations the Host expects; discard restores', async () => {
  const api = fakeApi()
  const store = createTableEditStore(api)
  await store.open('c1', REF, DESCRIPTION)
  const opened = store.getSnapshot()[KEY]!
  assert.equal(opened.status, 'ready')
  assert.equal(opened.rows.length, 2)
  assert.deepEqual(api.reads, [{ connectionId: 'c1', ref: REF, limit: 200 }])
  assert.deepEqual(opened.locator, { kind: 'primary-key', columns: ['id'] })
  assert.deepEqual(operationsOf(opened), [])
  assert.equal(changedRowCount(opened), 0)

  store.setCell(KEY, 0, 'email', 'new@x')
  store.setCell(KEY, 1, 'amount', 7)
  const edited = store.getSnapshot()[KEY]!
  assert.equal(changedRowCount(edited), 2)
  assert.deepEqual(operationsOf(edited), [
    { kind: 'update', original: ROWS[0], changes: { email: 'new@x' } },
    { kind: 'update', original: ROWS[1], changes: { amount: 7 } },
  ])
  // The Host's rows are never mutated: the original of an edited row is still what came back.
  assert.deepEqual(edited.originals[0], ROWS[0])
  store.setCell(KEY, 0, 'email', 'new@x')
  assert.equal(changedRowCount(store.getSnapshot()[KEY]!), 2, 'setting the same value again changes nothing')

  store.markDeleted(KEY, 1, true)
  const withDelete = store.getSnapshot()[KEY]!
  assert.deepEqual(operationsOf(withDelete), [
    { kind: 'update', original: ROWS[0], changes: { email: 'new@x' } },
    { kind: 'delete', original: ROWS[1] },
  ])
  assert.equal(isCellEditable(withDelete, 1, 'email'), false, 'a row marked for deletion is not edited')

  store.insertRow(KEY)
  const withInsert = store.getSnapshot()[KEY]!
  assert.equal(withInsert.rows.length, 3)
  assert.equal(withInsert.originals[2], null)
  assert.equal(isCellEditable(withInsert, 2, 'id'), true, 'a new row\'s key is editable (unless auto-increment)')
  assert.equal(isCellEditable(withInsert, 2, 'total'), false, 'generated columns are not editable')
  assert.equal(isCellEditable(withInsert, 0, 'id'), false, 'an existing row\'s key is not editable')
  assert.deepEqual(operationsOf(withInsert).slice(2), [], 'an empty new row produces no statement yet')
  store.setCell(KEY, 2, 'email', 'n@e')
  store.setCell(KEY, 2, 'amount', 1)
  assert.deepEqual(operationsOf(store.getSnapshot()[KEY]!).slice(2), [
    { kind: 'insert', values: { email: 'n@e', amount: 1, flag: null } }, // id (auto_increment) and total (generated) omitted
  ])
  store.markDeleted(KEY, 2, true)
  assert.equal(store.getSnapshot()[KEY]!.rows.length, 2, 'withdrawing a new row removes it')

  store.discard(KEY)
  const discarded = store.getSnapshot()[KEY]!
  assert.deepEqual(discarded.rows, ROWS)
  assert.deepEqual(discarded.deleted, [false, false])
  assert.deepEqual(operationsOf(discarded), [])
})

test('table-edit store: preview sends the operations and the confirmed key; apply sends the digest and reloads', async () => {
  const api = fakeApi()
  const store = createTableEditStore(api)
  await store.open('c1', REF, DESCRIPTION)
  await store.preview(KEY)
  assert.deepEqual(api.previews, [], 'nothing to preview without changes')

  store.setCell(KEY, 0, 'email', 'new@x')
  // Leaving the section and coming back (TableDataView remounts) re-opens the table: pending edits survive.
  await store.open('c1', REF, DESCRIPTION)
  assert.equal(api.reads.length, 1, 'an open session with changes is not reloaded')
  assert.deepEqual(operationsOf(store.getSnapshot()[KEY]!), [{ kind: 'update', original: ROWS[0], changes: { email: 'new@x' } }])
  await store.preview(KEY)
  assert.deepEqual(api.previews, [{ connectionId: 'c1', ref: REF, operations: [{ kind: 'update', original: ROWS[0], changes: { email: 'new@x' } }] }])
  const previewed = store.getSnapshot()[KEY]!
  assert.equal(previewed.status, 'ready')
  assert.equal(previewed.preview?.digest, 'digest-1')

  store.setCell(KEY, 1, 'amount', 1)
  assert.equal(store.getSnapshot()[KEY]!.preview, null, 'editing after the preview drops the preview')

  await store.preview(KEY)
  await store.apply(KEY)
  assert.deepEqual(api.applies, [{
    connectionId: 'c1', ref: REF, previewDigest: 'digest-1',
    operations: [{ kind: 'update', original: ROWS[0], changes: { email: 'new@x' } }, { kind: 'update', original: ROWS[1], changes: { amount: 1 } }],
  }])
  const applied = store.getSnapshot()[KEY]!
  assert.equal(applied.status, 'ready')
  assert.equal(applied.preview, null)
  assert.deepEqual(applied.applied, [1, 1])
  assert.equal(api.reads.length, 2, 'the rows reload after an apply')
  assert.equal(applied.rows.length, 1)
  assert.deepEqual(applied.rows, [{ id: 1, email: 'a@b', amount: 3, flag: true, total: '9.50' }])
  assert.deepEqual(operationsOf(applied), [])

  await store.apply(KEY)
  assert.equal(api.applies.length, 1, 'apply without a preview does nothing')
})

test('table-edit store: a conflict keeps the pending changes and shows the code; a refused preview shows why', async () => {
  const api = fakeApi({ applyError: 'database/edit-conflict' })
  const store = createTableEditStore(api)
  await store.open('c1', REF, DESCRIPTION)
  store.markDeleted(KEY, 0, true)
  await store.preview(KEY)
  await store.apply(KEY)
  const conflicted = store.getSnapshot()[KEY]!
  assert.equal(conflicted.status, 'ready')
  assert.equal(conflicted.error?.code, 'database/edit-conflict')
  assert.deepEqual(conflicted.error?.details, { index: 0 })
  assert.equal(conflicted.rows.length, 2, 'the rows stay for the user to look at')
  assert.equal(conflicted.preview?.digest, 'digest-1', 'the preview stays for a retry after a reload')
  assert.deepEqual(operationsOf(conflicted), [{ kind: 'delete', original: ROWS[0] }])
  assert.equal(api.reads.length, 1, 'a failed apply does not reload')

  const refusing = fakeApi()
  refusing.previewTableEdit = async () => ({ ok: false, error: { code: 'database/table-not-editable', message: 'nope', details: { reason: 'unique-key-unconfirmed' } } })
  const store2 = createTableEditStore(refusing)
  await store2.open('c1', REF, DESCRIPTION)
  store2.setCell(KEY, 0, 'email', 'x')
  await store2.preview(KEY)
  assert.equal(store2.getSnapshot()[KEY]!.status, 'ready')
  assert.equal(store2.getSnapshot()[KEY]!.error?.code, 'database/table-not-editable')
})

test('table-edit store: a table without a primary key offers its unique keys and confirms one for the request; sessions are dropped per connection', async () => {
  const uniqueOnly: TableDescription = { ...DESCRIPTION, rowIdentity: 'unique-key', indexes: [{ name: 'ux_email', kind: 'unique', method: 'BTREE', columns: ['email'], comment: '' }] }
  const api = fakeApi()
  const store = createTableEditStore(api)
  await store.open('c1', REF, uniqueOnly)
  const session = store.getSnapshot()[KEY]!
  assert.deepEqual(session.locator, { kind: 'unconfirmed', candidates: [['email']] })
  assert.equal(isCellEditable(session, 0, 'email'), false, 'nothing is editable before the key is confirmed')
  store.insertRow(KEY)
  assert.equal(store.getSnapshot()[KEY]!.rows.length, 2, 'inserting is refused too')

  store.confirmKey(KEY, ['email'])
  const confirmed = store.getSnapshot()[KEY]!
  assert.deepEqual(confirmed.locator, { kind: 'confirmed-unique', columns: ['email'] })
  assert.equal(isCellEditable(confirmed, 0, 'email'), false, 'the confirmed key columns are locked like a primary key')
  assert.equal(isCellEditable(confirmed, 0, 'id'), true, 'a former primary key column is just a column now')
  store.setCell(KEY, 0, 'amount', 5)
  await store.preview(KEY)
  assert.deepEqual(api.previews[0], { connectionId: 'c1', ref: REF, operations: [{ kind: 'update', original: ROWS[0], changes: { amount: 5 } }], confirmedKey: ['email'] })

  // Re-opening the same table keeps the confirmed key (the user already answered the question).
  await store.open('c1', REF, uniqueOnly)
  assert.deepEqual(store.getSnapshot()[KEY]!.locator, { kind: 'confirmed-unique', columns: ['email'] })

  const other = { database: 'app', table: 'customers' }
  await store.open('c1', other, DESCRIPTION)
  assert.equal(Object.keys(store.getSnapshot()).length, 2)
  store.forgetConnection('c1')
  assert.deepEqual(store.getSnapshot(), {})
  store.close(tableKey(other))
})
