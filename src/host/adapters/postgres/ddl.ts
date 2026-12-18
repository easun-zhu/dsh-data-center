/**
 * PostgreSQL has no SHOW CREATE TABLE (design 问题分析 B1: "无原生命令，需自行拼"), so the DDL text is
 * assembled from the same facts describeTable reads. Pure: nothing here talks to a server. Identifiers
 * are always double-quoted; index key parts arrive as valid SQL fragments from `pg_get_indexdef`.
 */
import { quoteIdentifier, type TableFacts } from '../../../shared/index.ts'

const q = (identifier: string): string => quoteIdentifier('postgres', identifier)

/** `'O''Brien'` — a SQL string literal; the text goes back to the server only if the user runs it. */
function literal(text: string): string {
  return `'${text.replaceAll("'", "''")}'`
}

function qualified(facts: Pick<TableFacts, 'database' | 'schema' | 'table'>): string {
  return `${q(facts.database)}.${facts.schema === undefined ? '' : `${q(facts.schema)}.`}${q(facts.table)}`
}

export function buildTableDdl(facts: TableFacts): string {
  const table = qualified(facts)
  const lines = facts.columns.map((column) => {
    let line = `  ${q(column.name)} ${column.type}`
    if (/identity/i.test(column.extra)) {
      line += ` GENERATED ${/always/i.test(column.extra) ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY`
    } else if (/STORED GENERATED/i.test(column.extra)) {
      line += ` GENERATED ALWAYS AS (${column.defaultValue ?? ''}) STORED`
    } else if (column.defaultValue !== null) {
      line += ` DEFAULT ${column.defaultValue}`
    }
    if (!column.nullable) line += ' NOT NULL'
    return `${line},`
  })
  const primary = facts.indexes.find((index) => index.kind === 'primary')
  if (primary !== undefined) lines.push(`  CONSTRAINT ${q(primary.name)} PRIMARY KEY (${primary.columns.map(q).join(', ')}),`)
  for (const key of facts.foreignKeys) {
    lines.push(`  CONSTRAINT ${q(key.name)} FOREIGN KEY (${key.columns.map(q).join(', ')}) `
      + `REFERENCES ${q(key.referencesDatabase)}.${q(key.referencesTable)} (${key.referencedColumns.map(q).join(', ')}),`)
  }
  const body = lines.map((line, index) => (index === lines.length - 1 ? line.replace(/,$/, '') : line))
  const out = [`CREATE TABLE ${table} (`, ...body, ');', '']
  const indexes = facts.indexes.filter((index) => index.kind !== 'primary')
  for (const index of indexes) {
    out.push(`CREATE ${index.kind === 'unique' ? 'UNIQUE ' : ''}INDEX ${q(index.name)} ON ${table} USING ${index.method.toLowerCase()} (${index.columns.join(', ')});`)
  }
  if (indexes.length > 0) out.push('')
  if (facts.comment !== '') out.push(`COMMENT ON TABLE ${table} IS ${literal(facts.comment)};`)
  for (const column of facts.columns) {
    if (column.comment !== '') out.push(`COMMENT ON COLUMN ${table}.${q(column.name)} IS ${literal(column.comment)};`)
  }
  return out.join('\n')
}

/** Views: the server's own definition (`pg_get_viewdef`), wrapped in the statement that recreates it. */
export function buildViewDdl(facts: TableFacts, definition: string, materialized = false): string {
  const body = definition.trim()
  return `CREATE ${materialized ? 'MATERIALIZED ' : ''}VIEW ${qualified(facts)} AS\n${body.endsWith(';') ? body : `${body};`}`
}
