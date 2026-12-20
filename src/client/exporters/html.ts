/**
 * HTML export (M4 round 8, design §3.10 D30): a standalone document a browser opens without the workbench —
 * a minimal inline <style>, every cell escaped, the column type on each header cell, and a caption naming
 * the connection, the statement and the time. The style uses CSS system colour keywords only (Canvas,
 * CanvasText, GrayText, ButtonBorder): they follow the reader's light/dark scheme, and no literal colour is
 * allowed under src/client (the style lint) — a DSH theme token would not resolve outside the workbench
 * page anyway. No <script>. Numbers stay text; NULL is an empty cell marked class="dc-null" title="NULL".
 * Pure: a string out, no DOM, no React.
 */
import type { ResultCell, ResultColumn, ResultRow } from '../../shared/index.ts'

export interface HtmlMeta {
  /** The connection's name as the sidebar shows it. */
  readonly connection?: string
  /** The statement that produced the result; its first non-blank line, clipped, becomes part of the caption. */
  readonly statement?: string
  /** The caption's time; defaults to now (injectable for tests). */
  readonly exportedAt?: Date
}

/** How much of the statement the caption shows: enough to recognise the query, short enough to read. */
const STATEMENT_BUDGET = 120

/** `&`, `<`, `>` and both quotes — in text and in attribute values alike. */
function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

/** The statement's first non-blank line, trimmed, with an ellipsis once it is clipped. */
function statementLine(statement: string | undefined): string {
  const firstLine = statement?.split(/\r?\n/).find((line) => line.trim() !== '')?.trim() ?? ''
  return firstLine.length > STATEMENT_BUDGET ? `${firstLine.slice(0, STATEMENT_BUDGET - 1)}…` : firstLine
}

function htmlCell(cell: ResultCell): string {
  if (cell === null) return '<td class="dc-null" title="NULL"></td>'
  const text = escapeHtml(String(cell))
  return typeof cell === 'number' ? `<td class="dc-num">${text}</td>` : `<td>${text}</td>`
}

/**
 * System colour keywords only (no literal colour; they adapt to `color-scheme`). Sizes are in `em` so the
 * document follows the reader's font setting; nothing here needs a pixel.
 */
const STYLE: readonly string[] = [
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

/** The whole document. Cells sit next to each other with no whitespace between them, so a copy stays rectangular. */
export function toHtml(columns: readonly ResultColumn[], rows: readonly ResultRow[], meta: HtmlMeta = {}): string {
  const connection = meta.connection?.trim() ?? ''
  const title = connection === '' ? 'Query result' : `${connection} · query result`
  const caption = [connection, statementLine(meta.statement), (meta.exportedAt ?? new Date()).toISOString()]
    .filter((part) => part !== '')
    .join(' · ')
  const head = columns.map((column) => `<th scope="col">${escapeHtml(column.name)}${column.type === '' ? '' : ` <small>${escapeHtml(column.type)}</small>`}</th>`)
  const body = rows.map((row) => `  <tr>${columns.map((_column, index) => htmlCell(row[index] ?? null)).join('')}</tr>`)
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>',
    ...STYLE,
    '</style>',
    '</head>',
    '<body>',
    '<table>',
    `<caption>${escapeHtml(caption)}</caption>`,
    '<thead>',
    `  <tr>${head.join('')}</tr>`,
    '</thead>',
    '<tbody>',
    ...body,
    '</tbody>',
    '</table>',
    '</body>',
    '</html>',
    '',
  ].join('\n')
}
