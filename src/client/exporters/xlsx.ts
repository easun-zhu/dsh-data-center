/**
 * XLSX export (M4 round 8, design §3.10 D30): a minimal OOXML workbook written by hand and zipped with
 * fflate's `zipSync` — the one import from fflate, so the bundler keeps only the deflater (a few KB) instead
 * of the whole library; SheetJS would be a megabyte with its own licence terms. Five parts: the content
 * types, the package relationships, the workbook, its relationships and the one sheet ("Result"). Strings
 * are inline (`t="inlineStr"`), numbers are `<v>`, booleans `t="b"` with 1 / 0, NULL is an omitted `<c>`.
 * Dates arrive as the server's strings (ResultCell is text for them) and are written as strings — the file
 * shows what the grid shows. Pure: returns the bytes, the page makes the Blob.
 */
import { zipSync } from 'fflate'
import type { ResultCell, ResultColumn, ResultRow } from '../../shared/index.ts'
import { cellKind, xmlText } from './xml.ts'

const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const PACKAGE_RELATIONSHIPS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const SHEET_NAME = 'Result'
const SHEET_PART = 'xl/worksheets/sheet1.xml'

const CONTENT_TYPES = [
  DECLARATION,
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
  '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
  '  <Default Extension="xml" ContentType="application/xml"/>',
  '  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
  `  <Override PartName="/${SHEET_PART}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
  '</Types>',
  '',
].join('\n')

const ROOT_RELATIONSHIPS = [
  DECLARATION,
  `<Relationships xmlns="${PACKAGE_RELATIONSHIPS}">`,
  '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>',
  '</Relationships>',
  '',
].join('\n')

const WORKBOOK = [
  DECLARATION,
  '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
  '  <sheets>',
  `    <sheet name="${SHEET_NAME}" sheetId="1" r:id="rId1"/>`,
  '  </sheets>',
  '</workbook>',
  '',
].join('\n')

const WORKBOOK_RELATIONSHIPS = [
  DECLARATION,
  `<Relationships xmlns="${PACKAGE_RELATIONSHIPS}">`,
  '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>',
  '</Relationships>',
  '',
].join('\n')

/** Excel's own `_xHHHH_` notation; a literal one in the data must not be read back as a control character. */
const X_ESCAPE = /_x[0-9A-Fa-f]{4}_/g

/**
 * `<t>` text. XML-invalid code points are dropped (the shared XML rule). Tab, line break and carriage return
 * are written as Excel's `_x0009_` / `_x000A_` / `_x000D_`, the format's convention for control characters,
 * so each cell stays on one line of XML and Excel still shows the break; a literal `_x0009_` in the data is
 * escaped the way Excel does (`_x005F_` for the underscore) so it stays text.
 */
function cellText(text: string): string {
  return xmlText(
    text
      .replace(X_ESCAPE, (match) => `_x005F_${match.slice(1)}`)
      .replaceAll('\t', '_x0009_')
      .replaceAll('\n', '_x000A_')
      .replaceAll('\r', '_x000D_'),
  )
}

/** 0 → A, 25 → Z, 26 → AA: base 26 written without a zero digit. */
export function columnLetter(index: number): string {
  let name = ''
  for (let rest = index + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) name = `${String.fromCharCode(65 + ((rest - 1) % 26))}${name}`
  return name
}

function xlsxCell(ref: string, cell: ResultCell): string {
  const kind = cellKind(cell)
  if (kind === 'null') return ''
  if (kind === 'number') return `<c r="${ref}"><v>${cell}</v></c>`
  if (kind === 'boolean') return `<c r="${ref}" t="b"><v>${cell ? 1 : 0}</v></c>`
  // `xml:space="preserve"` keeps the leading / trailing spaces the grid shows.
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${cellText(String(cell))}</t></is></c>`
}

/** The sheet: row 1 is the header (column names as inline strings), data rows follow in input order. */
function sheet(columns: readonly ResultColumn[], rows: readonly ResultRow[]): string {
  const header = columns.map((column, index) => xlsxCell(`${columnLetter(index)}1`, column.name)).join('')
  const data = rows.map((row, rowIndex) => {
    const number = rowIndex + 2
    return `<row r="${number}">${columns.map((_column, columnIndex) => xlsxCell(`${columnLetter(columnIndex)}${number}`, row[columnIndex] ?? null)).join('')}</row>`
  })
  const content = columns.length === 0 ? data : [`<row r="1">${header}</row>`, ...data]
  return [
    DECLARATION,
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    content.length === 0 ? '<sheetData/>' : ['<sheetData>', ...content, '</sheetData>'].join('\n'),
    '</worksheet>',
    '',
  ].join('\n')
}

/** The zipped workbook. fflate's output is byte-reproducible (fixed timestamp), so equal results give equal files. */
export function toXlsx(columns: readonly ResultColumn[], rows: readonly ResultRow[]): Uint8Array<ArrayBuffer> {
  const utf8 = new TextEncoder()
  // Level 6 is fflate's default deflate; the parts are repetitive, so the zip lands at a fraction of the XML.
  return zipSync({
    '[Content_Types].xml': utf8.encode(CONTENT_TYPES),
    '_rels/.rels': utf8.encode(ROOT_RELATIONSHIPS),
    'xl/workbook.xml': utf8.encode(WORKBOOK),
    'xl/_rels/workbook.xml.rels': utf8.encode(WORKBOOK_RELATIONSHIPS),
    [SHEET_PART]: utf8.encode(sheet(columns, rows)),
  }, { level: 6 })
}
