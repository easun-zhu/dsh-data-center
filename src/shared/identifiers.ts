import { DomainError } from './errors.ts'
import type { Engine, TableRef } from './contracts.ts'

/**
 * Quotes one identifier for a statement the plugin itself composes (table preview, M3 edits). This is
 * not a sanitiser: names come from the server's own metadata, and quoting only keeps odd characters
 * (spaces, reserved words, dots) intact. Engines differ in the quote character and in how the quote
 * character is escaped inside the name.
 */
export function quoteIdentifier(engine: Engine, identifier: string): string {
  if (identifier === '') throw new DomainError('database/invalid-request', 'Identifier must not be empty.', { field: 'identifier' })
  if (engine === 'mysql') return `\`${identifier.replaceAll('`', '``')}\``
  return `"${identifier.replaceAll('"', '""')}"`
}

/** `db`.`table` for MySQL, `"db"."table"` elsewhere. */
export function qualifiedTable(engine: Engine, database: string | undefined, table: string): string {
  const name = quoteIdentifier(engine, table)
  return database === undefined || database === '' ? name : `${quoteIdentifier(engine, database)}.${name}`
}

/**
 * `SELECT * FROM … LIMIT n` for one table, composed from server metadata only (table preview, the M3
 * editing grid). MySQL-style engines qualify by database; the others have per-database catalogs, so
 * the run's connection is opened in that database and the name carries at most a schema.
 */
export function tableRowsSql(engine: Engine, ref: TableRef, limit: number): string {
  if (!Number.isInteger(limit) || limit < 1) throw new DomainError('database/invalid-request', 'limit must be a positive integer.', { field: 'limit' })
  const name = ref.schema === undefined ? quoteIdentifier(engine, ref.table) : `${quoteIdentifier(engine, ref.schema)}.${quoteIdentifier(engine, ref.table)}`
  const target = engine === 'mysql' ? `${quoteIdentifier(engine, ref.database)}.${name}` : name
  return `SELECT * FROM ${target} LIMIT ${limit}`
}
