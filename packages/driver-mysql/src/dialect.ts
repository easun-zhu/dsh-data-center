/** MySQL quoting, literal rendering, bounded reads and parameterised edit builders. */
import type { BuiltStatement, CellValue, ColumnMetadata, EditBuildRequest, EditPlan, ObjectRef } from '@dsh-data-center/driver-sdk/wire'
import type { DialectRuntime } from '@dsh-data-center/driver-sdk/runtime'
import { plainJson } from './codec.ts'
import { DriverFault } from './errors.ts'
import { paginateRead } from './sql.ts'

export function quoteIdentifier(name: string): string {
  if (typeof name !== 'string') throw new TypeError('An identifier must be a string.')
  return `\`${name.replaceAll('`', '``')}\``
}

export function qualify(ref: ObjectRef): string {
  return [...ref.namespace.filter((part) => part !== ''), ref.name].map(quoteIdentifier).join('.')
}

export function placeholder(_index: number): string {
  return '?'
}

function quoteString(value: string): string {
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('\0', '\\0')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\x1a', '\\Z')
    .replaceAll("'", "''")
  return `'${escaped}'`
}

export function literal(value: CellValue, column?: ColumnMetadata): string {
  void column
  switch (value.kind) {
    case 'null': return 'NULL'
    case 'bool': return value.value ? 'TRUE' : 'FALSE'
    case 'number':
      if (!Number.isFinite(value.value)) throw new RangeError('A non-finite number has no SQL literal.')
      return String(value.value)
    case 'int64':
      if (!/^-?\d+$/.test(value.value)) throw new RangeError('Invalid int64 value.')
      return value.value
    case 'decimal':
      if (!/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.value)) throw new RangeError('Invalid decimal value.')
      return value.value
    case 'text': return quoteString(value.value)
    case 'bytes': return `X'${Buffer.from(value.base64, 'base64').toString('hex').toUpperCase()}'`
    case 'temporal': return quoteString(value.value)
    case 'json': return quoteString(JSON.stringify(value.value))
    case 'array': return quoteString(JSON.stringify(value.value.map((entry) => plainJson(entry))))
    case 'opaque': throw new Error(`An opaque value of type "${value.typeName}" cannot be rendered as a literal.`)
  }
}

export const dialectRuntime: DialectRuntime = {
  quoteIdentifier,
  qualify,
  placeholder,
  paginateRead,
  literal,
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function requireColumns(columns: readonly ColumnMetadata[]): Map<string, ColumnMetadata> {
  return new Map(columns.map((column) => [column.name, column]))
}

function renderPreview(sql: string, params: readonly CellValue[], columns: readonly (ColumnMetadata | undefined)[]): string {
  let index = 0
  return sql.replaceAll('?', () => {
    const position = index
    index += 1
    return literal(params[position]!, columns[position])
  })
}

/** MySQL rejects `json_column = 'text'` (a string parameter is not implicitly cast to JSON). */
function comparisonMarker(column: ColumnMetadata | undefined): string {
  return column?.logicalType === 'json' ? 'CAST(? AS JSON)' : '?'
}

export function buildEdit(request: EditBuildRequest): EditPlan {
  const table = qualify(request.table)
  const byName = requireColumns(request.columns)
  const operation = request.operation
  const statements: BuiltStatement[] = []

  const finish = (sql: string, params: readonly CellValue[], paramColumns: readonly (ColumnMetadata | undefined)[], summary: string): void => {
    const preview = renderPreview(sql, params, paramColumns)
    statements.push({ sql, params: Object.freeze([...params]), preview, summary })
  }

  if (operation.kind === 'insert') {
    for (const name of Object.keys(operation.values)) {
      if (!byName.has(name)) throw new DriverFault('protocol', `Column "${name}" does not exist.`, 'DC_EDIT_UNKNOWN_COLUMN')
    }
    const present = request.columns.filter((column) => hasOwn(operation.values, column.name))
    if (present.length === 0) throw new DriverFault('protocol', 'An insert needs at least one column value.', 'DC_EDIT_EMPTY_INSERT')
    const params: CellValue[] = []
    const paramColumns: (ColumnMetadata | undefined)[] = []
    for (const column of present) {
      params.push(operation.values[column.name]!)
      paramColumns.push(column)
    }
    const columnsSql = present.map((column) => quoteIdentifier(column.name)).join(', ')
    const valuesSql = present.map(() => '?').join(', ')
    finish(
      `INSERT INTO ${table} (${columnsSql}) VALUES (${valuesSql})`,
      params, paramColumns, `INSERT INTO ${table} (${present.length} ${present.length === 1 ? 'column' : 'columns'})`,
    )
    return { statements }
  }

  const identity = request.rowIdentity.columns
  if (identity.length === 0 || request.rowIdentity.kind === 'none') {
    throw new DriverFault('unsupported', 'This table has no stable row identity; it is read-only.', 'DC_EDIT_NO_KEY')
  }

  const whereParts: string[] = []
  const keyParams: CellValue[] = []
  const keyColumns: (ColumnMetadata | undefined)[] = []
  for (const name of identity) {
    if (!hasOwn(operation.key, name)) throw new DriverFault('protocol', `Row identity column "${name}" is missing from the edit key.`, 'DC_EDIT_KEY_MISMATCH')
    const column = byName.get(name)
    keyParams.push(operation.key[name]!)
    keyColumns.push(column)
    whereParts.push(`${quoteIdentifier(name)} = ${comparisonMarker(column)}`)
  }
  const where = whereParts.join(' AND ')

  if (operation.kind === 'delete') {
    for (const name of Object.keys(operation.key)) {
      if (!identity.includes(name)) throw new DriverFault('protocol', `Column "${name}" is not part of the row identity.`, 'DC_EDIT_KEY_MISMATCH')
    }
    finish(
      `DELETE FROM ${table} WHERE ${where}`,
      keyParams, keyColumns, `DELETE FROM ${table} (${identity.length} key ${identity.length === 1 ? 'column' : 'columns'})`,
    )
    return { statements }
  }

  for (const name of Object.keys(operation.values)) {
    if (!byName.has(name)) throw new DriverFault('protocol', `Column "${name}" does not exist.`, 'DC_EDIT_UNKNOWN_COLUMN')
  }
  const changed = request.columns.filter((column) => hasOwn(operation.values, column.name))
  if (changed.length === 0) throw new DriverFault('protocol', 'An update needs at least one changed value.', 'DC_EDIT_EMPTY_UPDATE')
  const params: CellValue[] = []
  const paramColumns: (ColumnMetadata | undefined)[] = []
  const setParts: string[] = []
  for (const column of changed) {
    params.push(operation.values[column.name]!)
    paramColumns.push(column)
    setParts.push(`${quoteIdentifier(column.name)} = ?`)
  }
  params.push(...keyParams)
  paramColumns.push(...keyColumns)
  finish(
    `UPDATE ${table} SET ${setParts.join(', ')} WHERE ${where}`,
    params, paramColumns, `UPDATE ${table} (${changed.length} changed ${changed.length === 1 ? 'column' : 'columns'})`,
  )
  return { statements }
}
