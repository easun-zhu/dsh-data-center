/**
 * Pure draft/diff rules for editing a SELECT result. Original result cells stay immutable; only
 * touched rows enter a draft and only actually changed writable cells become UPDATE values.
 */
import type { CellValue, ColumnMetadata, EditOperation, LogicalType, UniqueKeyCandidate } from '@dsh-data-center/driver-sdk/wire'
import { compareCells, isTruncatedCell } from '@dsh-data-center/driver-sdk/cells'
import type { ResultEditBinding } from '../../shared/types.ts'

export type SupportedResultEditBinding = Extract<ResultEditBinding, { readonly supported: true }>
export type ResultEditValue = CellValue | undefined
export interface ResultEditRowDraft {
  readonly original: Readonly<Record<string, CellValue>>
  readonly values: Readonly<Record<string, ResultEditValue>>
  readonly deleted: boolean
}
export interface ResultEditInsertDraft {
  readonly id: string
  readonly values: Readonly<Record<string, ResultEditValue>>
}
export interface ResultEditDraft {
  readonly rows: Readonly<Record<string, ResultEditRowDraft>>
  readonly inserts: readonly ResultEditInsertDraft[]
  readonly nextInsert: number
  readonly confirmedKey?: readonly string[]
}
export interface ResultEditSummary { readonly changed: number; readonly deleted: number; readonly inserted: number }

const WRITABLE_TYPES: ReadonlySet<LogicalType> = new Set([
  'bool', 'integer', 'number', 'decimal', 'text', 'date', 'time', 'timestamp', 'timestamptz', 'interval',
])

export function emptyResultEditDraft(confirmedKey?: readonly string[]): ResultEditDraft {
  return { rows: {}, inserts: [], nextInsert: 1, ...(confirmedKey === undefined ? {} : { confirmedKey: [...confirmedKey] }) }
}

export function resultEditColumns(binding: SupportedResultEditBinding): ReadonlyMap<string, ColumnMetadata> {
  return new Map(binding.description.columns.map((column) => [column.name, column]))
}

export function isResultEditColumnWritable(column: ColumnMetadata | undefined, identity: ReadonlySet<string>): boolean {
  return column !== undefined && WRITABLE_TYPES.has(column.logicalType) && column.editable && !column.generated && !column.identity && !identity.has(column.name)
}

/** INSERT has no existing row to locate, so a non-generated primary/unique key may be supplied explicitly. */
export function isResultEditColumnInsertable(column: ColumnMetadata | undefined): boolean {
  return column !== undefined && WRITABLE_TYPES.has(column.logicalType) && column.editable && !column.generated && !column.identity
}

export function identityCandidates(binding: SupportedResultEditBinding): readonly UniqueKeyCandidate[] {
  if (!binding.requiresIdentityConfirmation) return []
  const candidates = binding.description.rowIdentityCandidates ?? [{ index: 'unique-key', columns: binding.description.rowIdentity.columns }]
  const mapped = new Set(binding.columns.map((entry) => entry.columnName.toLowerCase()))
  return candidates.filter((candidate) => candidate.columns.length > 0 && candidate.columns.every((name) => mapped.has(name.toLowerCase())))
}

export function identityColumnsOf(binding: SupportedResultEditBinding, confirmedKey?: readonly string[]): readonly string[] | undefined {
  if (!binding.requiresIdentityConfirmation) {
    return binding.description.rowIdentity.kind === 'none' || binding.description.rowIdentity.columns.length === 0
      ? undefined : binding.description.rowIdentity.columns
  }
  return identityCandidates(binding).find((candidate) =>
    confirmedKey !== undefined && candidate.columns.length === confirmedKey.length
    && candidate.columns.every((name, index) => name === confirmedKey[index]))?.columns
}

export function originalValuesOf(binding: SupportedResultEditBinding, row: readonly CellValue[]): Readonly<Record<string, CellValue>> {
  const values: Record<string, CellValue> = {}
  for (const mapping of binding.columns) values[mapping.columnName] = row[mapping.resultIndex] ?? { kind: 'null' }
  return values
}

/** Stable typed composite key; undefined when any identity cell is null, opaque or truncated. */
export function resultRowKey(original: Readonly<Record<string, CellValue>>, identityColumns: readonly string[]): string | undefined {
  const parts: CellValue[] = []
  for (const name of identityColumns) {
    const cell = original[name]
    if (cell === undefined || cell.kind === 'null' || cell.kind === 'opaque' || isTruncatedCell(cell)) return undefined
    parts.push(cell)
  }
  return parts.length === 0 ? undefined : JSON.stringify(parts)
}

export function resultCellEquals(left: ResultEditValue, right: ResultEditValue): boolean {
  if (left === right) return true
  return left !== undefined && right !== undefined && compareCells(left, right) === 0
}

function expectedCellValue(cell: CellValue | undefined, column: ColumnMetadata): CellValue | undefined {
  if (cell === undefined || !WRITABLE_TYPES.has(column.logicalType) || cell.kind === 'opaque' || isTruncatedCell(cell)) return undefined
  switch (cell.kind) {
    case 'null': case 'bool': case 'number': case 'int64': case 'decimal': case 'text': case 'temporal':
      return cell
    default:
      return undefined
  }
}

export function resultExpectedOf(binding: SupportedResultEditBinding, original: Readonly<Record<string, CellValue>>): Record<string, CellValue> {
  const expected: Record<string, CellValue> = {}
  for (const column of binding.description.columns) {
    const cell = expectedCellValue(original[column.name], column)
    if (cell !== undefined) expected[column.name] = cell
  }
  return expected
}

