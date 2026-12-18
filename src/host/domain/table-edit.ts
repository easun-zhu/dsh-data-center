/**
 * Table data editing (design D17, M3): the pure half. `editMetadataOf` turns a TableDescription into
 * what the rules need, `assessTableEditability` decides whether rows can be located at all (primary key,
 * else an enforced NOT NULL unique key the owner confirmed, else read-only), and `buildTableEditPreview`
 * prints one parameterized statement per edit — UPDATE / DELETE match the whole old row so a row that
 * changed after the preview does not match (optimistic conflict). `applyTableEditPreview` runs a preview
 * in exactly one managed transaction and rolls back on anything but 1 affected row per statement.
 * Nothing here talks to a driver: the executor is handed in by the service.
 */
import { createHash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import {
  DomainError, qualifiedTable as quoteQualifiedTable, quoteIdentifier, tableRowsSql,
  type EditOperation, type EditRow, type EditStatement, type EditValue, type Engine, type ResultColumn, type ResultRow,
  type StableKey, type TableDescription, type TableEditPreview,
} from '../../shared/index.ts'
import { TxManager, type LeasedConnection, type TxOwner } from './tx-leases.ts'

export type { EditOperation, EditRow, EditStatement, EditValue, StableKey, TableEditPreview }
export { tableRowsSql }

export interface TableColumn {
  readonly name: string
  readonly nullable: boolean
  /** The server's type text (`json`, `decimal(10,2)`…): decides how a value binds back for comparison. */
  readonly type?: string
  /** Generated / identity columns: the server computes them, so no edit may set them. */
  readonly generated?: boolean
}

export interface UniqueKeyCandidate {
  readonly columns: readonly string[]
  /** Must be an actually enforced unique constraint/index, not a heuristic. */
  readonly unique: true
  /** The user must explicitly confirm a non-primary candidate key. */
  readonly confirmedByOwner: boolean
}

export interface TableEditMetadata {
  readonly schema?: string
  readonly table: string
  readonly columns: readonly TableColumn[]
  readonly primaryKey?: readonly string[]
  readonly uniqueCandidates?: readonly UniqueKeyCandidate[]
}

export type Editability =
  | { readonly editable: true; readonly key: StableKey }
  | {
      readonly editable: false
      readonly reason: 'no-stable-key' | 'primary-key-invalid' | 'unique-key-invalid' | 'unique-key-nullable' | 'unique-key-unconfirmed'
    }

/** Server extras that mean "computed by the server": MySQL generated columns, PostgreSQL identity / stored generated. */
export function isGeneratedColumn(extra: string | undefined): boolean {
  const upper = (extra ?? '').toUpperCase()
  return upper.includes('GENERATED') || upper.includes('IDENTITY')
}

/**
 * The editing half of describeTable: real columns only, the primary key when all of its parts are
 * real columns, and every full-column unique index as a candidate the owner may confirm. Prefix /
 * partial indexes and functional key parts are skipped (design §4: they are no row identity). For an
 * engine without schemas `schema` carries the database, so the qualified name is `db`.`table`.
 */
export function editMetadataOf(description: TableDescription, confirmedKey?: readonly string[]): TableEditMetadata {
  const names = new Set(description.columns.map((column) => column.name))
  const realColumns = (parts: readonly string[]): boolean => parts.length > 0 && parts.every((name) => names.has(name))
  const sameKey = (columns: readonly string[]): boolean => confirmedKey !== undefined && confirmedKey.length === columns.length && columns.every((name, index) => confirmedKey[index] === name)
  const primary = description.indexes.find((index) => index.kind === 'primary' && !index.partial && realColumns(index.columns))
  const uniqueCandidates = description.indexes
    .filter((index) => index.kind === 'unique' && !index.partial && realColumns(index.columns))
    .map((index) => ({ columns: [...index.columns], unique: true as const, confirmedByOwner: sameKey(index.columns) }))
  return {
    ...(description.schema === undefined && description.database === '' ? {} : { schema: description.schema ?? description.database }),
    table: description.table,
    columns: description.columns.map((column) => ({ name: column.name, nullable: column.nullable, type: column.type, ...(isGeneratedColumn(column.extra) ? { generated: true } : {}) })),
    ...(primary === undefined ? {} : { primaryKey: [...primary.columns] }),
    ...(uniqueCandidates.length === 0 ? {} : { uniqueCandidates }),
  }
}

/**
 * Decide whether a table may expose any editing UI. A primary key is preferred.
 * Otherwise only an enforced unique key whose columns are all NOT NULL and
 * which the owner confirmed can locate one row. No key means read-only.
 */
export function assessTableEditability(metadata: TableEditMetadata): Editability {
  if (!metadata.table || metadata.columns.length === 0) {
    return Object.freeze({ editable: false, reason: 'no-stable-key' })
  }
  const columnNames = new Set(metadata.columns.map((column) => column.name))
  if (metadata.primaryKey && metadata.primaryKey.length > 0) {
    const valid = metadata.primaryKey.every((name) => columnNames.has(name))
    if (!valid) return Object.freeze({ editable: false, reason: 'primary-key-invalid' })
    return Object.freeze({
      editable: true,
      key: Object.freeze({ kind: 'primary-key', columns: Object.freeze([...metadata.primaryKey]) }),
    })
  }

  let rejection: Extract<Editability, { editable: false }>['reason'] = 'no-stable-key'
  const nullable = new Map(metadata.columns.map((column) => [column.name, column.nullable]))
  for (const candidate of metadata.uniqueCandidates ?? []) {
    const columnsValid = candidate.columns.length > 0 && candidate.columns.every((name) => columnNames.has(name))
    if (!columnsValid) {
      rejection = 'unique-key-invalid'
      continue
    }
    if (candidate.columns.some((name) => nullable.get(name) !== false)) {
      rejection = 'unique-key-nullable'
      continue
    }
    if (!candidate.confirmedByOwner) {
      if (rejection !== 'unique-key-nullable' && rejection !== 'unique-key-invalid') rejection = 'unique-key-unconfirmed'
      continue
    }
    return Object.freeze({
      editable: true,
      key: Object.freeze({ kind: 'confirmed-unique', columns: Object.freeze([...candidate.columns]) }),
    })
  }
  return Object.freeze({ editable: false, reason: rejection })
}

export interface EditStatementExecutor {
  /** Execute one parameterized statement and return the server-reported affected row count. */
  execute(connection: LeasedConnection, statement: EditStatement, index: number): Promise<number>
}

function qualifiedTable(engine: Engine, metadata: TableEditMetadata): string {
  return quoteQualifiedTable(engine, metadata.schema, metadata.table)
}

function placeholder(engine: Engine, index: number): string {
  if (engine === 'postgres') return `$${index + 1}`
  if (engine === 'oracle') return `:${index + 1}`
  return '?'
}

function invalid(message: string, details: Record<string, unknown> = {}): never {
  throw new DomainError('database/invalid-request', message, details)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertEditRow(row: EditRow, columns: readonly TableColumn[], field: string, mode: 'original' | 'value'): void {
  if (!isPlainObject(row)) invalid(`${field} must be a row object.`, { field })
  const known = new Map(columns.map((column) => [column.name, column]))
  for (const [name, value] of Object.entries(row)) {
    const column = known.get(name)
    if (column === undefined) invalid(`Unknown column "${name}" in ${field}.`, { field, column: name })
    if (value === undefined) invalid(`Column "${name}" is missing.`, { field, column: name })
    if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
      invalid(`Column "${name}" must contain a normalized database value.`, { field, column: name })
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      invalid(`Column "${name}" contains a non-finite number.`, { field, column: name })
    }
    if (mode === 'value' && column.generated === true) {
      invalid(`Column "${name}" is computed by the server and cannot be set.`, { field, column: name })
    }
  }
}

function assertCompleteOriginal(original: EditRow, columns: readonly TableColumn[], field: string): void {
  assertEditRow(original, columns, field, 'original')
  for (const column of columns) {
    if (!Object.prototype.hasOwnProperty.call(original, column.name)) {
      invalid(`Original row is missing column "${column.name}" and cannot be checked optimistically.`, {
        field,
        column: column.name,
      })
    }
  }
}

function assertStableKeyValues(row: EditRow, key: StableKey, field: string): void {
  for (const column of key.columns) {
    if (!Object.prototype.hasOwnProperty.call(row, column) || row[column] === null || row[column] === undefined) {
      throw new DomainError('database/edit-key-null', `Stable key column "${column}" must have a non-null value.`, {
        field,
        column,
      })
    }
  }
}

function whereAllColumns(
  engine: Engine,
  columns: readonly TableColumn[],
  original: EditRow,
  params: EditValue[],
): string {
  return columns.map((column) => {
    const name = quoteIdentifier(engine, column.name)
    const value = original[column.name]
    if (value === null) return `${name} IS NULL`
    params.push(value)
    return `${name} = ${bindAs(engine, column, placeholder(engine, params.length - 1))}`
  }).join(' AND ')
}

/**
 * How a cell value binds back for comparison. MySQL does not cast a string parameter to JSON in an
 * `=` comparison (S-probe: `doc = ?` → 0 rows, `doc = CAST(? AS JSON)` → 1), so JSON columns compare
 * through an explicit cast; assignments cast implicitly and every other type compares as it binds.
 */
function bindAs(engine: Engine, column: TableColumn, marker: string): string {
  return engine === 'mysql' && column.type?.toLowerCase() === 'json' ? `CAST(${marker} AS JSON)` : marker
}

/**
 * Pure preview. It cannot execute SQL. Values become bound parameters, and
 * UPDATE/DELETE include the original row's every column in WHERE so a row that
 * changed after preview does not match (optimistic conflict, zero rows).
 */
export function buildTableEditPreview(input: {
  readonly connectionId: string
  readonly engine: Engine
}, metadata: TableEditMetadata, operations: readonly EditOperation[]): TableEditPreview {
  if (!input.connectionId) invalid('connectionId is required.', { field: 'connectionId' })
  if (!Array.isArray(operations)) invalid('operations must be an array.', { field: 'operations' })
  const editability = assessTableEditability(metadata)
  if (!editability.editable) {
    throw new DomainError('database/table-not-editable', 'This table has no stable row locator and is read-only.', {
      reason: editability.reason,
    })
  }
  if (operations.length === 0) invalid('There is no pending edit to preview.', { field: 'operations' })

  const table = qualifiedTable(input.engine, metadata)
  const keyColumns = new Set(editability.key.columns)
  const statements: EditStatement[] = []

  for (const operation of operations) {
    if (!isPlainObject(operation)) invalid('Every operation must be an object.', { field: 'operations' })
    if (operation.kind === 'update') {
      assertCompleteOriginal(operation.original as EditRow, metadata.columns, 'original')
      assertEditRow(operation.changes as EditRow, metadata.columns, 'changes', 'value')
      assertStableKeyValues(operation.original as EditRow, editability.key, 'original')
      const changes = Object.entries(operation.changes as EditRow)
      if (changes.length === 0) invalid('An update must change at least one column.', { field: 'changes' })
      for (const [name] of changes) {
        if (keyColumns.has(name)) {
          invalid('Stable key columns cannot be changed in place; delete and insert a new row instead.', {
            field: 'changes',
            column: name,
          })
        }
      }
      const params: EditValue[] = []
      const set = metadata.columns
        .filter((column) => Object.prototype.hasOwnProperty.call(operation.changes, column.name))
        .map((column) => {
          params.push((operation.changes as EditRow)[column.name] as EditValue)
          return `${quoteIdentifier(input.engine, column.name)} = ${placeholder(input.engine, params.length - 1)}`
        })
      const where = whereAllColumns(input.engine, metadata.columns, operation.original as EditRow, params)
      statements.push(Object.freeze({
        operation: 'update',
        sql: `UPDATE ${table} SET ${set.join(', ')} WHERE ${where}`,
        params: Object.freeze(params),
        expectedRows: 1 as const,
        optimisticConcurrency: true,
      }))
      continue
    }

    if (operation.kind === 'delete') {
      assertCompleteOriginal(operation.original as EditRow, metadata.columns, 'original')
      assertStableKeyValues(operation.original as EditRow, editability.key, 'original')
      const params: EditValue[] = []
      const where = whereAllColumns(input.engine, metadata.columns, operation.original as EditRow, params)
      statements.push(Object.freeze({
        operation: 'delete',
        sql: `DELETE FROM ${table} WHERE ${where}`,
        params: Object.freeze(params),
        expectedRows: 1 as const,
        optimisticConcurrency: true,
      }))
      continue
    }

    if (operation.kind === 'insert') {
      assertEditRow(operation.values as EditRow, metadata.columns, 'values', 'value')
      const values = operation.values as EditRow
      const present = metadata.columns.filter((column) => Object.prototype.hasOwnProperty.call(values, column.name))
      if (present.length === 0) invalid('An insert must provide at least one column value.', { field: 'values' })
      for (const name of keyColumns) {
        if (Object.prototype.hasOwnProperty.call(values, name) && values[name] === null) {
          throw new DomainError('database/edit-key-null', `Stable key column "${name}" must not be null.`, { field: 'values', column: name })
        }
      }
      const params = present.map((column) => values[column.name] as EditValue)
      statements.push(Object.freeze({
        operation: 'insert',
        sql: `INSERT INTO ${table} (${present.map((column) => quoteIdentifier(input.engine, column.name)).join(', ')}) VALUES (${present.map((_, index) => placeholder(input.engine, index)).join(', ')})`,
        params: Object.freeze(params),
        expectedRows: 1 as const,
        optimisticConcurrency: false,
      }))
      continue
    }

    invalid('Unknown edit operation.', { field: 'operations' })
  }

  const preview: TableEditPreview = Object.freeze({
    connectionId: input.connectionId,
    engine: input.engine,
    table: Object.freeze({ ...(metadata.schema === undefined ? {} : { schema: metadata.schema }), table: metadata.table }),
    key: editability.key,
    statements: Object.freeze(statements),
    digest: previewDigestOf(input.engine, metadata, editability.key, statements),
  })
  return preview
}

function previewDigestOf(engine: Engine, table: { readonly schema?: string; readonly table: string }, key: StableKey, statements: readonly EditStatement[]): string {
  const canonical = JSON.stringify({
    engine, schema: table.schema ?? null, table: table.table, key,
    statements: statements.map((statement) => [statement.operation, statement.sql, statement.params]),
  })
  return createHash('sha256').update(canonical).digest('hex')
}

/** Recomputes a preview's digest over its own parts; a mismatch means the table (or the edit) changed after the preview. */
export function previewDigest(preview: TableEditPreview): string {
  return previewDigestOf(preview.engine, preview.table, preview.key, preview.statements)
}

/**
 * A result cell back to a bind parameter. Binary arrived as a tagged hex string (`hex:…`, see the
 * adapters' toCell), so the comparison needs the bytes, not the tag; everything else binds as it is.
 */
export function editParam(value: EditValue): string | number | boolean | Buffer | null {
  if (typeof value === 'string' && value.startsWith('hex:')) return Buffer.from(value.slice(4), 'hex')
  return value
}

/** Result rows (arrays) as the grid edits them: column → value objects. */
export function rowsAsObjects(columns: readonly ResultColumn[], rows: readonly ResultRow[]): EditRow[] {
  return rows.map((row) => {
    const out: Record<string, EditValue> = {}
    columns.forEach((column, index) => { out[column.name] = row[index] ?? null })
    return Object.freeze(out)
  })
}

/**
 * Apply a previewed edit set in exactly one managed transaction. Zero/many
 * affected rows means the optimistic check failed: roll back the whole set.
 */
export async function applyTableEditPreview(
  preview: TableEditPreview,
  tx: TxManager,
  owner: TxOwner,
  executor: EditStatementExecutor,
  database?: string,
): Promise<{ readonly affectedRows: readonly number[] }> {
  const txId = await tx.begin(owner, preview.connectionId, database)
  const affectedRows: number[] = []
  try {
    for (const [index, statement] of preview.statements.entries()) {
      const affected = await tx.withLease(txId, owner, (connection) => executor.execute(connection, statement, index))
      if (affected !== statement.expectedRows) {
        throw new DomainError('database/edit-conflict', 'The row changed or disappeared after preview; the edit was rolled back.', {
          index,
          operation: statement.operation,
          expectedRows: statement.expectedRows,
          affectedRows: affected,
        })
      }
      affectedRows.push(affected)
    }
  } catch (error) {
    try {
      await tx.rollback(txId, owner)
    } catch (rollbackError) {
      throw new DomainError('database/edit-rollback-failed', 'The edit failed and its rollback could not be confirmed.', {
        cause: String(rollbackError),
      })
    }
    throw error
  }
  await tx.commit(txId, owner)
  return Object.freeze({ affectedRows: Object.freeze(affectedRows) })
}
