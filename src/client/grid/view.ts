/**
 * Grid view (M4 round 3, D25): sorting, filtering, hidden columns and column widths over the rows a result
 * tab has already fetched. Pure functions — the results store keeps a tab's `GridView`, `applyView` turns
 * it into the rows and columns the grid renders. Nothing here talks to the database: a sort or a filter only
 * ever rearranges or hides what the bounded result holds, and the grid says so when that result was
 * truncated. NULL sorts last in both directions; the sort is stable; text compares case-insensitively with
 * natural numbers (`file2` before `file10`); numeric columns (by driver type) compare by value.
 */
import type { ResultCell, ResultColumn, ResultRow } from '../../shared/index.ts'

export type SortDirection = 'asc' | 'desc'

export interface SortKey {
  readonly column: string
  readonly direction: SortDirection
}

export type FilterOperator =
  | 'contains' | 'notContains' | 'equals' | 'notEquals' | 'startsWith' | 'endsWith' | 'isEmpty' | 'notEmpty'
  | 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge'

export interface FilterRule {
  readonly column: string
  readonly op: FilterOperator
  /** The value as typed; empty for `isEmpty` / `notEmpty`. */
  readonly value: string
}

export interface GridView {
  /** Later keys break ties of earlier ones; an empty list keeps the server's order. */
  readonly sort: readonly SortKey[]
  /** AND-ed; a filter on a hidden column still applies. */
  readonly filters: readonly FilterRule[]
  readonly hidden: readonly string[]
  /** User-set column widths in px; a column without an entry is measured from its content. */
  readonly widths: Readonly<Record<string, number>>
}

export const EMPTY_VIEW: GridView = Object.freeze({ sort: [], filters: [], hidden: [], widths: Object.freeze({}) as Record<string, number> })

export const TEXT_OPERATORS: readonly FilterOperator[] = Object.freeze(['contains', 'notContains', 'equals', 'notEquals', 'startsWith', 'endsWith', 'isEmpty', 'notEmpty'])
export const NUMBER_OPERATORS: readonly FilterOperator[] = Object.freeze(['eq', 'ne', 'lt', 'le', 'gt', 'ge', 'isEmpty', 'notEmpty'])
/** Operators that need no value. */
export const VALUELESS_OPERATORS: readonly FilterOperator[] = Object.freeze(['isEmpty', 'notEmpty'])

export const MIN_COLUMN_WIDTH = 56
export const MAX_COLUMN_WIDTH = 960

const NUMERIC_TYPE_HINTS = ['int', 'dec', 'num', 'real', 'float', 'double', 'money', 'serial'] as const

/** Driver types that hold numbers (MySQL / PostgreSQL / Oracle / SQLite spellings): INT, DECIMAL, NUMERIC, REAL, FLOAT, DOUBLE, MONEY, SERIAL. */
export function isNumericColumn(column: Pick<ResultColumn, 'type'>): boolean {
  const type = column.type.toLowerCase()
  return NUMERIC_TYPE_HINTS.some((hint) => type.includes(hint))
}

/** The cell as a number; NULL and anything that does not parse are NaN (compared as NULL: last, matches nothing). */
function toNumber(cell: ResultCell): number {
  if (typeof cell === 'number') return cell
  if (typeof cell === 'string' && cell.trim() !== '') return Number(cell)
  return NaN
}

/** NULL, and — in a numeric column — text that is not a number: both sort last in either direction. */
export function isNullish(cell: ResultCell, numeric: boolean): boolean {
  if (cell === null) return true
  return numeric && Number.isNaN(toNumber(cell))
}

