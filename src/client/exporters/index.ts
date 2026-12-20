/**
 * Result exporters (design §2 `exporters/`, M3 round 5; HTML / XML / XLSX in M4 round 8, §3.10 D30): CSV /
 * JSON / Markdown / INSERT statements / HTML / XML / XLSX from a result tab's columns and rows. Pure
 * functions over shared types — no store, no DOM; the download is the page's job. Values are the cells
 * exactly as the grid shows them: numbers and booleans typed, binary as a tagged `hex:` string, everything
 * else text, NULL as null.
 */
import type { Engine, ResultCell, ResultColumn, ResultRow } from '../../shared/index.ts'
import { toHtml } from './html.ts'
import { toXml } from './xml.ts'
import { toXlsx } from './xlsx.ts'

export { toHtml, type HtmlMeta } from './html.ts'
export { toXml } from './xml.ts'
export { toXlsx } from './xlsx.ts'

export type ExportFormat = 'csv' | 'json' | 'markdown' | 'insert' | 'html' | 'xml' | 'xlsx'
/** Menu order of the export `<select>`; the M4 formats follow the M3 four. */
export const EXPORT_FORMATS: readonly ExportFormat[] = Object.freeze(['csv', 'json', 'markdown', 'insert', 'html', 'xml', 'xlsx'])

export interface ExportOptions {
  /** Quoting and literals of `insert` follow the engine. */
  readonly engine: Engine
  /** The INSERT target as typed (`table`, `db.table`, `schema.table`); required for `insert`. */
  readonly table?: string
  /** Rows per INSERT statement (multi-row VALUES); DBeaver's default is one statement per row, 100 keeps files readable. */
  readonly rowsPerStatement?: number
  /** What CSV and Markdown print for NULL; a spreadsheet shows nothing. */
  readonly nullText?: string
  /** HTML's caption names the connection and the statement; the other formats do not use them. */
  readonly connection?: string
  readonly statement?: string
  /** File-name timestamp and the HTML caption's time; injectable for tests. */
  readonly now?: Date
}

/** A text format's file (CSV, JSON, Markdown, INSERT, HTML, XML). */
export interface TextExportFile {
  readonly text: string
  readonly filename: string
  readonly mime: string
}

/** XLSX: the zipped workbook as bytes; the page wraps them in a Blob. */
export interface BinaryExportFile {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly filename: string
  readonly mime: string
}

/** Narrow on `text` (or let `exportFilePart` do it): the compiler then keeps a bytes-less read impossible. */
export type ExportFile = TextExportFile | BinaryExportFile

/** The one Blob part of a file — its text, or XLSX's bytes: `new Blob([exportFilePart(file)], { type: file.mime })`. */
export function exportFilePart(file: ExportFile): string | Uint8Array<ArrayBuffer> {
  return 'text' in file ? file.text : file.bytes
}

/**
 * The overloads keep `exportRows('insert', …).text` typed as a string for a literal text format (the grid
 * copies a row as INSERT through here); a format chosen at runtime resolves to the union.
 */
