/**
 * Restored local result exporters over v2's typed CellValue. Pure functions: the page only downloads
 * the returned text/bytes. These complement (not replace) the Host-owned CSV/JSONL export tasks.
 */
import { zipSync } from 'fflate'
import type { CellValue, ColumnMetadata, SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { clipboardValue } from '@dsh-data-center/driver-sdk/cells'
import { jsonValueOf, toCsv, toInsert, toJson, toMarkdown } from './copy-format.ts'

export type ExportFormat = 'csv' | 'json' | 'markdown' | 'insert' | 'html' | 'xml' | 'xlsx'
export const EXPORT_FORMATS: readonly ExportFormat[] = Object.freeze(['csv', 'json', 'markdown', 'insert', 'html', 'xml', 'xlsx'])
export interface ExportTextFile { readonly text: string; readonly filename: string; readonly mime: string }
export interface ExportBinaryFile { readonly bytes: Uint8Array; readonly filename: string; readonly mime: string }
export type ExportFile = ExportTextFile | ExportBinaryFile
export interface ExportOptions {
  readonly dialect?: Pick<SqlAuthoringProfile, 'identifierQuote' | 'stringEscape'> & { readonly driverId?: string }
  readonly table?: string
  readonly connection?: string
  readonly statement?: string
  readonly now?: Date
}

export function plainCell(cell: CellValue): string | number | boolean | null {
  switch (cell.kind) {
    case 'null': return null
    case 'bool': return cell.value
    case 'number': return Number.isFinite(cell.value) ? cell.value : String(cell.value)
    case 'int64': case 'decimal': case 'text': case 'temporal': return cell.value
    case 'bytes': return clipboardValue(cell)
    case 'json': return JSON.stringify(cell.value)
    case 'array': return JSON.stringify(cell.value.map(jsonValueOf))
    case 'opaque': return cell.display
  }
}
function typeOfColumn(column: ColumnMetadata): string { return column.nativeType || column.logicalType }

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}
function statementLine(statement: string | undefined): string {
  const first = statement?.split(/\r?\n/).find((line) => line.trim() !== '')?.trim() ?? ''
  return first.length > 120 ? `${first.slice(0, 119)}…` : first
}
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
export function toHtml(columns: readonly ColumnMetadata[], rows: readonly (readonly CellValue[])[], meta: { connection?: string; statement?: string; exportedAt?: Date } = {}): string {
  const connection = meta.connection?.trim() ?? ''
  const title = connection === '' ? 'Query result' : `${connection} · query result`
  const caption = [connection, statementLine(meta.statement), (meta.exportedAt ?? new Date()).toISOString()].filter((part) => part !== '').join(' · ')
  const head = columns.map((column) => `<th scope="col">${escapeHtml(column.name)}${typeOfColumn(column) === '' ? '' : ` <small>${escapeHtml(typeOfColumn(column))}</small>`}</th>`)
  const body = rows.map((row) => `  <tr>${columns.map((_column, index) => {
    const value = plainCell(row[index] ?? { kind: 'null' })
    if (value === null) return '<td class="dc-null" title="NULL"></td>'
    const text = escapeHtml(String(value))
    return typeof value === 'number' ? `<td class="dc-num">${text}</td>` : `<td>${text}</td>`
  }).join('')}</tr>`)
  return ['<!DOCTYPE html>', '<html lang="en">', '<head>', '<meta charset="utf-8">', `<title>${escapeHtml(title)}</title>`, '<style>', ...HTML_STYLE, '</style>', '</head>', '<body>', '<table>',
    `<caption>${escapeHtml(caption)}</caption>`, '<thead>', `  <tr>${head.join('')}</tr>`, '</thead>', '<tbody>', ...body, '</tbody>', '</table>', '</body>', '</html>', ''].join('\n')
}