/** `-1 / 0 / 1` for two non-null cells; NULL is handled by the caller so it can stay last in both directions. */
export function compareCells(a: ResultCell, b: ResultCell, numeric: boolean): number {
  if (numeric || (typeof a === 'number' && typeof b === 'number')) {
    const x = toNumber(a)
    const y = toNumber(b)
    if (Number.isNaN(x) || Number.isNaN(y)) return (Number.isNaN(x) ? 1 : 0) - (Number.isNaN(y) ? 1 : 0)
    return x - y
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') return (a ? 1 : 0) - (b ? 1 : 0)
  return String(a).toLowerCase().localeCompare(String(b).toLowerCase(), undefined, { numeric: true, sensitivity: 'base' })
}

/** One filter rule against one cell. NULL matches only `isEmpty`; numeric operators need two parseable numbers. */
export function matchesFilter(cell: ResultCell, rule: FilterRule): boolean {
  const empty = cell === null || (typeof cell === 'string' && cell.trim() === '')
  switch (rule.op) {
    case 'isEmpty': return empty
    case 'notEmpty': return !empty
  }
  if (cell === null) return false
  switch (rule.op) {
    case 'eq': case 'ne': case 'lt': case 'le': case 'gt': case 'ge': {
      const x = toNumber(cell)
      const expected = Number(rule.value.trim())
      if (Number.isNaN(x) || Number.isNaN(expected)) return false
      switch (rule.op) {
        case 'eq': return x === expected
        case 'ne': return x !== expected
        case 'lt': return x < expected
        case 'le': return x <= expected
        case 'gt': return x > expected
        default: return x >= expected
      }
    }
  }
  const text = String(cell).toLowerCase()
  const value = rule.value.toLowerCase()
  switch (rule.op) {
    case 'contains': return text.includes(value)
    case 'notContains': return !text.includes(value)
    case 'equals': return text === value
    case 'notEquals': return text !== value
    case 'startsWith': return text.startsWith(value)
    default: return text.endsWith(value)
  }
}

export interface AppliedView {
  /** The columns still shown, in their original order. */
  readonly columns: readonly ResultColumn[]
  /** The rows after filtering and sorting; each row is the tab's own row object. */
  readonly rows: readonly ResultRow[]
  /** For each rendered row, its index in the tab's rows — the row-number column keeps the server's numbering. */
  readonly indexes: readonly number[]
  /** For each rendered column, its index in the tab's columns. */
  readonly columnIndexes: readonly number[]
}

/**
 * Filter in one pass (each cell compared at most once per rule on its column), then a stable sort over the
 * survivors. Returns the tab's own row objects so `title`s, NULL detection and copying stay exact.
 */
export function applyView(columns: readonly ResultColumn[], rows: readonly ResultRow[], view: GridView): AppliedView {
  const numeric = columns.map((column) => isNumericColumn(column))
  const indexOf = new Map(columns.map((column, index) => [column.name, index] as const))
  const rules = view.filters.map((rule) => ({ index: indexOf.get(rule.column) ?? -1, rule }))
  const columnIndexes = columns.map((_column, index) => index).filter((index) => !view.hidden.includes(columns[index]!.name))
  let survivors: number[]
  if (rules.length === 0) {
    survivors = rows.map((_row, index) => index)
  } else {
    survivors = []
    rows.forEach((row, index) => {
      for (const { index: at, rule } of rules) {
        if (!matchesFilter(row[at] ?? null, rule)) return
      }
      survivors.push(index)
    })
  }
  const keys = view.sort.map((key) => ({ index: indexOf.get(key.column) ?? -1, direction: key.direction, numeric: numeric[indexOf.get(key.column) ?? -1] ?? false })).filter((key) => key.index >= 0)
  if (keys.length > 0) {
    survivors = [...survivors].sort((left, right) => {
      for (const key of keys) {
        const a = rows[left]![key.index] ?? null
        const b = rows[right]![key.index] ?? null
        const aNull = isNullish(a, key.numeric)
        const bNull = isNullish(b, key.numeric)
        if (aNull && bNull) continue
        if (aNull) return 1
        if (bNull) return -1
        const compared = compareCells(a, b, key.numeric)
        if (compared !== 0) return key.direction === 'asc' ? compared : -compared
      }
      return left - right
    })
  }
  return {
    columns: columnIndexes.map((index) => columns[index]!),
    rows: survivors.map((index) => rows[index]!),
    indexes: survivors,
    columnIndexes,
  }
}

/** Header click: none → ascending → descending → none; `additive` (Shift) keeps the other keys, otherwise replaces them. */
export function toggleSort(view: GridView, column: string, additive: boolean): GridView {
  const existing = view.sort.find((key) => key.column === column)
  const others = additive ? view.sort.filter((key) => key.column !== column) : []
  if (existing === undefined) return { ...view, sort: [...others, { column, direction: 'asc' }] }
  if (existing.direction === 'asc') return { ...view, sort: [...others, { column, direction: 'desc' }] }
  return { ...view, sort: others }
}

/** The column menu: an explicit direction, or `null` for "no sort" on that column. */
export function setSort(view: GridView, column: string, direction: SortDirection | null): GridView {
  const others = view.sort.filter((key) => key.column !== column)
  return { ...view, sort: direction === null ? others : [...others, { column, direction }] }
}

export function directionOf(view: GridView, column: string): SortDirection | null {
  return view.sort.find((key) => key.column === column)?.direction ?? null
}

/** The rank shown next to the arrow (`▼ 2` = second key), or nothing for a single key. */
export function sortRank(view: GridView, column: string): number {
  return view.sort.findIndex((key) => key.column === column) + 1
}

export function setFilter(view: GridView, rule: FilterRule): GridView {
  return { ...view, filters: [...view.filters.filter((existing) => existing.column !== rule.column), rule] }
}

export function removeFilter(view: GridView, column: string): GridView {
  return { ...view, filters: view.filters.filter((existing) => existing.column !== column) }
}

export function setHidden(view: GridView, column: string, hidden: boolean): GridView {
  const hiddenList = view.hidden.filter((name) => name !== column)
  return { ...view, hidden: hidden ? [...hiddenList, column] : hiddenList }
}

export function setWidth(view: GridView, column: string, width: number | null): GridView {
  const widths = { ...view.widths }
  if (width === null) delete widths[column]
  else widths[column] = Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, Math.round(width)))
  return { ...view, widths }
}

/** True when the view changes what a plain "all rows" export would contain or order. */
export function isCustomized(view: GridView): boolean {
  return view.sort.length > 0 || view.filters.length > 0 || view.hidden.length > 0
}
