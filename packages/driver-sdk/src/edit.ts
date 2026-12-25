/**
 * The one parameterised INSERT / UPDATE / DELETE builder. A driver supplies only its spelling of
 * identifiers, placeholders, literals and summaries; the safety rules are the same everywhere:
 *   - the edit key must be exactly the row identity (no extra, no missing columns);
 *   - written columns must exist and be writable (`editable`, not generated, not identity);
 *   - a key column only has to exist (a rowid locator is never editable);
 *   - a NULL key value renders `IS NULL` and binds nothing.
 */
import type { BuiltStatement, CellValue, ColumnMetadata, EditBuildRequest, EditOperation, EditPlan, ObjectRef } from './wire.ts'
import { DriverFault } from './errors.ts'
import { isTruncatedCell } from './cells.ts'

/** The edited table as the summary sees it: the qualified SQL text and the plain object reference. */
export interface EditTarget {
  readonly qualified: string
  readonly name: string
  readonly namespace: readonly string[]
}

export interface EditSummaries {
  readonly insert?: (target: EditTarget, columns: readonly string[]) => string
  readonly update?: (target: EditTarget, columns: readonly string[], key: readonly string[]) => string
  readonly delete?: (target: EditTarget, key: readonly string[]) => string
}

export interface EditDialectHooks {
  readonly quoteIdentifier: (name: string) => string
  readonly qualify: (ref: ObjectRef) => string
  /** Placeholder for the 1-based bind position. */
  readonly placeholder: (position: number) => string
  /** Safely rendered literal for previews; execution binds `params`. `undefined` when the value has no literal form (the preview shows the placeholder). */
  readonly literal: (value: CellValue, column?: ColumnMetadata) => string | undefined
  /** Wraps the bound text of a key comparison (`?` or its preview literal) when the server needs a cast. */
  readonly keyComparison?: (column: ColumnMetadata | undefined, bound: string) => string
  /**
    * Whether an optimistic-concurrency comparison `column = ?` is valid for this column. Default:
    * every column except binary and unclassified ones (opaque cells never compare). Oracle excludes
    * LOBs (`=` on a CLOB is ORA-00932).
    */
  readonly comparable?: (column: ColumnMetadata) => boolean
  readonly summarize?: EditSummaries
}

const CODE = {
  noIdentity: 'DC_EDIT_NO_IDENTITY', keyMismatch: 'DC_EDIT_KEY_MISMATCH', unknownColumn: 'DC_EDIT_UNKNOWN_COLUMN',
  readonlyColumn: 'DC_EDIT_READONLY_COLUMN', empty: 'DC_EDIT_EMPTY', operation: 'DC_EDIT_OPERATION',
  batchTable: 'DC_EDIT_BATCH_TABLE', batchShape: 'DC_EDIT_BATCH_SHAPE',
} as const

const hasOwn = (record: object, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key)
const plural = (count: number, noun: string): string => `${count} ${count === 1 ? noun : `${noun}s`}`

const defaultSummaries: Required<EditSummaries> = {
  insert: (target, columns) => `INSERT INTO ${target.qualified} (${plural(columns.length, 'column')})`,
  update: (target, columns) => `UPDATE ${target.qualified} (${plural(columns.length, 'changed column')})`,
  delete: (target, key) => `DELETE FROM ${target.qualified} (${plural(key.length, 'key column')})`,
}

