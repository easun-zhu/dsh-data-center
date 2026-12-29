import test from 'node:test'
import assert from 'node:assert/strict'
import { CompletionContext } from '@codemirror/autocomplete'
import { schemaCompletionSource, sql, type SQLDialect, type SQLNamespace } from '@codemirror/lang-sql'
import { EditorState } from '@codemirror/state'
import type { SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { dialectFor } from '../packages/data-center/src/client/workbench/editor-dialects.ts'
import {
  completionNamespace, identifierCompletion, identifierNeedsQuotes, quotedIdentifier, sqlCompletionSource,
  type SqlCompletionConfig, type SqlTableReference,
} from '../packages/data-center/src/client/workbench/sql-completion.ts'

const profile = (editorLanguageId: string, identifierQuote: '"' | '`' | '['): SqlAuthoringProfile => ({
  editorLanguageId, identifierQuote, stringQuote: "'", stringEscape: 'standard', supportsDollarQuote: false,
  lineComments: ['--'], blockComments: [{ start: '/*', end: '*/', nested: false }],
}) as unknown as SqlAuthoringProfile
const mysql = profile('mysql', '`')
const oracle = profile('oracle', '"')
const postgres = profile('postgresql', '"')
const generic = {
  editorLanguageId: 'sql', identifierQuote: '"', stringQuote: "'", keywords: [], stringEscape: 'standard', supportsDollarQuote: false,
  lineComments: ['--'], blockComments: [{ start: '/*', end: '*/', nested: false }],
} as unknown as SqlAuthoringProfile
const schema: SQLNamespace = {
  USERS: ['ID', 'ORDER_ID', 'MixedCase', 'bad-name', 'quote"name'],
  CustomerOrders: ['CustomerId', 'order_id'],
  'order-items': ['line_no'],
}

type CompletionView = { readonly label: string; readonly displayLabel?: string; readonly apply?: unknown }
const shownLabel = (item: CompletionView): string => item.displayLabel ?? item.label
const shownLabels = (items: readonly CompletionView[]): string[] => items.map(shownLabel)

function completions(doc: string, selectedProfile: SqlAuthoringProfile): readonly CompletionView[] {
  const dialect: SQLDialect = dialectFor(selectedProfile)
  const transformed = completionNamespace(schema, selectedProfile, dialect)
  const state = EditorState.create({ doc, extensions: [sql({ dialect, schema: transformed })] })
  const result = schemaCompletionSource({ dialect, schema: transformed })(new CompletionContext(state, doc.length, true))
  assert.ok(result !== null && !(result instanceof Promise))
  return result.options
}

async function qualifiedCompletions(
  doc: string,
  selectedProfile: SqlAuthoringProfile,
  tables: Readonly<Record<string, readonly string[]>>,
  options: Partial<SqlCompletionConfig> = {},
  pos = doc.length,
): Promise<readonly CompletionView[]> {
  const dialect: SQLDialect = dialectFor(selectedProfile)
  const state = EditorState.create({ doc })
  const source = sqlCompletionSource({ profile: selectedProfile, dialect, tables, ...options })
  const result = await Promise.resolve(source(new CompletionContext(state, pos, true)))
  return result?.options ?? []
}

test('Oracle completion leaves ordinary upper-case names raw and quotes mixed-case or special names', () => {
  const tables = completions('SELECT * FROM U', oracle)
  const users = tables.find((item) => item.label === 'USERS')
  assert.ok(users !== undefined)
  assert.equal(users.apply, undefined)
  assert.equal(tables.find((item) => shownLabel(item) === 'CustomerOrders')?.apply, '"CustomerOrders"')

  const columns = completions('SELECT * FROM USERS WHERE USERS.', oracle)
  assert.equal(columns.find((item) => shownLabel(item) === 'ID')?.apply, 'ID')
  assert.equal(columns.find((item) => shownLabel(item) === 'ORDER_ID')?.apply, 'ORDER_ID')
  assert.equal(columns.find((item) => shownLabel(item) === 'MixedCase')?.apply, '"MixedCase"')
  assert.equal(columns.find((item) => shownLabel(item) === 'bad-name')?.apply, '"bad-name"')
  assert.equal(columns.find((item) => shownLabel(item) === 'quote"name')?.apply, '"quote""name"')
})

test('PostgreSQL leaves ordinary lower-case names raw and keeps quoted mixed-case names quoted', () => {
  const dialect = dialectFor(postgres)
  assert.equal(identifierNeedsQuotes('users', postgres, dialect), false)
  assert.equal(identifierNeedsQuotes('Users', postgres, dialect), true)
  assert.equal(quotedIdentifier('quote"name', dialect), '"quote""name"')
  const tables = completions('SELECT * FROM U', postgres)
  assert.equal(tables.find((item) => item.label === 'USERS')?.apply, '"USERS"')
  const columns = completions('SELECT * FROM CustomerOrders WHERE CustomerOrders.', postgres)
  assert.equal(columns.find((item) => shownLabel(item) === 'CustomerId')?.apply, '"CustomerId"')
  assert.equal(columns.find((item) => shownLabel(item) === 'order_id')?.apply, undefined)
})

test('MySQL-family completion keeps ordinary mixed-case names raw and quotes special names', () => {
  const tables = completions('SELECT * FROM C', mysql)
  assert.equal(tables.find((item) => item.label === 'CustomerOrders')?.apply, undefined)
  assert.equal(tables.find((item) => item.label === 'order-items')?.apply, '`order-items`')
  const columns = completions('SELECT * FROM CustomerOrders WHERE CustomerOrders.', mysql)
  assert.equal(columns.find((item) => shownLabel(item) === 'CustomerId')?.apply, 'CustomerId')
  assert.equal(columns.find((item) => shownLabel(item) === 'order_id')?.apply, undefined)
})

test('column completion filters on a case-folded key but displays and applies the catalog spelling', () => {
  const dialect = dialectFor(oracle)
  const column = identifierCompletion('ORDER_ID', 'property', oracle, dialect)
  assert.equal(column.label, 'order_id')
  assert.equal(column.displayLabel, 'ORDER_ID')
  assert.equal(column.apply, 'ORDER_ID')
  const object = identifierCompletion('USERS', 'type', oracle, dialect)
  assert.equal(object.label, 'USERS', 'language schema keys stay unchanged for schema-tree lookup')
  assert.equal(object.apply, undefined)
})

test('Oracle qualifier completion resolves lower-case table names and aliases case-insensitively', async () => {
  const tables = { USERS: ['ID', 'ORDER_ID', 'MixedCase', 'bad-name'] }
  for (const doc of [
    'select * from USERS where USERS.',
    'select * from users where users.',
    'select u. from users u where u.',
    'select U. from USERS u where U.',
    'select u. from "USERS" u where u.',
  ]) {
    const columns = await qualifiedCompletions(doc, oracle, tables)
    assert.deepEqual(shownLabels(columns), ['ID', 'ORDER_ID', 'MixedCase', 'bad-name'], doc)
    assert.equal(columns.find((item) => shownLabel(item) === 'ID')?.apply, 'ID', doc)
    assert.equal(columns.find((item) => shownLabel(item) === 'ORDER_ID')?.apply, 'ORDER_ID', doc)
    assert.equal(columns.find((item) => shownLabel(item) === 'MixedCase')?.apply, '"MixedCase"', doc)
    assert.equal(columns.find((item) => shownLabel(item) === 'bad-name')?.apply, '"bad-name"', doc)
  }
})

test('Oracle schema-qualified tables and aliases complete in both directions', async () => {
  const tables = { USERS: ['ID', 'ORDER_ID'] }
  const viaSchema = await qualifiedCompletions('select * from GAPS.USERS where GAPS.USERS.', oracle, tables, { defaultSchema: 'GAPS' })
  assert.deepEqual(shownLabels(viaSchema), ['ID', 'ORDER_ID'])
  const viaLowerSchema = await qualifiedCompletions('select u. from gaps.users u where u.', oracle, tables, { defaultSchema: 'GAPS' })
  assert.deepEqual(shownLabels(viaLowerSchema), ['ID', 'ORDER_ID'])
  const schemaTables = await qualifiedCompletions('select * from GAPS.', oracle, tables, { defaultSchema: 'GAPS' })
  assert.deepEqual(shownLabels(schemaTables), ['USERS'])
})

test('alias completion works in SELECT-list positions and comma/JOIN FROM clauses', async () => {
  const tables = { USERS: ['ID'], ORDERS: ['USER_ID', 'TOTAL'], ITEMS: ['SKU'] }
  const joinDoc = 'select o. from users u join orders o on u.id = o.user_id'
  const joinColumns = await qualifiedCompletions(joinDoc, oracle, tables, {}, joinDoc.indexOf('o.') + 2)
  assert.deepEqual(shownLabels(joinColumns), ['USER_ID', 'TOTAL'])
  const commaDoc = 'select i. from users u, items i where i.'
  const commaColumns = await qualifiedCompletions(commaDoc, oracle, tables, {}, commaDoc.indexOf('i.') + 2)
  assert.deepEqual(shownLabels(commaColumns), ['SKU'])
})

test('columns outside the eager slice are loaded on demand and deduplicated per table', async () => {
  const calls: SqlTableReference[] = []
  const dialect = dialectFor(oracle)
  const source = sqlCompletionSource({
    profile: oracle, dialect, defaultSchema: 'GAPS',
    tables: { TABLE_25: [] },
    loadColumns: async (ref) => {
      calls.push(ref)
      await new Promise((resolve) => setTimeout(resolve, 0))
      return ['ID', 'NAME']
    },
  })
  const doc = 'select t. from TABLE_25 t where t.'
  const state = EditorState.create({ doc })
  const first = Promise.resolve(source(new CompletionContext(state, doc.length, true)))
  const second = Promise.resolve(source(new CompletionContext(state, doc.length, true)))
  const [left, right] = await Promise.all([first, second])
  assert.deepEqual(shownLabels(left?.options ?? []), ['ID', 'NAME'])
  assert.deepEqual(shownLabels(right?.options ?? []), ['ID', 'NAME'])
  assert.deepEqual(calls, [{ schema: 'GAPS', name: 'TABLE_25', nameQuoted: false }])
})

test('on-demand column loading failures are quiet and do not break editing', async () => {
  const result = await qualifiedCompletions('select t. from USERS t where t.', oracle, { USERS: [] }, {
    loadColumns: async () => { throw new Error('metadata unavailable') },
  })
  assert.deepEqual(result, [])
})

test('PostgreSQL, MySQL and generic JDBC fold table qualifiers by their own identifier rules', async () => {
  const postgresColumns = await qualifiedCompletions('select U. from Users U where u.', postgres, { users: ['id', 'order_id', 'MixedCase'] })
  assert.deepEqual(shownLabels(postgresColumns), ['id', 'order_id', 'MixedCase'])
  assert.equal(postgresColumns.find((item) => shownLabel(item) === 'id')?.apply, undefined)
  assert.equal(postgresColumns.find((item) => shownLabel(item) === 'MixedCase')?.apply, '"MixedCase"')

  const mysqlColumns = await qualifiedCompletions('select c. from customerorders c where C.', mysql, { CustomerOrders: ['CustomerId', 'order_id', 'bad-name'] })
  assert.deepEqual(shownLabels(mysqlColumns), ['CustomerId', 'order_id', 'bad-name'])
  assert.equal(mysqlColumns.find((item) => shownLabel(item) === 'CustomerId')?.apply, 'CustomerId')
  assert.equal(mysqlColumns.find((item) => shownLabel(item) === 'bad-name')?.apply, '`bad-name`')

  const ansiColumns = await qualifiedCompletions('select u. from users u where u.', generic, { USERS: ['ID'] })
  assert.deepEqual(shownLabels(ansiColumns), ['ID'])
  assert.equal(ansiColumns[0]?.apply, 'ID')
})

test('generic JDBC uses ANSI upper-case folding and preserves quoting inside an already-open quote', () => {
  const dialect = dialectFor(generic)
  assert.equal(identifierNeedsQuotes('USERS', generic, dialect), false)
  assert.equal(identifierNeedsQuotes('Users', generic, dialect), true)
  const tables = completions('SELECT * FROM U', generic)
  assert.equal(tables.find((item) => item.label === 'USERS')?.apply, undefined)
  const quoted = completions('SELECT * FROM "U', postgres)
  assert.ok(quoted.some((item) => item.label === '"USERS"' && item.apply === undefined))
})

test('CodeMirror completion keeps every table from a multi-thousand-table schema', () => {
  const dialect = dialectFor(mysql)
  const namespace: SQLNamespace = Object.fromEntries(
    Array.from({ length: 2_500 }, (_, index) => [`TABLE_${String(index + 1).padStart(4, '0')}`, []]),
  )
  const transformed = completionNamespace(namespace, mysql, dialect)
  const doc = 'SELECT * FROM TABLE_'
  const state = EditorState.create({ doc, extensions: [sql({ dialect, schema: transformed })] })
  const result = schemaCompletionSource({ dialect, schema: transformed })(new CompletionContext(state, doc.length, true))
  assert.ok(result !== null && !(result instanceof Promise))
  assert.equal(result.options.length, 2_500)
  assert.ok(result.options.some((item) => shownLabel(item as CompletionView) === 'TABLE_2500'))
})
