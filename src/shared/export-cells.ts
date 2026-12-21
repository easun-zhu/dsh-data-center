/**
 * Cell → text for the export formats (M3 round 5 on the client; M4 round 14 also on the Host, where the
 * streaming export writes rows as they come off a cursor). Pure functions over shared types, so the grid's
 * copy, the loaded-rows export and the streaming export spell a cell the same way. Values are the cells
 * exactly as the grid shows them: numbers and booleans typed, binary as a tagged `hex:` string, NULL as null.
 */
import type { Engine, ResultCell } from './contracts.ts'

/** CSV (RFC 4180): quotes doubled; a cell with a quote, comma or line break, or with edge whitespace, is quoted. */
export function csvCell(cell: ResultCell, nullText: string): string {
  if (cell === null) return nullText
  const text = String(cell)
  return /[",\r\n]/.test(text) || text.trim() !== text ? `"${text.replaceAll('"', '""')}"` : text
}

/** TSV: what the clipboard wants — tabs and line breaks inside a cell would split it, so they become spaces. */
export function tsvCell(cell: ResultCell, nullText: string): string {
  return cell === null ? nullText : String(cell).replace(/[\t\r\n]+/g, ' ')
}

/** A dotted name keeps its parts separately quoted: `db`.`table` on MySQL, `"schema"."table"` elsewhere. */
export function quoteDotted(engine: Engine, identifier: string): string {
  return identifier.split('.').map((part) => engine === 'mysql' ? `\`${part.replaceAll('`', '``')}\`` : `"${part.replaceAll('"', '""')}"`).join('.')
}

/** One cell as a SQL literal of the engine: NULL, a finite number, a boolean, binary as `X'..'` / bytea, else quoted text. */
export function sqlLiteral(engine: Engine, cell: ResultCell): string {
  if (cell === null) return 'NULL'
  if (typeof cell === 'number') return Number.isFinite(cell) ? String(cell) : 'NULL'
  if (typeof cell === 'boolean') return engine === 'mysql' ? (cell ? '1' : '0') : (cell ? 'TRUE' : 'FALSE')
  if (cell.startsWith('hex:')) return engine === 'mysql' ? `X'${cell.slice(4)}'` : `'\\x${cell.slice(4)}'::bytea`
  return `'${cell.replaceAll("'", "''")}'`
}
