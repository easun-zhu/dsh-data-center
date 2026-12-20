/**
 * SQL generators (M4 round 4, D31): pure functions over a table description — SELECT / INSERT / UPDATE /
 * DELETE skeletons with every identifier quoted for the engine. They compose from what `describeTable`
 * reports and nothing else: no bound parameters (the manual run path has no parameter channel — a `?` sent
 * to the server is a syntax error), neutral placeholders by column type (numbers `0`, text `''`, the rest
 * `NULL`), and a `WHERE` the user completes (`WHERE 1 = 1`, or the primary key with placeholders when the
 * table has one). The product opens the text in a new SQL tab and never runs it.
 */
import type { ColumnObject, Engine, TableDescription } from './contracts.ts'
import { DomainError } from './errors.ts'
import { qualifiedTable, quoteIdentifier } from './identifiers.ts'

export type GeneratedKind = 'select' | 'insert' | 'update' | 'delete'
export const GENERATED_KINDS: readonly GeneratedKind[] = Object.freeze(['select', 'insert', 'update', 'delete'])

/** Auto-increment, identity and generated columns take no value in an INSERT or an UPDATE. */
export function isWritableColumn(column: Pick<ColumnObject, 'extra' | 'defaultValue'>): boolean {
  const extra = column.extra.toUpperCase()
  if (extra.includes('AUTO_INCREMENT') || extra.includes('GENERATED') || extra.includes('IDENTITY')) return false
  // PostgreSQL serial / identity columns: the default is a sequence; the server fills them.
  return !(column.defaultValue ?? '').trimStart().toLowerCase().startsWith('nextval(')
}

/** A neutral value for a column type: numbers `0`, text `''`, everything else `NULL`. */
export function placeholderOf(column: Pick<ColumnObject, 'type'>): string {
  const type = column.type.toLowerCase()
  if (['int', 'dec', 'num', 'real', 'float', 'double', 'money', 'serial', 'bit', 'bool'].some((hint) => type.includes(hint))) return '0'
  if (['char', 'text', 'clob', 'enum', 'set', 'json', 'uuid', 'xml', 'binary', 'blob', 'bytea'].some((hint) => type.includes(hint))) return "''"
  return 'NULL'
}

/** `db`.`table` for MySQL-style engines, `"schema"."table"` elsewhere (the catalog is the connection's database). */
export function targetOf(engine: Engine, description: Pick<TableDescription, 'database' | 'schema' | 'table'>): string {
  return qualifiedTable(engine, engine === 'mysql' ? description.database : description.schema, description.table)
}

function primaryKeysOf(description: Pick<TableDescription, 'columns'>): readonly ColumnObject[] {
  return description.columns.filter((column) => column.primaryKeyPosition !== undefined).sort((a, b) => (a.primaryKeyPosition ?? 0) - (b.primaryKeyPosition ?? 0))
}

function requireColumns(description: Pick<TableDescription, 'table' | 'columns'>): readonly ColumnObject[] {
  if (description.columns.length === 0) throw new DomainError('database/invalid-request', `Table ${description.table} has no columns to generate SQL for.`, { field: 'columns' })
  return description.columns
}

export function generateSelect(engine: Engine, description: Pick<TableDescription, 'database' | 'schema' | 'table' | 'columns'>): string {
  const columns = requireColumns(description)
  return `SELECT\n${columns.map((column) => `  ${quoteIdentifier(engine, column.name)}`).join(',\n')}\nFROM ${targetOf(engine, description)}`
}

export function generateInsert(engine: Engine, description: Pick<TableDescription, 'database' | 'schema' | 'table' | 'columns'>): string {
  const columns = requireColumns(description).filter(isWritableColumn)
  if (columns.length === 0) throw new DomainError('database/invalid-request', `Every column of ${description.table} is filled by the server; nothing to insert.`, { field: 'columns' })
  return [
    `INSERT INTO ${targetOf(engine, description)} (`,
    columns.map((column) => `  ${quoteIdentifier(engine, column.name)}`).join(',\n'),
    ')',
    'VALUES (',
    columns.map((column) => `  ${placeholderOf(column)}`).join(',\n'),
    ')',
  ].join('\n')
}

export function generateUpdate(engine: Engine, description: Pick<TableDescription, 'database' | 'schema' | 'table' | 'columns'>): string {
  const columns = requireColumns(description).filter(isWritableColumn)
  const keys = primaryKeysOf(description)
  const where = keys.length === 0
    ? 'WHERE 1 = 1'
    : `WHERE ${keys.map((column) => `${quoteIdentifier(engine, column.name)} = ${placeholderOf(column) === 'NULL' ? "''" : placeholderOf(column)}`).join(' AND ')}`
  if (columns.length === 0) return `UPDATE ${targetOf(engine, description)}\n${where}`
  return `UPDATE ${targetOf(engine, description)}\nSET\n${columns.map((column) => `  ${quoteIdentifier(engine, column.name)} = ${placeholderOf(column)}`).join(',\n')}\n${where}`
}

export function generateDelete(engine: Engine, description: Pick<TableDescription, 'database' | 'schema' | 'table' | 'columns'>): string {
  requireColumns(description)
  const keys = primaryKeysOf(description)
  const where = keys.length === 0
    ? 'WHERE 1 = 1'
    : `WHERE ${keys.map((column) => `${quoteIdentifier(engine, column.name)} = ${placeholderOf(column) === 'NULL' ? "''" : placeholderOf(column)}`).join(' AND ')}`
  return `DELETE FROM ${targetOf(engine, description)}\n${where}`
}

export function generateSql(kind: GeneratedKind, engine: Engine, description: Pick<TableDescription, 'database' | 'schema' | 'table' | 'columns'>): string {
  switch (kind) {
    case 'select': return generateSelect(engine, description)
    case 'insert': return generateInsert(engine, description)
    case 'update': return generateUpdate(engine, description)
    default: return generateDelete(engine, description)
  }
}
