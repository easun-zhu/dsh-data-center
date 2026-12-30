/**
 * Format writers for export tasks. Every format is produced by one object with `head` / `row` /
 * `tail`, so the task sink streams batches into the artifact file without buffering the result.
 * CSV carries a UTF-8 BOM and CRLF line endings (what makes Excel on Windows read it as UTF-8);
 * INSERT renders values through the product dialect's own `literal`, never through a core template.
 * Markdown / HTML / XML write the same tables the old in-page exporters did, one row at a time.
 *
 * Column names that repeat (`SELECT a.id, b.id`) are made unique per file (`id`, `id_2`, …) so
 * headers and JSON keys never collapse. JSON cells are embedded as the server's own text — never
 * parsed and re-serialized, so a big integer stays exact. CSV guards column names, data and the
 * configured NULL marker against spreadsheet formulas. A non-empty NULL marker is kept distinct
 * from literal text with a reversible backslash escape: a literal that would otherwise render as
 * the marker (or already begins with a backslash) gets one leading backslash. The empty marker is
 * the documented unmarked mode, where NULL and empty text share the empty field.
 */
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { clipboardValue, parseJsonCell } from '@dsh-data-center/driver-sdk/cells'
import type { ExportTaskRequest } from '../../shared/types.ts'
import {
  formatKnownIdentifier, formatTypedIdentifier, parseQualifiedIdentifier, type IdentifierStyle,
} from '../../shared/sql-identifiers.ts'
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
  /**
   * Authoring facts for minimal identifier quoting. Test doubles and legacy adapters that omit it
   * keep the conservative all-quoted rendering.
   */
  readonly identifierStyle?: IdentifierStyle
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
  /**
   * Prefix text a spreadsheet would evaluate as a formula (`=`, `+`, `-`, `@`, leading whitespace,
   * tab/CR/LF and full-width heads) with `'`. Defaults to the deployment default (on); numeric
   * cells are never touched.
   */
  readonly csvFormulaGuard?: boolean
  /** Text written for a NULL cell in CSV / Markdown; empty (the default) keeps an empty cell. */
  readonly csvNullText?: string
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
  /**
   * One line per column whose values the format could not render faithfully (so far only INSERT,
   * which writes NULL for a value without a literal form). Read after `tail`; absent when the
   * format never substitutes values.
   */
  readonly notes?: () => readonly string[]
}

export const DEFAULT_ROWS_PER_INSERT = 100
export const DEFAULT_CSV_FORMULA_GUARD = true
export const DEFAULT_CSV_NULL_TEXT = ''

