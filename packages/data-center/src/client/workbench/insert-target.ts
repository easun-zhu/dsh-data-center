/**
 * Best-effort target table for "Export INSERT" and "Copy as INSERT".
 *
 * A result row has no reliable writable identity: joins, aggregates, expressions and set operations
 * can produce rows that do not map back to one table. Only a plain SELECT over one base table whose
 * result columns are the table's own column names is prefilled; everything else stays manual.
 */
import type { ColumnMetadata, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { identifierInputFromSql } from '../../shared/sql-identifiers.ts'
import { lexTokens } from './sql.ts'
import { parseProjectionHints, parseSqlTables, type ProjectionHints } from './row-comments.ts'

const SET_OPERATORS = new Set(['UNION', 'INTERSECT', 'EXCEPT', 'MINUS'])

function projectionIsPlain(columns: readonly ColumnMetadata[], hints: ProjectionHints): boolean {
  if (columns.length === 0 || hints.items.length === 0) return false
  // `SELECT *` / `SELECT alias.*` expands server-side; its result columns are the source columns.
  if (hints.items.some((item) => item.star === true)) return hints.items.length === 1
  if (hints.items.length !== columns.length) return false
  return hints.items.every((hint, index) => {
    if (hint.star === true || hint.column === undefined) return false
    // Metadata may report the folded name (ID vs id), so compare the case-insensitive identity.
    return hint.column.toLowerCase() === columns[index]!.name.toLowerCase()
  })
}

/**
 * Returns an editable qualified target (for example `gaps.t_order` or `"Mixed"."Order"`), or
 * `undefined` when the statement is not an unambiguous single-table plain projection.
 */
export function suggestInsertTable(
  sql: string | undefined,
  profile: SqlAuthoringProfile | undefined,
  columns: readonly ColumnMetadata[],
): string | undefined {
  if (sql === undefined || sql.trim() === '' || profile === undefined) return undefined
  const tokens = lexTokens(sql, profile).filter((token) => token.kind !== 'ws' && token.kind !== 'comment')
  if (tokens[0]?.kind !== 'word' || tokens[0].upper !== 'SELECT') return undefined
  // CTEs/subqueries and set operations do not map a result row to one writable table.
  if (tokens.some((token) => token.kind === 'word' && token.upper === 'SELECT' && token !== tokens[0])) return undefined
  if (tokens.some((token) => token.kind === 'word' && SET_OPERATORS.has(token.upper))) return undefined
  const tables = parseSqlTables(sql, profile)
  if (tables.length !== 1) return undefined
  const table = tables[0]!
  if (table.call === true) return undefined
  if (!projectionIsPlain(columns, parseProjectionHints(sql, profile))) return undefined
  return identifierInputFromSql([
    ...(table.schema === undefined ? [] : [{ value: table.schema, quoted: table.schemaQuoted === true }]),
    { value: table.name, quoted: table.nameQuoted === true },
  ], profile.identifierQuote)
}
