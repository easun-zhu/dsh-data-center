/**
 * Row identity and catalog-row folding rules shared by every driver's `describe`.
 */
import { columnsOf, type ColumnMetadata, type IndexInfo, type RowIdentity, type UniqueKeyCandidate } from './wire.ts'

export interface RowIdentityOptions {
  /**
   * Candidate names of an implicit row locator (checked in order); a name colliding with a real column
   * (case-insensitively) is skipped. Absent or undefined means the product has no such locator.
   */
  readonly rowidAliases?: readonly string[]
  /** Whether the first NOT NULL unique index may serve as the identity when there is no primary key (default true). */
  readonly uniqueKeyFallback?: boolean
}

export interface DerivedRowIdentity {
  readonly rowIdentity: RowIdentity
  /** Every non-primary unique index that is complete, NOT NULL and therefore a valid locator candidate. */
  readonly rowIdentityCandidates: readonly UniqueKeyCandidate[]
}

/** `true` when every index column is a real, NOT NULL column (expression and partial indexes are not locators). */
export function isCompleteNotNullIndex(index: IndexInfo, columns: readonly ColumnMetadata[]): boolean {
  const names = columnsOf(index)
  if (names.length === 0 || index.partial === true) return false
  const nullable = new Map(columns.map((column) => [column.name, column.nullable]))
  return names.every((name) => nullable.get(name) === false)
}

export function uniqueKeyCandidates(indexes: readonly IndexInfo[], columns: readonly ColumnMetadata[]): UniqueKeyCandidate[] {
  const out: UniqueKeyCandidate[] = []
  for (const index of indexes) {
    if (index.kind !== 'unique' || !isCompleteNotNullIndex(index, columns)) continue
    out.push({ index: index.name, columns: columnsOf(index) })
  }
  return out
}

/**
 * Primary key first; otherwise the first complete NOT NULL unique index (when allowed); otherwise the first
 * unused rowid alias; otherwise `none`. Only primary keys and rowids are trusted without owner confirmation.
 */
export function deriveRowIdentity(
  indexes: readonly IndexInfo[], columns: readonly ColumnMetadata[], options: RowIdentityOptions = {},
): DerivedRowIdentity {
  const primary = indexes.find((index) => index.kind === 'primary' && index.columns.length > 0)
  const rowIdentityCandidates = uniqueKeyCandidates(indexes, columns)
  let rowIdentity: RowIdentity
  if (primary !== undefined) rowIdentity = { columns: columnsOf(primary), kind: 'primary-key' }
  else if (options.uniqueKeyFallback !== false && rowIdentityCandidates[0] !== undefined) {
    rowIdentity = { columns: [...rowIdentityCandidates[0].columns], kind: 'unique-key' }
  } else {
    const lowerNames = new Set(columns.map((column) => column.name.toLowerCase()))
    const alias = options.rowidAliases?.find((candidate) => !lowerNames.has(candidate.toLowerCase()))
    rowIdentity = alias === undefined
      ? { columns: [], kind: 'none' }
      : { columns: [alias], kind: 'rowid' }
  }
  return { rowIdentity, rowIdentityCandidates }
}

/** Groups rows by a key in first-seen order; the shape every catalog "fold" needs. */
export function groupRows<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const key = keyOf(row)
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [row])
    else group.push(row)
  }
  return groups
}