export function createExportWriter(format: ExportFormat, source: ExportWriterDialect | (() => ExportWriterDialect), options: ExportWriterOptions = {}): ExportWriter {
  const d = (): ExportWriterDialect => typeof source === 'function' ? source() : source
  const names = namer()
  const nullText = options.csvNullText ?? DEFAULT_CSV_NULL_TEXT
  const formulaGuard = options.csvFormulaGuard ?? DEFAULT_CSV_FORMULA_GUARD
  switch (format) {
    case 'csv':
      return {
        format, extension: 'csv', mime: 'text/csv;charset=utf-8',
        head: (columns) => `\uFEFF${names(columns).map((name) => csvCell(guardFormula(name, formulaGuard))).join(',')}\r\n`,
        row: (row, columns) => `${names(columns).map((_name, index) => csvCell(csvText(cellAt(row, index), nullText, formulaGuard))).join(',')}\r\n`,
        tail: () => '',
      }
    case 'jsonl':
      return {
        format, extension: 'jsonl', mime: 'application/x-ndjson;charset=utf-8',
        head: () => '',
        row: (row, columns) => `{${jsonEntries(row, columns, names(columns)).join(',')}}\n`,
        tail: () => '',
      }
    case 'json':
      return {
        format, extension: 'json', mime: 'application/json;charset=utf-8',
        head: () => '[\n',
        // An array of plain objects, one entry per line and indented one level, like the client's JSON export.
        row: (row, columns, rowIndex) => `${rowIndex > 0 ? ',\n' : ''}  {\n${jsonEntries(row, columns, names(columns), ': ').map((entry) => `    ${entry}`).join(',\n')}\n  }`,
        tail: () => '\n]\n',
      }
    case 'markdown':
      return {
        format, extension: 'md', mime: 'text/markdown;charset=utf-8',
        head: (columns) => `| ${names(columns).map(mdCell).join(' | ')} |\n| ${columns.map(() => '---').join(' | ')} |\n`,
        row: (row, columns) => `| ${columns.map((_column, index) => mdCell(csvText(cellAt(row, index), nullText, false))).join(' | ')} |\n`,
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
      const rowsPerStatement = Math.max(1, Math.min(1000, Math.trunc(options.rowsPerInsert ?? DEFAULT_ROWS_PER_INSERT)))
      // The writer is created just before TaskCenter enters its guarded work block. Surface a bad target
      // on first use so it is recorded as a failed task and the task slot is released normally.
      const targetSql = (): string => {
        const dialect = d()
        if (dialect.identifierStyle === undefined) {
          const targetParts = table.split('.').map((part) => part.trim())
          if (targetParts.some((part) => part === '')) throw new DomainError('database/bad-request', 'An INSERT export target table must not contain empty identifier parts.')
          return `INSERT INTO ${targetParts.map((part) => dialect.quoteIdentifier(part)).join('.')}`
        }
        const parsed = parseQualifiedIdentifier(table, dialect.identifierStyle.identifierQuote)
        if (!parsed.ok) {
          throw new DomainError('database/bad-request', parsed.reason === 'empty'
            ? 'An INSERT export needs the target table name.'
            : parsed.reason === 'empty-part'
              ? 'An INSERT export target table must not contain empty identifier parts.'
              : 'An INSERT export target table must be a valid qualified identifier.')
        }
        return `INSERT INTO ${formatTypedIdentifier(parsed.parts, dialect.identifierStyle)}`
      }
      // A value the dialect cannot render (opaque type, truncated LOB, a special float the product has
      // no literal for) is written as NULL and counted per column; the tail lists every affected column.
      const unrenderable = new Map<string, number>()
      const noteLines = (): string[] => [...unrenderable].map(([name, count]) => `column "${name}": ${count} value(s) had no literal form and were written as NULL`)
      return {
        format, extension: 'sql', mime: 'text/plain;charset=utf-8',
        head: (columns) => { targetSql(); return `-- ${rowsPerStatement} row(s) per statement\n` },
        row: (row, columns, rowIndex) => {
          const insertTarget = targetSql()
          const dialect = d()
          const inStatement = rowIndex % rowsPerStatement
          const prefix = inStatement === 0
            ? `${insertTarget} (${names(columns).map((name) => dialect.identifierStyle === undefined ? dialect.quoteIdentifier(name) : formatKnownIdentifier(name, dialect.identifierStyle)).join(', ')}) VALUES\n`
            : ',\n'
          const values = columns.map((column, index) => {
            const cell = cellAt(row, index)
            if (cell.kind === 'null') return 'NULL'
            let rendered: string | undefined
            try { rendered = dialect.literal(cell, column) } catch { rendered = undefined }
            if (typeof rendered !== 'string') {
              const name = names(columns)[index] ?? `#${String(index)}`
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
        // The same facts the tail comments carry, as task log lines (the task message counts them).
        notes: noteLines,
      }
    }
  }
}

const NULL_CELL: CellValue = { kind: 'null' }
/** A short row (fewer cells than columns) reads its missing cells as NULL, like the grid does. */
function cellAt(row: readonly CellValue[], index: number): CellValue { return row[index] ?? NULL_CELL }

/**
 * Export column names: every original name is reserved before suffixes are allocated, so a repeated
 * name gets the smallest free `_2`, `_3`, … without renaming a later column that was already unique.
 */
export function exportColumnNames(columns: readonly ColumnMetadata[]): string[] {
  const reserved = new Set(columns.map((column) => column.name))
  const used = new Set<string>()
  return columns.map((column) => {
    if (!used.has(column.name)) { used.add(column.name); return column.name }
    let suffix = 2
    while (reserved.has(`${column.name}_${suffix}`) || used.has(`${column.name}_${suffix}`)) suffix += 1
    const name = `${column.name}_${suffix}`
    used.add(name)
    return name
  })
}

/** The names of one columns array, computed once per stream (the sink hands over the same array for every batch). */
function namer(): (columns: readonly ColumnMetadata[]) => string[] {
  let cached: { readonly columns: readonly ColumnMetadata[]; readonly names: string[] } | undefined
  return (columns) => {
    if (cached?.columns !== columns) cached = { columns, names: exportColumnNames(columns) }
    return cached.names
  }
}

/** The server's JSON text when it is a complete JSON value (embedded verbatim, never re-serialized); the text itself otherwise. */
function jsonFragment(raw: string): string {
  if (raw.trim() !== '') {
    try { JSON.parse(raw); return raw } catch { /* not JSON: keep it as a string */ }
  }
  return JSON.stringify(raw)
}

/** One cell as JSON text: plain values (SDK `cellToPlainJson` semantics: int64 / decimal stay strings, bytes are base64, specials are their names). */
function jsonText(cell: CellValue): string {
  switch (cell.kind) {
    case 'null': return 'null'
    case 'bool': return cell.value ? 'true' : 'false'
    case 'float-special': case 'int64': case 'decimal': case 'text': case 'temporal': return JSON.stringify(cell.value)
    case 'number': return JSON.stringify(cell.value)
    case 'bytes': return JSON.stringify(clipboardValue(cell))
    case 'json': return jsonFragment(cell.raw)
    case 'array': return `[${cell.value.map(jsonText).join(',')}]`
    case 'opaque': return JSON.stringify(cell.display)
  }
}

function jsonEntries(row: readonly CellValue[], columns: readonly ColumnMetadata[], names: readonly string[], separator = ':'): string[] {
  return columns.map((_column, index) => `${JSON.stringify(names[index] ?? `column_${String(index + 1)}`)}${separator}${jsonText(cellAt(row, index))}`)
}

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

const NUMERIC_CELL_KINDS: ReadonlySet<string> = new Set(['number', 'int64', 'decimal', 'float-special'])
const PLAIN_NUMBER = /^[+-](?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/
const FORMULA_HEADS: ReadonlySet<string> = new Set(['=', '@', '+', '-', '＝', '＠', '＋', '－'])

/**
 * True when a spreadsheet would evaluate `text` as a formula. Leading whitespace is ignored by
 * spreadsheets, so the decision is made after trimming it; a leading tab/CR/LF is always guarded.
 * `+` / `-` are left alone only when the complete value is a plain number (`-1.5`, `+2e3`).
 */
function formulaLike(text: string): boolean {
  const first = text.charAt(0)
  if (first === '\t' || first === '\r' || first === '\n') return true
  const trimmed = text.trimStart()
  const head = trimmed.charAt(0)
  if (!FORMULA_HEADS.has(head)) return false
  if (head !== '+' && head !== '-') return true
  return !PLAIN_NUMBER.test(trimmed)
}

function guardFormula(text: string, guard: boolean): string {
  return guard && formulaLike(text) ? `'${text}` : text
}

/**
 * The text of one CSV / Markdown cell. A non-empty NULL marker is distinct from literal text:
 * literals equal to the rendered marker, or beginning with the escape character, receive one
 * leading backslash (and remain reversible by stripping one leading backslash before unguarding).
 */
function csvText(cell: CellValue, nullText: string, guard: boolean): string {
  const marker = guardFormula(nullText, guard)
  if (cell.kind === 'null') return marker
  const text = clipboardValue(cell)
  const cellGuard = guard && !NUMERIC_CELL_KINDS.has(cell.kind)
  const rendered = guardFormula(text, cellGuard)
  if (nullText !== '' && (text.startsWith('\\') || rendered === marker)) return guardFormula(`\\${text}`, cellGuard)
  return rendered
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

/** A JSON cell as a value for HTML / XML table cells: parsed when the text is valid, kept as text otherwise. */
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
