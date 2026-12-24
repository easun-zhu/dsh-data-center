/**
 * Format writers for export tasks. Every format is produced by one object with `head` / `row` /
 * `tail`, so the task sink streams batches into the artifact file without buffering the result.
 * CSV carries a UTF-8 BOM and CRLF line endings (what makes Excel on Windows read it as UTF-8);
 * INSERT renders values through the product dialect's own `literal`, never through a core template.
 * Markdown / HTML / XML write the same tables the old in-page exporters did, one row at a time.
 */
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { clipboardValue, parseJsonCell } from '@dsh-data-center/driver-sdk/cells'
import type { ExportTaskRequest } from '../../shared/types.ts'
import { DomainError } from '../errors.ts'

export type ExportFormat = ExportTaskRequest['format']

/**
 * The dialect facts an INSERT export needs: identifier quoting and safely rendered literals. A
 * resolver defers the choice until the first row, so a task created before its run holds a lease can
 * use the run's session-bound dialect.
 */
export interface ExportWriterDialect {
  readonly quoteIdentifier: (name: string) => string
  /** `undefined` when the value has no literal form; the INSERT writer then writes NULL and reports the column. */
  readonly literal: (cell: CellValue, column?: ColumnMetadata) => string | undefined
}

export interface ExportWriterOptions {
  /** INSERT target as typed by the user; required for `insert`. */
  readonly table?: string
  /** Rows per INSERT statement for `insert` (1–1000, default 100). */
  readonly rowsPerInsert?: number
  /** The exported statement; its first line captions the HTML table. */
  readonly statement?: string
  /** Export time for the HTML caption (tests pass a fixed clock). */
  readonly now?: Date
}

export interface ExportWriter {
  readonly format: ExportFormat
  readonly extension: string
  readonly mime: string
  head(columns: readonly ColumnMetadata[]): string
  /** Appends one row; `rowIndex` is the 0-based position in the exported stream. */
  row(row: readonly CellValue[], columns: readonly ColumnMetadata[], rowIndex: number): string
  /** Closes the file; `rowsWritten` lets INSERT finish a short final statement. */
  tail(rowsWritten: number): string
}

export const DEFAULT_ROWS_PER_INSERT = 100