const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g
function escapeCommon(text: string): string {
  return text.replace(XML_INVALID, '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll('\r', '&#13;')
}
export function xmlText(text: string): string { return escapeCommon(text) }
export function xmlAttribute(text: string): string { return escapeCommon(text).replaceAll('\t', '&#9;').replaceAll('\n', '&#10;') }
export type ExportCellKind = 'string' | 'number' | 'boolean' | 'null'
export function exportCellKind(value: string | number | boolean | null): ExportCellKind {
  if (value === null) return 'null'
  if (typeof value === 'number') return Number.isFinite(value) ? 'number' : 'string'
  return typeof value === 'boolean' ? 'boolean' : 'string'
}
export function toXml(columns: readonly ColumnMetadata[], rows: readonly (readonly CellValue[])[]): string {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', `<result columns="${columns.length}" rows="${rows.length}">`]
  for (const column of columns) lines.push(`  <column name="${xmlAttribute(column.name)}" type="${xmlAttribute(typeOfColumn(column))}"/>`)
  for (const row of rows) {
    lines.push('  <row>')
    for (let index = 0; index < columns.length; index += 1) {
      const value = plainCell(row[index] ?? { kind: 'null' })
      const kind = exportCellKind(value)
      lines.push(kind === 'null' ? '    <cell null="true"/>' : `    <cell type="${kind}">${xmlText(String(value))}</cell>`)
    }
    lines.push('  </row>')
  }
  lines.push('</result>')
  return `${lines.join('\n')}\n`
}

const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const PACKAGE_RELATIONSHIPS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const SHEET_PART = 'xl/worksheets/sheet1.xml'
const CONTENT_TYPES = [DECLARATION, '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">', '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>', '  <Default Extension="xml" ContentType="application/xml"/>', '  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>', `  <Override PartName="/${SHEET_PART}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`, '</Types>', ''].join('\n')
const ROOT_RELATIONSHIPS = [DECLARATION, `<Relationships xmlns="${PACKAGE_RELATIONSHIPS}">`, '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>', '</Relationships>', ''].join('\n')
const WORKBOOK = [DECLARATION, '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">', '  <sheets>', '    <sheet name="Result" sheetId="1" r:id="rId1"/>', '  </sheets>', '</workbook>', ''].join('\n')
const WORKBOOK_RELATIONSHIPS = [DECLARATION, `<Relationships xmlns="${PACKAGE_RELATIONSHIPS}">`, '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>', '</Relationships>', ''].join('\n')
const X_ESCAPE = /_x[0-9A-Fa-f]{4}_/g
function cellText(text: string): string {
  return xmlText(text.replace(X_ESCAPE, (match) => `_x005F_${match.slice(1)}`).replaceAll('\t', '_x0009_').replaceAll('\n', '_x000A_').replaceAll('\r', '_x000D_'))
}
export function columnLetter(index: number): string {
  let name = ''
  for (let rest = index + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) name = `${String.fromCharCode(65 + ((rest - 1) % 26))}${name}`
  return name
}
function xlsxCell(ref: string, value: string | number | boolean | null): string {
  const kind = exportCellKind(value)
  if (kind === 'null') return ''
  if (kind === 'number') return `<c r="${ref}"><v>${String(value)}</v></c>`
  if (kind === 'boolean') return `<c r="${ref}" t="b"><v>${value === true ? 1 : 0}</v></c>`
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${cellText(String(value))}</t></is></c>`
}
function xlsxSheet(columns: readonly ColumnMetadata[], rows: readonly (readonly CellValue[])[]): string {
  const header = columns.map((column, index) => xlsxCell(`${columnLetter(index)}1`, column.name)).join('')
  const data = rows.map((row, rowIndex) => {
    const number = rowIndex + 2
    const cells = columns.map((_column, columnIndex) => xlsxCell(`${columnLetter(columnIndex)}${number}`, plainCell(row[columnIndex] ?? { kind: 'null' }))).join('')
    return `<row r="${number}">${cells}</row>`
  })
  const content = columns.length === 0 ? data : [`<row r="1">${header}</row>`, ...data]
  return [DECLARATION, '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">', content.length === 0 ? '<sheetData/>' : ['<sheetData>', ...content, '</sheetData>'].join('\n'), '</worksheet>', ''].join('\n')
}
/** Minimal five-part OOXML workbook; strings inline, numbers numeric, boolean 1/0, NULL omitted. */
export function toXlsx(columns: readonly ColumnMetadata[], rows: readonly (readonly CellValue[])[]): Uint8Array<ArrayBuffer> {
  const utf8 = new TextEncoder()
  return zipSync({
    '[Content_Types].xml': utf8.encode(CONTENT_TYPES), '_rels/.rels': utf8.encode(ROOT_RELATIONSHIPS),
    'xl/workbook.xml': utf8.encode(WORKBOOK), 'xl/_rels/workbook.xml.rels': utf8.encode(WORKBOOK_RELATIONSHIPS),
    [SHEET_PART]: utf8.encode(xlsxSheet(columns, rows)),
  }, { level: 6 }) as Uint8Array<ArrayBuffer>
}

/** One downloadable local file in any old format. `insert` needs a target table in options. */
export function exportRows(format: ExportFormat, columns: readonly ColumnMetadata[], rows: readonly (readonly CellValue[])[], options: ExportOptions = {}): ExportFile {
  const stamp = (options.now ?? new Date()).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  switch (format) {
    case 'csv': return { text: toCsv(columns, rows), filename: `export-${stamp}.csv`, mime: 'text/csv;charset=utf-8' }
    case 'json': return { text: toJson(columns, rows), filename: `export-${stamp}.json`, mime: 'application/json' }
    case 'markdown': return { text: toMarkdown(columns, rows), filename: `export-${stamp}.md`, mime: 'text/markdown' }
    case 'insert': {
      if (options.table === undefined || options.table.trim() === '') throw new Error('INSERT export needs a table name.')
      const text = rows.map((row) => toInsert(columns, row, options.table!.trim(), options.dialect)).join('')
      return { text, filename: `export-${stamp}.sql`, mime: 'text/plain;charset=utf-8' }
    }
    case 'html': return { text: toHtml(columns, rows, { ...(options.connection === undefined ? {} : { connection: options.connection }), ...(options.statement === undefined ? {} : { statement: options.statement }), ...(options.now === undefined ? {} : { exportedAt: options.now }) }), filename: `export-${stamp}.html`, mime: 'text/html;charset=utf-8' }
    case 'xml': return { text: toXml(columns, rows), filename: `export-${stamp}.xml`, mime: 'application/xml;charset=utf-8' }
    case 'xlsx': return { bytes: toXlsx(columns, rows), filename: `export-${stamp}.xlsx`, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
  }
}