export function setExistingResultCell(
  draft: ResultEditDraft, rowKey: string, original: Readonly<Record<string, CellValue>>,
  column: string, value: ResultEditValue, writable: ReadonlySet<string>,
): ResultEditDraft {
  if (!writable.has(column)) return draft
  const existing = draft.rows[rowKey]
  const values: Record<string, ResultEditValue> = { ...(existing?.values ?? original), [column]: value }
  const changed = Object.entries(values).some(([name, current]) => writable.has(name) && !resultCellEquals(current, original[name]))
  if (!changed && existing?.deleted !== true) {
    if (existing === undefined) return draft
    const rows = { ...draft.rows }
    delete rows[rowKey]
    return { ...draft, rows }
  }
  return {
    ...draft,
    rows: { ...draft.rows, [rowKey]: { original, values, deleted: existing?.deleted === true } },
  }
}

export function toggleResultRowDeleted(
  draft: ResultEditDraft, rowKey: string, original: Readonly<Record<string, CellValue>>,
  writable: ReadonlySet<string>,
): ResultEditDraft {
  const existing = draft.rows[rowKey]
  const nextDeleted = existing?.deleted !== true
  const values = existing?.values ?? original
  if (!nextDeleted) {
    const changed = Object.entries(values).some(([name, current]) => writable.has(name) && !resultCellEquals(current, original[name]))
    if (!changed) {
      const rows = { ...draft.rows }
      delete rows[rowKey]
      return { ...draft, rows }
    }
  }
  return { ...draft, rows: { ...draft.rows, [rowKey]: { original, values, deleted: nextDeleted } } }
}

export function addResultInsert(draft: ResultEditDraft): { readonly draft: ResultEditDraft; readonly id: string } {
  const id = `new-${String(draft.nextInsert)}`
  return { id, draft: { ...draft, nextInsert: draft.nextInsert + 1, inserts: [...draft.inserts, { id, values: {} }] } }
}

export function setResultInsertCell(draft: ResultEditDraft, id: string, column: string, value: ResultEditValue, insertable: ReadonlySet<string>): ResultEditDraft {
  if (!insertable.has(column)) return draft
  return { ...draft, inserts: draft.inserts.map((insert) => insert.id === id ? { ...insert, values: { ...insert.values, [column]: value } } : insert) }
}

export function removeResultInsert(draft: ResultEditDraft, id: string): ResultEditDraft {
  return { ...draft, inserts: draft.inserts.filter((insert) => insert.id !== id) }
}

export function summarizeResultEdit(binding: SupportedResultEditBinding, draft: ResultEditDraft, identityColumns: readonly string[]): ResultEditSummary {
  const writable = new Set(binding.description.columns
    .filter((column) => isResultEditColumnWritable(column, new Set(identityColumns)))
    .map((column) => column.name))
  let changed = 0
  let deleted = 0
  for (const row of Object.values(draft.rows)) {
    if (row.deleted) { deleted += 1; continue }
    for (const name of writable) if (!resultCellEquals(row.values[name], row.original[name])) changed += 1
  }
  return { changed, deleted, inserted: draft.inserts.length }
}

export type ResultEditBuild =
  | { readonly ok: true; readonly operations: readonly EditOperation[] }
  | { readonly ok: false; readonly reason: 'empty' | 'empty-insert' | 'missing-key' }

export function buildResultEditOperations(
  binding: SupportedResultEditBinding, draft: ResultEditDraft, identityColumns: readonly string[],
): ResultEditBuild {
  const columns = resultEditColumns(binding)
  const identity = new Set(identityColumns)
  const mapped = new Set(binding.columns.map((entry) => entry.columnName))
  const writable = new Set([...columns.values()].filter((column) => mapped.has(column.name) && isResultEditColumnWritable(column, identity)).map((column) => column.name))
  // INSERT builds a complete table row, not a projection: every writable table column can be supplied
  // even when the SELECT that produced this grid did not project it.
  const insertable = new Set([...columns.values()].filter((column) => isResultEditColumnInsertable(column)).map((column) => column.name))
  const keyOf = (original: Readonly<Record<string, CellValue>>): Record<string, CellValue> | undefined => {
    if (resultRowKey(original, identityColumns) === undefined) return undefined
    const key: Record<string, CellValue> = {}
    for (const name of identityColumns) {
      const cell = original[name]
      if (cell !== undefined) key[name] = cell
    }
    return key
  }
  const operations: EditOperation[] = []
  for (const row of Object.values(draft.rows)) {
    const key = keyOf(row.original)
    if (key === undefined) return { ok: false, reason: 'missing-key' }
    if (row.deleted) {
      operations.push({ kind: 'delete', key, expected: resultExpectedOf(binding, row.original) })
      continue
    }
    const values: Record<string, CellValue> = {}
    for (const name of writable) {
      const current = row.values[name]
      if (current !== undefined && !resultCellEquals(current, row.original[name])) values[name] = current
    }
    if (Object.keys(values).length > 0) operations.push({ kind: 'update', key, values, expected: resultExpectedOf(binding, row.original) })
  }
  for (const insert of draft.inserts) {
    const values: Record<string, CellValue> = {}
    for (const name of insertable) {
      const value = insert.values[name]
      if (value !== undefined) values[name] = value
    }
    if (Object.keys(values).length === 0) return { ok: false, reason: 'empty-insert' }
    operations.push({ kind: 'insert', values })
  }
  return operations.length === 0 ? { ok: false, reason: 'empty' } : { ok: true, operations }
}