export function createExportWriter(format: ExportFormat, source: ExportWriterDialect | (() => ExportWriterDialect), options: ExportWriterOptions = {}): ExportWriter {
  const d = (): ExportWriterDialect => typeof source === 'function' ? source() : source
  switch (format) {
    case 'csv':
      return {
        format, extension: 'csv', mime: 'text/csv;charset=utf-8',
        head: (columns) => `\uFEFF${columns.map((column) => csvCell(column.name)).join(',')}\r\n`,
        row: (row) => `${row.map((cell) => csvCell(clipboardValue(cell))).join(',')}\r\n`,
        tail: () => '',
      }
    case 'jsonl':
      return {
        format, extension: 'jsonl', mime: 'application/x-ndjson;charset=utf-8',
        head: () => '',
        row: (row, columns) => `${JSON.stringify(objectOf(row, columns))}\n`,
        tail: () => '',
      }
    case 'json':
      return {
        format, extension: 'json', mime: 'application/json;charset=utf-8',
        head: () => '[\n',
        // An array of objects, each pretty-printed and indented one level, like the client's JSON export.
        row: (row, columns, rowIndex) => `${rowIndex > 0 ? ',\n' : ''}${JSON.stringify(objectOf(row, columns), null, 2).split('\n').map((line) => `  ${line}`).join('\n')}`,
        tail: () => '\n]\n',
      }
    case 'markdown':
      return {
        format, extension: 'md', mime: 'text/markdown;charset=utf-8',
        head: (columns) => `| ${columns.map((column) => mdCell(column.name)).join(' | ')} |\n| ${columns.map(() => '---').join(' | ')} |\n`,
        row: (row, columns) => `| ${columns.map((_column, index) => mdCell(clipboardValue(cellAt(row, index)))).join(' | ')} |\n`,
        tail: () => '',
      }
    case 'html': {
      const caption = [statementLine(options.statement), (options.now ?? new Date()).toISOString()].filter((part) => part !== '').join(' · ')
      return {
        format, extension: 'html', mime: 'text/html;charset=utf-8',
        head: (columns) => [
          '<!DOCTYPE html>', '<html lang="en">', '<head>', '<meta charset="utf-8">', `<title>${escapeHtml('Query result')}</title>`, '<style>', ...HTML_STYLE, '</style>', '</head>', '<body>', '<table>',
          `<caption>${escapeHtml(caption)}</caption>`, '<thead>', `  <tr>${columns.map((column) => `<th scope="col">${escapeHtml(column.name)}${typeOf(column) === '' ? '' : ` <small>${escapeHtml(typeOf(column))}</small>`}</th>`).join('')}</tr>`, '</thead>', '<tbody>',
        ].join('\n') + '\n',
        row: (row, columns) => `  <tr>${columns.map((_column, index) => htmlCell(plainCell(cellAt(row, index)))).join('')}</tr>\n`,
        tail: () => '</tbody></table></body></html>\n',
      }
    }
    case 'xml':
      return {
        format, extension: 'xml', mime: 'application/xml;charset=utf-8',
        head: (columns) => [
          '<?xml version="1.0" encoding="UTF-8"?>', `<result columns="${columns.length}">`,
          ...columns.map((column) => `  <column name="${xmlAttribute(column.name)}" type="${xmlAttribute(typeOf(column))}"/>`),
        ].join('\n') + '\n',
        row: (row, columns) => `  <row>\n${columns.map((_column, index) => xmlCell(plainCell(cellAt(row, index)))).join('\n')}\n  </row>\n`,
        tail: () => '</result>\n',
      }
    case 'insert': {
      const table = options.table?.trim()
      if (table === undefined || table === '') throw new DomainError('database/bad-request', 'An INSERT export needs the target table name.')
      const targetParts = table.split('.').map((part) => part.trim())
      const rowsPerStatement = Math.max(1, Math.min(1000, Math.trunc(options.rowsPerInsert ?? DEFAULT_ROWS_PER_INSERT)))
      // The writer is created just before TaskCenter enters its guarded work block. Surface a bad target
      // on first use so it is recorded as a failed task and the task slot is released normally.
      const targetSql = (): string => {
        if (targetParts.some((part) => part === '')) throw new DomainError('database/bad-request', 'An INSERT export target table must not contain empty identifier parts.')
        return `INSERT INTO ${targetParts.map((part) => d().quoteIdentifier(part)).join('.')}`
      }
      // A value the dialect cannot render (opaque type, truncated LOB, a special float the product has
      // no literal for) is written as NULL and counted per column; the tail lists every affected column.
      const unrenderable = new Map<string, number>()
      return {
        format, extension: 'sql', mime: 'text/plain;charset=utf-8',
        head: (columns) => { targetSql(); return `-- ${rowsPerStatement} row(s) per statement\n` },
        row: (row, columns, rowIndex) => {
          const insertTarget = targetSql()
          const dialect = d()
          const inStatement = rowIndex % rowsPerStatement
          const prefix = inStatement === 0 ? `${insertTarget} (${columns.map((column) => dialect.quoteIdentifier(column.name)).join(', ')}) VALUES\n` : ',\n'
          const values = row.map((cell, index) => {
            if (cell.kind === 'null') return 'NULL'
            const rendered = dialect.literal(cell, columns[index])
            if (rendered === undefined) {
              const name = columns[index]?.name ?? `#${String(index)}`
              unrenderable.set(name, (unrenderable.get(name) ?? 0) + 1)
              return 'NULL'
            }
            return rendered
          }).join(', ')
          const suffix = inStatement === rowsPerStatement - 1 ? ';\n' : ''
          return `${prefix}(${values})${suffix}`
        },
        // The last statement may be short: close whatever the final row left open, then report the NULLs.
        tail: (rowsWritten) => {
          const close = rowsWritten % rowsPerStatement === 0 ? '' : ';\n'
          if (unrenderable.size === 0) return close
          const lines = [...unrenderable].map(([name, count]) => `-- ${name}: ${count} value(s) had no literal form and were written as NULL`)
          return `${close}${lines.join('\n')}\n`
        },
      }
    }
  }
}

