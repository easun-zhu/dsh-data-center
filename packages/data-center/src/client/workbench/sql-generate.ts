/**
 * SQL skeleton generators (restored from the M4 workbench): SELECT / INSERT / UPDATE / DELETE built
 * from what the v2 catalog already reports — the authoring profile (quote character) and the object
 * description (columns, identity, row key). No bound parameters: placeholders are literal neutral
 * values (`0`, `''`, `NULL`); the user edits and runs the text like any other SQL tab content.
 */
import type { ColumnMetadata, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'

export type GeneratedKind = 'select' | 'insert' | 'update' | 'delete'
export const GENERATED_KINDS: readonly GeneratedKind[] = ['select', 'insert', 'update', 'delete']

export interface SqlTableShape {
  readonly ref: { readonly namespace: readonly string[]; readonly name: string }
  readonly columns: readonly ColumnMetadata[]
  readonly rowIdentity: { readonly columns: readonly string[]; readonly kind: string }
}

function quote(profile: SqlAuthoringProfile, identifier: string): string {
  const q = profile.identifierQuote
  return `${q}${identifier.split(q).join(q + q)}${q}`
}

function targetOf(profile: SqlAuthoringProfile, table: SqlTableShape): string {
  return [...table.ref.namespace, table.ref.name].map((identifier) => quote(profile, identifier)).join('.')
}

/** Generated, identity and non-editable (unknown-type/hidden) columns take no placeholder in INSERT/UPDATE. */
export function isWritableColumn(column: Pick<ColumnMetadata, 'generated' | 'identity' | 'editable'>): boolean {
  return column.editable && !column.generated && !column.identity
}

/** A neutral literal for a column type: numbers `0`, text-like `''`, everything else `NULL`. */
export function placeholderOf(column: Pick<ColumnMetadata, 'logicalType' | 'nativeType'>): string {
  const native = column.nativeType.toLowerCase()
  switch (column.logicalType) {
    case 'bool': return 'false'
    case 'integer': case 'number': case 'decimal': return '0'
    case 'text': case 'json': return "''"
    default: break
  }
  if (['char', 'text', 'clob', 'enum', 'set', 'json', 'uuid', 'xml', 'binary', 'blob', 'bytea', 'varbinary', 'image', 'ntext', 'nchar', 'nvarchar'].some((hint) => native.includes(hint))) return "''"
  if (['int', 'dec', 'num', 'real', 'float', 'double', 'money', 'serial', 'bit', 'bool'].some((hint) => native.includes(hint))) return '0'
  return 'NULL'
}

function requireColumns(table: SqlTableShape): readonly ColumnMetadata[] {
  if (table.columns.length === 0) throw new Error(`Table ${table.ref.name} has no columns to generate SQL for.`)
  return table.columns
}

function keyColumns(table: SqlTableShape): readonly string[] {
  if (table.rowIdentity.kind === 'none') return []
  return table.columns.filter((column) => table.rowIdentity.columns.includes(column.name)).map((column) => column.name)
}

function whereOf(profile: SqlAuthoringProfile, table: SqlTableShape): string {
  const keys = keyColumns(table)
  if (keys.length === 0) return 'WHERE 1 = 1'
  return `WHERE ${keys.map((name) => {
    const column = table.columns.find((candidate) => candidate.name === name)
    const placeholder = column === undefined ? 'NULL' : placeholderOf(column)
    return `${quote(profile, name)} = ${placeholder === 'NULL' ? "''" : placeholder}`
  }).join(' AND ')}`
}

export function generateSelect(profile: SqlAuthoringProfile, table: SqlTableShape): string {
  const columns = requireColumns(table)
  return `SELECT\n${columns.map((column) => `  ${quote(profile, column.name)}`).join(',\n')}\nFROM ${targetOf(profile, table)}`
}

export function generateInsert(profile: SqlAuthoringProfile, table: SqlTableShape): string {
  const columns = requireColumns(table).filter(isWritableColumn)
  if (columns.length === 0) throw new Error(`Every column of ${table.ref.name} is filled by the server; nothing to insert.`)
  return [
    `INSERT INTO ${targetOf(profile, table)} (`,
    columns.map((column) => `  ${quote(profile, column.name)}`).join(',\n'),
    ')',
    'VALUES (',
    columns.map((column) => `  ${placeholderOf(column)}`).join(',\n'),
    ')',
  ].join('\n')
}

export function generateUpdate(profile: SqlAuthoringProfile, table: SqlTableShape): string {
  requireColumns(table)
  const columns = table.columns.filter(isWritableColumn)
  const where = whereOf(profile, table)
  if (columns.length === 0) throw new Error(`Every column of ${table.ref.name} is filled by the server; nothing to update.`)
  return `UPDATE ${targetOf(profile, table)}\nSET\n${columns.map((column) => `  ${quote(profile, column.name)} = ${placeholderOf(column)}`).join(',\n')}\n${where}`
}

export function generateDelete(profile: SqlAuthoringProfile, table: SqlTableShape): string {
  requireColumns(table)
  return `DELETE FROM ${targetOf(profile, table)}\n${whereOf(profile, table)}`
}

export function generateSql(kind: GeneratedKind, profile: SqlAuthoringProfile, table: SqlTableShape): string {
  switch (kind) {
    case 'select': return generateSelect(profile, table)
    case 'insert': return generateInsert(profile, table)
    case 'update': return generateUpdate(profile, table)
    default: return generateDelete(profile, table)
  }
}
