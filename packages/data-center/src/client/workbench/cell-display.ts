/**
 * How one cell and one column are described in the grid: the shown text (clipped for display,
 * never for copy), the truncation notice of a value the driver cut at `maxCellBytes`, the title
 * of a cell and the fact lines of a column header (comment, default, precision, source). Pure
 * functions so the rules are unit-tested; the grid only renders them.
 */
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { displayValue, isTruncatedCell, truncatedFullLength } from '@dsh-data-center/driver-sdk/cells'
import { t } from '../i18n.ts'

/** A cell shows at most this many characters; the full value stays in the cell (copy, viewer). */
export const CELL_DISPLAY_LIMIT = 512
/** The hover title carries more, but not a megabyte of LOB. */
export const CELL_TITLE_LIMIT = 4096

export interface CellDisplay {
  /** Text rendered in the cell; ends with `…` when `clipped`. */
  readonly text: string
  /** The shown text was clipped for display (the cell still holds the whole value). */
  readonly clipped: boolean
  /** The driver cut the value at `maxCellBytes`: the server value is longer than what we have. */
  readonly truncated: boolean
  /** Hover text: notices first, then as much of the value as fits. */
  readonly title: string
}

/** Clips `text` to `limit` code points without splitting a surrogate pair. */
export function clipText(text: string, limit: number): { readonly text: string; readonly clipped: boolean } {
  if (text.length <= limit) return { text, clipped: false }
  const code = text.charCodeAt(limit - 1)
  const cut = limit - (code >= 0xd800 && code <= 0xdbff ? 1 : 0)
  return { text: `${text.slice(0, cut)}…`, clipped: true }
}

/** Why a value is incomplete: the original length when the driver knew it, the limit otherwise. */
export function truncatedNotice(cell: CellValue): string | undefined {
  if (!isTruncatedCell(cell)) return undefined
  const full = truncatedFullLength(cell)
  return full === undefined
    ? t('已截断：服务器值超过单值上限，只取回了前面的部分')
    : t('已截断（原长 {length}）', { length: full })
}

function kindNotice(cell: CellValue): string | undefined {
  if (cell.kind === 'float-special') return t('非有限数值（IEEE 754 特殊值），按服务器原文显示')
  if (cell.kind === 'json') return t('JSON 原文（未解析；双击查看树）')
  if (cell.kind === 'opaque' && cell.reason === 'unsupported-type') return t('驱动不支持此类型，显示服务器的文本形式')
  return undefined
}

export function cellDisplay(cell: CellValue): CellDisplay {
  const full = displayValue(cell)
  const shown = clipText(full, CELL_DISPLAY_LIMIT)
  const truncated = isTruncatedCell(cell)
  const notices = [truncatedNotice(cell), kindNotice(cell)].filter((line): line is string => line !== undefined)
  const title = [...notices, clipText(full, CELL_TITLE_LIMIT).text].join('\n')
  return { text: shown.text, clipped: shown.clipped, truncated, title }
}

/** Declared size of a column: `(p,s)` / `(p)` / `(n)`, empty when the server declares none. */
export function columnSize(column: Pick<ColumnMetadata, 'precision' | 'scale' | 'length'>): string {
  if (column.precision !== undefined) return column.scale !== undefined ? `(${String(column.precision)},${String(column.scale)})` : `(${String(column.precision)})`
  if (column.length !== undefined && column.length > 0) return `(${String(column.length)})`
  return ''
}

function columnSource(column: ColumnMetadata): string | undefined {
  if (column.source === undefined || (column.source.table === undefined && column.source.column === undefined)) return undefined
  const source = [column.source.namespace, column.source.table, column.source.column ?? column.name]
    .filter((part): part is string => part !== undefined && part !== '').join('.')
  return source === '' ? undefined : source
}

function columnTypeLabel(column: ColumnMetadata): string {
  const size = columnSize(column)
  return size === '' || column.nativeType.includes('(') ? column.nativeType : `${column.nativeType}${size}`
}

export interface ColumnDescription {
  /** The server's column comment, when it has one. */
  readonly comment?: string
  /** Structured facts: declared type, nullability, flags, default and source. */
  readonly facts: readonly string[]
}

/** Description shown beside a field's value in the current-row viewer. */
export function columnDescription(column: ColumnMetadata): ColumnDescription {
  const comment = column.comment?.trim()
  const facts: string[] = [
    `${columnTypeLabel(column)} / ${column.logicalType}`,
    column.nullable ? t('可空') : t('非空'),
  ]
  if (column.generated) facts.push(t('生成列'))
  if (column.identity) facts.push(t('标识列'))
  if (column.defaultValue !== undefined) facts.push(t('默认值：{value}', { value: column.defaultValue }))
  const source = columnSource(column)
  if (source !== undefined) facts.push(t('来源：{source}', { source }))
  return { ...(comment === undefined || comment === '' ? {} : { comment }), facts }
}

/**
 * Extra lines for a column header: comment, default, precision and the table column a result
 * column comes from. Empty when the server told nothing beyond the type.
 */
export function columnFactLines(column: ColumnMetadata): readonly string[] {
  const lines: string[] = []
  if (column.comment !== undefined && column.comment !== '') lines.push(t('注释：{comment}', { comment: column.comment }))
  if (column.defaultValue !== undefined) lines.push(t('默认值：{value}', { value: column.defaultValue }))
  const facts: string[] = []
  if (column.precision !== undefined) facts.push(t('精度 {precision}', { precision: column.precision }))
  if (column.scale !== undefined) facts.push(t('小数位 {scale}', { scale: column.scale }))
  if (column.length !== undefined && column.length > 0 && column.precision === undefined) facts.push(t('长度 {length}', { length: column.length }))
  if (column.unsigned === true) facts.push(t('无符号'))
  if (facts.length > 0) lines.push(facts.join(' · '))
  const source = columnSource(column)
  if (source !== undefined) lines.push(t('来源：{source}', { source }))
  return lines
}

/** The grid header's hover title for one column (the sort / resize hint last). */
export function columnTitle(column: ColumnMetadata, flags: string, hint: string): string {
  const size = columnSize(column)
  const head = `${column.name}\n${column.nativeType}${size} / ${column.logicalType}${flags}`
  return [head, ...columnFactLines(column), hint].join('\n')
}