function objectOf(row: readonly CellValue[], columns: readonly ColumnMetadata[]): Record<string, CellValue> {
  const object: Record<string, CellValue> = {}
  row.forEach((cell, index) => { object[columns[index]?.name ?? `column_${index + 1}`] = cell })
  return object
}

const NULL_CELL: CellValue = { kind: 'null' }
/** A short row (fewer cells than columns) reads its missing cells as NULL, like the grid does. */
function cellAt(row: readonly CellValue[], index: number): CellValue { return row[index] ?? NULL_CELL }

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

function mdCell(text: string): string { return text.replaceAll('|', '\\|').replace(/\r?\n/g, '<br>') }

const HTML_STYLE: readonly string[] = [
  ':root { color-scheme: light dark; }',
  'body { margin: 2em; font-family: system-ui, sans-serif; color: CanvasText; background: Canvas; }',
  'table { border-collapse: collapse; }',
  'caption { margin-bottom: 0.75em; color: GrayText; text-align: start; overflow-wrap: anywhere; }',
  'th, td { border: 1px solid ButtonBorder; padding: 0.25em 0.75em; text-align: start; vertical-align: top; }',
  'th { font-weight: 600; }',
  'th small { color: GrayText; font-weight: normal; margin-left: 0.5em; }',
  'td.dc-num { text-align: end; font-variant-numeric: tabular-nums; }',
  'td.dc-null { background: color-mix(in srgb, GrayText 15%, Canvas); }',
]

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

function typeOf(column: ColumnMetadata): string { return column.nativeType || column.logicalType }

function statementLine(statement: string | undefined): string {
  const first = statement?.split(/\r?\n/).find((line) => line.trim() !== '')?.trim() ?? ''
  return first.length > 120 ? `${first.slice(0, 119)}…` : first
}

/** A JSON cell as a value for JSON-family exports: parsed when the text is valid, kept as text otherwise. */
function jsonValue(cell: CellValue): unknown {
  switch (cell.kind) {
    case 'null': return null
    case 'bool': case 'number': case 'int64': case 'decimal': case 'text': case 'temporal': case 'float-special': return cell.value
    case 'json': { const parsed = parseJsonCell(cell); return parsed.ok ? parsed.value : cell.raw }
    case 'bytes': return clipboardValue(cell)
    case 'array': return cell.value.map(jsonValue)
    case 'opaque': return cell.display
  }
}

/** The cell as a plain JS value for HTML / XML: booleans and finite numbers stay typed, everything else is text. */
function plainCell(cell: CellValue): string | number | boolean | null {
  switch (cell.kind) {
    case 'null': return null
    case 'bool': return cell.value
    case 'number': return Number.isFinite(cell.value) ? cell.value : String(cell.value)
    case 'float-special': case 'int64': case 'decimal': case 'text': case 'temporal': return cell.value
    case 'bytes': return clipboardValue(cell)
    case 'json': return cell.raw
    case 'array': return JSON.stringify(cell.value.map(jsonValue))
    case 'opaque': return cell.display
  }
}

function htmlCell(value: string | number | boolean | null): string {
  if (value === null) return '<td class="dc-null" title="NULL"></td>'
  const text = escapeHtml(String(value))
  return typeof value === 'number' ? `<td class="dc-num">${text}</td>` : `<td>${text}</td>`
}

const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g
function escapeXml(text: string): string {
  return text.replace(XML_INVALID, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll('\r', '&#13;')
}
function xmlText(text: string): string { return escapeXml(text) }
function xmlAttribute(text: string): string { return escapeXml(text).replaceAll('\t', '&#9;').replaceAll('\n', '&#10;') }

function exportCellKind(value: string | number | boolean | null): 'string' | 'number' | 'boolean' | 'null' {
  if (value === null) return 'null'
  if (typeof value === 'number') return Number.isFinite(value) ? 'number' : 'string'
  return typeof value === 'boolean' ? 'boolean' : 'string'
}

function xmlCell(value: string | number | boolean | null): string {
  const kind = exportCellKind(value)
  return kind === 'null' ? '    <cell null="true"/>' : `    <cell type="${kind}">${xmlText(String(value))}</cell>`
}