export function buildSimpleEdit(request: EditBuildRequest, hooks: EditDialectHooks): EditPlan {
  const table = hooks.qualify(request.table)
  const target = { qualified: table, name: request.table.name, namespace: request.table.namespace }
  const byName = new Map(request.columns.map((column) => [column.name, column]))
  const identity = request.rowIdentity
  const quote = hooks.quoteIdentifier
  const summaries = { ...defaultSummaries, ...hooks.summarize }
  const wrap = hooks.keyComparison ?? ((_column, bound) => bound)
  const comparable = hooks.comparable ?? ((column: ColumnMetadata) => column.logicalType !== 'bytes' && column.logicalType !== 'unknown')
  const params: CellValue[] = []
  const sqlParts: string[] = []
  const previewParts: string[] = []
  const raw = (text: string): void => { sqlParts.push(text); previewParts.push(text) }
  /** Preview text of a bound value: the rendered literal, or the placeholder when the dialect cannot render it. */
  const previewLiteral = (cell: CellValue, column: ColumnMetadata | undefined): string => hooks.literal(cell, column) ?? hooks.placeholder(params.length)

  /** A value written into a column: must exist and be writable. */
  const writable = (name: string): ColumnMetadata => {
    const column = byName.get(name)
    if (column === undefined) throw new DriverFault('protocol', `Column "${name}" does not exist in the described table.`, { driverCode: CODE.unknownColumn })
    if (!column.editable || column.generated || column.identity) {
      throw new DriverFault('protocol', `Column "${name}" is generated, identity or otherwise not editable.`, { driverCode: CODE.readonlyColumn })
    }
    return column
  }
  /** A written value in table-column order, bound in that order. */
  const bindWrites = (values: Readonly<Record<string, CellValue>>): readonly string[] => {
    const names = Object.keys(values)
    if (names.length === 0) throw new DriverFault('protocol', 'The operation needs at least one value.', { driverCode: CODE.empty })
    for (const name of names) writable(name)
    return request.columns.filter((column) => hasOwn(values, column.name)).map((column) => column.name)
  }
  /** Row-location statements need a stable identity and a key that is exactly that identity. */
  const requireExactKey = (key: Readonly<Record<string, CellValue>>): readonly string[] => {
    const identityColumns = identity.kind === 'none' ? [] : identity.columns
    if (identityColumns.length === 0) {
      throw new DriverFault('unsupported', 'This object has no stable row identity; rows cannot be edited safely.', { driverCode: CODE.noIdentity })
    }
    const keyNames = Object.keys(key)
    if (keyNames.length !== identityColumns.length || !identityColumns.every((name) => hasOwn(key, name))) {
      throw new DriverFault('protocol', 'The edit key must contain exactly the row identity columns.', { driverCode: CODE.keyMismatch })
    }
    for (const name of identityColumns) {
      if (!byName.has(name)) throw new DriverFault('protocol', `Row identity column "${name}" is not present in the described table.`, { driverCode: CODE.unknownColumn })
    }
    return identityColumns
  }
  const bind = (cell: CellValue, column: ColumnMetadata | undefined): void => {
    params.push(cell)
    sqlParts.push(hooks.placeholder(params.length))
    previewParts.push(previewLiteral(cell, column))
  }
  /** `col = ?` / `col IS NULL` predicates for a validated identity, binding non-null key cells. */
  const keyPredicates = (identityColumns: readonly string[], key: Readonly<Record<string, CellValue>>): void => {
    identityColumns.forEach((name, index) => {
      if (index > 0) raw(' AND ')
      const column = byName.get(name)
      const quoted = quote(name)
      const cell = key[name]!
      if (cell.kind === 'null') { raw(`${quoted} IS NULL`); return }
      raw(`${quoted} = `)
      const startSql = sqlParts.length
      bind(cell, column)
      const bound = sqlParts[startSql]!
      sqlParts[startSql] = wrap(column, bound)
      previewParts[previewParts.length - 1] = wrap(column, previewParts[previewParts.length - 1]!)
    })
  }
  /**
   * Optimistic concurrency: the row must still carry every comparable value the editor saw. Opaque
   * and truncated cells (text/bytes cut at maxCellBytes, or lob-truncated opaque) carry no faithful
   * value and never enter the predicate.
   */
  const expectedPredicates = (expected: Readonly<Record<string, CellValue>> | undefined, identityColumns: readonly string[]): void => {
    if (expected === undefined) return
    for (const [name, cell] of Object.entries(expected)) {
      if (identityColumns.includes(name) || cell.kind === 'opaque' || isTruncatedCell(cell)) continue
      const column = byName.get(name)
      if (column === undefined) throw new DriverFault('protocol', `Expected column "${name}" does not exist in the described table.`, { driverCode: CODE.unknownColumn })
      if (!comparable(column)) continue
      raw(' AND ')
      const quoted = quote(name)
      if (cell.kind === 'null') { raw(`${quoted} IS NULL`); continue }
      raw(`${quoted} = `)
      const startSql = sqlParts.length
      bind(cell, column)
      sqlParts[startSql] = wrap(column, sqlParts[startSql]!)
      previewParts[previewParts.length - 1] = wrap(column, previewParts[previewParts.length - 1]!)
    }
  }

  const operation: EditOperation = request.operation
  let summary: string
  switch (operation.kind) {
    case 'insert': {
      const names = bindWrites(operation.values)
      const columnsSql = names.map(quote).join(', ')
      raw(`INSERT INTO ${table} (${columnsSql}) VALUES (`)
      names.forEach((name, index) => {
        if (index > 0) raw(', ')
        bind(operation.values[name]!, byName.get(name))
      })
      raw(')')
      summary = summaries.insert(target, names)
      break
    }
    case 'update': {
      const identityColumns = requireExactKey(operation.key)
      const names = bindWrites(operation.values)
      raw(`UPDATE ${table} SET `)
      names.forEach((name, index) => {
        if (index > 0) raw(', ')
        raw(`${quote(name)} = `)
        bind(operation.values[name]!, byName.get(name))
      })
      raw(' WHERE ')
      keyPredicates(identityColumns, operation.key)
      expectedPredicates(operation.expected, identityColumns)
      summary = summaries.update(target, names, identityColumns)
      break
    }
    case 'delete': {
      const identityColumns = requireExactKey(operation.key)
      raw(`DELETE FROM ${table} WHERE `)
      keyPredicates(identityColumns, operation.key)
      expectedPredicates(operation.expected, identityColumns)
      summary = summaries.delete(target, identityColumns)
      break
    }
    default:
      throw new DriverFault('unsupported', `Unsupported edit operation "${String((operation as { kind?: unknown }).kind)}".`, { driverCode: CODE.operation })
  }
  const statement: BuiltStatement = Object.freeze({ sql: sqlParts.join(''), params: Object.freeze([...params]), preview: previewParts.join(''), summary })
  return { statements: [statement] }
}

