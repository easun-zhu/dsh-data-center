/** Clipboard block formats restored from the old grid menus, over v2's typed CellValue. */
import type { CellValue, ColumnMetadata, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { clipboardValue } from '@dsh-data-center/driver-sdk/cells'
import type { CopyFormat } from './context-menu.ts'

type NamedColumn = Pick<ColumnMetadata, 'name'>
type CopyDialect = Pick<SqlAuthoringProfile, 'identifierQuote' | 'stringEscape'> & { readonly driverId?: string }
const DEFAULT_DIALECT: CopyDialect = { identifierQuote: '"', stringEscape: 'standard' }

function csvCell(text: string): string {
  return /[",\r\n]/.test(text) || text.trim() !== text ? `"${text.replaceAll('"', '""')}"` : text
}
function tsvCell(text: string): string { return text.replace(/[\t\r\n]+/g, ' ') }
function mdCell(text: string): string { return text.replaceAll('|', '\\|').replace(/\r?\n/g, '<br>') }

export function jsonValueOf(cell: CellValue): unknown {
  switch (cell.kind) {
    case 'null': return null
    case 'bool': return cell.value
    case 'number': return cell.value
    case 'int64': case 'decimal': case 'text': case 'temporal': return cell.value
    case 'bytes': return clipboardValue(cell)
    case 'json': return cell.value
    case 'array': return cell.value.map(jsonValueOf)
    case 'opaque': return cell.display
  }
}

function textOrNull(cell: CellValue): string | undefined { return cell.kind === 'null' ? undefined : clipboardValue(cell) }

export function toTsv(columns: readonly NamedColumn[], rows: readonly (readonly CellValue[])[], nullText = ''): string {
  const lines = [columns.map((column) => tsvCell(column.name)).join('\t')]
  for (const row of rows) lines.push(columns.map((_column, index) => tsvCell(textOrNull(row[index] ?? { kind: 'null' }) ?? nullText)).join('\t'))
  return `${lines.join('\n')}\n`
}

export function toCsv(columns: readonly NamedColumn[], rows: readonly (readonly CellValue[])[], nullText = ''): string {
  const lines = [columns.map((column) => csvCell(column.name)).join(',')]
  for (const row of rows) lines.push(columns.map((_column, index) => csvCell(textOrNull(row[index] ?? { kind: 'null' }) ?? nullText)).join(','))
  return `\uFEFF${lines.join('\r\n')}\r\n`
}

export function toJson(columns: readonly NamedColumn[], rows: readonly (readonly CellValue[])[]): string {
  const objects = rows.map((row) => Object.fromEntries(columns.map((column, index) => [column.name, jsonValueOf(row[index] ?? { kind: 'null' })])))
  return `${JSON.stringify(objects, null, 2)}\n`
}

export function toMarkdown(columns: readonly NamedColumn[], rows: readonly (readonly CellValue[])[], nullText = ''): string {
  const lines = [`| ${columns.map((column) => mdCell(column.name)).join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`]
  for (const row of rows) {
    lines.push(`| ${columns.map((_column, index) => mdCell(textOrNull(row[index] ?? { kind: 'null' }) ?? nullText)).join(' | ')} |`)
  }
  return `${lines.join('\n')}\n`
}

function quoteIdentifier(identifier: string, dialect: CopyDialect): string {
  const quote = dialect.identifierQuote
  return identifier.split('.').map((part) => `${quote}${part.replaceAll(quote, quote + quote)}${quote}`).join('.')
}
function quoteString(value: string, dialect: CopyDialect): string {
  const escaped = dialect.stringEscape === 'backslash' ? value.replaceAll('\\', '\\\\').replaceAll("'", "''") : value.replaceAll("'", "''")
  return `'${escaped}'`
}
export function sqlLiteralOf(cell: CellValue, dialect: CopyDialect = DEFAULT_DIALECT): string {
  const mysql = dialect.driverId === 'mysql' || dialect.identifierQuote === '`'
  const hex = cell.kind === 'bytes' ? [...atob(cell.base64)].map((char) => char.charCodeAt(0).toString(16).padStart(2, '0')).join('') : ''
  switch (cell.kind) {
    case 'null': return 'NULL'
    case 'number': return Number.isFinite(cell.value) ? String(cell.value) : 'NULL'
    case 'int64': case 'decimal': return cell.value
    case 'bool': return mysql ? (cell.value ? '1' : '0') : (cell.value ? 'TRUE' : 'FALSE')
    case 'bytes': return dialect.driverId === 'postgres' ? `'\\x${hex}'::bytea` : dialect.driverId === 'oracle' ? `HEXTORAW('${hex}')` : `X'${hex}'`
    case 'text': case 'temporal': return quoteString(cell.value, dialect)
    case 'json': return quoteString(JSON.stringify(cell.value), dialect)
    case 'array': return quoteString(JSON.stringify(cell.value.map(jsonValueOf)), dialect)
    case 'opaque': return quoteString(cell.display, dialect)
  }
}

/** One row as a multi-column INSERT; identifiers follow the connection manifest's authoring facts. */
export function toInsert(columns: readonly NamedColumn[], row: readonly CellValue[], table: string, dialect: CopyDialect = DEFAULT_DIALECT): string {
  const target = `INSERT INTO ${quoteIdentifier(table.trim(), dialect)} (${columns.map((column) => quoteIdentifier(column.name, dialect)).join(', ')})`
  return `${target} VALUES\n  (${columns.map((_column, index) => sqlLiteralOf(row[index] ?? { kind: 'null' }, dialect)).join(', ')});\n`
}

export function copyTextOf(format: Exclude<CopyFormat, 'insert'>, columns: readonly NamedColumn[], rows: readonly (readonly CellValue[])[]): string {
  switch (format) {
    case 'tsv': return toTsv(columns, rows)
    case 'csv': return toCsv(columns, rows)
    case 'json': return toJson(columns, rows)
    case 'markdown': return toMarkdown(columns, rows)
  }
}
