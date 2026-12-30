/** Clipboard block formats over v2's typed CellValue. SQL literals follow the product's manifest `literals`. */
import type { CellValue, ColumnMetadata, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { clipboardValue, parseJsonCell } from '@dsh-data-center/driver-sdk/cells'
import type { CopyFormat } from './context-menu.ts'
import { formatIdentifierInput, formatKnownIdentifier, type IdentifierStyle } from '../../shared/sql-identifiers.ts'

type NamedColumn = Pick<ColumnMetadata, 'name'>
export type CopyDialect = Pick<SqlAuthoringProfile, 'identifierQuote' | 'stringEscape' | 'literals'> & Partial<Pick<SqlAuthoringProfile,
  'identifierFolding' | 'identifierExtraChars' | 'identifierLeadingUnderscore' | 'keywords' | 'reservedKeywords'>>
/** Standard SQL when no connection is bound: the product-neutral baseline every manifest specialises. */
export const STANDARD_SQL_DIALECT: CopyDialect = {
  identifierQuote: '"', identifierFolding: 'upper', identifierExtraChars: '', identifierLeadingUnderscore: true, keywords: [], stringEscape: 'standard',
  literals: {
    booleanLiteral: 'keywords', bytesLiteral: { kind: 'hex-string' }, arrayLiteral: 'json-text',
    timestampLiteral: 'bare', timestamptzLiteral: 'bare', intervalLiteral: 'unit-text', jsonLiteral: 'text',
  },
}

function csvCell(text: string): string {
  return /[",\r\n]/.test(text) || text.trim() !== text ? `"${text.replaceAll('"', '""')}"` : text
}
function tsvCell(text: string): string { return text.replace(/[\t\r\n]+/g, ' ') }
function mdCell(text: string): string { return text.replaceAll('|', '\\|').replace(/\r?\n/g, '<br>') }

function jsonOf(cell: Extract<CellValue, { kind: 'json' }>): unknown {
  const parsed = parseJsonCell(cell)
  return parsed.ok ? parsed.value : cell.raw
}

export function jsonValueOf(cell: CellValue): unknown {
  switch (cell.kind) {
    case 'null': return null
    case 'bool': return cell.value
    case 'number': return cell.value
    case 'float-special': case 'int64': case 'decimal': case 'text': case 'temporal': return cell.value
    case 'bytes': return clipboardValue(cell)
    case 'json': return jsonOf(cell)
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
  // The server's JSON text is embedded verbatim: JSON.parse → JSON.stringify would round large
  // integers (and normalise the text) even though the cell is meant to be the raw server value.
  const objects = rows.map((row) => {
    const fields = columns.map((column, index) => `    ${JSON.stringify(column.name)}: ${jsonCellText(row[index] ?? { kind: 'null' })}`)
    return fields.length === 0 ? '  {}' : `  {\n${fields.join(',\n')}\n  }`
  })
  return objects.length === 0 ? '[]\n' : `[\n${objects.join(',\n')}\n]\n`
}

/** One cell as JSON text, preserving a JSON cell's raw text (arrays recurse so nested JSON stays exact). */
function jsonCellText(cell: CellValue): string {
  if (cell.kind === 'json') {
    const raw = cell.raw.trim()
    if (raw !== '') {
      try { JSON.parse(raw); return raw } catch { /* not one complete JSON value: keep it as a string */ }
    }
    return JSON.stringify(cell.raw)
  }
  if (cell.kind === 'array') return `[${cell.value.map(jsonCellText).join(',')}]`
  return JSON.stringify(jsonValueOf(cell)) ?? 'null'
}

export function toMarkdown(columns: readonly NamedColumn[], rows: readonly (readonly CellValue[])[], nullText = ''): string {
  const lines = [`| ${columns.map((column) => mdCell(column.name)).join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`]
  for (const row of rows) {
    lines.push(`| ${columns.map((_column, index) => mdCell(textOrNull(row[index] ?? { kind: 'null' }) ?? nullText)).join(' | ')} |`)
  }
  return `${lines.join('\n')}\n`
}

function quoteString(value: string, dialect: CopyDialect): string {
  const escaped = dialect.stringEscape === 'backslash' ? value.replaceAll('\\', '\\\\').replaceAll("'", "''") : value.replaceAll("'", "''")
  return `'${escaped}'`
}

/** One element of a brace-list array literal: NULL unquoted, numbers/booleans bare, text quoted only when required. */
function braceElement(item: unknown): string {
  if (item === null || item === undefined) return 'NULL'
  if (Array.isArray(item)) return `{${item.map(braceElement).join(',')}}`
  if (typeof item === 'number' || typeof item === 'boolean') return String(item)
  const text = typeof item === 'string' ? item : JSON.stringify(item)
  if (text !== '' && !/[\s,{"}\\]/.test(text) && !/^null$/i.test(text)) return text
  return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

export function sqlLiteralOf(cell: CellValue, dialect: CopyDialect = STANDARD_SQL_DIALECT): string {
  const { literals } = dialect
  const hex = (value: string): string => [...atob(value)].map((char) => char.charCodeAt(0).toString(16).padStart(2, '0')).join('')
  switch (cell.kind) {
    case 'null': return 'NULL'
    case 'number': return Number.isFinite(cell.value) ? String(cell.value) : 'NULL'
    case 'int64': case 'decimal': return cell.value
    case 'bool': {
      if (literals.booleanLiteral === 'integers') return cell.value ? '1' : '0'
      return cell.value ? 'TRUE' : 'FALSE'
    }
    case 'bytes': {
      const digits = hex(cell.base64)
      const spec = literals.bytesLiteral
      if (spec.kind === 'backslash-hex') return `'\\x${digits}'${spec.cast === undefined ? '' : `::${spec.cast}`}`
      if (spec.kind === 'function') return `${spec.name}('${digits}')`
      return `X'${digits}'`
    }
    case 'text': case 'temporal': case 'float-special': return quoteString(cell.value, dialect)
    case 'json': return quoteString(cell.raw, dialect)
    case 'array': {
      const items = cell.value.map(jsonValueOf)
      return quoteString(literals.arrayLiteral === 'brace-list' ? `{${items.map(braceElement).join(',')}}` : JSON.stringify(items), dialect)
    }
    case 'opaque': return quoteString(cell.display, dialect)
  }
}

/** One row as a multi-column INSERT; identifiers follow the connection manifest's authoring facts. */
export function toInsert(columns: readonly NamedColumn[], row: readonly CellValue[], table: string, dialect: CopyDialect = STANDARD_SQL_DIALECT): string {
  const style: IdentifierStyle = dialect
  const renderedTarget = formatIdentifierInput(table.trim(), style)
  if (renderedTarget === undefined) throw new Error('Invalid INSERT target table name.')
  const target = `INSERT INTO ${renderedTarget} (${columns.map((column) => formatKnownIdentifier(column.name, style)).join(', ')})`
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