export function exportRows(format: Exclude<ExportFormat, 'xlsx'>, columns: readonly ResultColumn[], rows: readonly ResultRow[], options: ExportOptions): TextExportFile
export function exportRows(format: 'xlsx', columns: readonly ResultColumn[], rows: readonly ResultRow[], options: ExportOptions): BinaryExportFile
export function exportRows(format: ExportFormat, columns: readonly ResultColumn[], rows: readonly ResultRow[], options: ExportOptions): ExportFile
export function exportRows(format: ExportFormat, columns: readonly ResultColumn[], rows: readonly ResultRow[], options: ExportOptions): ExportFile {
  const stamp = (options.now ?? new Date()).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  switch (format) {
    case 'csv':
      return { text: toCsv(columns, rows, options.nullText ?? ''), filename: `export-${stamp}.csv`, mime: 'text/csv;charset=utf-8' }
    case 'json':
      return { text: toJson(columns, rows), filename: `export-${stamp}.json`, mime: 'application/json' }
    case 'markdown':
      return { text: toMarkdown(columns, rows, options.nullText ?? ''), filename: `export-${stamp}.md`, mime: 'text/markdown' }
    case 'insert': {
      if (options.table === undefined || options.table.trim() === '') {
        throw new Error('INSERT export needs a table name.')
      }
      return { text: toInserts(columns, rows, options.engine, options.table.trim(), options.rowsPerStatement ?? 100), filename: `export-${stamp}.sql`, mime: 'text/plain;charset=utf-8' }
    }
    case 'html':
      return {
        text: toHtml(columns, rows, { connection: options.connection, statement: options.statement, exportedAt: options.now }),
        filename: `export-${stamp}.html`,
        mime: 'text/html;charset=utf-8',
      }
    case 'xml':
      return { text: toXml(columns, rows), filename: `export-${stamp}.xml`, mime: 'application/xml;charset=utf-8' }
    case 'xlsx':
      return { bytes: toXlsx(columns, rows), filename: `export-${stamp}.xlsx`, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
  }
}

/* ---------- CSV (RFC 4180: CRLF, quotes doubled; a UTF-8 BOM so Excel reads the Chinese) ---------- */

function csvCell(cell: ResultCell, nullText: string): string {
  if (cell === null) return nullText
  const text = String(cell)
  return /[",\r\n]/.test(text) || text.trim() !== text ? `"${text.replaceAll('"', '""')}"` : text
}

export function toCsv(columns: readonly ResultColumn[], rows: readonly ResultRow[], nullText = ''): string {
  const lines = [columns.map((column) => csvCell(column.name, '')).join(',')]
  for (const row of rows) lines.push(columns.map((_column, index) => csvCell(row[index] ?? null, nullText)).join(','))
  // The BOM is what makes Excel on Windows open a UTF-8 file as UTF-8; other tools ignore it.
  return `\uFEFF${lines.join('\r\n')}\r\n`
}

/* ---------- TSV: what the clipboard wants (Excel / Numbers paste a tab-separated block into cells) ---------- */

function tsvCell(cell: ResultCell, nullText: string): string {
  // Tabs and line breaks inside a cell would split it in the paste target; spaces keep the block rectangular.
  return cell === null ? nullText : String(cell).replace(/[\t\r\n]+/g, ' ')
}

/** Tab-separated, no quoting, NULL as the given text (empty by default, so a paste shows a blank cell). */
export function toTsv(columns: readonly ResultColumn[], rows: readonly ResultRow[], nullText = ''): string {
  const lines = [columns.map((column) => tsvCell(column.name, '')).join('\t')]
  for (const row of rows) lines.push(columns.map((_column, index) => tsvCell(row[index] ?? null, nullText)).join('\t'))
  return `${lines.join('\n')}\n`
}

/* ---------- JSON: an array of objects, cells typed as the grid has them ---------- */

export function toJson(columns: readonly ResultColumn[], rows: readonly ResultRow[]): string {
  const objects = rows.map((row) => Object.fromEntries(columns.map((column, index) => [column.name, row[index] ?? null])))
  return `${JSON.stringify(objects, null, 2)}\n`
}

/* ---------- Markdown: one table, pipes escaped, line breaks kept as <br> ---------- */

function mdCell(cell: ResultCell, nullText: string): string {
  if (cell === null) return nullText
  return String(cell).replaceAll('|', '\\|').replace(/\r?\n/g, '<br>')
}

export function toMarkdown(columns: readonly ResultColumn[], rows: readonly ResultRow[], nullText = ''): string {
  const lines = [`| ${columns.map((column) => mdCell(column.name, '')).join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`]
  for (const row of rows) lines.push(`| ${columns.map((_column, index) => mdCell(row[index] ?? null, nullText)).join(' | ')} |`)
  return `${lines.join('\n')}\n`
}

/* ---------- INSERT statements: identifiers quoted per engine, values as SQL literals ---------- */

export function quoteIdentifier(engine: Engine, identifier: string): string {
  // A dotted name keeps its parts separately quoted: `db`.`table`.
  return identifier.split('.').map((part) => engine === 'mysql' ? `\`${part.replaceAll('`', '``')}\`` : `"${part.replaceAll('"', '""')}"`).join('.')
}

export function sqlLiteral(engine: Engine, cell: ResultCell): string {
  if (cell === null) return 'NULL'
  if (typeof cell === 'number') return Number.isFinite(cell) ? String(cell) : 'NULL'
  if (typeof cell === 'boolean') return engine === 'mysql' ? (cell ? '1' : '0') : (cell ? 'TRUE' : 'FALSE')
  if (cell.startsWith('hex:')) return engine === 'mysql' ? `X'${cell.slice(4)}'` : `'\\x${cell.slice(4)}'::bytea`
  return `'${cell.replaceAll("'", "''")}'`
}

export function toInserts(columns: readonly ResultColumn[], rows: readonly ResultRow[], engine: Engine, table: string, rowsPerStatement = 100): string {
  const target = `INSERT INTO ${quoteIdentifier(engine, table)} (${columns.map((column) => quoteIdentifier(engine, column.name)).join(', ')})`
  const tuples = rows.map((row) => `(${columns.map((_column, index) => sqlLiteral(engine, row[index] ?? null)).join(', ')})`)
  const statements: string[] = []
  for (let index = 0; index < tuples.length; index += rowsPerStatement) {
    statements.push(`${target} VALUES\n  ${tuples.slice(index, index + rowsPerStatement).join(',\n  ')};`)
  }
  return statements.length === 0 ? `-- ${target} — no rows\n` : `${statements.join('\n')}\n`
}
