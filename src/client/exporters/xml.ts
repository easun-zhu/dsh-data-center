/**
 * XML export (M4 round 8, design §3.10 D30): one `<result>` element whose `<column>` children carry the
 * name and the database type, followed by one `<row>` per result row with a positional `<cell>` per column,
 * in the order the grid shows. A cell's runtime kind rides as a `type` attribute so a reader can tell the
 * number 1 from the string "1" (BIGINT and DECIMAL arrive as strings, so the column type alone cannot);
 * NULL is `<cell null="true"/>`. The XML 1.0 escaping lives here because the XLSX writer needs it too.
 * Pure: a string out, no DOM, no store.
 */
import type { ResultCell, ResultColumn, ResultRow } from '../../shared/index.ts'

/** Code points XML 1.0 forbids outright; left in, the document is not well-formed and no parser opens it. */
const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g

/** What every context escapes: the markup characters and both quote characters (text stays unambiguous when read back). */
function escapeCommon(text: string): string {
  return text
    .replace(XML_INVALID, '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\r', '&#13;')
}

/** Element text: the common set; CR as a character reference, because a parser normalises a literal CR to LF. */
export function xmlText(text: string): string {
  return escapeCommon(text)
}

/** Attribute value (double-quoted): additionally tab and LF as references, which a parser would otherwise fold to one space. */
export function xmlAttribute(text: string): string {
  return escapeCommon(text).replaceAll('\t', '&#9;').replaceAll('\n', '&#10;')
}

export type CellKind = 'string' | 'number' | 'boolean' | 'null'

/**
 * How a cell is written. A non-finite number (NaN, ±Infinity) has no numeric form in XML or OOXML, so it is
 * written as the text the grid shows instead of a value a reader's `float()` would choke on.
 */
export function cellKind(cell: ResultCell): CellKind {
  if (cell === null) return 'null'
  if (typeof cell === 'number') return Number.isFinite(cell) ? 'number' : 'string'
  return typeof cell === 'boolean' ? 'boolean' : 'string'
}

function xmlCell(cell: ResultCell): string {
  const kind = cellKind(cell)
  if (kind === 'null') return '<cell null="true"/>'
  return `<cell type="${kind}">${xmlText(String(cell))}</cell>`
}

/** The whole document: declaration, `<result columns rows>`, the columns, the rows. Ends with a newline. */
export function toXml(columns: readonly ResultColumn[], rows: readonly ResultRow[]): string {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', `<result columns="${columns.length}" rows="${rows.length}">`]
  for (const column of columns) lines.push(`  <column name="${xmlAttribute(column.name)}" type="${xmlAttribute(column.type)}"/>`)
  for (const row of rows) {
    lines.push('  <row>', ...columns.map((_column, index) => `    ${xmlCell(row[index] ?? null)}`), '  </row>')
  }
  lines.push('</result>')
  return `${lines.join('\n')}\n`
}