type InsertOperation = Extract<EditOperation, { kind: 'insert' }>
const isInsert = (operation: EditOperation): operation is InsertOperation => operation.kind === 'insert'

/**
 * Many inserts of the same shape as one multi-row `INSERT … VALUES (…), (…)` (import, paste). Every
 * request must name the same table and write the same column set; columns bind in table order in
 * every row, so placeholder count = columns × rows and `summary` says how many rows.
 */
export function buildBatchInsert(requests: readonly EditBuildRequest[], hooks: EditDialectHooks): EditPlan {
  if (requests.length === 0) throw new DriverFault('protocol', 'A batch needs at least one insert.', { driverCode: CODE.empty })
  const first = requests[0]!
  const sameTable = (left: ObjectRef, right: ObjectRef): boolean => left.name === right.name && left.namespace.join('\u0000') === right.namespace.join('\u0000')
  for (const [index, request] of requests.entries()) {
    if (!sameTable(request.table, first.table)) throw new DriverFault('protocol', `Batch row ${index} targets another table.`, { driverCode: CODE.batchTable })
    if (!isInsert(request.operation)) throw new DriverFault('protocol', `Batch row ${index} is not an insert.`, { driverCode: CODE.batchShape })
  }
  const inserts = requests.map((request) => (request.operation as InsertOperation).values)
  const columns = first.columns
  const byName = new Map(columns.map((column) => [column.name, column]))
  const firstNames = Object.keys(inserts[0]!)
  if (firstNames.length === 0) throw new DriverFault('protocol', 'A batch insert needs at least one column.', { driverCode: CODE.empty })
  const shape = [...firstNames].sort().join('\u0000')
  for (const [index, values] of inserts.entries()) {
    const names = Object.keys(values)
    if (names.length !== firstNames.length || [...names].sort().join('\u0000') !== shape) {
      throw new DriverFault('protocol', `Batch row ${index} writes other columns than the first row.`, { driverCode: CODE.batchShape })
    }
  }
  const ordered = columns.filter((column) => hasOwn(inserts[0]!, column.name)).map((column) => column.name)
  if (ordered.length !== firstNames.length) throw new DriverFault('protocol', 'A batch column does not exist in the described table.', { driverCode: CODE.unknownColumn })
  for (const name of ordered) {
    const column = byName.get(name)!
    if (!column.editable || column.generated || column.identity) {
      throw new DriverFault('protocol', `Column "${name}" is generated, identity or otherwise not editable.`, { driverCode: CODE.readonlyColumn })
    }
  }
  const table = hooks.qualify(first.table)
  const quote = hooks.quoteIdentifier
  const params: CellValue[] = []
  const sqlParts: string[] = [`INSERT INTO ${table} (${ordered.map(quote).join(', ')}) VALUES `]
  const previewParts: string[] = [`INSERT INTO ${table} (${ordered.map(quote).join(', ')}) VALUES `]
  requests.forEach((_request, rowIndex) => {
    const values = inserts[rowIndex]!
    const separator = rowIndex === 0 ? '' : ', '
    sqlParts.push(`${separator}(`)
    previewParts.push(`${separator}(`)
    ordered.forEach((name, columnIndex) => {
      if (columnIndex > 0) { sqlParts.push(', '); previewParts.push(', ') }
      const cell = values[name]!
      const column = byName.get(name)
      params.push(cell)
      sqlParts.push(hooks.placeholder(params.length))
      previewParts.push(hooks.literal(cell, column) ?? hooks.placeholder(params.length))
    })
    sqlParts.push(')')
    previewParts.push(')')
  })
  const statement: BuiltStatement = Object.freeze({
    sql: sqlParts.join(''), params: Object.freeze(params), preview: previewParts.join(''),
    summary: `INSERT INTO ${table} (${plural(requests.length, 'row')}, ${plural(ordered.length, 'column')})`,
  })
  return { statements: [statement] }
}
