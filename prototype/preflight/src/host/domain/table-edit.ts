import { DomainError } from './errors.ts'
import type { Engine } from './product-profile.ts'
import { TxManager, type LeasedConnection, type TxOwner } from './tx-leases.ts'

export type EditValue = string | number | boolean | null
export type EditRow = Readonly<Record<string, EditValue>>

export interface TableColumn {
  readonly name: string
  readonly nullable: boolean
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

export interface StableKey {
  readonly kind: 'primary-key' | 'confirmed-unique'
  readonly columns: readonly string[]
}

export type Editability =
  | { readonly editable: true; readonly key: StableKey }
  | {
      readonly editable: false
      readonly reason: 'no-stable-key' | 'primary-key-invalid' | 'unique-key-invalid' | 'unique-key-nullable' | 'unique-key-unconfirmed'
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

export type EditOperation =
  | { readonly kind: 'update'; readonly original: EditRow; readonly changes: EditRow }
  | { readonly kind: 'delete'; readonly original: EditRow }
  | { readonly kind: 'insert'; readonly values: EditRow }

export interface EditStatement {
  readonly operation: EditOperation['kind']
  /** Values are only bound placeholders; the SQL string never embeds cell values. */
  readonly sql: string
  readonly params: readonly EditValue[]
  readonly expectedRows: 1
  /** UPDATE/DELETE carry a WHERE over the old row version; INSERT has no prior row. */
  readonly optimisticConcurrency: boolean
}

export interface TableEditPreview {
  readonly connectionId: string
  readonly engine: Engine
  readonly table: TableEditMetadata
  readonly key: StableKey
  readonly statements: readonly EditStatement[]
}

function quoteIdentifier(engine: Engine, identifier: string): string {
  if (!identifier) throw new DomainError('database/invalid-request', 'Identifier must not be empty.', { field: 'identifier' })
  if (engine === 'mysql') return `\`${identifier.replaceAll('`', '``')}\``
  return `"${identifier.replaceAll('"', '""')}"`
}

function qualifiedTable(engine: Engine, metadata: TableEditMetadata): string {
  const table = quoteIdentifier(engine, metadata.table)
  return metadata.schema ? `${quoteIdentifier(engine, metadata.schema)}.${table}` : table
}

function placeholder(engine: Engine, index: number): string {
  if (engine === 'postgres') return `$${index + 1}`
  if (engine === 'oracle') return `:${index + 1}`
  return '?'
}

function invalid(message: string, details: Record<string, unknown> = {}): never {
  throw new DomainError('database/invalid-request', message, details)
}

function assertEditRow(row: EditRow, columns: readonly TableColumn[], field: string): void {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) invalid(`${field} must be a row object.`, { field })
  const known = new Set(columns.map((column) => column.name))
  for (const [name, value] of Object.entries(row)) {
    if (!known.has(name)) invalid(`Unknown column "${name}" in ${field}.`, { field, column: name })
    if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
      invalid(`Column "${name}" must contain a normalized database value.`, { field, column: name })
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      invalid(`Column "${name}" contains a non-finite number.`, { field, column: name })
    }
    if (value === undefined) invalid(`Column "${name}" is missing.`, { field, column: name })
  }
}

function assertCompleteOriginal(original: EditRow, columns: readonly TableColumn[], field: string): void {
  assertEditRow(original, columns, field)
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
    return `${name} = ${placeholder(engine, params.length - 1)}`
  }).join(' AND ')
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
    if (operation.kind === 'update') {
      assertCompleteOriginal(operation.original, metadata.columns, 'original')
      assertEditRow(operation.changes, metadata.columns, 'changes')
      assertStableKeyValues(operation.original, editability.key, 'original')
      const changes = Object.entries(operation.changes)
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
          params.push(operation.changes[column.name])
          return `${quoteIdentifier(input.engine, column.name)} = ${placeholder(input.engine, params.length - 1)}`
        })
      const where = whereAllColumns(input.engine, metadata.columns, operation.original, params)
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
      assertCompleteOriginal(operation.original, metadata.columns, 'original')
      assertStableKeyValues(operation.original, editability.key, 'original')
      const params: EditValue[] = []
      const where = whereAllColumns(input.engine, metadata.columns, operation.original, params)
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
      assertEditRow(operation.values, metadata.columns, 'values')
      const present = metadata.columns.filter((column) => Object.prototype.hasOwnProperty.call(operation.values, column.name))
      if (present.length === 0) invalid('An insert must provide at least one column value.', { field: 'values' })
      for (const name of keyColumns) {
        if (Object.prototype.hasOwnProperty.call(operation.values, name) && operation.values[name] === null) {
          throw new DomainError('database/edit-key-null', `Stable key column "${name}" must not be null.`, { field: 'values', column: name })
        }
      }
      const params = present.map((column) => operation.values[column.name])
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

  return Object.freeze({
    connectionId: input.connectionId,
    engine: input.engine,
    table: metadata,
    key: editability.key,
    statements: Object.freeze(statements),
  })
}

export interface EditStatementExecutor {
  /** Execute one parameterized statement and return the server-reported affected row count. */
  execute(connection: LeasedConnection, statement: EditStatement): Promise<number>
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
): Promise<{ readonly affectedRows: readonly number[] }> {
  const txId = await tx.begin(owner, preview.connectionId)
  const affectedRows: number[] = []
  try {
    for (const statement of preview.statements) {
      const affected = await tx.withLease(txId, owner, (connection) => executor.execute(connection, statement))
      if (affected !== statement.expectedRows) {
        throw new DomainError('database/edit-conflict', 'The row changed or disappeared after preview; the edit was rolled back.', {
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
